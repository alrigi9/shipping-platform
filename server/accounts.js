'use strict';
const crypto=require('node:crypto');
require('./authentica'); // Initialize the account schema for workers as well as HTTP startup.
const {db}=require('./db'),torod=require('./torod');
const fail=(message,status=400)=>{throw Object.assign(new Error(message),{status});};
db.exec(`CREATE TABLE IF NOT EXISTS account_profiles(account_id TEXT PRIMARY KEY REFERENCES customer_accounts(id),name TEXT NOT NULL DEFAULT '',kind TEXT NOT NULL DEFAULT 'individual',allowed_couriers TEXT NOT NULL DEFAULT '[]');
CREATE TABLE IF NOT EXISTS customer_addresses(id TEXT PRIMARY KEY,account_id TEXT NOT NULL REFERENCES customer_accounts(id),label TEXT NOT NULL,payload TEXT NOT NULL,version INTEGER NOT NULL DEFAULT 1,is_default INTEGER NOT NULL DEFAULT 0,archived INTEGER NOT NULL DEFAULT 0,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS address_owner ON customer_addresses(account_id,archived);
CREATE UNIQUE INDEX IF NOT EXISTS address_default ON customer_addresses(account_id) WHERE is_default=1 AND archived=0;
CREATE TABLE IF NOT EXISTS account_pickups(account_id TEXT NOT NULL REFERENCES customer_accounts(id),fingerprint TEXT NOT NULL,warehouse TEXT UNIQUE,state TEXT NOT NULL,claim TEXT NOT NULL,created_at INTEGER NOT NULL,PRIMARY KEY(account_id,fingerprint));
CREATE TABLE IF NOT EXISTS order_courier_rules(order_id TEXT PRIMARY KEY,allowed TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS order_recipients(order_id TEXT PRIMARY KEY,owner_hash TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS customer_notifications(id INTEGER PRIMARY KEY AUTOINCREMENT,account_id TEXT NOT NULL REFERENCES customer_accounts(id),event_key TEXT NOT NULL UNIQUE,order_id TEXT,title TEXT NOT NULL,read_at INTEGER,created_at INTEGER NOT NULL);`);
function current(req){const account=require('./customer-auth').session(req);if(!account)fail('سجّل الدخول للوصول إلى حسابك.',401);return account;}
function text(value,label,max=150){if(typeof value!=='string'||value.trim().length<2||value.length>max)fail('أكمل '+label+'.');return value.trim();}
function profile(account){const r=db.prepare('SELECT name,kind,allowed_couriers FROM account_profiles WHERE account_id=?').get(account.account_id);return {name:r?.name||'',kind:r?.kind||'individual',allowedCouriers:JSON.parse(r?.allowed_couriers||'[]'),phone:account.phone};}
function addressView(r){return {id:r.id,label:r.label,...JSON.parse(r.payload),version:r.version,isDefault:!!r.is_default};}
function addresses(account){return db.prepare('SELECT * FROM customer_addresses WHERE account_id=? AND archived=0 ORDER BY is_default DESC,updated_at DESC').all(account.account_id).map(addressView);}
function ownedAddress(account,id){const r=db.prepare('SELECT * FROM customer_addresses WHERE id=? AND account_id=? AND archived=0').get(String(id||''),account.account_id);if(!r)fail('العنوان غير موجود في حسابك.',404);return r;}
function senderBody(p){return {senderName:p.name,senderPhone:p.phone,senderCityId:p.cityId,senderDistrictId:p.districtId,senderCity:p.city,senderDistrict:p.district,senderAddress:p.address};}
async function validateAddress(body){
 const data={name:text(body.name,'اسم المرسل'),phone:require('./authentica').phone(body.phone).replace('+966','0'),cityId:Number(body.cityId),districtId:Number(body.districtId),address:text(body.address,'العنوان',500)};
 if(data.address.length<5)fail('أدخل عنوانًا واضحًا من 5 أحرف على الأقل.');
 if(!Number.isInteger(data.cityId)||data.cityId<1||!Number.isInteger(data.districtId)||data.districtId<1)fail('اختر المدينة والحي.');
 const city=(await torod.getCities()).find(c=>Number(c.id)===data.cityId),district=(await torod.getDistricts(data.cityId)).find(c=>Number(c.id)===data.districtId);
 if(!city||!district)fail('المدينة أو الحي غير صحيح.');data.city=city.name;data.district=district.name;return data;
}
async function saveAddress(account,body,id){
 const previous=id?ownedAddress(account,id):null; // Authorization before any provider call.
 if(previous&&Number(body.version)!==previous.version)fail('تغير العنوان على جهاز آخر. حدّث القائمة وحاول مجددًا.',409);
 const label=text(body.label,'اسم العنوان',60),payload=await validateAddress(body),now=Date.now();
 return db.transaction(()=>{
  if(previous&&ownedAddress(account,id).version!==previous.version)fail('تغير العنوان. حدّث القائمة.',409);
  const count=db.prepare('SELECT count(*) n FROM customer_addresses WHERE account_id=? AND archived=0').get(account.account_id).n;
  if(!previous&&count>=20)fail('يمكن حفظ 20 عنوانًا. احذف عنوانًا قديمًا أولًا.');
  const makeDefault=body.isDefault===true||count===0||!!previous?.is_default;
  if(makeDefault)db.prepare('UPDATE customer_addresses SET is_default=0 WHERE account_id=?').run(account.account_id);
  const key=previous?.id||crypto.randomUUID();
  if(previous)db.prepare('UPDATE customer_addresses SET label=?,payload=?,version=version+1,is_default=?,updated_at=? WHERE id=? AND account_id=?').run(label,JSON.stringify(payload),makeDefault?1:0,now,key,account.account_id);
  else db.prepare('INSERT INTO customer_addresses(id,account_id,label,payload,is_default,created_at,updated_at) VALUES(?,?,?,?,?,?,?)').run(key,account.account_id,label,JSON.stringify(payload),makeDefault?1:0,now,now);
  return addressView(ownedAddress(account,key));
 }).immediate();
}
function resolveSender(req,body){if(!body.senderAddressId)return {...body};const account=current(req),r=ownedAddress(account,body.senderAddressId);if(Number(body.senderAddressVersion)!==r.version)fail('تغير عنوان الاستلام. اختره مجددًا قبل المتابعة.',409);return {...body,...senderBody(JSON.parse(r.payload)),senderAddressId:r.id,senderAddressVersion:r.version};}
async function pickupFor(row){
 const sender=JSON.parse(row.details).sender,account=db.prepare('SELECT id FROM customer_accounts WHERE owner_hash=?').get(row.owner_hash);
 if(!account)return torod.createPickupAddress(sender);
 const canonical=[sender.name,sender.phone,sender.cityId,sender.districtId,sender.city,sender.district,sender.address];
 const fingerprint=crypto.createHash('sha256').update(JSON.stringify(canonical)).digest('hex'),claim=crypto.randomUUID(),reservedWarehouse='SP'+crypto.randomBytes(8).toString('hex');
 const entry=db.transaction(()=>{const r=db.prepare('SELECT * FROM account_pickups WHERE account_id=? AND fingerprint=?').get(account.id,fingerprint);if(r)return r;
 db.prepare("INSERT INTO account_pickups(account_id,fingerprint,warehouse,state,claim,created_at) VALUES(?,?,?,'creating',?,?)").run(account.id,fingerprint,reservedWarehouse,claim,Date.now());return null;}).immediate();
 if(entry){
  let current=entry;
  // A parallel order may share the same pickup only inside this account.
  for(let attempt=0;current?.state==='creating'&&attempt<40;attempt++){await new Promise(resolve=>setTimeout(resolve,200));current=db.prepare('SELECT * FROM account_pickups WHERE account_id=? AND fingerprint=?').get(account.id,fingerprint);}
  if(current?.state==='ready')return current.warehouse;
  throw Object.assign(new Error('عنوان الاستلام قيد المراجعة. انتظر ثم أعد تجهيز نفس الطلب.'),{status:409,definitiveRejection:true});
 }
 try{const warehouse=await torod.createPickupAddress(sender,reservedWarehouse);db.prepare("UPDATE account_pickups SET warehouse=?,state='ready' WHERE account_id=? AND fingerprint=? AND claim=?").run(warehouse,account.id,fingerprint,claim);return warehouse;}
 catch(e){if(e.definitiveRejection)db.prepare('DELETE FROM account_pickups WHERE account_id=? AND fingerprint=? AND claim=?').run(account.id,fingerprint,claim);else db.prepare("UPDATE account_pickups SET state='unknown' WHERE account_id=? AND fingerprint=? AND claim=?").run(account.id,fingerprint,claim);throw e;}
}
async function carriers(){const all=require('./carrier-policy').onlyAllowedCouriers(await torod.allCouriers());return all.map(c=>({id:String(c.id??c.partnerId),name:String(c.name||c.courier_name||'شركة الشحن')}));}
function mount(app,asyncH){
 app.use('/api/account',(req,res,next)=>{try{req.account=current(req);next();}catch(e){next(e);}});
 app.use('/api/account',require('./limits')(180,60000,6000,req=>req.account.account_id));
 app.get('/api/account',(req,res)=>res.json({ok:true,profile:profile(req.account),addresses:addresses(req.account),staffRole:require('./operations').staff(req)?.role||null}));
 app.post('/api/account/profile',asyncH(async(req,res)=>{const name=text(req.body?.name,'اسم الحساب',100),kind=req.body?.kind;if(!['individual','merchant'].includes(kind))fail('نوع الحساب غير صحيح.');db.prepare('INSERT INTO account_profiles(account_id,name,kind) VALUES(?,?,?) ON CONFLICT(account_id) DO UPDATE SET name=excluded.name,kind=excluded.kind').run(req.account.account_id,name,kind);res.json({ok:true,profile:profile(req.account)});}));
 app.get('/api/account/addresses',(req,res)=>res.json({ok:true,addresses:addresses(req.account)}));
 app.post('/api/account/addresses',asyncH(async(req,res)=>res.json({ok:true,address:await saveAddress(req.account,req.body||{})})));
 app.put('/api/account/addresses/:id',asyncH(async(req,res)=>res.json({ok:true,address:await saveAddress(req.account,req.body||{},req.params.id)})));
 app.delete('/api/account/addresses/:id',(req,res)=>{const r=ownedAddress(req.account,req.params.id);db.transaction(()=>{db.prepare('UPDATE customer_addresses SET archived=1,is_default=0 WHERE id=? AND account_id=?').run(r.id,req.account.account_id);if(r.is_default){const next=db.prepare('SELECT id FROM customer_addresses WHERE account_id=? AND archived=0 ORDER BY updated_at DESC LIMIT 1').get(req.account.account_id);if(next)db.prepare('UPDATE customer_addresses SET is_default=1 WHERE id=? AND account_id=?').run(next.id,req.account.account_id);}}).immediate();res.json({ok:true});});
 app.post('/api/account/addresses/:id/default',(req,res)=>{const r=ownedAddress(req.account,req.params.id);db.transaction(()=>{db.prepare('UPDATE customer_addresses SET is_default=0 WHERE account_id=?').run(req.account.account_id);db.prepare('UPDATE customer_addresses SET is_default=1 WHERE id=? AND account_id=?').run(r.id,req.account.account_id);}).immediate();res.json({ok:true});});
 app.get('/api/account/sessions',(req,res)=>res.json({ok:true,sessions:db.prepare('SELECT token_hash,created_at,last_seen,expires_at FROM customer_sessions WHERE account_id=? AND expires_at>? ORDER BY last_seen DESC').all(req.account.account_id,Date.now()).map(r=>({id:require('./authentica').hash('device:'+r.token_hash),createdAt:r.created_at,lastSeen:r.last_seen,expiresAt:r.expires_at,current:r.token_hash===req.account.token_hash}))}));
 app.delete('/api/account/sessions/:id',(req,res)=>{const rows=db.prepare('SELECT token_hash FROM customer_sessions WHERE account_id=?').all(req.account.account_id),row=rows.find(r=>require('./authentica').hash('device:'+r.token_hash)===req.params.id);if(!row)fail('الجلسة غير موجودة.',404);db.prepare('DELETE FROM customer_sessions WHERE token_hash=? AND account_id=?').run(row.token_hash,req.account.account_id);res.json({ok:true,current:row.token_hash===req.account.token_hash});});
 app.get('/api/account/carriers',asyncH(async(req,res)=>res.json({ok:true,carriers:await carriers(),allowed:profile(req.account).allowedCouriers})));
 app.post('/api/account/carriers',asyncH(async(req,res)=>{const allowed=req.body?.allowed;if(!Array.isArray(allowed)||allowed.length>100||allowed.some(v=>typeof v!=='string'))fail('اختر شركات الشحن من القائمة.');const catalog=await carriers();if(allowed.some(id=>!catalog.some(c=>c.id===id)))fail('شركة الشحن غير موجودة.');db.prepare('INSERT INTO account_profiles(account_id,allowed_couriers) VALUES(?,?) ON CONFLICT(account_id) DO UPDATE SET allowed_couriers=excluded.allowed_couriers').run(req.account.account_id,JSON.stringify([...new Set(allowed)]));res.json({ok:true});}));
 app.get('/api/account/notifications',(req,res)=>res.json({ok:true,notifications:db.prepare('SELECT id,order_id,title,read_at,created_at FROM customer_notifications WHERE account_id=? ORDER BY id DESC LIMIT 100').all(req.account.account_id)}));
 app.post('/api/account/notifications/:id/read',(req,res)=>{db.prepare('UPDATE customer_notifications SET read_at=? WHERE id=? AND account_id=?').run(Date.now(),req.params.id,req.account.account_id);res.json({ok:true});});
}
module.exports={mount,current,profile,addresses,ownedAddress,senderBody,validateAddress,resolveSender,pickupFor,carriers};
