'use strict';
const {test,after}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),crypto=require('node:crypto');
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'carrier-settings-'));
process.env.DB_PATH=path.join(dir,'app.db');process.env.APP_MODE='test';process.env.ADMIN_SETUP_TOKEN='carrier-fixture-setup';process.env.SECRETS_KEY_FILE=path.join(dir,'key');fs.writeFileSync(process.env.SECRETS_KEY_FILE,crypto.randomBytes(32));process.env.SECRETS_ENCRYPTION='enabled';
const app=require('../server/app'),{db,setSetting}=require('../server/db'),pricing=require('../server/pricing'),policy=require('../server/carrier-policy'),torod=require('../server/torod');
const server=app.listen(0,'127.0.0.1'),ready=new Promise(r=>server.once('listening',r));let cookie='';
async function req(route,body,auth=cookie){await ready;return fetch('http://127.0.0.1:'+server.address().port+route,{...(body===undefined?{}:{method:'POST',body:JSON.stringify(body)}),headers:{'Content-Type':'application/json',Cookie:auth}});}
after(async()=>{await new Promise(r=>server.close(r));db.close();fs.rmSync(dir,{recursive:true,force:true});});
test('only authenticated admin can enable arbitrary provider IDs; carrier names never authorize sales',async()=>{
 assert.equal(policy.isAllowedCarrier({id:1,name:'SMSA'}),false);assert.equal((await req('/api/admin/couriers/1/pricing',{type:'sale',value:21,enabled:true})).status,401);
 const setup=await req('/api/admin/setup',{password:'carrier-tests-long-password-fixture',setupToken:process.env.ADMIN_SETUP_TOKEN});assert.equal(setup.status,200);cookie=setup.headers.get('set-cookie').split(';')[0];
 assert.equal((await req('/api/admin/couriers/1/pricing',{type:'sale',value:21,enabled:true})).status,200);
 assert.equal(policy.isAllowedCarrier({partnerId:1,name:'New carrier name'}),true);assert.equal(policy.isAllowedCarrier({partnerId:2,name:'SMSA'}),false);
 assert.equal((await req('/api/admin/couriers/2/pricing',{type:'sale',value:0,enabled:true})).status,400);
 assert.equal((await req('/api/admin/couriers/2/pricing',{type:'sale',value:20,enabled:'false'})).status,400);
});
test('fixed prices and inherited defaults remain distinct, and disabling removes the ID from all fresh offers',async()=>{
 await req('/api/admin/couriers/2/pricing',{type:'default',value:0,enabled:true});await req('/api/admin/settings',{marginType:'fixed',marginValue:5});
 const source=[{partnerId:1,name:'One',rate:14.95},{partnerId:2,name:'Two',rate:10},{partnerId:3,name:'SMSA',rate:8}];
 assert.deepEqual(pricing.applyPricing(source).map(c=>[c.partnerId,c.priceSar]),[[2,15],[1,21]]);
 await req('/api/admin/settings',{marginType:'percent',marginValue:10});assert.deepEqual(pricing.applyPricing(source).map(c=>[c.partnerId,c.priceSar]),[[2,11],[1,21]]);
 await req('/api/admin/couriers/2/pricing',{type:'default',enabled:false});assert.deepEqual(policy.onlyAllowedCouriers(source).map(c=>c.partnerId),[1]);assert.deepEqual(pricing.applyPricing(source).map(c=>c.partnerId),[1]);
});
test('pricing updates expire unselected offers but preserve existing payment commitments',async()=>{
 const insert=db.prepare("INSERT INTO customer_orders(id,owner_hash,details,warehouse,state,quotes,quote_expires,selected_quote) VALUES(?,'fixture','{}','pickup',?,?,?,?)");
 const quote=JSON.stringify({partnerId:1,priceSar:21,basePriceSar:14.95});insert.run('new-offer','created','['+quote+']',Date.now()+60000,null);insert.run('payment-offer','awaiting_payment','['+quote+']',Date.now()+60000,quote);
 const before=db.prepare('SELECT quote_expires,selected_quote FROM customer_orders WHERE id=?').get('payment-offer');
 await req('/api/admin/couriers/1/pricing',{type:'sale',value:24,enabled:true});assert.equal(db.prepare('SELECT quote_expires FROM customer_orders WHERE id=?').get('new-offer').quote_expires,0);
 assert.deepEqual(db.prepare('SELECT quote_expires,selected_quote FROM customer_orders WHERE id=?').get('payment-offer'),before);assert.equal(pricing.applyPricing([{partnerId:1,rate:14.95}])[0].priceSar,24);
});
test('saved pricing remains visible during provider failure and new catalog entries stay disabled',async()=>{
 const original=torod.allCouriers;let calls=0;torod.allCouriers=async()=>{calls++;return [{id:1,name:'One'},{id:2,name:'Two'}];};
 try{const first=await (await req('/api/admin/couriers?refresh=1')).json();assert.equal(first.rules['1'].value,24);assert.equal(first.couriers[0].id,'1');assert.equal(calls,1);
 await req('/api/admin/couriers');assert.equal(calls,1,'initial admin load uses the stored catalog');
 torod.allCouriers=async()=>{throw new Error('provider unavailable');};const offline=await (await req('/api/admin/couriers?refresh=1')).json();assert.match(offline.warning,/تعذر/);assert.equal(offline.couriers.length,2);assert.equal(offline.rules['1'].value,24);
 torod.allCouriers=async()=>[{id:1,name:'Renamed'},{id:3,name:'Brand new'}];const fresh=await (await req('/api/admin/couriers?refresh=1')).json();assert.equal(fresh.couriers.find(c=>c.id==='1').name,'Renamed');assert.equal(fresh.rules['3'],undefined);assert.equal(policy.isAllowedCarrier({id:3}),false);assert.ok(fresh.couriers.some(c=>c.id==='2'&&c.missingFromCatalog));
 }finally{torod.allCouriers=original;}
});
test('sale rules store an optional was-price and applyPricing exposes it only above the sale price',async()=>{
 const saved=await (await req('/api/admin/couriers/90/pricing',{type:'sale',value:16.99,wasPrice:21,enabled:true})).json();
 assert.deepEqual(saved.rule,{type:'sale',value:16.99,wasPrice:21,enabled:true});
 const priced=pricing.applyPricing([{partnerId:90,rate:14.95}])[0];
 assert.equal(priced.priceSar,16.99);assert.equal(priced.basePriceSar,14.95);assert.equal(priced.regularPriceSar,21);
 // A was-price at or below the sale price never surfaces as a discount.
 await req('/api/admin/couriers/91/pricing',{type:'sale',value:16.99,wasPrice:16.99,enabled:true});
 assert.equal(pricing.applyPricing([{partnerId:91,rate:14.95}])[0].regularPriceSar,undefined);
 // Invalid was-prices are rejected; switching away from sale drops it.
 assert.equal((await req('/api/admin/couriers/92/pricing',{type:'sale',value:16.99,wasPrice:0,enabled:true})).status,400);
 assert.equal((await req('/api/admin/couriers/92/pricing',{type:'sale',value:16.99,wasPrice:-5,enabled:true})).status,400);
 const fixed=await (await req('/api/admin/couriers/90/pricing',{type:'fixed',value:2,wasPrice:21,enabled:true})).json();
 assert.equal(fixed.rule.wasPrice,undefined);
 assert.equal(pricing.applyPricing([{partnerId:90,rate:14.95}])[0].regularPriceSar,undefined);
});
test('legacy sale rules are seeded with the pre-discount price 21, once',()=>{
 // Rules written before the was-price field existed carry no wasPrice key.
 setSetting('courier_pricing', JSON.stringify({...pricing.rules(),'93':{type:'sale',value:16.99,enabled:true},'94':{type:'sale',value:16.99,wasPrice:25,enabled:true},'95':{type:'fixed',value:2,enabled:true}}));
 assert.equal(pricing.migrateSaleWasPrices(),true);
 assert.equal(pricing.rules()['93'].wasPrice,21);
 assert.equal(pricing.rules()['94'].wasPrice,25);
 assert.equal(pricing.rules()['95'].wasPrice,undefined);
 assert.equal(pricing.migrateSaleWasPrices(),false);
 assert.equal(pricing.applyPricing([{partnerId:93,rate:14.95}])[0].regularPriceSar,21);
});
test('RedBox seeds and corrects to its own pre-discount price 16.99, not 21',()=>{
 // Owner: RedBox was 16.99 before he lowered it to 13.99 with the offer.
 setSetting('courier_pricing', JSON.stringify({...pricing.rules(),'69':{type:'sale',value:13.99,enabled:true}}));
 assert.equal(pricing.migrateSaleWasPrices(),true);
 assert.equal(pricing.rules()['69'].wasPrice,16.99);
 assert.equal(pricing.applyPricing([{partnerId:69,rate:10.35}])[0].regularPriceSar,16.99);
 // The first seed wrongly gave RedBox 21 — correct it, but never touch
 // a was-price the owner set himself.
 setSetting('courier_pricing', JSON.stringify({...pricing.rules(),'69':{type:'sale',value:13.99,wasPrice:21,enabled:true}}));
 assert.equal(pricing.migrateSaleWasPrices(),true);
 assert.equal(pricing.rules()['69'].wasPrice,16.99);
 setSetting('courier_pricing', JSON.stringify({...pricing.rules(),'69':{type:'sale',value:13.99,wasPrice:18,enabled:true}}));
 assert.equal(pricing.migrateSaleWasPrices(),false);
 assert.equal(pricing.rules()['69'].wasPrice,18);
});
test('pickup address pagination deduplicates overlaps and terminates on a repeated page',async()=>{
 const original=global.fetch;let pages=0;process.env.TOROD_CLIENT_ID='fixture';process.env.TOROD_CLIENT_SECRET='fixture';
 global.fetch=async url=>{const u=new URL(url);if(u.pathname.endsWith('/token'))return Response.json({data:{bearer_token:'fixture'}});assert.match(u.pathname,/address\/list$/);pages++;const page=Number(u.searchParams.get('page'));return Response.json({data:Array.from({length:10},(_,i)=>({warehouse:'WH'+(page===1?i:i+5),warehouse_name:'Test pickup',city:'Test city'}))});};
 try{const result=await torod.pickupLocations();assert.equal(result.length,15);assert.equal(new Set(result.map(p=>p.warehouse)).size,15);assert.equal(pages,3);}finally{global.fetch=original;}
});
