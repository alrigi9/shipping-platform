'use strict';
const {test,after}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'torod-service-'));
process.env.DB_PATH=path.join(dir,'app.db');process.env.APP_MODE='test';process.env.TOROD_CLIENT_ID='fixture-service';process.env.TOROD_CLIENT_SECRET='fixture-only';process.env.SECRETS_KEY_FILE=path.join(dir,'key');fs.writeFileSync(process.env.SECRETS_KEY_FILE,require('node:crypto').randomBytes(32));process.env.SECRETS_ENCRYPTION='enabled';
const {db}=require('../server/db'),torod=require('../server/torod'),requests=require('../server/torod-requests'),{serviceDetails,termsChanged}=require('../server/carrier-service');
const originalFetch=global.fetch;
after(()=>{global.fetch=originalFetch;db.close();fs.rmSync(dir,{recursive:true,force:true});});
const warning='You have to drop-off this parcel at the nearest SMSA retail outlet - You can’t cancel or refund once the label is printed';
test('explicit drop-off overrides pickup flag; original conditions and uncertain methods are preserved',()=>{
 const service=serviceDetails({pickupStatus:'Yes',warning});assert.equal(service.method,'branch');assert.equal(service.warning,warning);assert.match(service.notices[0],/بعد طباعة/);assert.ok(service.conflict);
 assert.equal(serviceDetails({name:'SMSA',pickupStatus:'Yes'}).method,'pickup','name alone must never impose conditions');
 assert.equal(serviceDetails({pickupStatus:'No'}).method,'no_pickup');assert.equal(serviceDetails({}).method,'unknown');
 const cold=serviceDetails({warning:"You cannot ship the following products with DRB: milk, medication."});assert.match(cold.notices[0],/قيود/);assert.match(cold.warning,/DRB/);
 assert.equal(serviceDetails({warning:'<img src=x onerror=alert(1)>'}).warning,'<img src=x onerror=alert(1)>');
 assert.equal(termsChanged({pickupStatus:'Yes',warning},{pickupStatus:'yes',warning:warning.replace('can’t',"can't")}),false);
 assert.equal(termsChanged({pickupStatus:'Yes'},{pickupStatus:'Yes',warning}),true);
});
test('both quote endpoints preserve provider conditions; no-service response is distinct from invalid or missing rates',async()=>{
 let response={data:[{id:7,title:'Fixture',rate:14.95,pickup_status:'Yes',warning,approximate_delivery_time:'2 Days'}]},status=200;
 global.fetch=async url=>{
  if(String(url).endsWith('/token'))return Response.json({data:{bearer_token:'fixture-token'}});
  if(String(url).includes('courier/partners'))return Response.json(response,{status});
  throw new Error('Unexpected request');
 };
 const a=await torod.courierPartners('order','warehouse');assert.equal(a[0].warning,warning);assert.equal(a[0].pickupStatus,'Yes');
 // Seed a verified Saudi catalog for the account's city ID translation.
 const catalog=require('../server/address-catalog');
 await catalog.read(torod.BASE,'get-all/countries?',async()=>[{id:1,code:'SA',name:'Saudi Arabia'}]);
 await catalog.read(torod.BASE,'cities:all:sa',async()=>[{id:4,cities_id:44,name:'جدة'}]);
 const b=await torod.quoteWithoutOrder({warehouse:'fixture',cityId:4,weight:1,orderTotal:100,boxes:1});assert.deepEqual(b,a);
 response={status:true,message:'No shippers available.'};status=406;assert.deepEqual(await torod.courierPartners('order','warehouse','quick'),[]);
 response={status:false,message:'Unexpected issue'};await assert.rejects(torod.courierPartners('order','warehouse'),e=>e.status===406);
 status=200;response={data:{}};await assert.rejects(torod.courierPartners('order','warehouse'),/غير صالح/);
 response={data:[{id:7}]};assert.equal(Number.isNaN((await torod.courierPartners('order','warehouse'))[0].rate),true);
});
test('provider order update uses the documented fields and refuses ambiguous confirmations',async()=>{
 let payload,response={status:true,data:{order_id:'provider-fixture'}};global.fetch=async(url,options)=>{if(String(url).endsWith('/token'))return Response.json({data:{bearer_token:'fixture-token'}});assert.ok(String(url).endsWith('/order/update'));payload=Object.fromEntries(options.body.entries());return Response.json(response);};
 const d={recipientName:'أحمد',recipientPhone:'0550000001',itemDescription:'باكج',orderTotal:99,weightKg:1,noOfBox:1,address:'شارع الاختبار 12',cityId:4,districtId:51};await torod.updateOrder('provider-fixture',d);assert.equal(payload.order_id,'provider-fixture');assert.equal(payload.city_id,'44');assert.equal(payload.type,'address_city');assert.equal(payload.phone_number,'966550000001');assert.equal(payload.payment,'Prepaid');assert.equal(payload.name,'أحمد');assert.equal(payload.address,d.address);response={status:true,data:{order_id:'wrong'}};await assert.rejects(torod.updateOrder('provider-fixture',d),/لم يؤكد/);
});
test('429 cooldown blocks other endpoints and survives module reload; Retry-After seconds and dates are honored',async()=>{
 let calls=0;global.fetch=async()=>{calls++;return Response.json({message:'Rate limited'},{status:429,headers:{'Retry-After':'120'}});};
 await assert.rejects(torod.getWalletBalance(),e=>e.status===429&&e.provider==='torod'&&e.retryAfterMs>119000);
 await assert.rejects(torod.courierPartners('order','warehouse'),e=>e.status===429);assert.equal(calls,1);
 delete require.cache[require.resolve('../server/torod-requests')];const reloaded=require('../server/torod-requests');
 const record=db.prepare('SELECT * FROM torod_request_limits').get();assert.throws(()=>reloaded.assertReady(record.scope),e=>e.status===429);
 const until=Date.now()+180000;const error=reloaded.rateLimited('date-fixture',new Date(until).toUTCString());assert.ok(error.retryAfterMs>178000&&error.retryAfterMs<=180000);
 assert.ok(reloaded.rateLimited('invalid-fixture','invalid').retryAfterMs>=59000);
 db.prepare('UPDATE torod_request_limits SET until_ms=0').run();global.fetch=async()=>{calls++;return Response.json({data:{wallet_balance:50}});};assert.deepEqual(await torod.getWalletBalance(),{wallet_balance:50});assert.equal(calls,2);
});
test('overlapping order pages are deduplicated; workers share reads but manual refresh stays fresh',async()=>{
 requests.clearOrderPages();let calls=0;
 global.fetch=async url=>{calls++;const page=Number(new URL(url).searchParams.get('page'));return Response.json({data:Array.from({length:10},(_,i)=>({order_id:String((page-1)*5+i+1),status:'Created'}))});};
 const results=await Promise.all([torod.findOrder('14',null,{shared:true}),torod.findOrder('13',null,{shared:true})]);assert.equal(calls,2);assert.equal(results[0].order_id,'14');assert.equal(results[1].order_id,'13');
 await torod.findOrder('14',null,{shared:true});assert.equal(calls,2);
 await torod.findOrder('14');assert.equal(calls,4);
 requests.clearOrderPages();calls=0;global.fetch=async()=>{calls++;return Response.json({data:Array.from({length:10},(_,i)=>({order_id:String(i)}))});};
 await assert.rejects(torod.findOrder('absent'),/الصفحة نفسها/);assert.equal(calls,2,'repeated pages must not consume all 100 requests');
 requests.clearOrderPages();let attempts=0;await assert.rejects(requests.orderPage('retry',async()=>{attempts++;throw new Error('down');}));await requests.orderPage('retry',async()=>{attempts++;return [];});assert.equal(attempts,2);
});

