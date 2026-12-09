'use strict';
const crypto=require('node:crypto'),path=require('node:path');
const {db}=require('./db'),secrets=require('./secrets'),checkout=require('./checkout');
const fail=(message,status=400)=>{throw Object.assign(new Error(message),{status});};
const fields=['senderName','senderPhone','senderCity','senderDistrict','senderAddress','recipientName','recipientPhone','city','district','address','itemDescription','orderTotal','weightKg','noOfBox','shipmentType','senderCityId','senderDistrictId','cityId','districtId'];
db.exec('CREATE TABLE IF NOT EXISTS telegram_workspaces(id TEXT PRIMARY KEY,token_hash TEXT NOT NULL,payload TEXT NOT NULL,expires_at INTEGER NOT NULL);');
function publicRoutes(app){
 app.post('/api/telegram/workspaces',require('./limits')(20,60000,100),(req,res)=>{
  checkout.owner(req,res,true);
  const b=req.body||{};if(!['location','review','companies','calculator'].includes(b.mode)||! /^[a-f0-9]{24}$/.test(b.nonce||''))fail('نافذة غير صالحة.');
  const payload={mode:b.mode,nonce:b.nonce};
  if(b.mode==='location'){
   if(!['city','district','senderCity','senderDistrict'].includes(b.field))fail('حقل غير صالح.');
   payload.field=b.field;payload.cityId=Number(b.cityId)||null;
   if(b.field.toLowerCase().includes('district')&&(!Number.isSafeInteger(payload.cityId)||payload.cityId<=0))fail('اختر المدينة أولًا.');
  }
  if(b.mode==='review'){
   payload.fields={};for(const key of fields){const v=b.fields?.[key];if(typeof v==='string'&&v.length<=500||typeof v==='number'&&Number.isFinite(v)||v===null)payload.fields[key]=v;}
   payload.creatorRole=['sender','recipient','broker'].includes(b.creatorRole)?b.creatorRole:'recipient';
  }
  if(b.mode==='companies'){
   const row=db.prepare('SELECT * FROM customer_orders WHERE id=?').get(String(b.orderId||''));
   if(!row||!checkout.ownerHashes(req,res).includes(row.owner_hash))fail('الطلب غير متاح.',404);
   payload.couriers=JSON.parse(row.quotes||'[]').filter(q=>q.available!==false).map(q=>({partnerId:q.partnerId,name:q.name,priceSar:q.priceSar,days:q.days,weightPricing:q.weightPricing,service:require('./carrier-service').serviceDetails(q)}));
   payload.orderId=row.id;payload.preferred=String(b.preferred||'').slice(0,50);
  }
  const id=crypto.randomBytes(16).toString('hex'),token=crypto.randomBytes(32).toString('hex'),expiresAt=Date.now()+30*60000;
  const encoded=secrets.seal(JSON.stringify(payload),'telegram-workspace:'+id);
  if(!require('./gateways').IS_TEST&&!encoded.startsWith('enc:'))fail('النافذة غير جاهزة حاليًا.',503);
  db.prepare('DELETE FROM telegram_workspaces WHERE expires_at<=?').run(Date.now());
  db.prepare('INSERT INTO telegram_workspaces VALUES(?,?,?,?)').run(id,crypto.createHash('sha256').update(token).digest('hex'),encoded,expiresAt);
  const base=new URL(process.env.PUBLIC_ORIGIN||'https://shipchat.app');if(base.protocol!=='https:')fail('عنوان غير صالح.',503);
  res.json({ok:true,url:`${base.origin}/telegram-workspace/${id}#access=${token}`,expiresAt});
 });
 app.get('/api/telegram/workspaces/:id',require('./limits')(60,60000,500),(req,res)=>{
  const token=req.get('Authorization')?.match(/^Bearer ([a-f0-9]{64})$/)?.[1];if(!token)fail('افتح النافذة من البوت.',401);
  const row=db.prepare('SELECT * FROM telegram_workspaces WHERE id=? AND token_hash=?').get(req.params.id,crypto.createHash('sha256').update(token).digest('hex'));
  if(!row)fail('النافذة غير متاحة.',401);if(row.expires_at<=Date.now())fail('انتهت صلاحية النافذة. افتحها مجددًا من البوت.',410);
  res.set('Cache-Control','no-store').json({ok:true,...JSON.parse(secrets.open(row.payload,'telegram-workspace:'+row.id))});
 });
 app.get('/telegram-workspace/:id',(req,res)=>{
  if(!/^[a-f0-9]{32}$/.test(req.params.id))return res.sendStatus(404);
  res.removeHeader('X-Frame-Options');res.set({'Cache-Control':'no-store','Referrer-Policy':'no-referrer','Content-Security-Policy':"default-src 'self'; script-src 'self' https://telegram.org; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors https://web.telegram.org; object-src 'none'; base-uri 'none'; form-action 'self'"});
  res.sendFile(path.join(__dirname,'..','public','telegram-workspace.html'));
 });
}
module.exports={publicRoutes};
