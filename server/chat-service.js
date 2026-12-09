'use strict';
const crypto=require('node:crypto');
const {db}=require('./db');
const checkout=require('./checkout'),limit=require('./limits'),language=require('../public/chat-language');
const stages=['addresses','details','review','checkout','done'];
const events=['started','stage','validation_error','location_miss','catalog_error','reviewed','submitted','completed','abandoned','restored'];
const categories=['address','payment','shipment','other'];
const fail=(message,status=400)=>{const e=new Error(message);e.status=status;throw e;};
db.exec(`CREATE TABLE IF NOT EXISTS chat_daily_metrics(day TEXT NOT NULL,event TEXT NOT NULL,stage TEXT NOT NULL,count INTEGER NOT NULL DEFAULT 0,duration_total INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(day,event,stage));
CREATE TABLE IF NOT EXISTS chat_support_requests(id TEXT PRIMARY KEY,owner_hash TEXT NOT NULL,request_key TEXT NOT NULL,order_id TEXT,category TEXT NOT NULL,stage TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'open',response TEXT NOT NULL DEFAULT '',created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL,UNIQUE(owner_hash,request_key));
CREATE INDEX IF NOT EXISTS chat_support_owner ON chat_support_requests(owner_hash,created_at);`);
function publicRoutes(app){
 app.get('/api/chat/config',(req,res)=>{const owner=checkout.owner(req,res,true);res.json({ok:true,draftOwner:crypto.createHash('sha256').update('chat-draft:'+owner).digest('hex').slice(0,32),draftTtlMs:7200000,languageMode:'local'});});
 app.post('/api/chat/events',limit(60,60000,1000),(req,res)=>{
  const b=req.body||{};if(Object.keys(b).some(k=>!['event','stage','durationSeconds'].includes(k))||!events.includes(b.event)||!stages.includes(b.stage))fail('حدث غير صالح.');
  const duration=b.durationSeconds??0;if(!Number.isInteger(duration)||duration<0||duration>7200)fail('مدة غير صالحة.');
  const day=new Date().toISOString().slice(0,10);
  db.prepare('INSERT INTO chat_daily_metrics(day,event,stage,count,duration_total) VALUES(?,?,?,1,?) ON CONFLICT(day,event,stage) DO UPDATE SET count=count+1,duration_total=duration_total+excluded.duration_total').run(day,b.event,b.stage,b.event==='completed'?duration:0);
  res.json({ok:true});
 });
 app.post('/api/chat/support',limit(5,3600000,100),(req,res)=>{
  const owner=checkout.owner(req,res,true),b=req.body||{};
  if(Object.keys(b).some(k=>!['requestId','category','stage','orderId'].includes(k))||!categories.includes(b.category)||!stages.includes(b.stage)||!/^[-a-zA-Z0-9]{16,80}$/.test(b.requestId||''))fail('طلب مساعدة غير صالح.');
  const old=db.prepare('SELECT id,status FROM chat_support_requests WHERE owner_hash=? AND request_key=?').get(owner,b.requestId);if(old)return res.json({ok:true,...old});
  if(b.orderId){const hashes=checkout.ownerHashes(req,res);if(typeof b.orderId!=='string'||!db.prepare('SELECT id FROM customer_orders WHERE id=? AND (owner_hash IN (?,?) OR id IN (SELECT order_id FROM order_recipients WHERE owner_hash IN (?,?)))').get(b.orderId,...hashes,...hashes))fail('الطلب غير موجود أو لا يخص جلستك.',404);}
  const id='SC-'+crypto.randomBytes(5).toString('hex').toUpperCase(),now=Date.now();
  db.prepare('INSERT INTO chat_support_requests(id,owner_hash,request_key,order_id,category,stage,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)').run(id,owner,b.requestId,b.orderId||null,b.category,b.stage,now,now);
  res.json({ok:true,id,status:'open'});
 });
 app.get('/api/chat/support/:id',(req,res)=>{const row=db.prepare('SELECT id,order_id,status,response,updated_at FROM chat_support_requests WHERE id=? AND owner_hash IN (?,?)').get(req.params.id,...checkout.ownerHashes(req,res));if(!row)fail('طلب المساعدة غير موجود.',404);res.json({ok:true,request:row});});
 app.get('/api/chat/support',(req,res)=>res.json({ok:true,requests:db.prepare('SELECT id,order_id,category,status,response,created_at,updated_at FROM chat_support_requests WHERE owner_hash IN (?,?) ORDER BY created_at DESC LIMIT 10').all(...checkout.ownerHashes(req,res))}));
}
function adminRoutes(app){
 app.get('/api/admin/chat-overview',(req,res)=>res.json({ok:true,metrics:db.prepare("SELECT event,stage,sum(count) count,sum(duration_total) duration_total FROM chat_daily_metrics WHERE day>=date('now','-6 days') GROUP BY event,stage").all(),requests:db.prepare('SELECT s.id,s.order_id,s.category,s.stage,s.status,s.response,s.created_at,s.updated_at,a.phone FROM chat_support_requests s LEFT JOIN customer_accounts a ON a.owner_hash=s.owner_hash ORDER BY s.created_at DESC LIMIT 100').all()}));
 app.post('/api/admin/chat-support/:id',(req,res)=>{
  const status=req.body?.status,response=String(req.body?.response||'').trim();if(!['open','resolved'].includes(status)||response.length>500||language.sensitive(response))fail('اختر حالة صحيحة وردًا دون بيانات دفع، بحد أقصى 500 حرف.');
  const changed=db.prepare('UPDATE chat_support_requests SET status=?,response=?,updated_at=? WHERE id=?').run(status,response,Date.now(),req.params.id);if(!changed.changes)fail('طلب المساعدة غير موجود.',404);res.json({ok:true});
 });
}
module.exports={publicRoutes,adminRoutes};