test('explicit locker and service-point handoff are distinct from branch or recipient delivery',()=>{
 assert.equal(serviceDetails({pickupStatus:'Yes',warning:'Please drop-off this parcel at a locker'}).method,'locker');
 assert.equal(serviceDetails({pickupStatus:'No',warning:'يلزم تسليم الطرد في نقطة تسليم'}).method,'point');
 assert.equal(serviceDetails({pickupStatus:'Yes',warning:'Recipient delivery to a locker is available'}).method,'pickup');
 assert.equal(serviceDetails({name:'RedBox',warning:''}).method,'unknown');
});

test('store and shipping numbers share a collision-free numeric provider reference',async()=>{
 const {reserveOrderNumber,reserveShopOrderNumber}=require('../server/db');
 const shipping=reserveOrderNumber(),shop=reserveShopOrderNumber(),next=reserveOrderNumber();
 assert.match(shipping,/^sh[0-9]{10}$/);assert.match(shop,/^shop[0-9]{10}$/);
 assert.equal(Number(torod.numericReference(shop)),Number(torod.numericReference(shipping))+1);
 assert.equal(Number(torod.numericReference(next)),Number(torod.numericReference(shop))+1);
 assert.equal(torod.numericReference('sh0000000057'),'0000000057');assert.throws(()=>torod.numericReference('shop57'),/غير صالح/);
 const calls=[];global.fetch=async(url,options)=>{
  const endpoint=String(url);if(endpoint.endsWith('/token'))return Response.json({data:{bearer_token:'fixture-token'}});
  if(endpoint.includes('get-all/cities'))return Response.json({data:[{id:7,name:'الرياض'}]});
  if(endpoint.endsWith('/order/create')){calls.push(Object.fromEntries(options.body));return Response.json({data:{order_id:'provider-store-reference',status:'created'}});}
  throw Error('Unexpected fixture endpoint: '+endpoint);
 };
 const result=await torod.createOrder({recipientName:'اختبار',recipientPhone:'0550000001',cityId:4,districtId:1,address:'عنوان الاختبار',itemDescription:'باكج',orderTotal:99,weightKg:1},shop);
 assert.equal(result.orderNumber,shop);assert.equal(calls[0].reference_id,torod.numericReference(shop));assert.equal(calls[0].order_id,torod.numericReference(shop));
 assert.equal(db.prepare('SELECT provider_order_id FROM order_numbers WHERE sequence=?').get(Number(torod.numericReference(shop))).provider_order_id,'provider-store-reference');
});

