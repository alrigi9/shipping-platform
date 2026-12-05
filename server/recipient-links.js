'use strict';
const crypto=require('node:crypto'),{db}=require('./db'),accounts=require('./accounts'),checkout=require('./checkout');
const fail=(message,status=400)=>{throw Object.assign(new Error(message),{status});};
db.exec(`CREATE TABLE IF NOT EXISTS recipient_links(id TEXT PRIMARY KEY,token_hash TEXT UNIQUE NOT NULL,account_id TEXT NOT NULL REFERENCES customer_accounts(id),mode TEXT NOT NULL,snapshot TEXT NOT NULL,allowed TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'open',recipient TEXT,recipient_hash TEXT,claim_hash TEXT,order_id TEXT UNIQUE,expires_at INTEGER NOT NULL,created_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS recipient_link_owner ON recipient_links(account_id,created_at);`);
const digest=x=>crypto.createHash('sha256').update(x).digest('hex');
function own(account,id){const row=db.prepare('SELECT * FROM recipient_links WHERE id=? AND account_id=?').get(String(id||''),account.account_id);if(!row)fail('الرابط غير موجود في حسابك.',404);return row;}
function fromToken(token){if(typeof token!=='string'||!/^\w{64}$/.test(token))fail('الرابط غير صالح.',404);const row=db.prepare('SELECT * FROM recipient_links WHERE token_hash=?').get(digest(token));if(!row)fail('الرابط غير صالح.',404);return row;}
// Expiry closes new submissions. A saved submission can still be completed
// by its claimant or merchant; cancellation always stops unissued links.
function active(row,resume=false){const saved=resume&&row.claim_hash&&['submitted','order_created'].includes(row.status);if(row.status==='cancelled'||(row.expires_at<=Date.now()&&!saved))fail('انتهت صلاحية الرابط أو ألغاه المرسل.',410);}
function isClaimant(row,req,res){return !!row.claim_hash&&checkout.ownerHashes(req,res).includes(row.claim_hash);}
function parcel(body){const itemDescription=String(body.itemDescription||'').trim(),orderTotal=Number(body.orderTotal),weightKg=Number(body.weightKg),noOfBox=Number(body.noOfBox);if(itemDescription.length<3||itemDescription.length>200||!Number.isFinite(orderTotal)||orderTotal<=0||orderTotal>1e6||!Number.isFinite(weightKg)||weightKg<=0||weightKg>30||!Number.isInteger(noOfBox)||noOfBox<1||noOfBox>100)fail('أكمل وصف الشحنة وقيمتها ووزنها وعدد الصناديق.');return {itemDescription,orderTotal,weightKg,noOfBox,payment:'Prepaid'};}
function view(row){return {id:row.id,mode:row.mode,status:row.expires_at<=Date.now()&&row.status==='open'?'expired':row.status,expiresAt:row.expires_at,createdAt:row.created_at,orderId:row.order_id,parcel:JSON.parse(row.snapshot).parcel,recipient:row.recipient?JSON.parse(row.recipient):null,allowed:JSON.parse(row.allowed)};}
async function create(account,body){
 const address=accounts.ownedAddress(account,body.senderAddressId);if(Number(body.senderAddressVersion)!==address.version)fail('تغير عنوان الاستلام؛ اختره مجددًا.',409);
 if(!['address','checkout'].includes(body.mode))fail('اختر نوع الرابط.');
 const hours=Number(body.expiresHours||48);if(!Number.isInteger(hours)||hours<1||hours>168)fail('مدة الرابط من 1 إلى 168 ساعة.');
 const p=parcel(body),allowed=body.allowedCouriers||[];if(!Array.isArray(allowed)||allowed.length>100||allowed.some(id=>typeof id!=='string'))fail('اختر شركات الشحن من القائمة.');
 const preference=accounts.profile(account).allowedCouriers,catalog=await accounts.carriers();if(allowed.some(id=>!catalog.some(c=>c.id===id)||(preference.length&&!preference.includes(id))))fail('إحدى الشركات غير مسموحة في حسابك.');
 const chosen=allowed.length?[...new Set(allowed)]:preference;
 const token=crypto.randomBytes(32).toString('hex'),id=crypto.randomUUID(),now=Date.now();
 db.transaction(()=>{if(db.prepare("SELECT count(*) n FROM recipient_links WHERE account_id=? AND status='open' AND expires_at>?").get(account.account_id,now).n>=100)fail('لديك 100 رابط مفتوح. أغلق رابطًا قديمًا قبل إنشاء آخر.');if(accounts.ownedAddress(account,address.id).version!==address.version)fail('تغير العنوان؛ اختره مجددًا.',409);db.prepare('INSERT INTO recipient_links(id,token_hash,account_id,mode,snapshot,allowed,expires_at,created_at) VALUES(?,?,?,?,?,?,?,?)').run(id,digest(token),account.account_id,body.mode,JSON.stringify({sender:JSON.parse(address.payload),addressId:address.id,addressVersion:address.version,parcel:p}),JSON.stringify(chosen),now+hours*3600000,now);}).immediate();
 return {link:view(own(account,id)),token};
}
async function beginOrder(row,guestHash){
 const snapshot=JSON.parse(row.snapshot),r=JSON.parse(row.recipient),account=db.prepare('SELECT owner_hash FROM customer_accounts WHERE id=?').get(row.account_id);
 const body={...accounts.senderBody(snapshot.sender),...snapshot.parcel,recipientName:r.name,recipientPhone:r.phone,cityId:r.cityId,districtId:r.districtId,city:r.city,district:r.district,address:r.address};
 return checkout.createOrderFor(body,account.owner_hash,'recipient_link_'+row.id,{allowedCouriers:JSON.parse(row.allowed),onReserved:id=>{const latest=own({account_id:row.account_id},row.id);active(latest,true);if(latest.order_id||latest.status!=='submitted')fail('تغيرت حالة الرابط؛ حدّث الصفحة.',409);db.prepare("UPDATE recipient_links SET order_id=?,status='order_created' WHERE id=?").run(id,row.id);if(row.mode==='checkout')db.prepare('INSERT INTO order_recipients(order_id,owner_hash) VALUES(?,?)').run(id,guestHash);}});
}
function mount(app,asyncH){
 const limit=require('./limits');
 app.get('/api/account/links',(req,res)=>{const account=accounts.current(req);res.json({ok:true,links:db.prepare('SELECT * FROM recipient_links WHERE account_id=? ORDER BY created_at DESC LIMIT 100').all(account.account_id).map(view)});});
 app.post('/api/account/links',asyncH(async(req,res)=>res.json({ok:true,...await create(accounts.current(req),req.body||{})})));
 app.post('/api/account/links/:id/token',(req,res)=>{const row=own(accounts.current(req),req.params.id);active(row);if(row.status!=='open')fail('لا يمكن تغيير رابط استُخدم بالفعل.',409);const token=crypto.randomBytes(32).toString('hex');db.prepare('UPDATE recipient_links SET token_hash=? WHERE id=? AND account_id=?').run(digest(token),row.id,row.account_id);res.json({ok:true,token});});
 app.delete('/api/account/links/:id',(req,res)=>{const row=own(accounts.current(req),req.params.id);if(row.order_id)fail('أُنشئ طلب من هذا الرابط. تابعه من طلباتي.',409);db.prepare("UPDATE recipient_links SET status='cancelled' WHERE id=? AND account_id=?").run(row.id,row.account_id);res.json({ok:true});});
 app.post('/api/account/links/:id/order',asyncH(async(req,res)=>{const row=own(accounts.current(req),req.params.id);if(row.order_id){const order=db.prepare('SELECT state FROM customer_orders WHERE id=?').get(row.order_id);return res.json({ok:true,orderId:row.order_id,state:order.state,reused:true});}active(row,true);if(row.mode!=='address'||row.status!=='submitted')fail('لم يرسل العميل عنوانه بعد.',409);res.json(await beginOrder(row,null));}));
 app.post('/api/recipient-links/open',limit(90,60000,1000),(req,res)=>{const row=fromToken(req.body?.token);checkout.owner(req,res,true);const claimed=isClaimant(row,req,res);active(row,claimed);const snapshot=JSON.parse(row.snapshot),name=db.prepare('SELECT name FROM account_profiles WHERE account_id=?').get(row.account_id)?.name||'المرسل';res.json({ok:true,mode:row.mode,status:row.status,merchantName:name,parcel:snapshot.parcel,expiresAt:row.expires_at,orderId:row.mode==='checkout'&&claimed?row.order_id:null,received:claimed&&row.mode==='address'&&!!row.recipient,canResume:claimed&&row.mode==='checkout'&&row.status==='submitted'&&!row.order_id,canSubmit:row.status==='open'});});
 app.post('/api/recipient-links/submit',limit(15,60000,150),asyncH(async(req,res)=>{
  const row=fromToken(req.body?.token),claim=checkout.owner(req,res,true),claimed=isClaimant(row,req,res);active(row,claimed);
  if(row.claim_hash&&!claimed)fail('هذا الرابط استُخدم بالفعل.',409);
  if(row.order_id)return res.json({ok:true,orderId:row.mode==='checkout'?row.order_id:null,mode:row.mode,reused:true});
  if(!['open','submitted'].includes(row.status))fail('الرابط غير متاح.',409);
  if(row.status==='submitted'&&claimed&&req.body?.recipient===undefined){
   if(row.mode==='address')return res.json({ok:true,mode:'address',message:'وصلت بياناتك إلى المرسل. سيكمل إجراءات الشحن.'});
   return res.json({...await beginOrder(row,row.claim_hash),mode:'checkout'});
  }
  const recipient=await accounts.validateAddress(req.body?.recipient||{}),fingerprint=digest(JSON.stringify(recipient));
  db.transaction(()=>{const latest=fromToken(req.body.token);active(latest,isClaimant(latest,req,res));if(latest.claim_hash&&!isClaimant(latest,req,res))fail('استُخدم الرابط بالفعل.',409);if(latest.recipient_hash&&latest.recipient_hash!==fingerprint)fail('حُفظت بيانات هذا الرابط مسبقًا. اطلب رابطًا جديدًا لتغييرها.',409);if(latest.status==='open'){db.prepare("UPDATE recipient_links SET status='submitted',recipient=?,recipient_hash=?,claim_hash=? WHERE id=?").run(JSON.stringify(recipient),fingerprint,claim,row.id);db.prepare('INSERT OR IGNORE INTO customer_notifications(account_id,event_key,title,created_at) VALUES(?,?,?,?)').run(row.account_id,'link:'+row.id,'أرسل العميل عنوانه. يمكنك متابعة رابط الشحن من حسابك.',Date.now());}}).immediate();
  const latest=fromToken(req.body.token);if(row.mode==='address')return res.json({ok:true,mode:'address',message:'وصلت بياناتك إلى المرسل. سيكمل إجراءات الشحن.'});
  const result=await beginOrder(latest,latest.claim_hash);res.json({...result,mode:'checkout'});
 }));
}
module.exports={mount,create,own,fromToken,beginOrder};
