'use strict';
const crypto=require('node:crypto'),path=require('node:path');
const {db}=require('./db'),life=require('./lifecycle'),limit=require('./limits');
const TTL=7*86400000;
const hash=value=>crypto.createHash('sha256').update(value).digest('hex');
const fail=(message,status=400)=>{throw Object.assign(new Error(message),{status});};
db.exec(`CREATE TABLE IF NOT EXISTS waybill_links (
 id TEXT PRIMARY KEY, token_hash TEXT NOT NULL, order_id TEXT NOT NULL,
 label_hash TEXT NOT NULL, expires_at INTEGER NOT NULL
); CREATE INDEX IF NOT EXISTS waybill_links_expiry ON waybill_links(expires_at);`);
function issued(row){
 const result=JSON.parse(row.result||'null');
 if(!result?.awsLabel||!result.trackingId)fail('البوليصة لم تصدر بعد. تابع طلبك من المحادثة.',409);
 if(['cancelled','refunded'].includes(row.state))fail('البوليصة لم تعد متاحة لهذا الطلب.',410);
 return result;
}
function mint(row){
 const result=issued(row),base=new URL(process.env.PUBLIC_ORIGIN||'https://shipchat.app');
 if(base.protocol!=='https:')fail('صفحة البوليصة غير جاهزة.',503);
 const id=crypto.randomBytes(16).toString('hex'),token=crypto.randomBytes(32).toString('hex'),expiresAt=Date.now()+TTL;
 db.prepare('DELETE FROM waybill_links WHERE expires_at<=?').run(Date.now());
 db.prepare('INSERT INTO waybill_links VALUES(?,?,?,?,?)').run(id,hash(token),row.id,hash(result.awsLabel),expiresAt);
 return {url:`${base.origin}/waybill/${id}#access=${token}`,expiresAt};
}
function access(req){
 const id=String(req.params.id||''),token=req.get('Authorization')?.match(/^Bearer ([a-f0-9]{64})$/)?.[1];
 if(!/^[a-f0-9]{32}$/.test(id)||!token)fail('افتح البوليصة من زر العرض في محادثة البوت.',401);
 const link=db.prepare('SELECT * FROM waybill_links WHERE id=? AND token_hash=?').get(id,hash(token));
 if(!link)fail('رابط البوليصة غير صالح. اطلب رابطًا جديدًا من البوت.',401);
 if(link.expires_at<=Date.now())fail('انتهت صلاحية الرابط. حدّث حالة الطلب في البوت للحصول على رابط جديد.',410);
 const row=life.rowFor(link.order_id),result=issued(row);
 if(hash(result.awsLabel)!==link.label_hash)fail('تغيّرت البوليصة. افتح أحدث رابط من البوت.',410);
 return {link,row,result};
}
function mount(app,asyncH,{owned,ownerHashes}){
 app.post('/api/orders/:id/waybill-link',limit(20,60000,200),(req,res)=>{
  const row=owned(req,res,req.params.id);
  if(!ownerHashes(req,res).includes(row.owner_hash))fail('رابط البوليصة متاح لصاحب الطلب فقط.',403);
  res.set('Cache-Control','private, no-store').json({ok:true,...mint(row)});
 });
 app.use('/api/waybills',limit(60,60000,1000),(req,res,next)=>{res.set({'Cache-Control':'private, no-store','Referrer-Policy':'no-referrer'});next();});
 app.get('/api/waybills/:id',(req,res)=>{
  const {link,row,result}=access(req),quote=JSON.parse(row.selected_quote||'{}');
  res.json({ok:true,orderNumber:life.number(row),trackingId:String(result.trackingId),carrier:String(quote.name||result.courierName||'شركة الشحن'),expiresAt:link.expires_at});
 });
 app.get('/api/waybills/:id/pdf',asyncH(async(req,res)=>{
  const {row,result}=access(req);
  const pdf=await require('./label').download(result.awsLabel);
  access(req); // A cancellation, replacement or expiry during the download must still apply.
  const filename='waybill-'+String(life.number(row)).replace(/[^a-zA-Z0-9_-]/g,'')+'.pdf';
  res.set({'Content-Type':'application/pdf','Content-Disposition':`inline; filename="${filename}"`,'Content-Security-Policy':"sandbox; default-src 'none'"}).send(pdf);
 }));
 app.get('/waybill/:id',(req,res)=>{
  if(!/^[a-f0-9]{32}$/.test(req.params.id))return res.sendStatus(404);
  res.set({'Cache-Control':'no-store','Referrer-Policy':'no-referrer','X-Robots-Tag':'noindex, nofollow',
   'Content-Security-Policy':"default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-src 'none'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'"});
  res.sendFile(path.join(__dirname,'..','public','waybill.html'));
 });
}
module.exports={mount};
