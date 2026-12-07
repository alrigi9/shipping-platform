'use strict';
const {test,after}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),crypto=require('node:crypto');
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'shipping-experience-'));process.env.DB_PATH=path.join(dir,'app.db');process.env.APP_MODE='test';process.env.ADMIN_SETUP_TOKEN='experience-test';process.env.SECRETS_KEY_FILE=path.join(dir,'key');fs.writeFileSync(process.env.SECRETS_KEY_FILE,crypto.randomBytes(32));process.env.SECRETS_ENCRYPTION='enabled';
const app=require('../server/app'),{db,setSetting}=require('../server/db'),experience=require('../server/experience'),server=app.listen(0,'127.0.0.1');let cookie='';const ready=new Promise(r=>server.once('listening',r));
async function req(route,body,auth=false){await ready;return fetch('http://127.0.0.1:'+server.address().port+route,{method:body?'POST':'GET',headers:{'Content-Type':'application/json',...(auth?{Cookie:cookie}:{})},...(body?{body:JSON.stringify(body)}:{})});}
after(async()=>{await new Promise(r=>server.close(r));db.close();fs.rmSync(dir,{recursive:true,force:true});});
test('offers use enabled fixed prices, respect scheduling, and never leak credentials',async()=>{
 assert.equal((await req('/api/admin/experience/content')).status,401);
 const setup=await req('/api/admin/setup',{password:'experience-test-long-password',setupToken:'experience-test'});assert.equal(setup.status,200);cookie=setup.headers.get('set-cookie').split(';')[0];
 setSetting('courier_catalog',JSON.stringify({couriers:[{id:'17',name:'Test Carrier'}]}));setSetting('courier_pricing',JSON.stringify({'17':{enabled:true,type:'sale',value:23}}));
 const body={enabled:true,title:'عرض الاختبار',terms:'للمسارات المتاحة',courierIds:['17'],startsAt:null,endsAt:null};
 assert.equal((await req('/api/admin/experience/content',body,true)).status,200);let data=await(await req('/api/experience/content')).json();assert.equal(data.offer.couriers[0].priceSar,23);assert.equal(data.offer.couriers[0].name,'Test Carrier');
 setSetting('courier_pricing',JSON.stringify({'17':{enabled:true,type:'sale',value:29}}));assert.equal(experience.offer().couriers[0].priceSar,29);
 assert.equal(experience.offer({...body,startsAt:Date.now()+100000}).enabled,false);assert.equal(experience.offer({...body,endsAt:Date.now()-1}).enabled,false);
 setSetting('courier_pricing',JSON.stringify({'17':{enabled:false,type:'sale',value:29}}));assert.equal(experience.offer().enabled,false);
 assert.equal((await req('/api/admin/experience/content',body,true)).status,400);assert.equal((await req('/api/admin/experience/content',{...body,extra:'private'},true)).status,400);
 assert.equal((await req('/api/admin/experience/content',{...body,startsAt:20,endsAt:10},true)).status,400);
 assert.equal(JSON.stringify(data).includes('rules'),false);assert.equal(JSON.stringify(data).includes('basePrice'),false);
});
test('customer search and addresses require administrator and return no session secrets',async()=>{
 db.prepare('INSERT INTO customer_accounts(id,phone,owner_hash,created_at) VALUES(?,?,?,?)').run('customer-fixture','966500000007','private-owner-hash',Date.now());
 db.prepare('INSERT INTO account_profiles(account_id,name,kind) VALUES(?,?,?)').run('customer-fixture','عميل الاختبار','merchant');
 assert.equal((await req('/api/admin/experience/customers')).status,401);assert.equal((await req('/api/admin/experience/customers/customer-fixture')).status,401);
 const result=await(await req('/api/admin/experience/customers?search=000007',null,true)).json();assert.equal(result.total,1);assert.equal(result.customers[0].name,'عميل الاختبار');assert.equal(JSON.stringify(result).includes('private-owner-hash'),false);
 const detail=await(await req('/api/admin/experience/customers/customer-fixture',null,true)).json();assert.deepEqual(detail.addresses,[]);assert.deepEqual(detail.orders,[]);
 assert.equal((await req('/api/admin/experience/customers/missing',null,true)).status,404);
});
test('initial HTML renders current escaped public prices without a client fetch or stale page cache',async()=>{
 const {getSetting}=require('../server/db');const before=Object.fromEntries(['experience_content','courier_catalog','courier_pricing'].map(k=>[k,getSetting(k)]));
 try{
  setSetting('courier_catalog',JSON.stringify({couriers:[{id:'17',name:'<img src=x onerror=alert(1)>'}]}));setSetting('courier_pricing',JSON.stringify({'17':{enabled:true,type:'sale',value:23}}));
  experience.save({enabled:true,title:'<script>alert(1)</script>',terms:'"Terms" & conditions',courierIds:['17'],startsAt:null,endsAt:null});
  const response=await req('/'),html=await response.text();assert.equal(response.headers.get('cache-control'),'no-store');assert.match(html,/id="promo-strip" data-rendered="true"/);assert.match(html,/23\.00 ريال/);assert.match(html,/&lt;script&gt;/);assert.match(html,/&lt;img src=x onerror=alert\(1\)&gt;/);assert.doesNotMatch(html,/<img src=x/);assert.doesNotMatch(html,/<script>alert\(1\)/);
  setSetting('courier_pricing',JSON.stringify({'17':{enabled:true,type:'sale',value:29}}));const next=await(await req('/index.html')).text();assert.match(next,/29\.00 ريال/);assert.doesNotMatch(next,/23\.00 ريال/);
  setSetting('courier_pricing',JSON.stringify({'17':{enabled:false,type:'sale',value:29}}));const hidden=await(await req('/')).text();assert.match(hidden,/class="promo-strip hidden"/);assert.doesNotMatch(hidden,/29\.00 ريال/);
 }finally{for(const [key,value]of Object.entries(before))if(value==null)db.prepare('DELETE FROM settings WHERE key=?').run(key);else setSetting(key,value);}
});
test('favicon requests resolve to a small image instead of the application HTML',async()=>{
 const response=await req('/favicon.ico');assert.equal(response.status,200);assert.match(response.headers.get('content-type'),/image\/svg\+xml/);const image=await response.text();assert.ok(Buffer.byteLength(image)<1024);assert.match(image,/<svg/);assert.doesNotMatch(image,/<html/);
});
