'use strict';
const {db}=require('./db'),checkout=require('./checkout'),limit=require('./limits');
const fail=(message,status=400)=>{throw Object.assign(new Error(message),{status});};
const STAGES=['choosing_role','account_phone','verifying','collecting','needs_city','needs_district','review','choosing_carrier','awaiting_payment','done'];
const STEPS=['role','phone','otp','senderContact','recipientContact','senderCity','senderDistrict','senderAddress','city','district','address','shipment','itemDescription','orderTotal','weightKg','review','payment','done'];
const REASONS=['','otp_send_failed','otp_invalid','otp_format','rate_limited','session_unavailable','catalog_unavailable','order_failed','carriers_failed','no_carriers','payment_failed','unexpected'];
db.exec(`CREATE TABLE IF NOT EXISTS instagram_journeys(
 id TEXT PRIMARY KEY,owner_hash TEXT NOT NULL,conversation_ref TEXT NOT NULL,stage TEXT NOT NULL,step TEXT NOT NULL,
 role TEXT,reason TEXT NOT NULL DEFAULT '',otp_sends INTEGER NOT NULL DEFAULT 0,otp_attempts INTEGER NOT NULL DEFAULT 0,
 response_ms INTEGER NOT NULL DEFAULT 0,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL,order_id TEXT);
 CREATE INDEX IF NOT EXISTS instagram_journeys_date ON instagram_journeys(updated_at);
 CREATE TABLE IF NOT EXISTS instagram_test_conversations(conversation_ref TEXT PRIMARY KEY,is_test INTEGER NOT NULL DEFAULT 0);`);
function publicRoutes(app){
 app.post('/api/instagram/journey',limit(120,60000,3000),(req,res)=>{
  const b=req.body||{},allowed=['id','conversationRef','stage','step','role','reason','otpSends','otpAttempts','responseMs','orderId'];
  if(Object.keys(b).some(k=>!allowed.includes(k))||!/^[a-f0-9-]{36}$/.test(b.id||'')||!/^[a-f0-9]{64}$/.test(b.conversationRef||'')||!STAGES.includes(b.stage)||!STEPS.includes(b.step)||!['sender','recipient','broker',null].includes(b.role??null)||!REASONS.includes(b.reason||'')||!['otpSends','otpAttempts','responseMs'].every(k=>Number.isSafeInteger(b[k])&&b[k]>=0&&b[k]<=3600000))fail('حدث غير صالح.');
  const owner=checkout.owner(req,res,true),owners=checkout.ownerHashes(req,res),old=db.prepare('SELECT owner_hash,conversation_ref FROM instagram_journeys WHERE id=?').get(b.id),now=Date.now();
  if(old&&(!owners.includes(old.owner_hash)||old.conversation_ref!==b.conversationRef))fail('الرحلة غير متاحة.',404);
  if(b.orderId){const order=db.prepare('SELECT owner_hash FROM customer_orders WHERE id=?').get(String(b.orderId));if(!order||!owners.includes(order.owner_hash))fail('الطلب غير متاح.',404);}
  db.prepare(`INSERT INTO instagram_journeys VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET
   stage=excluded.stage,step=excluded.step,role=excluded.role,reason=excluded.reason,
   otp_sends=max(instagram_journeys.otp_sends,excluded.otp_sends),otp_attempts=max(instagram_journeys.otp_attempts,excluded.otp_attempts),
   response_ms=excluded.response_ms,updated_at=excluded.updated_at,order_id=coalesce(excluded.order_id,instagram_journeys.order_id)`)
   .run(b.id,owner,b.conversationRef,b.stage,b.step,b.role||null,b.reason||'',b.otpSends,b.otpAttempts,b.responseMs,now,now,b.orderId||null);
  db.prepare('DELETE FROM instagram_journeys WHERE updated_at<?').run(now-90*86400000);
  res.json({ok:true});
 });
}
function overview({scope='customers',page=1}={}){
 const since=Date.now()-7*86400000,cutoff=Date.now()-30*60000;
 const filter=scope==='tests'?'AND coalesce(t.is_test,0)=1':scope==='all'?'':'AND coalesce(t.is_test,0)=0';
 const join=`FROM instagram_journeys j LEFT JOIN instagram_test_conversations t ON t.conversation_ref=j.conversation_ref
 LEFT JOIN customer_orders o ON o.id=j.order_id LEFT JOIN checkout_meta m ON m.order_id=j.order_id WHERE j.created_at>=? ${filter}`;
 const total=db.prepare(`SELECT count(*) n ${join}`).get(since).n;
 const rows=db.prepare(`SELECT j.id,substr(j.conversation_ref,1,8) conversation_code,CASE WHEN o.result IS NOT NULL THEN 'done' ELSE j.stage END stage,CASE WHEN o.result IS NOT NULL THEN 'done' ELSE j.step END step,j.role,j.reason,j.otp_sends,j.otp_attempts,j.response_ms,j.created_at,j.updated_at,
 j.order_id,coalesce(json_extract(o.details,'$.orderNumber'),j.order_id) orderNumber,coalesce(t.is_test,0) is_test,
 CASE WHEN j.updated_at<? AND j.stage!='done' AND coalesce(m.payment_state,'')!='paid' AND coalesce(o.state,'')!='shipped' THEN 1 ELSE 0 END inactive
 ${join} ORDER BY j.updated_at DESC LIMIT 50 OFFSET ?`).all(cutoff,since,(page-1)*50);
 const summary=db.prepare(`SELECT count(*) journeys,count(DISTINCT j.conversation_ref) conversations,
 coalesce(sum(j.otp_sends),0) otpSends,coalesce(sum(j.otp_attempts),0) otpAttempts,
 sum(CASE WHEN j.stage='done' OR o.result IS NOT NULL THEN 1 ELSE 0 END) completed ${join}`).get(since);
 return {rows,total,page,pages:Math.max(1,Math.ceil(total/50)),summary};
}
function adminRoutes(app){
 app.get('/api/admin/instagram-overview',(req,res)=>res.json({ok:true,...overview({scope:['customers','tests','all'].includes(req.query.scope)?req.query.scope:'customers',page:Math.max(1,Math.min(10000,Math.floor(Number(req.query.page)||1)))})}));
 app.post('/api/admin/instagram-journeys/:id/test',(req,res)=>{
  if(typeof req.body?.isTest!=='boolean')fail('اختر تصنيف المحادثة.');
  const j=db.prepare('SELECT conversation_ref FROM instagram_journeys WHERE id=?').get(req.params.id);if(!j)fail('الرحلة غير موجودة.',404);
  db.prepare('INSERT INTO instagram_test_conversations VALUES(?,?) ON CONFLICT(conversation_ref) DO UPDATE SET is_test=excluded.is_test').run(j.conversation_ref,Number(req.body.isTest));
  res.json({ok:true});
 });
}
module.exports={publicRoutes,adminRoutes,overview};