test('200 identical quotes share one read and token refresh; weight changes and failures stay distinct',async()=>{
 db.prepare("UPDATE torod_config SET token_expires_at='2000-01-01'").run();let tokens=0,quotes=0,broken=false;
 global.fetch=async(url,options)=>{const endpoint=String(url);if(endpoint.endsWith('/token')){tokens++;await new Promise(r=>setTimeout(r,5));return Response.json({data:{bearer_token:'volume-fixture-token'}});}if(endpoint.endsWith('/courier/partners/list')){quotes++;await new Promise(r=>setTimeout(r,5));if(broken)return Response.json({message:'fixture temporary failure'},{status:503});return Response.json({data:[{id:1,title:'SMSA',rate:15,approximate_delivery_time:'2 Days'}]});}throw Error('Unexpected endpoint');};
 const input={warehouse:'VOLUME-QUOTE',cityId:4,weight:1,orderTotal:99,boxes:1};
 const results=await Promise.all(Array.from({length:200},()=>torod.quoteWithoutOrder(input)));assert.equal(results.length,200);assert.equal(tokens,1);assert.equal(quotes,1);
 await torod.quoteWithoutOrder({...input,weight:2});assert.equal(quotes,2);broken=true;await assert.rejects(torod.quoteWithoutOrder({...input,weight:3}));broken=false;await torod.quoteWithoutOrder({...input,weight:3});assert.equal(quotes,4);
});

test('issued tracking is a direct read by AWB and coalesces only the same shipment',async()=>{
 requests.clearOrderPages();let calls=0;
 global.fetch=async(url,options)=>{assert.ok(String(url).endsWith('/order/track'));assert.equal(options.method,'POST');calls++;const tracking=options.body.get('tracking_id');assert.equal(tracking,'awb-old');return Response.json({status:true,data:{shipment_status:'DELIVERED',current_status:'Delivered',tracking_data:[{status:'Created'}]}});};
 const results=await Promise.all(Array.from({length:20},()=>torod.findOrder('issued-old',null,{trackingId:'awb-old',shared:true})));
 assert.equal(calls,1);assert.equal(results[0].status,'Delivered');assert.equal(results[0].statusArabic,'تم التوصيل');assert.equal(results[0].order_id,'issued-old');assert.equal(results[0].tracking_id,'awb-old');
 await torod.findOrder('issued-old',null,{trackingId:'awb-old',shared:true});assert.equal(calls,1);
 await torod.findOrder('issued-old',null,{trackingId:'awb-old'});assert.equal(calls,2,'manual refresh is fresh');
 await requests.orderPage('fixture-preserved-list',async()=>42);await torod.findOrder('issued-old',null,{trackingId:'awb-old'});assert.equal(await requests.orderPage('fixture-preserved-list',async()=>99),42,'read-only tracking does not invalidate unrelated caches');
});
test('tracking validates echoed identity and malformed responses without scanning lists or caching errors',async()=>{
 requests.clearOrderPages();let data={},http=200,calls=0;
 global.fetch=async url=>{assert.ok(String(url).endsWith('/order/track'));calls++;return Response.json({status:http===200,data},{status:http});};
 const read=()=>torod.findOrder('issued',null,{trackingId:'awb',shared:true});
 for(const bad of [{},[],null,{shipment_status:4},{shipment_status:'Delivered',tracking_id:'another'},{shipment_status:'Delivered',order_id:'another'}]){data=bad;await assert.rejects(read());}
 assert.equal(calls,6);http=503;await assert.rejects(read(),e=>e.status===503);http=200;data={shipment_status:'READY_FOR_PICKUP',current_status:'Address validated',tracking_data:[{shipment_status:'DELIVERED'}]};const ready=await read();assert.equal(ready.status,'Ready For Pickup');assert.equal(calls,8);
 requests.clearOrderPages();data={current_status:'In Transit',tracking_data:[]};assert.equal((await read()).status,'In Transit');
 requests.clearOrderPages();data={shipment_status:'EXCEPTION_PENDING'};assert.equal((await read()).status,'EXCEPTION_PENDING','unknown states must not become delivered');
 requests.clearOrderPages();http=429;await assert.rejects(read(),e=>e.status===429&&e.provider==='torod');const before=calls;await assert.rejects(read(),e=>e.status===429);assert.equal(calls,before);db.prepare('UPDATE torod_request_limits SET until_ms=0').run();
});

test('provider queue bounds concurrent sockets and releases slots after failures without retries',async()=>{
 let active=0,peak=0,calls=0;const results=await Promise.allSettled(Array.from({length:200},(_,i)=>requests.run('volume-queue',async()=>{calls++;active++;peak=Math.max(peak,active);try{await new Promise(r=>setTimeout(r,2));if(i%31===0)throw Error('fixture failure');return i;}finally{active--;}})));
 assert.equal(peak,4);assert.equal(calls,200);assert.equal(results.filter(r=>r.status==='rejected').length,7);assert.equal(await requests.run('volume-queue',async()=>42),42);
});
