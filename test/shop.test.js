'use strict';
const {test,after}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),crypto=require('node:crypto');
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'shop-test-'));process.env.APP_MODE='test';process.env.PUBLIC_ORIGIN='https://shipchat.app';process.env.DB_PATH=path.join(dir,'db');process.env.SECRETS_KEY_FILE=path.join(dir,'key');process.env.SECRETS_ENCRYPTION='enabled';process.env.ADMIN_SETUP_TOKEN='shop-fixture';fs.writeFileSync(process.env.SECRETS_KEY_FILE,crypto.randomBytes(32));
const app=require('../server/app'),{db,setSetting}=require('../server/db'),shop=require('../server/shop'),data=require('../server/shop-data'),life=require('../server/lifecycle'),torod=require('../server/torod'),gw=require('../server/gateways');
const server=app.listen(0,'127.0.0.1'),ready=new Promise(r=>server.once('listening',r));
after(async()=>{await new Promise(r=>server.close(r));db.close();fs.rmSync(dir,{recursive:true});});
const account={account_id:'shop-account',phone:'+966550000001',owner_hash:'shop-owner'},token='c'.repeat(64);db.prepare('INSERT INTO customer_accounts VALUES(?,?,?,?)').run(account.account_id,account.phone,account.owner_hash,Date.now());db.prepare('INSERT INTO customer_sessions VALUES(?,?,?,?,?)').run(crypto.createHash('sha256').update(token).digest('hex'),account.account_id,Date.now(),Date.now(),Date.now()+600000);
const cookie='shipping-customer='+token;let adminCookie,shippingCalls=0,expectedPaymentAmount=3699;const paymentMap=new Map(),intents=new Map();
const sender={name:'مستودع اختبار',phone:'0500000000',cityId:1,districtId:11,city:'الرياض',district:'السلام',address:'شارع المستودع مبنى 10'};
const rates=[{partnerId:1,name:'SMSA',rate:12,days:3},{partnerId:3,name:'J&T',rate:8,days:2}];
torod.getCities=async()=>[{id:1,name:'الرياض'},{id:2,name:'جدة'}];torod.getDistricts=async id=>[{id:Number(id)*11,name:'السلام'}];torod.pickupLocations=async()=>[{warehouse:'STORE1',name:'مستودع اختبار',city:'الرياض'}];torod.getWalletBalance=async()=>({wallet_balance:10000,currency:'SAR'});
torod.quoteWithoutOrder=async input=>{assert.equal(input.warehouse,'STORE1');return rates;};torod.courierPartners=async()=>rates;
torod.createPickupAddress=async()=>{throw Error('Must use the fixed warehouse');};torod.createOrder=async(input,id)=>({orderId:'provider-'+id});torod.findOrder=async()=>null;torod.shipOrder=async()=>{shippingCalls++;return {trackingId:'shop-track',awsLabel:'',status:'Ready For Pickup'};};
gw.assertConfigured=()=>{};gw.moyasarConfig=()=>({publishableKey:'pk_test_fixture',secretKey:'fixture'});gw.createMoyasarIntent=async input=>{assert.equal(input.amountSar,expectedPaymentAmount/100);assert.match(input.callbackUrl,/^https:\/\/shipchat\.app\/shope\/\?order=/);const id='pi_'+crypto.randomUUID(),r={id,status:'created',expires_at:new Date(Date.now()+3600000).toISOString(),amount:expectedPaymentAmount,currency:'SAR',metadata:{order_id:input.orderId,attempt_id:input.attemptId}};intents.set(id,r);return {id,clientSecret:'pi_secret_fixture',expiresAt:new Date(Date.now()+3600000).toISOString()};};gw.getMoyasarIntent=async id=>intents.get(id);gw.cancelMoyasarIntent=async id=>{intents.get(id).status='canceled';};gw.getPayment=async id=>paymentMap.get(id);
require('../server/pricing').saveRule('1',{type:'sale',value:16.99,enabled:true,weightPricing:{includedKg:15,extraKgSar:1.15}});require('../server/pricing').saveRule('3',{type:'sale',value:10,enabled:true});
setSetting('shop_settings',JSON.stringify({enabled:true,title:'متجر الاختبار',warehouse:'STORE1',sender}));db.prepare("INSERT INTO shop_products(id,name,price,weight,stock,active) VALUES('product','منتج اختبار',1000,200,20,1)").run();
const body=()=>({items:[{id:'product',quantity:2}],address:{name:'مستلم اختبار',cityId:2,districtId:22,address:'شارع الاختبار مبنى 1'},expectedTotal:3699,sender:{name:'tampered'},courierPartnerId:3});
async function request(url,b,auth=cookie,headers={}){await ready;return fetch('http://127.0.0.1:'+server.address().port+url,{method:b===undefined?'GET':'POST',headers:{'Content-Type':'application/json',...(auth?{Cookie:auth}:{}),...headers},...(b===undefined?{}:{body:JSON.stringify(b)})});}
test('store requires verified customer, keeps admin private and isolates shop origin',async()=>{
 assert.equal((await request('/api/shop/orders',undefined,'')).status,401);assert.equal((await request('/api/admin/shop',undefined,cookie)).status,401);
 assert.equal((await request('/api/shop/quote',{items:body().items,cityId:2},cookie,{Origin:'https://evil.example'})).status,403);
 const r=await request('/api/shop/quote',{items:body().items,cityId:2},cookie,{'X-Forwarded-Host':'shipchat.app','X-Forwarded-Proto':'https',Origin:'https://shipchat.app'});assert.equal(r.status,200);assert.equal((await r.json()).total,3699);
 const html=await(await request('/shope/',undefined,'')).text();assert.match(html,/\/shop\/store.js/);assert.doesNotMatch(html,/id="webForm"/);
 const setup=await request('/api/admin/setup',{password:'shop-test-password-long',setupToken:'shop-fixture'},'');adminCookie=setup.headers.get('set-cookie').split(';')[0];
});
test('creation uses server prices, one SMSA courier, fixed warehouse and verified phone; retries do not deduct twice',async()=>{
 const key=crypto.randomUUID(),a=await shop.create(account,body(),key),b=await shop.create(account,body(),key);assert.equal(a.id,b.id);assert.equal(db.prepare("SELECT stock FROM shop_products WHERE id='product'").get().stock,18);
 const row=life.rowFor(a.id),details=JSON.parse(row.details);assert.equal(row.warehouse,'STORE1');assert.deepEqual(details.sender,senderWithEmail());assert.equal(details.recipientPhone,'0550000001');assert.equal(details.weightKg,.4);assert.equal(details.orderTotal,20);assert.equal(a.total,3699);assert.equal(JSON.parse(row.quotes).length,1);assert.equal(JSON.parse(row.quotes)[0].partnerId,1);
 assert.equal((await request('/api/shop/orders/'+a.id,undefined,'')).status,401);await assert.rejects(shop.create(account,{...body(),expectedTotal:1},crypto.randomUUID()),/السعر/);await assert.rejects(shop.create(account,{...body(),items:[{id:'product',quantity:99}]},crypto.randomUUID()),/الكمية/);
 const other={...account,account_id:'other'};db.prepare('INSERT INTO customer_accounts VALUES(?,?,?,?)').run('other','+966550000002','other-owner',Date.now());const otherToken='d'.repeat(64);db.prepare('INSERT INTO customer_sessions VALUES(?,?,?,?,?)').run(crypto.createHash('sha256').update(otherToken).digest('hex'),'other',Date.now(),Date.now(),Date.now()+600000);assert.equal((await request('/api/shop/orders/'+a.id,undefined,'shipping-customer='+otherToken)).status,404);
});
function senderWithEmail(){return {...sender,email:require('../server/contact').SHIPPING_EMAIL};}
test('inventory race allows only one buyer to reserve the last units',async()=>{db.prepare("UPDATE shop_products SET stock=2 WHERE id='product'").run();const r=await Promise.allSettled([shop.create(account,body(),crypto.randomUUID()),shop.create(account,body(),crypto.randomUUID())]);assert.equal(r.filter(r=>r.status==='fulfilled').length,1);assert.equal(db.prepare("SELECT stock FROM shop_products WHERE id='product'").get().stock,0);db.prepare("UPDATE shop_products SET stock=20 WHERE id='product'").run();});
test('payment charges products plus delivery; customer sync cannot issue before admin preparation',async()=>{
 const o=await shop.create(account,body(),crypto.randomUUID()),intent=await life.startIntentPayment(o.id,'1');assert.equal(intent.amountHalalas,3699);await assert.rejects(life.startPayment(o.id,'1'),/المضمّن/);
 const a=db.prepare('SELECT * FROM invoice_attempts WHERE order_id=?').get(o.id),payment={id:'pay-'+crypto.randomUUID(),amount:expectedPaymentAmount,currency:'SAR',status:'paid',refunded:0,metadata:{order_id:o.id,attempt_id:a.attempt_id},source:{type:'creditcard',company:'mada'}};paymentMap.set(payment.id,payment);
 const wrong={...payment,id:'wrong-'+crypto.randomUUID(),amount:1699};paymentMap.set(wrong.id,wrong);await assert.rejects(life.attachPayment(o.id,wrong.id),/تطابق/);await life.attachPayment(o.id,payment.id);await life.sync(o.id,'customer',{fulfill:true});assert.equal(shippingCalls,0);assert.equal(shop.view(o.id).status,'paid');assert.equal(data.order(o.id).inventory_state,'sold');await assert.rejects(life.ship(o.id,'customer'),/التجهيز/);
 const r=await request('/api/admin/shop/orders/'+o.id+'/prepare',{},adminCookie);assert.equal(r.status,200,JSON.stringify(await r.clone().json()));assert.equal(shippingCalls,1);assert.equal(shop.view(o.id).status,'shipped');assert.equal(data.amount(life.rowFor(o.id)),3699);assert.equal((await require('../server/customer-ranking').ranking()).total,0);
});
test('unused reservations release once; unresolved payment intents keep stock reserved',async()=>{
 const o=await shop.create(account,body(),crypto.randomUUID()),before=db.prepare("SELECT stock FROM shop_products WHERE id='product'").get().stock;assert.equal(await shop.releaseExpired(o.id,true),true);assert.equal(await shop.releaseExpired(o.id,true),false);assert.equal(db.prepare("SELECT stock FROM shop_products WHERE id='product'").get().stock,before+2);await assert.rejects(life.startIntentPayment(o.id,'1'));
 const pending=await shop.create(account,body(),crypto.randomUUID()),intent=await life.startIntentPayment(pending.id,'1');intents.get(intent.intentId).status='fulfilled';assert.equal(await shop.releaseExpired(pending.id,true),false);assert.equal(data.order(pending.id).inventory_state,'reserved');
 const unpaid=await shop.create(account,body(),crypto.randomUUID());await life.startIntentPayment(unpaid.id,'1');assert.equal(await shop.releaseExpired(unpaid.id,true),true);
});
test('settings cannot open an incomplete store; product edits reject stale inventory version',async()=>{const r=await request('/api/admin/shop/settings',{enabled:true,title:'متجر'},adminCookie);assert.equal(r.status,400);const p=db.prepare("SELECT * FROM shop_products WHERE id='product'").get();const edit={...p,stock:5};assert.equal((await request('/api/admin/shop/products',edit,adminCookie)).status,200);assert.equal((await request('/api/admin/shop/products',edit,adminCookie)).status,409);});

