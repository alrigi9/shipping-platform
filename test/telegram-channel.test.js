'use strict';
const {test,after}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),crypto=require('node:crypto');
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'telegram-channel-'));process.env.DB_PATH=path.join(dir,'db');process.env.SECRETS_KEY_FILE=path.join(dir,'key');process.env.SECRETS_ENCRYPTION='enabled';process.env.APP_MODE='test';process.env.PUBLIC_ORIGIN='https://shipchat.app';process.env.ADMIN_SETUP_TOKEN='fixture-only';fs.writeFileSync(process.env.SECRETS_KEY_FILE,crypto.randomBytes(32));
const app=require('../server/app'),{db}=require('../server/db'),server=app.listen(0,'127.0.0.1'),ready=new Promise(r=>server.once('listening',r));
async function req(route,body,headers={}){await ready;return fetch('http://127.0.0.1:'+server.address().port+route,{...(body===undefined?{}:{method:'POST',body:JSON.stringify(body)}),headers:{'Content-Type':'application/json',...headers}});}
let seq=0;function order(){const cookie=crypto.randomBytes(32).toString('hex'),owner=crypto.createHash('sha256').update(cookie).digest('hex'),id='channel-'+(++seq);db.prepare("INSERT INTO customer_orders(id,owner_hash,details,warehouse,quotes,state) VALUES(?,?,?,'fixture',?,'created')").run(id,owner,JSON.stringify({orderNumber:id,recipientPhone:'PRIVATE-PHONE'}),JSON.stringify([{partnerId:7,name:'Fixture',priceSar:20,basePriceSar:10,warning:'drop-off this parcel at SMSA retail outlet'}]));return {id,owner,headers:{Cookie:'shipping='+cookie}};}
after(async()=>{await new Promise(r=>server.close(r));db.close();fs.rmSync(dir,{recursive:true});});
test('workspace payload is encrypted, scoped, expiring and never grants an account session',async()=>{
 const f=order(),r=await req('/api/telegram/workspaces',{nonce:'a'.repeat(24),mode:'review',creatorRole:'sender',fields:{senderName:'PRIVATE-NAME',senderPhone:'PRIVATE-PHONE',unknown:'private-extra'}},f.headers);assert.equal(r.status,200);const u=new URL((await r.json()).url),id=u.pathname.split('/').pop(),token=new URLSearchParams(u.hash.slice(1)).get('access'),auth={Authorization:'Bearer '+token};
 const row=db.prepare('SELECT * FROM telegram_workspaces WHERE id=?').get(id);assert.match(row.payload,/^enc:v1:/);assert.doesNotMatch(row.payload,/PRIVATE/);assert.notEqual(row.token_hash,token);
 assert.equal((await req('/api/telegram/workspaces/'+id)).status,401);const response=await req('/api/telegram/workspaces/'+id,undefined,auth);assert.match(response.headers.get('cache-control'),/no-store/);const data=await response.json();assert.equal(data.fields.senderName,'PRIVATE-NAME');assert.equal(data.fields.unknown,undefined);
 assert.equal((await req('/api/orders/'+f.id,undefined,auth)).status,404);
 db.prepare('UPDATE telegram_workspaces SET expires_at=0 WHERE id=?').run(id);assert.equal((await req('/api/telegram/workspaces/'+id,undefined,auth)).status,410);
 const html=await req(u.pathname);assert.equal(html.status,200);assert.equal(html.headers.get('x-frame-options'),null);assert.match(html.headers.get('content-security-policy'),/frame-ancestors https:\/\/web.telegram.org/);assert.match(await html.text(),/telegram-workspace.js/);
});
test('company comparison reads stored owned quotes and refuses foreign or recipient-only orders',async()=>{
 const f=order(),other=order(),body={mode:'companies',nonce:'b'.repeat(24),orderId:f.id,couriers:[{priceSar:1}]};
 assert.equal((await req('/api/telegram/workspaces',body,other.headers)).status,404);db.prepare('INSERT INTO order_recipients(order_id,owner_hash) VALUES(?,?)').run(f.id,other.owner);assert.equal((await req('/api/telegram/workspaces',body,other.headers)).status,404);
 const r=await req('/api/telegram/workspaces',body,f.headers);assert.equal(r.status,200);const u=new URL((await r.json()).url),data=await(await req('/api/telegram/workspaces/'+u.pathname.split('/').pop(),undefined,{Authorization:'Bearer '+new URLSearchParams(u.hash.slice(1)).get('access')})).json();assert.equal(data.couriers[0].priceSar,20);assert.equal(data.couriers[0].basePriceSar,undefined);assert.doesNotMatch(JSON.stringify(data),/PRIVATE-PHONE|owner_hash/);
});
test('delivery reports cannot change payment or shipping and require actual label before receipt',async()=>{
 const f=order(),route='/api/orders/'+f.id+'/telegram-delivery',body={event:'sent',attempts:1,messageId:99};assert.equal((await req(route,body)).status,404);assert.equal((await req(route,body,f.headers)).status,409);assert.equal((await req(route,{event:'paid',attempts:0},f.headers)).status,409);assert.equal(db.prepare('SELECT state FROM customer_orders WHERE id=?').get(f.id).state,'created');
 db.prepare("UPDATE customer_orders SET state='shipped',result=? WHERE id=?").run(JSON.stringify({trackingId:'fixture'}),f.id);db.prepare("UPDATE checkout_meta SET payment_state='paid' WHERE order_id=?").run(f.id);
 assert.equal((await req(route,{...body,messageId:null},f.headers)).status,400);assert.equal((await req(route,body,f.headers)).status,200);await req(route,body,f.headers);const row=db.prepare('SELECT * FROM telegram_delivery WHERE order_id=?').get(f.id);assert.equal(row.attempts,1);assert.ok(row.sent_at);assert.equal(row.message_id,99);
 assert.equal((await req(route,{...body,message:'DO-NOT-STORE'},f.headers)).status,400);
});
test('journey events accept no personal fields, keep milestone counts unique and bind owner',async()=>{
 const f=order(),other=order(),id=crypto.randomUUID(),body={id,stage:'review'};
 assert.equal((await req('/api/telegram/journey',{...body,text:'DO-NOT-STORE'},f.headers)).status,400);assert.equal((await req('/api/telegram/journey',body,f.headers)).status,200);assert.equal((await req('/api/telegram/journey',body,f.headers)).status,200);assert.equal((await req('/api/telegram/journey',body,other.headers)).status,404);assert.equal(db.prepare('SELECT count(*) n FROM telegram_milestones WHERE journey_id=?').get(id).n,1);
});
test('admin priority queue and retry controls require admin and preserve financial state',async()=>{
 const f=order(),route='/api/orders/'+f.id+'/telegram-delivery';db.prepare("UPDATE customer_orders SET state='paid' WHERE id=?").run(f.id);require('../server/lifecycle').meta(db.prepare('SELECT * FROM customer_orders WHERE id=?').get(f.id));db.prepare("UPDATE checkout_meta SET payment_state='paid' WHERE order_id=?").run(f.id);await req(route,{event:'paid',attempts:0},f.headers);
 assert.equal((await req('/api/admin/telegram-overview')).status,401);assert.equal((await req('/api/admin/telegram-delivery/'+f.id+'/retry',{},f.headers)).status,401);
 const setup=await req('/api/admin/setup',{password:'fixture-password-long-enough',setupToken:'fixture-only'});assert.equal(setup.status,200);const headers={Cookie:setup.headers.get('set-cookie').split(';')[0]};const stats=await(await req('/api/admin/telegram-overview',undefined,headers)).json();assert.ok(stats.attention.some(x=>x.order_id===f.id));assert.ok(stats.outcomes.paid>=1);
 assert.equal((await req('/api/admin/telegram-delivery/'+f.id+'/retry',{},headers)).status,200);assert.ok((await(await req(route,undefined,f.headers)).json()).delivery.retry_requested);assert.equal(db.prepare('SELECT state FROM customer_orders WHERE id=?').get(f.id).state,'paid');
});
test('individual support lookup is owner scoped even outside the recent ticket list',async()=>{
 const f=order(),other=order(),id='SC-private-fixture',now=Date.now();db.prepare("INSERT INTO chat_support_requests(id,owner_hash,request_key,category,stage,response,created_at,updated_at) VALUES(?,?,?,'other','addresses','fixture response',?,?)").run(id,f.owner,crypto.randomUUID(),now,now);
 assert.equal((await req('/api/chat/support/'+id,undefined,other.headers)).status,404);const r=await req('/api/chat/support/'+id,undefined,f.headers);assert.equal(r.status,200);assert.equal((await r.json()).request.response,'fixture response');
});
