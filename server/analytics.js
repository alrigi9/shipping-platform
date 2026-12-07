'use strict';
const crypto=require('node:crypto'),{db,getSetting,setSetting}=require('./db'),limit=require('./limits'),schema=require('../public/analytics-schema');
const DAY=86400000,hash=v=>crypto.createHash('sha256').update(v).digest('hex');
const fail=(message='حدث تحليلات غير صالح.',status=400)=>{throw Object.assign(new Error(message),{status});};
const keys=(obj,allowed)=>obj&&typeof obj==='object'&&!Array.isArray(obj)&&Object.keys(obj).every(k=>allowed.includes(k));
const integer=(n,min,max)=>Number.isInteger(n)&&n>=min&&n<=max;
const id=v=>typeof v==='string'&&/^[a-f0-9]{32}$/.test(v);
db.exec(`CREATE TABLE IF NOT EXISTS visitor_sessions(
 id TEXT PRIMARY KEY,token_hash TEXT NOT NULL,visitor_hash TEXT NOT NULL,consent TEXT NOT NULL,recording INTEGER NOT NULL,
 created_at INTEGER NOT NULL,last_seen INTEGER NOT NULL,page TEXT NOT NULL DEFAULT 'form',stage INTEGER NOT NULL DEFAULT 0,
 device TEXT NOT NULL,browser TEXT NOT NULL,source TEXT NOT NULL,event_count INTEGER NOT NULL DEFAULT 0,errors INTEGER NOT NULL DEFAULT 0,
 requests INTEGER NOT NULL DEFAULT 0,duration_total INTEGER NOT NULL DEFAULT 0,slow_requests INTEGER NOT NULL DEFAULT 0);
 CREATE INDEX IF NOT EXISTS visitor_sessions_created ON visitor_sessions(created_at);
 CREATE INDEX IF NOT EXISTS visitor_sessions_seen ON visitor_sessions(last_seen);
 CREATE INDEX IF NOT EXISTS visitor_sessions_visitor ON visitor_sessions(visitor_hash);
 CREATE TABLE IF NOT EXISTS visitor_events(id INTEGER PRIMARY KEY AUTOINCREMENT,session_id TEXT NOT NULL REFERENCES visitor_sessions(id) ON DELETE CASCADE,event_id TEXT NOT NULL,at INTEGER NOT NULL,payload TEXT NOT NULL,UNIQUE(session_id,event_id));
 CREATE INDEX IF NOT EXISTS visitor_events_session ON visitor_events(session_id,id);
 CREATE INDEX IF NOT EXISTS visitor_events_at ON visitor_events(at);
 CREATE TABLE IF NOT EXISTS visitor_orders(session_id TEXT NOT NULL REFERENCES visitor_sessions(id) ON DELETE CASCADE,order_id TEXT NOT NULL,PRIMARY KEY(session_id,order_id));`);
