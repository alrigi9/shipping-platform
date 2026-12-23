'use strict';
const {test,after}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),crypto=require('node:crypto');
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'instagram-journeys-'));process.env.DB_PATH=path.join(dir,'db');process.env.SECRETS_KEY_FILE=path.join(dir,'key');process.env.APP_MODE='test';process.env.ADMIN_SETUP_TOKEN='fixture-only';fs.writeFileSync(process.env.SECRETS_KEY_FILE,crypto.randomBytes(32));
const app=require('../server/app'),{db}=require('../server/db'),{overview}=require('../server/instagram-journeys'),server=app.listen(0,'127.0.0.1'),ready=new Promise(r=>server.once('listening',r));
async function req(route,body,headers={}){await ready;return fetch('http://127.0.0.1:'+server.address().port+route,{...(body===undefined?{}:{method:'POST',body:JSON.stringify(body)}),headers:{'Content-Type':'application/json',...headers}});}
function fixture(ref=crypto.randomBytes(32).toString('hex')){const cookie=crypto.randomBytes(32).toString('hex');return {headers:{Cookie:'shipping='+cookie},owner:crypto.createHash('sha256').update(cookie).digest('hex'),body:{id:crypto.randomUUID(),conversationRef:ref,stage:'verifying',step:'otp',role:'sender',reason:'',otpSends:1,otpAttempts:0,responseMs:20}};}
const send=(f,extra={})=>req('/api/instagram/journey',{...f.body,...extra},f.headers);
after(async()=>{await new Promise(r=>server.close(r));db.close();fs.rmSync(dir,{recursive:true});});
test('journey snapshots are owned, validate fields and deduplicate counters',async()=>{
 const a=fixture(),b=fixture();
 for(const extra of [{text:'PRIVATE'},{phone:'PRIVATE'},{otp:'1234'},{isTest:true},{reason:'raw-provider-response'},{otpAttempts:-1},{responseMs:Infinity}])assert.equal((await send(a,extra)).status,400);
 assert.equal((await send(a)).status,200);await send(a);await send(a,{otpSends:2,otpAttempts:3,reason:'otp_invalid'});await send(a,{otpSends:1,otpAttempts:0,reason:''});
 const row=db.prepare('SELECT * FROM instagram_journeys WHERE id=?').get(a.body.id);assert.equal(row.otp_sends,2);assert.equal(row.otp_attempts,3);assert.equal(row.reason,'');
 assert.equal((await req('/api/instagram/journey',a.body,b.headers)).status,404);assert.equal((await send(a,{conversationRef:b.body.conversationRef})).status,404);
 assert.equal((await send(a,{orderId:'missing'})).status,404);
});
test('admin-only test classification applies across journeys and is excluded from default totals',async()=>{
 const a=fixture(),b=fixture(a.body.conversationRef);await send(a);await send(b);
 const url='/api/admin/instagram-journeys/'+a.body.id+'/test';
 assert.equal((await req('/api/admin/instagram-overview')).status,401);assert.equal((await req(url,{isTest:true},a.headers)).status,401);
 const setup=await req('/api/admin/setup',{password:'fixture-password-long-enough',setupToken:'fixture-only'});assert.equal(setup.status,200);const headers={Cookie:setup.headers.get('set-cookie').split(';')[0]};
 assert.equal((await req(url,{isTest:'true'},headers)).status,400);assert.equal((await req(url,{isTest:true},headers)).status,200);
 const all=await(await req('/api/admin/instagram-overview?scope=all',undefined,headers)).json();assert.ok(all.rows.some(r=>r.id===a.body.id&&r.is_test===1));
 assert.equal(overview({scope:'tests'}).total,2);assert.ok(!overview().rows.some(r=>[a.body.id,b.body.id].includes(r.id)));
 assert.doesNotMatch(JSON.stringify(all),/owner_hash|conversation_ref/);
 await req(url,{isTest:false},headers);assert.equal(overview({scope:'tests'}).total,0);
});
test('inactivity is distinct from a known error and issued orders update the stage asynchronously',async()=>{
 const a=fixture(),b=fixture();await send(a);await send(b,{reason:'otp_send_failed'});
 db.prepare('UPDATE instagram_journeys SET updated_at=? WHERE id IN (?,?)').run(Date.now()-31*60000,a.body.id,b.body.id);
 let rows=overview().rows;assert.equal(rows.find(r=>r.id===a.body.id).inactive,1);assert.equal(rows.find(r=>r.id===a.body.id).reason,'');assert.equal(rows.find(r=>r.id===b.body.id).reason,'otp_send_failed');
 const orderId='instagram-fixture';db.prepare("INSERT INTO customer_orders(id,owner_hash,details,warehouse,state) VALUES(?,?,'{}','fixture','created')").run(orderId,a.owner);
 assert.equal((await send(b,{orderId})).status,404);assert.equal((await send(a,{orderId,stage:'awaiting_payment',step:'payment'})).status,200);
 assert.equal(db.prepare('SELECT state FROM customer_orders WHERE id=?').get(orderId).state,'created');
 db.prepare("UPDATE customer_orders SET state='shipped',result='{}' WHERE id=?").run(orderId);
 rows=overview().rows;assert.equal(rows.find(r=>r.id===a.body.id).step,'done');assert.equal(rows.find(r=>r.id===a.body.id).inactive,0);assert.ok(overview().summary.completed>=1);
});
test('pagination is bounded and retention removes old telemetry without changing orders',async()=>{
 const a=fixture();await send(a);const seed=db.prepare('SELECT * FROM instagram_journeys WHERE id=?').get(a.body.id);
 const insert=db.prepare('INSERT INTO instagram_journeys VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)');for(let i=0;i<52;i++)insert.run(crypto.randomUUID(),seed.owner_hash,seed.conversation_ref,seed.stage,seed.step,seed.role,'',0,0,1,Date.now(),Date.now(),null);
 assert.equal(overview().rows.length,50);assert.ok(overview({page:2}).rows.length>0);
 db.prepare('UPDATE instagram_journeys SET updated_at=? WHERE id=?').run(Date.now()-91*86400000,a.body.id);await send(fixture());assert.equal(db.prepare('SELECT id FROM instagram_journeys WHERE id=?').get(a.body.id),undefined);assert.ok(db.prepare("SELECT id FROM customer_orders WHERE id='instagram-fixture'").get());
});