test('99 SAR bundle includes delivery and tax; webhook confirms payment without the buyer returning',async()=>{
 const prior=data.settings();setSetting('shop_settings',JSON.stringify({...prior,shippingIncluded:true,taxIncluded:true}));expectedPaymentAmount=9900;
 try{
 db.prepare("INSERT INTO shop_products(id,name,image,price,weight,stock,active) VALUES('bundle','باكج ثلاث نكهات','/shop/bundle.jpg',9900,500,2,1)").run();
 const input={...body(),items:[{id:'bundle',quantity:1}],expectedTotal:9900},r=await(await request('/api/shop/quote',{items:input.items,cityId:2})).json();assert.equal(r.shipping,0);assert.equal(r.total,9900);
 const o=await shop.create(account,input,crypto.randomUUID());assert.equal(o.shipping,0);assert.equal(data.order(o.id).shipping_quote,1699);const intent=await life.startIntentPayment(o.id,'1');assert.equal(intent.amountHalalas,9900);
 const a=db.prepare('SELECT * FROM invoice_attempts WHERE order_id=?').get(o.id),p={id:'webhook-'+crypto.randomUUID(),amount:9900,currency:'SAR',status:'paid',refunded:0,metadata:{order_id:o.id,attempt_id:a.attempt_id},source:{type:'creditcard',company:'mada'}};paymentMap.set(p.id,p);setSetting('moyasar_webhook_secret','shop-fixture-webhook-secret');const before=shippingCalls;
 const hook={live:false,secret_token:'shop-fixture-webhook-secret',type:'payment_paid',data:{id:p.id,metadata:p.metadata}};
 assert.equal((await request('/api/webhooks/moyasar',hook,'')).status,200);assert.equal((await request('/api/webhooks/moyasar',hook,'')).status,200);assert.equal(shop.view(o.id).status,'paid');assert.equal(shippingCalls,before);assert.equal(data.order(o.id).inventory_state,'sold');assert.equal(db.prepare("SELECT stock FROM shop_products WHERE id='bundle'").get().stock,1);
 }finally{setSetting('shop_settings',JSON.stringify(prior));expectedPaymentAmount=3699;}
});

