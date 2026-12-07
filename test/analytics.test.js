'use strict';
const {test,after}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),crypto=require('node:crypto');
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'visitor-analytics-'));process.env.DB_PATH=path.join(dir,'app.db');process.env.APP_MODE='test';process.env.ADMIN_SETUP_TOKEN='analytics-fixture';process.env.SECRETS_KEY_FILE=path.join(dir,'key');fs.writeFileSync(process.env.SECRETS_KEY_FILE,crypto.randomBytes(32));process.env.SECRETS_ENCRYPTION='enabled';
const app=require('../server/app'),{db,setSetting}=require('../server/db'),analytics=require('../server/analytics'),server=app.listen(0,'127.0.0.1');const ready=new Promise(r=>server.once('listening',r));let cookie='';
const uid=()=>crypto.randomBytes(16).toString('hex');
async function req(route,body,method=body===undefined?'GET':'POST',headers={}){await ready;return fetch('http://127.0.0.1:'+server.address().port+route,{method,headers:{'Content-Type':'application/json',...headers},...(body===undefined?{}:{body:JSON.stringify(body)})});}
const admin=(route,body,method)=>req('/api/admin/analytics'+route,body,method,{Cookie:cookie});
async function session(consent='replay',visitor=uid()){const r=await req('/api/analytics/sessions',{visitor,consent,device:'mobile',browser:'safari',source:'direct'});assert.equal(r.status,200);return r.json();}
const send=(s,events,headers={})=>req('/api/analytics/sessions/'+s.id+'/events',{page:'form',events},'POST',{Authorization:'Bearer '+s.token,...headers});
const event=(type='stage',extra={stage:1})=>({id:uid(),type,page:'form',offset:0,...extra});
after(async()=>{await new Promise(r=>server.close(r));db.close();fs.rmSync(dir,{recursive:true,force:true});});
test('analytics is admin-only and consent/session inputs reject arbitrary metadata',async()=>{
 assert.equal((await admin('')).status,401);assert.equal((await admin('/sessions')).status,401);
 const setup=await req('/api/admin/setup',{password:'analytics-fixture-long-password',setupToken:process.env.ADMIN_SETUP_TOKEN});assert.equal(setup.status,200);cookie=setup.headers.get('set-cookie').split(';')[0];
 assert.equal((await admin('/settings',{enabled:true,replay:true,sample:100})).status,200);
 for(const extra of [{consent:'none'},{url:'https://site.invalid?phone=0500000000'},{name:'Customer'}]){const r=await req('/api/analytics/sessions',{visitor:uid(),consent:'basic',device:'mobile',browser:'safari',source:'direct',...extra});assert.equal(r.status,400);}
 const s=await session();assert.equal(s.recording,true);assert.equal((await send({...s,token:'0'.repeat(64)},[event()])).status,404);
 const serialized=JSON.stringify(db.prepare('SELECT * FROM visitor_sessions').all());assert.ok(!serialized.includes(s.token));assert.ok(!serialized.includes('0500000000'));
});
test('strict events omit personal content, raw URLs, DOM and payment fields; basic mode cannot record clicks',async()=>{
 const s=await session(),base=event();
 for(const extra of [{text:'customer name'},{value:'4111111111111111'},{html:'<input>'},{url:'/account?token=private'},{stage:6},{target:'card_number'},{page:'admin'},{layout:[{zone:'sender',x:0,y:0,w:100,h:100,text:'customer'}]}])assert.equal((await send(s,[{...base,...extra}])).status,400);
 assert.equal(db.prepare('SELECT count(*) n FROM visitor_events WHERE session_id=?').get(s.id).n,0);
 const click=event('click',{target:'short_sender',x:100,y:200,layout:[{zone:'sender',x:0,y:0,w:900,h:500}]});assert.equal((await send(s,[click])).status,200);
 const basic=await session('basic');assert.equal(basic.recording,false);assert.equal((await send(basic,[click])).status,400);assert.equal((await send(basic,[event('focus',{target:'sender_phone'})])).status,400);assert.equal((await send(basic,[event()])).status,200);
 assert.equal((await req('/api/analytics/sessions/'+s.id+'/events',{events:[],page:'form',text:'private'},'POST',{Authorization:'Bearer '+s.token})).status,400);
});
test('retried batches count once, stages are cumulative, errors/latency are bounded, and live/history filters work',async()=>{
 const s=await session(),events=[event('stage',{stage:4}),event('stage',{stage:1}),event('request',{category:'quotes',status:429,duration:3500})];
 assert.equal((await send(s,events)).status,200);await send(s,events);
 const row=db.prepare('SELECT * FROM visitor_sessions WHERE id=?').get(s.id);assert.equal(row.event_count,3);assert.equal(row.stage,4);assert.equal(row.errors,1);assert.equal(row.requests,1);assert.equal(row.slow_requests,1);
 const detail=await (await admin('/sessions/'+s.id)).json();assert.equal(detail.events.length,3);assert.equal(detail.session.token_hash,undefined);assert.equal(detail.session.visitor_hash,undefined);
 const dashboard=await (await admin('?days=7')).json();assert.ok(dashboard.totals.live>0);assert.ok(dashboard.funnel[4]>0);assert.equal(dashboard.funnel[5],0);assert.equal(dashboard.funnel[6],0);assert.ok(dashboard.performance.some(p=>p.category==='quotes'&&p.errors===1));
 db.prepare('UPDATE visitor_sessions SET last_seen=? WHERE id=?').run(Date.now()-600000,s.id);
 const stopped=await (await admin('/sessions?filter=stopped')).json();assert.ok(stopped.sessions.some(x=>x.id===s.id));
 assert.equal((await admin('?days=365')).status,400);assert.equal((await admin('/sessions?filter=bad')).status,400);
});
test('payment and shipment funnel stages come only from owned, verified server orders',async()=>{
 const config=await req('/api/chat/config');const ownerCookie=config.headers.get('set-cookie').split(';')[0];const owner=require('../server/checkout').owner({headers:{cookie:ownerCookie}},null,false);
 db.prepare("INSERT INTO customer_orders(id,owner_hash,details,state,warehouse) VALUES('analytics-order',?,'{}','created','fixture')").run(owner);
 const s=await session();let response=await req('/api/analytics/sessions/'+s.id+'/order',{orderId:'analytics-order'},'POST',{Authorization:'Bearer '+s.token});assert.equal(response.status,404);
 response=await req('/api/analytics/sessions/'+s.id+'/order',{orderId:'analytics-order'},'POST',{Authorization:'Bearer '+s.token,Cookie:ownerCookie});assert.equal(response.status,200);
 require('../server/lifecycle').meta(db.prepare('SELECT * FROM customer_orders WHERE id=?').get('analytics-order'));db.prepare("UPDATE checkout_meta SET payment_state='paid' WHERE order_id='analytics-order'").run();
 let detail=await (await admin('/sessions/'+s.id)).json();assert.equal(detail.session.stage,5);assert.deepEqual(detail.orders,['analytics-order']);
 db.prepare("UPDATE customer_orders SET result='{}' WHERE id='analytics-order'").run();detail=await (await admin('/sessions/'+s.id)).json();assert.equal(detail.session.stage,6);
});
test('visitor withdrawal cascades events and links, while other visitors and real orders remain',async()=>{
 const visitor=uid(),a=await session('replay',visitor),b=await session('basic',visitor),other=await session();await send(a,[event()]);await send(b,[event()]);
 const response=await req('/api/analytics/sessions/'+a.id,undefined,'DELETE',{Authorization:'Bearer '+a.token});assert.equal(response.status,200);
 assert.equal(db.prepare('SELECT count(*) n FROM visitor_sessions WHERE id IN (?,?)').get(a.id,b.id).n,0);assert.equal(db.prepare('SELECT count(*) n FROM visitor_events WHERE session_id IN (?,?)').get(a.id,b.id).n,0);assert.ok(db.prepare('SELECT id FROM visitor_sessions WHERE id=?').get(other.id));assert.ok(db.prepare("SELECT id FROM customer_orders WHERE id='analytics-order'").get());
});
test('privacy deletion works after the tab session has expired, using the private visitor secret',async()=>{const visitor=uid(),s=await session('basic',visitor);await send(s,[event()]);assert.equal((await req('/api/analytics/erase',{visitor:'invalid'})).status,400);assert.equal((await req('/api/analytics/erase',{visitor})).status,200);assert.equal(db.prepare('SELECT id FROM visitor_sessions WHERE id=?').get(s.id),undefined);assert.equal((await req('/api/analytics/erase',{visitor})).status,200);});
test('retention, capture limits, replay opt-out and collection switch are enforced server-side',async()=>{
 const s=await session();db.prepare('UPDATE visitor_sessions SET event_count=299 WHERE id=?').run(s.id);await send(s,[event(),event()]);assert.equal(db.prepare('SELECT event_count FROM visitor_sessions WHERE id=?').get(s.id).event_count,300);
 await admin('/settings',{enabled:true,replay:false,sample:100});assert.equal((await send(s,[event('click',{target:'courier',x:1,y:2})])).status,200);
 const old=await session('basic');await send(old,[event()]);db.prepare('UPDATE visitor_sessions SET created_at=? WHERE id=?').run(Date.now()-31*86400000,old.id);
 const expired=await session('basic');await send(expired,[event()]);db.prepare('UPDATE visitor_events SET at=? WHERE session_id=?').run(Date.now()-8*86400000,expired.id);analytics.cleanup(true);
 assert.equal(db.prepare('SELECT id FROM visitor_sessions WHERE id=?').get(old.id),undefined);assert.equal(db.prepare('SELECT count(*) n FROM visitor_events WHERE session_id=?').get(expired.id).n,0);assert.ok(db.prepare('SELECT id FROM visitor_sessions WHERE id=?').get(expired.id));
 await admin('/settings',{enabled:false,replay:false,sample:25});assert.equal((await send(expired,[event()])).status,410);
 assert.equal((await req('/api/analytics/sessions',{visitor:uid(),consent:'basic',device:'desktop',browser:'chrome',source:'direct'})).status,503);
});
test('analytics segments apply consistently to totals, sessions and the previous period',async()=>{
 await admin('/settings',{enabled:true,replay:false,sample:25});
 const one=await session('basic'),two=await session('basic');
 db.prepare("UPDATE visitor_sessions SET device='tablet',source='x',stage=3,created_at=? WHERE id=?").run(Date.now()-1000,one.id);
 db.prepare("UPDATE visitor_sessions SET device='tablet',source='x',stage=3,created_at=?,last_seen=? WHERE id=?").run(Date.now()-1.5*86400000,Date.now()-1.5*86400000,two.id);
 const r=await(await admin('?days=1&device=tablet&source=x&stage=3')).json();assert.equal(r.totals.sessions,1);assert.equal(r.previous.sessions,1);assert.equal(r.groups.device[0].key,'tablet');
 const list=await(await admin('/sessions?days=1&device=tablet&source=x&stage=3')).json();assert.equal(list.total,1);assert.equal(list.sessions[0].id,one.id);
 assert.equal((await admin('?device=invalid')).status,400);assert.equal((await admin('/sessions?stage=99')).status,400);
});
