'use strict';
const {db}=require('./db');
const checkout=require('./checkout'),limit=require('./limits');
const fail=(message,status=400)=>{throw Object.assign(new Error(message),{status});};
const stages=['started','role','contact','address','details','review','otp','verified','companies','payment','support','abandoned'];
db.exec(`CREATE TABLE IF NOT EXISTS telegram_journeys(id TEXT PRIMARY KEY,owner_hash TEXT NOT NULL,stage TEXT NOT NULL,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL,order_id TEXT);
CREATE TABLE IF NOT EXISTS telegram_milestones(journey_id TEXT NOT NULL,stage TEXT NOT NULL,at INTEGER NOT NULL,PRIMARY KEY(journey_id,stage));
CREATE TABLE IF NOT EXISTS telegram_delivery(order_id TEXT PRIMARY KEY,status TEXT NOT NULL DEFAULT 'watching',attempts INTEGER NOT NULL DEFAULT 0,message_id INTEGER,paid_at INTEGER,ready_at INTEGER,sent_at INTEGER,updated_at INTEGER NOT NULL,retry_requested INTEGER NOT NULL DEFAULT 0);
CREATE INDEX IF NOT EXISTS telegram_journey_date ON telegram_journeys(created_at);`);
function owning(req,res,id){const row=db.prepare('SELECT * FROM customer_orders WHERE id=?').get(String(id));if(!row||!checkout.ownerHashes(req,res).includes(row.owner_hash))fail('الطلب غير موجود أو لا يخص حسابك.',404);return row;}
function publicRoutes(app){
  app.post('/api/telegram/journey',limit(90,60000,1000),(req,res)=>{
    const {id,stage,orderId}=req.body||{};
    if(!/^[a-f0-9-]{36}$/.test(id||'')||!stages.includes(stage)||Object.keys(req.body).some(k=>!['id','stage','orderId'].includes(k)))fail('حدث غير صالح.');
    const owner=checkout.owner(req,res,true),old=db.prepare('SELECT owner_hash FROM telegram_journeys WHERE id=?').get(id),now=Date.now();
    if(old&&!checkout.ownerHashes(req,res).includes(old.owner_hash))fail('الرحلة غير متاحة.',404);
    if(orderId)owning(req,res,orderId);
    db.prepare('INSERT INTO telegram_journeys(id,owner_hash,stage,created_at,updated_at,order_id) VALUES(?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET stage=excluded.stage,updated_at=excluded.updated_at,order_id=coalesce(excluded.order_id,telegram_journeys.order_id)').run(id,owner,stage,now,now,orderId||null);
    db.prepare('INSERT OR IGNORE INTO telegram_milestones VALUES(?,?,?)').run(id,stage,now);
    db.prepare("DELETE FROM telegram_milestones WHERE journey_id IN (SELECT id FROM telegram_journeys WHERE created_at<?)").run(now-90*86400000);
    db.prepare('DELETE FROM telegram_journeys WHERE created_at<?').run(now-90*86400000);
    res.json({ok:true});
  });
  app.post('/api/orders/:id/telegram-delivery',limit(120,60000,1000),(req,res)=>{
    const row=owning(req,res,req.params.id),b=req.body||{};
    if(!['watching','paid','label_ready','sent','retrying','blocked'].includes(b.event)||Object.keys(b).some(k=>!['event','attempts','messageId'].includes(k))||!Number.isInteger(b.attempts)||b.attempts<0||b.attempts>100000||b.messageId!=null&&(!Number.isSafeInteger(b.messageId)||b.messageId<1))fail('تحديث غير صالح.');
    const meta=require('./lifecycle').meta(row),now=Date.now();
    const eventAt=type=>{const r=db.prepare('SELECT created_at FROM order_events WHERE order_id=? AND type=? ORDER BY id LIMIT 1').get(row.id,type);return r?Date.parse(r.created_at.replace(' ','T')+'Z')||now:now;};
    if(['label_ready','sent'].includes(b.event)&&!row.result)fail('لم تصدر البوليصة بعد.',409);
    if(b.event==='paid'&&meta.payment_state!=='paid')fail('لم يتأكد الدفع بعد.',409);
    if(b.event==='sent'&&!b.messageId)fail('تأكيد الإرسال غير مكتمل.');
    db.prepare(`INSERT INTO telegram_delivery(order_id,status,attempts,message_id,paid_at,ready_at,sent_at,updated_at) VALUES(?,?,?,?,?,?,?,?)
      ON CONFLICT(order_id) DO UPDATE SET status=excluded.status,attempts=max(telegram_delivery.attempts,excluded.attempts),message_id=coalesce(excluded.message_id,telegram_delivery.message_id),paid_at=coalesce(telegram_delivery.paid_at,excluded.paid_at),ready_at=coalesce(telegram_delivery.ready_at,excluded.ready_at),sent_at=coalesce(telegram_delivery.sent_at,excluded.sent_at),updated_at=excluded.updated_at`).run(row.id,b.event,b.attempts,b.messageId||null,meta.payment_state==='paid'?eventAt('paid'):null,row.result?eventAt('shipped'):null,b.event==='sent'?now:null,now);
    res.json({ok:true});
  });
  app.get(['/api/orders/:id/telegram-delivery','/api/telegram/delivery/:id'],limit(120,60000,1000),(req,res)=>{const row=owning(req,res,req.params.id);res.json({ok:true,paymentState:require('./lifecycle').meta(row).payment_state,labelReady:!!row.result,delivery:db.prepare('SELECT status,retry_requested FROM telegram_delivery WHERE order_id=?').get(row.id)||null});});
}
function overview(){
  const since=Date.now()-7*86400000;
  return {journeys:db.prepare('SELECT count(*) n FROM telegram_journeys WHERE created_at>=?').get(since).n,
    funnel:db.prepare('SELECT m.stage,count(*) count FROM telegram_milestones m JOIN telegram_journeys j ON j.id=m.journey_id WHERE j.created_at>=? GROUP BY m.stage').all(since),
    stopped:db.prepare(`SELECT j.stage,count(*) count FROM telegram_journeys j LEFT JOIN checkout_meta m ON m.order_id=j.order_id WHERE j.created_at>=? AND j.updated_at<? AND coalesce(m.payment_state,'')!='paid' AND j.stage!='support' GROUP BY j.stage`).all(since,Date.now()-30*60000),
    outcomes:db.prepare(`SELECT count(*) orders,sum(CASE WHEN m.payment_state='paid' OR o.state='shipped' THEN 1 ELSE 0 END) paid,sum(CASE WHEN o.result IS NOT NULL THEN 1 ELSE 0 END) issued,sum(CASE WHEN d.sent_at IS NOT NULL THEN 1 ELSE 0 END) sent FROM telegram_delivery d JOIN customer_orders o ON o.id=d.order_id LEFT JOIN checkout_meta m ON m.order_id=o.id WHERE d.updated_at>=?`).get(since),
    counts:db.prepare('SELECT status,count(*) count FROM telegram_delivery GROUP BY status').all(),
    timing:db.prepare('SELECT avg(ready_at-paid_at)/1000 issueSeconds,avg(sent_at-ready_at)/1000 sendSeconds FROM telegram_delivery WHERE paid_at IS NOT NULL AND ready_at>=paid_at AND sent_at>=ready_at').get(),
    attention:db.prepare(`SELECT d.*,coalesce(json_extract(o.details,'$.orderNumber'),o.id) orderNumber,o.state,m.payment_state FROM telegram_delivery d JOIN customer_orders o ON o.id=d.order_id LEFT JOIN checkout_meta m ON m.order_id=o.id WHERE d.status IN ('retrying','blocked') OR (d.sent_at IS NULL AND (m.payment_state='paid' OR o.result IS NOT NULL)) ORDER BY d.updated_at ASC LIMIT 100`).all()};
}
function adminRoutes(app){
  app.get('/api/admin/telegram-overview',(req,res)=>res.json({ok:true,...overview()}));
  app.post('/api/admin/telegram-delivery/:id/retry',(req,res)=>{const changed=db.prepare('UPDATE telegram_delivery SET retry_requested=?,status=\'watching\' WHERE order_id=?').run(Date.now(),req.params.id);if(!changed.changes)fail('طلب المتابعة غير موجود.',404);res.json({ok:true});});
}
module.exports={publicRoutes,adminRoutes,overview};