test('unsupported SMSA routes never fall back to another carrier or reserve inventory',async()=>{const original=torod.quoteWithoutOrder,before=db.prepare('SELECT count(*) n FROM shop_orders').get().n;try{torod.quoteWithoutOrder=async()=>[rates[1]];const r=await request('/api/shop/quote',{items:body().items,cityId:2});assert.equal(r.status,422);await assert.rejects(shop.create(account,body(),crypto.randomUUID()),/سمسا/);assert.equal(db.prepare('SELECT count(*) n FROM shop_orders').get().n,before);}finally{torod.quoteWithoutOrder=original;}});

test('shop cost settings, recipe, report and reconciliation are admin-only; cost snapshots never leak to buyers',async()=>{
 for(const route of ['/api/admin/shop/accounting','/api/admin/shop/accounting/report','/api/admin/shop/accounting/export'])assert.equal((await request(route,undefined,cookie)).status,401);
 assert.equal((await request('/api/admin/shop/accounting/settings',{version:0},cookie)).status,401);
 const c=require('../server/shop-accounting');
 const settings=await request('/api/admin/shop/accounting/settings',{version:c.settings().version,vatRateBps:1500,orderPackaging4:0,otherPerOrder4:0,feeTaxIncluded:true,fees:{}},adminCookie);assert.equal(settings.status,200);
 const recipe=await request('/api/admin/shop/accounting/products/product',{version:0,components:[{name:'عنصر داخلي',units:3,unitCost4:100000}],packaging4:0},adminCookie);assert.equal(recipe.status,200);
 db.prepare("UPDATE shop_products SET stock=10 WHERE id='product'").run();const o=await shop.create(account,body(),crypto.randomUUID());
 const snapshot=db.prepare('SELECT details FROM shop_cost_snapshots WHERE order_id=?').get(o.id);assert.ok(snapshot);assert.equal(JSON.parse(snapshot.details).lines[0].cost.components[0].unitCost4,100000);
 const publicOrder=await(await request('/api/shop/orders/'+o.id)).json();assert.equal(publicOrder.order.accounting,undefined);assert.doesNotMatch(JSON.stringify(publicOrder),/unitCost|عنصر داخلي|packaging4/);
 const catalog=await(await request('/api/shop/catalog',undefined,'')).json();assert.doesNotMatch(JSON.stringify(catalog),/unitCost|عنصر داخلي|packaging4/);
 const report=await request('/api/admin/shop/accounting/report',undefined,adminCookie);assert.equal(report.status,200);
 const detail=await(await request('/api/admin/shop/accounting/orders/'+o.id,undefined,adminCookie)).json();assert.equal(detail.accounting.unitCount,6);
 const save=await request('/api/admin/shop/accounting/orders/'+o.id,{version:0,signature:detail.accounting.signature,actual:{paymentFee:0,inputVat:0},note:'تسوية اختبار موثقة'},adminCookie);assert.equal(save.status,200);
 const history=await(await request('/api/admin/shop/accounting/orders/'+o.id,undefined,adminCookie)).json();assert.equal(history.history.length,1);
 const csv=await request('/api/admin/shop/accounting/export',undefined,adminCookie);assert.match(csv.headers.get('content-type'),/text\/csv/);assert.match(await csv.text(),new RegExp(o.id));
});

