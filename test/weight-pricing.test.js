'use strict';
const {test,after}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),crypto=require('node:crypto');
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'shipping-weight-'));process.env.DB_PATH=path.join(dir,'app.db');process.env.APP_MODE='test';process.env.SECRETS_KEY_FILE=path.join(dir,'key');fs.writeFileSync(process.env.SECRETS_KEY_FILE,crypto.randomBytes(32));process.env.SECRETS_ENCRYPTION='enabled';
const app=require('../server/app'),{db}=require('../server/db'),pricing=require('../server/pricing'),torod=require('../server/torod'),gw=require('../server/gateways'),wallet=require('../server/wallet');
const server=app.listen(0,'127.0.0.1'),ready=new Promise(r=>server.once('listening',r));
async function req(route,body,cookie){await ready;return fetch('http://127.0.0.1:'+server.address().port+route,{method:body?'POST':'GET',headers:{'Content-Type':'application/json',...(cookie?{Cookie:cookie}:{})},...(body?{body:JSON.stringify(body)}:{})});}
after(async()=>{await new Promise(r=>server.close(r));db.close();fs.rmSync(dir,{recursive:true,force:true});});
const sale=(includedKg=15,extraKgSar=1.15)=>({type:'sale',value:16.99,wasPrice:21,enabled:true,weightPricing:{includedKg,extraKgSar}});
const carrier=rate=>({id:1,partnerId:1,name:'SMSA fixture',rate,pickupStatus:'Yes',warning:''});
test('fixed sale price adds independent excess weight once and rounds only the complete charge',()=>{
 pricing.saveRule('1',sale());
 for(const [weight,expected,extra]of [[1,16.99,0],[15,16.99,0],[15.5,17.57,0.58],[20,22.74,5.75],[30,34.24,17.25]]){
  const q=pricing.applyPricing([carrier(20.7)],{weightKg:weight})[0];assert.equal(q.priceSar,expected);assert.equal(q.weightPricing.surchargeSar,extra);assert.equal(q.basePriceSar,20.7);assert.equal(q.regularPriceSar,pricing.round(21+extra));
 }
 pricing.saveRule('1',sale(10,1.725));assert.equal(pricing.applyPricing([carrier(32.2)],{weightKg:20})[0].priceSar,34.24);
 assert.equal(pricing.applyPricing([carrier(15.81)],{weightKg:10.5})[0].priceSar,17.85);
 assert.throws(()=>pricing.applyPricing([carrier(20.7)]),/وزن/);
 for(const weightKg of [0,-1,31,NaN,Infinity,'20'])assert.throws(()=>pricing.applyPricing([carrier(20.7)],{weightKg}));
 pricing.saveRule('1',{type:'fixed',value:2,enabled:true});assert.equal(pricing.applyPricing([carrier(20.7)],{weightKg:20})[0].priceSar,22.7);
 pricing.saveRule('1',{type:'percent',value:10,enabled:true});assert.equal(pricing.applyPricing([carrier(20.7)],{weightKg:20})[0].priceSar,22.77);
});
test('weight tariffs validate precision and preserve configured fees when only the base sale changes',()=>{
 pricing.saveRule('1',sale());
 for(const weightPricing of [{includedKg:0,extraKgSar:1},{includedKg:31,extraKgSar:1},{includedKg:15,extraKgSar:-1},{includedKg:15,extraKgSar:1.7251},{includedKg:true,extraKgSar:1},{includedKg:15,extraKgSar:''},{includedKg:15,extraKgSar:1,extra:'bad'}])assert.throws(()=>pricing.saveRule('1',{...sale(),weightPricing}));
 pricing.saveRule('1',{type:'sale',value:18,enabled:true});assert.deepEqual(pricing.rules()['1'].weightPricing,{includedKg:15,extraKgSar:1.15});
 assert.equal(pricing.applyPricing([carrier(20.7)],{weightKg:20})[0].priceSar,23.75);
 pricing.saveRule('1',sale());
});
test('public calculator uses the submitted weight with the same total and base weight disclosure',async()=>{
 torod.warehouseForCity=async()=>({warehouse:'fixture',city:{id:3,name:'الرياض'}});torod.getCities=async()=>[{id:4,name:'جدة'}];
 torod.quoteWithoutOrder=async input=>{assert.equal(input.weight,20);return [{...carrier(20.7),warning:'You have to drop-off this parcel at the nearest SMSA retail outlet'}];};
 const r=await req('/api/quote?from=3&to=4&weight=20');assert.equal(r.status,200);const q=(await r.json()).carriers[0];assert.equal(q.priceSar,22.74);assert.equal(q.weightPricing.includedKg,15);assert.equal(q.weightPricing.extraKg,5);assert.equal(q.regularPriceSar,26.75);assert.equal(q.service.method,'branch');assert.match(q.service.description,/فرع/);
});
test('order, payment intent and resume use trusted stored weight; repricing does not alter a pending payment',async()=>{
 const cookie=(await req('/api/session')).headers.get('set-cookie').split(';')[0],owner=crypto.createHash('sha256').update(cookie.split('=')[1]).digest('hex'),id='sh0000000001';
 db.prepare("INSERT INTO customer_orders(id,owner_hash,details,warehouse,state) VALUES(?,?,?,'fixture','created')").run(id,owner,JSON.stringify({orderNumber:id,weightKg:20,shipmentType:'normal'}));
 torod.courierPartners=async()=>[carrier(20.7)];wallet.available=async()=>100000;wallet.reserve=async(orderId,cost)=>{assert.equal(orderId,id);assert.equal(cost,20.7);};gw.assertConfigured=()=>{};let calls=0;
 gw.getMoyasarIntent=async intentId=>{const attempt=db.prepare('SELECT * FROM invoice_attempts WHERE intent_id=?').get(intentId);return {id:intentId,status:'created',amount:attempt.amount,currency:attempt.currency,expires_at:attempt.expired_at,metadata:{order_id:attempt.order_id,attempt_id:attempt.attempt_id}};};
 gw.createMoyasarIntent=async input=>{calls++;assert.equal(input.amountSar,22.74);return {id:'pi_fixture_weight',clientSecret:'pi_secret_fixture_weight',expiresAt:new Date(Date.now()+3600000).toISOString()};};
 const quoted=await(await req('/api/couriers',{orderId:id,weightKg:1,priceSar:0.01},cookie)).json();assert.equal(quoted.couriers[0].priceSar,22.74);assert.equal(quoted.couriers[0].weightPricing.weightKg,20);assert.equal(quoted.couriers[0].basePriceSar,undefined);
 const pay=await req('/api/payments/moyasar/intent',{orderId:id,courierPartnerId:1,priceSar:0.01,weightKg:1},cookie);assert.equal(pay.status,200);assert.equal((await pay.json()).amountHalalas,2274);
 pricing.saveRule('1',{...sale(),value:30,weightPricing:{includedKg:10,extraKgSar:5}});
 const resumed=await(await req('/api/couriers',{orderId:id},cookie)).json();assert.equal(resumed.couriers[0].priceSar,22.74);assert.equal(resumed.couriers[0].weightPricing.surchargeSar,5.75);
 const again=await(await req('/api/payments/moyasar/intent',{orderId:id,courierPartnerId:1},cookie)).json();assert.equal(again.amountHalalas,2274);assert.equal(calls,1);
 assert.equal(db.prepare('SELECT amount FROM invoice_attempts WHERE order_id=?').get(id).amount,2274);
 assert.equal((await req('/api/orders',{payment:'COD'})).status,400);
});