function config(){let saved={};try{saved=JSON.parse(getSetting('visitor_analytics')||'{}');}catch{}return {enabled:saved.enabled!==false,replay:saved.replay!==false,sample:[10,25,50,100].includes(saved.sample)?saved.sample:25,historyDays:30,replayDays:7,maxEvents:300};}
let lastCleanup=0;
function cleanup(force=false){if(!force&&Date.now()-lastCleanup<3600000)return;lastCleanup=Date.now();db.transaction(()=>{
 db.prepare('DELETE FROM visitor_events WHERE at<?').run(Date.now()-7*DAY);
 db.prepare('DELETE FROM visitor_sessions WHERE created_at<?').run(Date.now()-30*DAY);
 const cutoff=db.prepare('SELECT id FROM visitor_events ORDER BY id DESC LIMIT 1 OFFSET 99999').get();if(cutoff)db.prepare('DELETE FROM visitor_events WHERE id<?').run(cutoff.id);
}) ();}
function authenticate(req){const token=String(req.get('Authorization')||'').replace(/^Bearer /,'');if(!/^[a-f0-9]{64}$/.test(token)||!id(req.params.id))fail('الجلسة غير موجودة.',404);const row=db.prepare('SELECT * FROM visitor_sessions WHERE id=? AND token_hash=?').get(req.params.id,hash(token));if(!row)fail('الجلسة غير موجودة.',404);return row;}
function validateEvent(e,recording,created){
 if(!keys(e,['id','type','page','stage','target','scroll','x','y','layout','category','status','duration','offset'])||!id(e.id)||!schema.events.includes(e.type)||!Object.hasOwn(schema.pages,e.page)||!integer(e.offset,0,12*3600000))fail();
 if(e.stage!==undefined&&!integer(e.stage,0,4))fail();
 if(e.target!==undefined&&!Object.hasOwn(schema.targets,e.target))fail();
 for(const k of ['x','y','scroll'])if(e[k]!==undefined&&!integer(e[k],0,1000))fail();
 if(e.category!==undefined&&!Object.hasOwn(schema.categories,e.category))fail();
 if(e.status!==undefined&&!integer(e.status,0,599))fail();if(e.duration!==undefined&&!integer(e.duration,0,120000))fail();
 if(e.type==='request'&&(e.category===undefined||e.status===undefined||e.duration===undefined))fail();
 if(['click','focus'].includes(e.type)&&!e.target)fail();if(e.type==='stage'&&e.stage===undefined)fail();if(e.type==='scroll'&&e.scroll===undefined)fail();
 if(e.layout!==undefined){if(!Array.isArray(e.layout)||e.layout.length>8)fail();for(const b of e.layout){if(!keys(b,['zone','x','y','w','h'])||!Object.hasOwn(schema.zones,b.zone)||!['x','y','w','h'].every(k=>integer(b[k],0,1000)))fail();}}
 if(!recording&&(['click','focus','scroll'].includes(e.type)||e.layout||e.x!==undefined||e.y!==undefined))fail();
 // Never persist a caller-provided timestamp or any arbitrary string.
 return {...e,offset:Math.min(e.offset,Math.max(0,Date.now()-created))};
}
function publicRoutes(app){
 app.get('/api/analytics/config',(req,res)=>res.json({ok:true,...config()}));
 app.post('/api/analytics/sessions',limit(30,60000,1000),(req,res)=>{
  cleanup();const c=config(),b=req.body||{};if(!c.enabled)return res.status(503).json({ok:false,error:'التحليلات متوقفة.'});
  if(!keys(b,['visitor','consent','device','browser','source'])||!id(b.visitor)||!['basic','replay'].includes(b.consent)||!Object.hasOwn(schema.devices,b.device)||!Object.hasOwn(schema.browsers,b.browser)||!Object.hasOwn(schema.sources,b.source))fail();
  if(db.prepare('SELECT count(*) n FROM visitor_sessions WHERE created_at>?').get(Date.now()-DAY).n>=1000)return res.status(429).json({ok:false,error:'اكتملت عينة اليوم.'});
  const session=crypto.randomBytes(16).toString('hex'),token=crypto.randomBytes(32).toString('hex'),now=Date.now();
  const recording=c.replay&&b.consent==='replay'&&parseInt(session.slice(0,8),16)%100<c.sample;
  db.prepare('INSERT INTO visitor_sessions(id,token_hash,visitor_hash,consent,recording,created_at,last_seen,device,browser,source) VALUES(?,?,?,?,?,?,?,?,?,?)').run(session,hash(token),hash(b.visitor),b.consent,recording?1:0,now,now,b.device,b.browser,b.source);
  res.json({ok:true,id:session,token,recording,createdAt:now,expiresAt:now+12*3600000,maxEvents:c.maxEvents});
 });
 app.post('/api/analytics/sessions/:id/events',limit(120,60000,3000),(req,res)=>{
  const row=authenticate(req),b=req.body||{},c=config();if(!c.enabled||Date.now()-row.created_at>12*3600000)return res.status(410).json({ok:false,error:'انتهت جلسة التحليلات.'});
  if(!keys(b,['events','page'])||!Array.isArray(b.events)||b.events.length>30||!Object.hasOwn(schema.pages,b.page))fail();
  const recording=!!row.recording&&c.replay;
  const events=b.events.map(e=>validateEvent(e,!!row.recording,row.created_at)).filter(e=>recording||!['click','focus','scroll'].includes(e.type)).map(e=>{if(recording)return e;const {layout,x,y,...basic}=e;return basic;});
  db.transaction(()=>{
   let used=row.event_count;for(const e of events){if(used>=c.maxEvents)break;const inserted=db.prepare('INSERT OR IGNORE INTO visitor_events(session_id,event_id,at,payload) VALUES(?,?,?,?)').run(row.id,e.id,row.created_at+e.offset,JSON.stringify(e));if(!inserted.changes)continue;used++;
    const error=e.type==='validation'||e.type==='request'&&(e.status===0||e.status>=400);
    db.prepare('UPDATE visitor_sessions SET stage=MAX(stage,?),errors=errors+?,requests=requests+?,duration_total=duration_total+?,slow_requests=slow_requests+? WHERE id=?').run(e.stage||0,error?1:0,e.type==='request'?1:0,e.type==='request'?e.duration:0,e.type==='request'&&e.duration>=3000?1:0,row.id);
   }
   db.prepare('UPDATE visitor_sessions SET event_count=?,last_seen=?,page=? WHERE id=?').run(used,Date.now(),b.page,row.id);
  })();cleanup();res.json({ok:true,remaining:Math.max(0,c.maxEvents-db.prepare('SELECT event_count FROM visitor_sessions WHERE id=?').get(row.id).event_count),recording});
 });
 app.post('/api/analytics/sessions/:id/order',limit(30,60000,300),(req,res)=>{
  const row=authenticate(req);if(!config().enabled||Date.now()-row.created_at>12*3600000)fail('انتهت الجلسة.',410);
  if(!keys(req.body,['orderId'])||typeof req.body.orderId!=='string'||req.body.orderId.length>80)fail();
  const hashes=require('./checkout').ownerHashes(req,res);
  if(!db.prepare('SELECT id FROM customer_orders WHERE id=? AND owner_hash IN (?,?)').get(req.body.orderId,...hashes))fail('الطلب غير موجود.',404);
  if(db.prepare('SELECT count(*) n FROM visitor_orders WHERE session_id=?').get(row.id).n<10)db.prepare('INSERT OR IGNORE INTO visitor_orders VALUES(?,?)').run(row.id,req.body.orderId);
  res.json({ok:true});
 });
 app.post('/api/analytics/erase',limit(30,60000,300),(req,res)=>{if(!keys(req.body,['visitor'])||!id(req.body.visitor))fail();db.prepare('DELETE FROM visitor_sessions WHERE visitor_hash=?').run(hash(req.body.visitor));res.json({ok:true});});
 app.delete('/api/analytics/sessions/:id',limit(30,60000,300),(req,res)=>{const row=authenticate(req);db.prepare('DELETE FROM visitor_sessions WHERE visitor_hash=?').run(row.visitor_hash);res.json({ok:true});});
}
const stageSql=`MAX(s.stage,CASE WHEN EXISTS(SELECT 1 FROM visitor_orders v JOIN customer_orders o ON o.id=v.order_id WHERE v.session_id=s.id AND o.result IS NOT NULL) THEN 6 WHEN EXISTS(SELECT 1 FROM visitor_orders v JOIN checkout_meta m ON m.order_id=v.order_id WHERE v.session_id=s.id AND m.payment_state IN ('paid','partially_refunded','refunded','duplicate_paid')) THEN 5 ELSE 0 END)`;
function windowStart(req){const days=Number(req.query.days||7);if(![1,7,30].includes(days))fail('اختر فترة صحيحة.');return {days,since:Date.now()-days*DAY};}
function segment(req){let sql='';for(const key of ['device','source']){const value=String(req.query[key]||'');if(value&&!Object.hasOwn(key==='device'?schema.devices:schema.sources,value))fail('اختر تصفية صحيحة.');if(value)sql+=` AND s.${key}='${value}'`;}const stage=req.query.stage;if(stage!==undefined&&stage!==''){const n=Number(stage);if(!integer(n,0,6))fail('اختر مرحلة صحيحة.');sql+=` AND ${stageSql}=${n}`;}return sql;}
function adminRoutes(app){
 app.get('/api/admin/analytics',(req,res)=>{
  cleanup();const {days,since}=windowStart(req),filter=segment(req),base=`FROM visitor_sessions s WHERE s.created_at>=?${filter}`;
  const totals=db.prepare(`SELECT count(*) sessions,count(DISTINCT visitor_hash) visitors,COALESCE(sum(errors),0) errors,COALESCE(sum(requests),0) requests,COALESCE(sum(duration_total),0) duration,COALESCE(sum(slow_requests),0) slow,COALESCE(sum(last_seen>?),0) live,COALESCE(sum(recording),0) recordings ${base}`).get(Date.now()-90000,since);
  const funnel=Array.from({length:7},(_,i)=>db.prepare(`SELECT count(*) n ${base} AND ${stageSql}>=?`).get(since,i).n);
  const stopped=db.prepare(`SELECT ${stageSql} stage,count(*) count ${base} AND s.last_seen<? AND ${stageSql}<5 GROUP BY 1`).all(since,Date.now()-300000);
  const daily=db.prepare(`SELECT date(created_at/1000,'unixepoch','+3 hours') day,count(*) sessions,count(DISTINCT visitor_hash) visitors FROM visitor_sessions s WHERE created_at>=?${filter} GROUP BY 1 ORDER BY 1`).all(since);
  const groups={};for(const field of ['device','browser','source'])groups[field]=db.prepare(`SELECT ${field} key,count(*) count FROM visitor_sessions s WHERE created_at>=?${filter} GROUP BY 1 ORDER BY count DESC`).all(since);
  const returning=db.prepare(`SELECT count(DISTINCT s.visitor_hash) n ${base} AND EXISTS(SELECT 1 FROM visitor_sessions p WHERE p.visitor_hash=s.visitor_hash AND p.created_at<s.created_at)`).get(since).n;
  const performance=db.prepare(`SELECT json_extract(payload,'$.category') category,count(*) requests,round(avg(json_extract(payload,'$.duration'))) averageMs,sum(CASE WHEN json_extract(payload,'$.status')=0 OR json_extract(payload,'$.status')>=400 THEN 1 ELSE 0 END) errors FROM visitor_events e JOIN visitor_sessions s ON s.id=e.session_id WHERE at>=?${filter} AND json_extract(payload,'$.type')='request' GROUP BY 1`).all(Math.max(since,Date.now()-7*DAY));
  const previous=days*2<=30?db.prepare(`SELECT count(*) sessions,COALESCE(sum(CASE WHEN ${stageSql}>=5 THEN 1 ELSE 0 END),0) paid FROM visitor_sessions s WHERE s.created_at>=? AND s.created_at<?${filter}`).get(since-days*DAY,since):null;
  res.json({ok:true,config:config(),days,previous,totals:{...totals,returning},funnel,stopped,daily,groups,performance,updatedAt:Date.now()});
 });
 app.get('/api/admin/analytics/sessions',(req,res)=>{
  const {since}=windowStart(req),page=Number(req.query.page||1),filter=req.query.filter||'all';if(!integer(page,1,10000)||!['all','live','stopped','errors','recordings'].includes(filter))fail();
  const condition={all:'1=1',live:'s.last_seen>'+Number(Date.now()-90000),stopped:'s.last_seen<'+Number(Date.now()-300000)+' AND '+stageSql+'<5',errors:'s.errors>0',recordings:'s.recording=1'}[filter];
  const where=`FROM visitor_sessions s WHERE s.created_at>=? AND ${condition}${segment(req)}`;
  const sessions=db.prepare(`SELECT s.id,s.created_at,s.last_seen,s.page,s.device,s.browser,s.source,s.recording,s.event_count,s.errors,${stageSql} stage ${where} ORDER BY s.last_seen DESC,s.id LIMIT 20 OFFSET ?`).all(since,(page-1)*20);
  res.json({ok:true,page,total:db.prepare(`SELECT count(*) n ${where}`).get(since).n,sessions});
 });
 app.get('/api/admin/analytics/sessions/:id',(req,res)=>{
  if(!id(req.params.id))fail('الجلسة غير موجودة.',404);cleanup();
  const session=db.prepare(`SELECT s.id,s.created_at,s.last_seen,s.page,s.device,s.browser,s.source,s.recording,s.event_count,s.errors,${stageSql} stage FROM visitor_sessions s WHERE s.id=?`).get(req.params.id);if(!session)fail('الجلسة غير موجودة.',404);
  const events=db.prepare('SELECT payload FROM visitor_events WHERE session_id=? ORDER BY at,id LIMIT 300').all(session.id).map(r=>JSON.parse(r.payload));
  const orders=db.prepare('SELECT order_id FROM visitor_orders WHERE session_id=?').all(session.id).map(o=>o.order_id);
  res.json({ok:true,session,events,orders,limited:events.length<session.event_count});
 });
 app.post('/api/admin/analytics/settings',(req,res)=>{const b=req.body||{};if(!keys(b,['enabled','replay','sample'])||typeof b.enabled!=='boolean'||typeof b.replay!=='boolean'||![10,25,50,100].includes(b.sample))fail();setSetting('visitor_analytics',JSON.stringify(b));res.json({ok:true,config:config()});});
 app.delete('/api/admin/analytics/sessions/:id',(req,res)=>{if(!id(req.params.id))fail();db.prepare('DELETE FROM visitor_sessions WHERE id=?').run(req.params.id);res.json({ok:true});});
}
module.exports={publicRoutes,adminRoutes,cleanup,validateEvent,config};