test('shop intent references preserve recoverable purchase data without private cost data',async()=>{
 db.prepare("UPDATE shop_products SET stock=10 WHERE id='product'").run();
 const o=await shop.create(account,{...body(),metadata:{total_halalas:'1',buyer_name:'spoofed'}},crypto.randomUUID());
 let captured;const original=gw.createMoyasarIntent;
 try{gw.createMoyasarIntent=async input=>{captured=input;return original(input);};await life.startIntentPayment(o.id,'1');}finally{gw.createMoyasarIntent=original;}
 const m=captured.metadata;assert.equal(m.order_number,o.id);assert.equal(m.total_halalas,'3699');assert.equal(m.bundle_quantity,'2');assert.equal(m.weight_grams,'400');assert.equal(m.warehouse,'STORE1');assert.equal(m.sender_address,sender.address);assert.equal(m.delivery_city,'جدة');assert.equal(m.buyer_name,'مستلم اختبار');assert.equal(m.buyer_phone,account.phone);assert.equal(m.carrier,'SMSA');assert.match(m.provider_order_id,/provider-/);assert.equal(m.order_url,'https://shipchat.app/shope/?order='+o.id);
 assert.match(captured.description,/SKU product \| qty 2 \| unit 10.00 SAR/);assert.ok(Object.keys(m).length+2<=30);for(const [k,v]of Object.entries(m)){assert.ok(k.length<=40);assert.equal(typeof v,'string');assert.ok(Array.from(v).length<=500);}
 assert.doesNotMatch(JSON.stringify(captured),/unitCost|packaging4|pi_secret_|عنصر داخلي/);
 const context=require('../server/shop-payment-context'),row=life.rowFor(o.id),saved=data.order(o.id),details=JSON.parse(row.details);details.address='أ'.repeat(600);const long=context.build({...row,details:JSON.stringify(details)},saved);assert.equal(long.metadata.delivery_address.length,500);
});

