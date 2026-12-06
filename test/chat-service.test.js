'use strict';
const {test,after}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),crypto=require('node:crypto');
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'chat-service-test-'));
process.env.DB_PATH=path.join(dir,'app.db');process.env.SECRETS_KEY_FILE=path.join(dir,'key');fs.writeFileSync(process.env.SECRETS_KEY_FILE,crypto.randomBytes(32));process.env.APP_MODE='test';process.env.SECRETS_ENCRYPTION='enabled';process.env.ADMIN_SETUP_TOKEN='chat-fixture-setup';
const app=require('../server/app'),{db}=require('../server/db'),server=app.listen(0,'127.0.0.1'),ready=new Promise(r=>server.once('listening',r));
async function req(route,body,cookie='',extra={}){await ready;return fetch('http://127.0.0.1:'+server.address().port+route,{...(body===undefined?{}:{method:'POST',body:JSON.stringify(body)}),headers:{'Content-Type':'application/json',Cookie:cookie,...extra}});}
after(async()=>{await new Promise(r=>server.close(r));db.close();fs.rmSync(dir,{recursive:true,force:true});});
test('chat config binds draft identity to the current session without exposing credentials',async()=>{const a=await req('/api/chat/config'),cookie=a.headers.get('set-cookie').split(';')[0],config=await a.json();assert.match(config.draftOwner,/^[a-f0-9]{32}$/);assert.equal(config.languageMode,'local');assert.equal((await (await req('/api/chat/config',undefined,cookie)).json()).draftOwner,config.draftOwner);assert.notEqual((await (await req('/api/chat/config')).json()).draftOwner,config.draftOwner);});
test('analytics accepts only aggregate event fields, rejecting customer text and arbitrary payloads',async()=>{assert.equal((await req('/api/chat/events',{event:'started',stage:'addresses'})).status,200);assert.equal((await req('/api/chat/events',{event:'completed',stage:'done',durationSeconds:45})).status,200);assert.equal((await req('/api/chat/events',{event:'stage',stage:'addresses',message:'customer-private-text'})).status,400);assert.equal((await req('/api/chat/events',{event:'completed',stage:'done',durationSeconds:-1})).status,400);const rows=db.prepare('SELECT * FROM chat_daily_metrics').all();assert.equal(rows.length,2);assert.ok(!JSON.stringify(rows).includes('customer-private-text'));assert.equal(rows.find(r=>r.event==='completed').duration_total,45);assert.equal((await req('/api/admin/chat-overview')).status,401);});
test('support ownership, idempotency, minimal payloads and admin-only replies',async()=>{
 const a=await req('/api/chat/config'),aCookie=a.headers.get('set-cookie').split(';')[0],b=await req('/api/chat/config'),bCookie=b.headers.get('set-cookie').split(';')[0];
 const body={requestId:crypto.randomUUID(),category:'address',stage:'addresses'};
 const first=await (await req('/api/chat/support',body,aCookie)).json();assert.match(first.id,/^SC-/);
 assert.equal((await (await req('/api/chat/support',body,aCookie)).json()).id,first.id);
 assert.equal((await (await req('/api/chat/support',undefined,bCookie)).json()).requests.length,0);
 assert.equal((await req('/api/chat/support',{...body,requestId:crypto.randomUUID(),orderId:'foreign-order'},bCookie)).status,404);
 assert.equal((await req('/api/chat/support',{...body,requestId:crypto.randomUUID(),message:'do-not-store'},aCookie)).status,400);
 assert.equal((await req('/api/admin/chat-support/'+first.id,{status:'resolved',response:'done'},aCookie)).status,401);
 const setup=await req('/api/admin/setup',{password:'chat-tests-long-password-fixture',setupToken:process.env.ADMIN_SETUP_TOKEN});assert.equal(setup.status,200);const adminCookie=setup.headers.get('set-cookie').split(';')[0];
 assert.equal((await req('/api/admin/chat-support/'+first.id,{status:'resolved',response:'يمكنك اختيار الحي من القائمة ثم المتابعة.'},adminCookie)).status,200);
 const saved=(await (await req('/api/chat/support',undefined,aCookie)).json()).requests[0];assert.equal(saved.status,'resolved');assert.match(saved.response,/القائمة/);
 assert.equal((await req('/api/admin/chat-support/'+first.id,{status:'resolved',response:'4111111111111111'},adminCookie)).status,400);
 assert.equal((await (await req('/api/admin/chat-overview',undefined,adminCookie)).json()).requests.length,1);
 assert.equal(db.prepare('SELECT count(*) n FROM chat_support_requests').get().n,1);
});