test('shop unexpected non-mada settlement is held for review and cannot issue a label',async()=>{
 const o=await shop.create(account,body(),crypto.randomUUID());await life.startIntentPayment(o.id,'1');
 const a=db.prepare('SELECT * FROM invoice_attempts WHERE order_id=?').get(o.id),p={id:'visa-'+crypto.randomUUID(),amount:3699,currency:'SAR',status:'paid',refunded:0,metadata:{order_id:o.id,attempt_id:a.attempt_id},source:{type:'creditcard',company:'visa'}};
 paymentMap.set(p.id,p);const before=shippingCalls;await life.attachPayment(o.id,p.id);await life.sync(o.id,'customer',{fulfill:true});assert.equal(life.meta(life.rowFor(o.id)).payment_state,'review');
 const r=await request('/api/admin/shop/orders/'+o.id+'/prepare',{},adminCookie);assert.equal(r.status,400);assert.equal(shippingCalls,before);
});

test('tracking URL is admin controlled and only the tracking page can embed Torod',async()=>{
 const original=torod.pickupLocations,prior=data.settings();let lookups=0;torod.pickupLocations=async()=>{lookups++;return [];};
 try{
 const settings={...prior,trackingUrl:'https://torod.co/ar/order/tracking/Test123'};
 assert.equal((await request('/api/admin/shop/settings',settings,adminCookie)).status,200);assert.equal(lookups,0);
 for(const bad of ['https://evil.example/tracking','https://torod.co.evil.example/ar/order/tracking/abc','https://torod.co/ar/order/tracking/abc?x=1','javascript:alert(1)'])assert.equal((await request('/api/admin/shop/settings',{...settings,trackingUrl:bad},adminCookie)).status,400);
 const r=await request('/shope/tracking/',undefined,'');assert.equal(r.status,200);assert.match(r.headers.get('content-security-policy'),/frame-src https:\/\/torod.co/);assert.match(r.headers.get('content-security-policy'),/frame-ancestors 'none'/);const html=await r.text();assert.match(html,/src="https:\/\/torod.co\/ar\/order\/tracking\/Test123"/);assert.match(html,/rel="noopener noreferrer"/);
 const home=await request('/shope/',undefined,'');assert.doesNotMatch(home.headers.get('content-security-policy'),/frame-src https:\/\/torod.co/);assert.match(await home.text(),/الدفع ببطاقة مدى/);
 assert.equal((await request('/api/admin/shop/settings',{...settings,warehouse:'UNKNOWN'},adminCookie)).status,400);assert.equal(lookups,1);
 }finally{torod.pickupLocations=original;setSetting('shop_settings',JSON.stringify(prior));}
});
