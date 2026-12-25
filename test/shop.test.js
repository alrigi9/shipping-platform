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
let customerSequence=0;const requestCustomers=new Map();
function customer(){const n=++customerSequence,c={account_id:'shop-client-'+n,phone:'+966559'+String(n).padStart(6,'0'),owner_hash:'shop-client-owner-'+n};db.prepare('INSERT INTO customer_accounts VALUES(?,?,?,?)').run(c.account_id,c.phone,c.owner_hash,Date.now());return c;}
async function createFor(input,key){let c=requestCustomers.get(key);if(!c){c=customer();requestCustomers.set(key,c);}Object.assign(account,c);db.prepare('UPDATE customer_sessions SET account_id=? WHERE token_hash=?').run(c.account_id,crypto.createHash('sha256').update(token).digest('hex'));return shop.create(c,input,key);}
test('store requires verified customer, keeps admin private and isolates shop origin',async()=>{
 assert.equal((await request('/api/shop/orders',undefined,'')).status,401);assert.equal((await request('/api/admin/shop',undefined,cookie)).status,401);
 assert.equal((await request('/api/shop/quote',{items:body().items,cityId:2},cookie,{Origin:'https://evil.example'})).status,403);
 const r=await request('/api/shop/quote',{items:body().items,cityId:2},cookie,{'X-Forwarded-Host':'shipchat.app','X-Forwarded-Proto':'https',Origin:'https://shipchat.app'});assert.equal(r.status,200);assert.equal((await r.json()).total,3699);
 const html=await(await request('/shope/',undefined,'')).text();assert.match(html,/\/shop\/store.js/);assert.doesNotMatch(html,/id="webForm"/);
 const setup=await request('/api/admin/setup',{password:'shop-test-password-long',setupToken:'shop-fixture'},'');adminCookie=setup.headers.get('set-cookie').split(';')[0];
});
test('creation uses server prices, one SMSA courier, fixed warehouse and verified phone; retries do not deduct twice',async()=>{
 const key=crypto.randomUUID(),a=await createFor(body(),key),b=await createFor(body(),key);assert.equal(a.id,b.id);assert.match(a.id,/^shop[0-9]{10}$/);assert.equal(JSON.parse(life.rowFor(a.id).details).orderNumber,a.id);assert.equal(db.prepare("SELECT stock FROM shop_products WHERE id='product'").get().stock,18);
 const row=life.rowFor(a.id),details=JSON.parse(row.details);assert.equal(row.warehouse,'STORE1');assert.deepEqual(details.sender,senderWithEmail());assert.equal(details.recipientPhone,'0'+account.phone.slice(4));assert.equal(details.weightKg,.4);assert.equal(details.orderTotal,20);assert.equal(a.total,3699);assert.equal(JSON.parse(row.quotes).length,1);assert.equal(JSON.parse(row.quotes)[0].partnerId,1);
 assert.equal((await request('/api/shop/orders/'+a.id,undefined,'')).status,401);await assert.rejects(createFor({...body(),expectedTotal:1},crypto.randomUUID()),/السعر/);await assert.rejects(createFor({...body(),items:[{id:'product',quantity:99}]},crypto.randomUUID()),/الكمية/);
 const other={...account,account_id:'other'};db.prepare('INSERT INTO customer_accounts VALUES(?,?,?,?)').run('other','+966550000002','other-owner',Date.now());const otherToken='d'.repeat(64);db.prepare('INSERT INTO customer_sessions VALUES(?,?,?,?,?)').run(crypto.createHash('sha256').update(otherToken).digest('hex'),'other',Date.now(),Date.now(),Date.now()+600000);assert.equal((await request('/api/shop/orders/'+a.id,undefined,'shipping-customer='+otherToken)).status,404);
});
function senderWithEmail(){return {...sender,email:require('../server/contact').SHIPPING_EMAIL};}
test('legacy shop prefix survives provider timeout recovery without creating a second order',async()=>{
 const create=torod.createOrder,find=torod.findOrder;let calls=0;
 try{
  torod.createOrder=async()=>{calls++;throw Error('fixture provider timeout');};
  const key=crypto.randomUUID(),o=await createFor(body(),key);assert.match(o.id,/^shop[0-9]{10}$/);db.prepare("UPDATE customer_orders SET state='order_creating' WHERE id=?").run(o.id);await life.locked(o.id,()=>life.prepareOrder(o.id,'admin'));assert.equal(life.rowFor(o.id).state,'order_creation_unknown');
  torod.findOrder=async(provider,reference)=>{assert.equal(reference,torod.numericReference(o.id));return {order_id:'recovered-shop-order'};};
  await life.sync(o.id);assert.equal(db.prepare('SELECT provider_order_id FROM checkout_meta WHERE order_id=?').get(o.id).provider_order_id,'recovered-shop-order');
  assert.equal(db.prepare('SELECT provider_order_id FROM order_numbers WHERE sequence=?').get(Number(torod.numericReference(o.id))).provider_order_id,'recovered-shop-order');
  assert.equal((await createFor(body(),key)).id,o.id);assert.equal(calls,1);
 }finally{torod.createOrder=create;torod.findOrder=find;}
});
test('inventory race allows only one buyer to reserve the last units',async()=>{db.prepare("UPDATE shop_products SET stock=2 WHERE id='product'").run();const r=await Promise.allSettled([createFor(body(),crypto.randomUUID()),createFor(body(),crypto.randomUUID())]);assert.equal(r.filter(r=>r.status==='fulfilled').length,1);assert.equal(db.prepare("SELECT stock FROM shop_products WHERE id='product'").get().stock,0);db.prepare("UPDATE shop_products SET stock=20 WHERE id='product'").run();});
test('payment charges products plus delivery; customer sync cannot issue before admin preparation',async()=>{
 const o=await createFor(body(),crypto.randomUUID()),intent=await life.startIntentPayment(o.id,'1');assert.equal(intent.amountHalalas,3699);await assert.rejects(life.startPayment(o.id,'1'),/المضمّن/);
 const a=db.prepare('SELECT * FROM invoice_attempts WHERE order_id=?').get(o.id),payment={id:'pay-'+crypto.randomUUID(),amount:expectedPaymentAmount,currency:'SAR',status:'paid',refunded:0,metadata:{order_id:o.id,attempt_id:a.attempt_id},source:{type:'creditcard',company:'mada'}};paymentMap.set(payment.id,payment);
 const wrong={...payment,id:'wrong-'+crypto.randomUUID(),amount:1699};paymentMap.set(wrong.id,wrong);await assert.rejects(life.attachPayment(o.id,wrong.id),/تطابق/);await life.attachPayment(o.id,payment.id);await life.sync(o.id,'customer',{fulfill:true});assert.equal(shippingCalls,0);assert.equal(shop.view(o.id).status,'paid');assert.equal(data.order(o.id).inventory_state,'sold');await assert.rejects(life.ship(o.id,'customer'),/التجهيز/);
 const r=await request('/api/admin/shop/orders/'+o.id+'/prepare',{},adminCookie);assert.equal(r.status,200,JSON.stringify(await r.clone().json()));assert.equal(shippingCalls,1);assert.equal(shop.view(o.id).status,'shipped');assert.equal(data.amount(life.rowFor(o.id)),3699);assert.equal((await require('../server/customer-ranking').ranking()).total,0);
});
test('unused reservations release once; unresolved payment intents keep stock reserved',async()=>{
 const o=await createFor(body(),crypto.randomUUID()),before=db.prepare("SELECT stock FROM shop_products WHERE id='product'").get().stock;assert.equal(await shop.releaseExpired(o.id,true),true);assert.equal(await shop.releaseExpired(o.id,true),false);assert.equal(db.prepare("SELECT stock FROM shop_products WHERE id='product'").get().stock,before+2);await assert.rejects(life.startIntentPayment(o.id,'1'));
 const pending=await createFor(body(),crypto.randomUUID()),intent=await life.startIntentPayment(pending.id,'1');intents.get(intent.intentId).status='fulfilled';assert.equal(await shop.releaseExpired(pending.id,true),false);assert.equal(data.order(pending.id).inventory_state,'reserved');
 const unpaid=await createFor(body(),crypto.randomUUID());await life.startIntentPayment(unpaid.id,'1');assert.equal(await shop.releaseExpired(unpaid.id,true),true);
});
test('settings cannot open an incomplete store; product edits reject stale inventory version',async()=>{const r=await request('/api/admin/shop/settings',{enabled:true,title:'متجر'},adminCookie);assert.equal(r.status,400);const p=db.prepare("SELECT * FROM shop_products WHERE id='product'").get();const edit={...p,stock:5};const saved=await request('/api/admin/shop/products',edit,adminCookie);assert.equal(saved.status,200);const result=await saved.json();assert.equal(result.products.find(p=>p.id==='product').stock,5);assert.equal(result.inventory.find(p=>p.id==='product').available,5);assert.equal((await(await request('/api/admin/shop',undefined,adminCookie)).json()).inventory.find(p=>p.id==='product').available,5);assert.equal((await request('/api/admin/shop/products',edit,adminCookie)).status,409);});

test('99 SAR bundle includes delivery and tax; webhook confirms payment without the buyer returning',async()=>{
 const prior=data.settings();setSetting('shop_settings',JSON.stringify({...prior,shippingIncluded:true,taxIncluded:true}));expectedPaymentAmount=9900;
 try{
 db.prepare("INSERT INTO shop_products(id,name,image,price,weight,stock,active) VALUES('bundle','باكج ثلاث نكهات','/shop/bundle.jpg',9900,500,2,1)").run();
 const input={...body(),items:[{id:'bundle',quantity:1}],expectedTotal:9900},r=await(await request('/api/shop/quote',{items:input.items,cityId:2})).json();assert.equal(r.shipping,0);assert.equal(r.total,9900);
 const o=await createFor(input,crypto.randomUUID());assert.equal(o.shipping,0);assert.equal(data.order(o.id).shipping_quote,1699);const intent=await life.startIntentPayment(o.id,'1');assert.equal(intent.amountHalalas,9900);
 const a=db.prepare('SELECT * FROM invoice_attempts WHERE order_id=?').get(o.id),p={id:'webhook-'+crypto.randomUUID(),amount:9900,currency:'SAR',status:'paid',refunded:0,metadata:{order_id:o.id,attempt_id:a.attempt_id},source:{type:'creditcard',company:'mada'}};paymentMap.set(p.id,p);setSetting('moyasar_webhook_secret','shop-fixture-webhook-secret');const before=shippingCalls;
 const hook={live:false,secret_token:'shop-fixture-webhook-secret',type:'payment_paid',data:{id:p.id,metadata:p.metadata}};
 assert.equal((await request('/api/webhooks/moyasar',hook,'')).status,200);assert.equal((await request('/api/webhooks/moyasar',hook,'')).status,200);assert.equal(shop.view(o.id).status,'paid');assert.equal(shippingCalls,before);assert.equal(data.order(o.id).inventory_state,'sold');assert.equal(db.prepare("SELECT stock FROM shop_products WHERE id='bundle'").get().stock,1);
 }finally{setSetting('shop_settings',JSON.stringify(prior));expectedPaymentAmount=3699;}
});

test('unsupported SMSA routes never fall back to another carrier or reserve inventory',async()=>{const original=torod.quoteWithoutOrder,before=db.prepare('SELECT count(*) n FROM shop_orders').get().n;try{torod.quoteWithoutOrder=async()=>[rates[1]];const r=await request('/api/shop/quote',{items:body().items,cityId:2});assert.equal(r.status,422);await assert.rejects(createFor(body(),crypto.randomUUID()),/سمسا/);assert.equal(db.prepare('SELECT count(*) n FROM shop_orders').get().n,before);}finally{torod.quoteWithoutOrder=original;}});

test('shop cost settings, recipe, report and reconciliation are admin-only; cost snapshots never leak to buyers',async()=>{
 for(const route of ['/api/admin/shop/accounting','/api/admin/shop/accounting/report','/api/admin/shop/accounting/export'])assert.equal((await request(route,undefined,cookie)).status,401);
 assert.equal((await request('/api/admin/shop/accounting/settings',{version:0},cookie)).status,401);
 const c=require('../server/shop-accounting');
 const settings=await request('/api/admin/shop/accounting/settings',{version:c.settings().version,vatRateBps:1500,orderPackaging4:0,otherPerOrder4:0,feeTaxIncluded:true,fees:{}},adminCookie);assert.equal(settings.status,200);
 const recipe=await request('/api/admin/shop/accounting/products/product',{version:0,components:[{name:'عنصر داخلي',units:3,unitCost4:100000}],packaging4:0},adminCookie);assert.equal(recipe.status,200);
 db.prepare("UPDATE shop_products SET stock=10 WHERE id='product'").run();const o=await createFor(body(),crypto.randomUUID());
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
 const o=await createFor({...body(),metadata:{total_halalas:'1',buyer_name:'spoofed'}},crypto.randomUUID());
 let captured;const original=gw.createMoyasarIntent;
 try{gw.createMoyasarIntent=async input=>{captured=input;return original(input);};await life.startIntentPayment(o.id,'1');}finally{gw.createMoyasarIntent=original;}
 const m=captured.metadata;assert.equal(m.order_number,o.id);assert.equal(m.total_halalas,'3699');assert.equal(m.bundle_quantity,'2');assert.equal(m.weight_grams,'400');assert.equal(m.warehouse,'STORE1');assert.equal(m.sender_address,sender.address);assert.equal(m.delivery_city,'جدة');assert.equal(m.buyer_name,'مستلم اختبار');assert.equal(m.buyer_phone,account.phone);assert.equal(m.carrier,'SMSA');assert.equal(m.provider_order_id,undefined);assert.equal(m.provider_order_reference,torod.numericReference(o.id));assert.equal(m.order_url,'https://shipchat.app/shope/?order='+o.id);
 assert.match(captured.description,/SKU product \| qty 2 \| unit 10.00 SAR/);assert.ok(Object.keys(m).length+2<=30);for(const [k,v]of Object.entries(m)){assert.ok(k.length<=40);assert.equal(typeof v,'string');assert.ok(Array.from(v).length<=500);}
 assert.doesNotMatch(JSON.stringify(captured),/unitCost|packaging4|pi_secret_|عنصر داخلي/);
 const context=require('../server/shop-payment-context'),row=life.rowFor(o.id),saved=data.order(o.id),details=JSON.parse(row.details);details.address='أ'.repeat(600);const long=context.build({...row,details:JSON.stringify(details)},saved);assert.equal(long.metadata.delivery_address.length,500);
});

test('shop unexpected non-mada settlement is held for review and cannot issue a label',async()=>{
 const o=await createFor(body(),crypto.randomUUID());await life.startIntentPayment(o.id,'1');
 const a=db.prepare('SELECT * FROM invoice_attempts WHERE order_id=?').get(o.id),p={id:'visa-'+crypto.randomUUID(),amount:3699,currency:'SAR',status:'paid',refunded:0,metadata:{order_id:o.id,attempt_id:a.attempt_id},source:{type:'creditcard',company:'visa'}};
 paymentMap.set(p.id,p);const before=shippingCalls;await life.attachPayment(o.id,p.id);await life.sync(o.id,'customer',{fulfill:true});assert.equal(life.meta(life.rowFor(o.id)).payment_state,'review');
 const r=await request('/api/admin/shop/orders/'+o.id+'/prepare',{},adminCookie);assert.equal(r.status,409);assert.equal(shippingCalls,before);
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

test('shop filters use immutable product names, exact halalas, status and tracking; labels stay with their orders',async()=>{
 const ops=require('../server/shop-operations');
 const matching=ops.list({product:'منتج اختبار',minTotal:'36.99',maxTotal:'36.99'});assert.ok(matching.total>0);for(const id of matching.ids)assert.equal(data.order(id).total,3699);
 assert.equal(ops.list({product:'منتج غير موجود'}).total,0);assert.ok(ops.list({payment:'pending'}).total>0);assert.equal(ops.list({minTotal:'37',maxTotal:'98'}).total,0);assert.equal(ops.list({product:'%'}).total,0);
 assert.throws(()=>ops.list({minTotal:'1.001'}),/قيمة/);assert.throws(()=>ops.list({minTotal:'99',maxTotal:'1'}),/أقل/);assert.throws(()=>ops.list({status:'fake'}),/حالة/);
 const shipped=db.prepare('SELECT order_id FROM shipments LIMIT 1').get().order_id;assert.equal(ops.list({search:'shop-track'}).ids.includes(shipped),true);
 assert.equal(shop.view(shipped,true).operation.labelAvailable,false);db.prepare('UPDATE shipments SET aws_label=? WHERE order_id=?').run('https://labels.example/fixture.pdf',shipped);assert.equal(ops.list({label:'yes'}).ids.includes(shipped),true);assert.equal(shop.view(shipped,true).operation.labelAvailable,true);
 const r=await request('/api/admin/shop/orders?minTotal=36.99&maxTotal=36.99&product='+encodeURIComponent('منتج اختبار'),undefined,adminCookie);assert.equal(r.status,200);assert.ok((await r.json()).orders.every(o=>o.total===3699));
});
async function paidShopOrder(){db.prepare("UPDATE shop_products SET stock=100 WHERE id='product'").run();const o=await createFor(body(),crypto.randomUUID());await life.startIntentPayment(o.id,'1');const a=db.prepare('SELECT * FROM invoice_attempts WHERE order_id=?').get(o.id),p={id:'bulk-'+crypto.randomUUID(),amount:3699,currency:'SAR',status:'paid',refunded:0,metadata:{order_id:o.id,attempt_id:a.attempt_id},source:{company:'mada',type:'creditcard'}};paymentMap.set(p.id,p);await life.attachPayment(o.id,p.id);return o.id;}
test('bulk fulfillment has partial results, version guards, audit and no manual paid/delivered override',async()=>{
 const ops=require('../server/shop-operations'),a=await paidShopOrder(),b=await createFor(body(),crypto.randomUUID()),before=shippingCalls;
 const r=await request('/api/admin/shop/orders/bulk',{ids:[a,b.id],action:'preparing',versions:{[a]:0,[b.id]:0},note:'اختبار تجهيز'},adminCookie);assert.equal(r.status,200);const results=(await r.json()).results;assert.equal(results[0].ok,true);assert.equal(results[1].ok,false);assert.equal(ops.workflow(a).version,1);assert.equal(ops.workflow(b.id).stage,'pending');assert.equal(shippingCalls,before);
 await assert.rejects(ops.setStage(a,'ready',0),/تغيّرت/);await ops.setStage(a,'ready',1);assert.equal(ops.list({status:'ready'}).ids.includes(a),true);
 assert.equal((await request('/api/admin/shop/orders/bulk',{ids:[a],action:'paid'},adminCookie)).status,400);assert.equal((await request('/api/admin/shop/orders/bulk',{ids:[a],action:'delivered'},adminCookie)).status,400);assert.equal((await request('/api/admin/shop/orders/bulk',{ids:[a,a],action:'sync'},adminCookie)).status,400);
 assert.equal((await request('/api/admin/shop/orders/bulk',{ids:[a],action:'sync'},cookie)).status,401);assert.equal((await request('/api/admin/shop/orders/labels',{ids:[a]},cookie)).status,401);
 assert.equal(db.prepare("SELECT count(*) n FROM order_events WHERE order_id=? AND type='shop_fulfillment'").get(a).n,2);
 await ops.setStage(a,'on_hold',2,'انتظار مراجعة');assert.equal(data.mayShip(a),false);await assert.rejects(ops.issue(a,3),/معلّق/);assert.equal(shippingCalls,before);
 await ops.setStage(a,'ready',3);await ops.issue(a,4);await ops.issue(a,4);assert.equal(shippingCalls,before+1);assert.equal(ops.description(a).status,'issued');await ops.setStage(a,'preparing',4);assert.equal(ops.workflow(a).stage,'preparing');assert.equal(ops.description(a).status,'issued');assert.equal(shippingCalls,before+1);
});
test('same-status provider refresh repairs a late label and exposes it on that order',async()=>{
 const ops=require('../server/shop-operations'),id=await paidShopOrder();await ops.issue(id,0);const original=torod.findOrder,old=JSON.parse(life.rowFor(id).result);
 try{db.prepare('UPDATE checkout_meta SET last_error=? WHERE order_id=?').run('تعذر العثور على الشحنة ضمن صفحات المتابعة المتاحة.',id);torod.findOrder=async()=>({order_id:life.meta(life.rowFor(id)).provider_order_id,tracking_id:old.trackingId,status:old.status,statusArabic:'في الطريق',aws_label:'https://labels.example/late.pdf'});await life.sync(id,'admin');assert.equal(life.details(life.rowFor(id),{admin:true}).lastError,null);assert.equal(JSON.parse(life.rowFor(id).result).awsLabel,'https://labels.example/late.pdf');assert.equal(db.prepare('SELECT aws_label FROM shipments WHERE order_id=?').get(id).aws_label,'https://labels.example/late.pdf');assert.equal(ops.description(id).labelAvailable,true);assert.equal(shop.view(id).trackingStatusAr,'في الطريق');assert.ok(life.details(life.rowFor(id),{admin:true}).lastShippingSync);
  torod.findOrder=async()=>{throw Error('fixture tracking unavailable');};await assert.rejects(life.sync(id,'admin'),/tracking unavailable/);assert.equal(JSON.parse(life.rowFor(id).result).awsLabel,'https://labels.example/late.pdf');
  torod.findOrder=async()=>({order_id:life.meta(life.rowFor(id)).provider_order_id,tracking_id:old.trackingId,status:'Delivered',statusArabic:'تم التوصيل'});await life.sync(id,'admin');assert.equal(life.details(life.rowFor(id),{admin:true}).lastError,null);assert.equal(JSON.parse(life.rowFor(id).result).status,'Delivered');assert.equal(JSON.parse(life.rowFor(id).result).awsLabel,'https://labels.example/late.pdf');
 }finally{torod.findOrder=original;}
});
test('bulk PDF combines original label pages in selected order and fails without a partial file',async()=>{
 const ops=require('../server/shop-operations'),label=require('../server/label'),{PDFDocument}=require('pdf-lib'),original=label.download;
 const ids=db.prepare('SELECT s.order_id FROM shop_orders s JOIN shipments sh ON sh.order_id=s.order_id LIMIT 2').all().map(r=>r.order_id);assert.equal(ids.length,2);
 const make=async size=>{const pdf=await PDFDocument.create();pdf.addPage([size,200]);return Buffer.from(await pdf.save());};const first=await make(100),second=await make(150);
 for(let i=0;i<ids.length;i++)db.prepare('UPDATE shipments SET aws_label=? WHERE order_id=?').run('https://labels.example/'+i+'.pdf',ids[i]);
 try{label.download=async url=>url.endsWith('/0.pdf')?first:second;const r=await request('/api/admin/shop/orders/labels',{ids},adminCookie);assert.equal(r.status,200);assert.match(r.headers.get('content-type'),/application\/pdf/);const merged=await PDFDocument.load(await r.arrayBuffer());assert.equal(merged.getPageCount(),2);assert.equal(merged.getPage(0).getWidth(),100);assert.equal(merged.getPage(1).getWidth(),150);
 label.download=async()=>{throw Error('provider unavailable');};const broken=await request('/api/admin/shop/orders/labels',{ids},adminCookie);assert.equal(broken.status,422);assert.match((await broken.json()).error,/لم يُصدر ملف ناقص/);
 const unpaid=await createFor(body(),crypto.randomUUID());assert.equal((await request('/api/admin/shop/orders/labels',{ids:[ids[0],unpaid.id]},adminCookie)).status,409);
 assert.equal((await request('/api/admin/shop/orders/labels',{ids:[...ids,'not-shop']},adminCookie)).status,404);
 }finally{label.download=original;}
});

test('verified hold starts once, changes quantity without renewal, transfers to an order without a second stock deduction',async()=>{
 const holds=require('../server/shop-holds'),c=customer();db.prepare("UPDATE shop_products SET stock=20 WHERE id='product'").run();
 const before=Date.now(),h=holds.reserve(c,body().items,shop.cart);assert.ok(h.expires_at>=before+299000&&h.expires_at<=Date.now()+300000);assert.equal(db.prepare("SELECT stock FROM shop_products WHERE id='product'").get().stock,18);
 const same=holds.reserve(c,body().items,shop.cart);assert.equal(same.id,h.id);assert.equal(same.expires_at,h.expires_at);
 const changed=holds.reserve(c,[{id:'product',quantity:3}],shop.cart);assert.equal(changed.id,h.id);assert.equal(changed.expires_at,h.expires_at);assert.equal(db.prepare("SELECT stock FROM shop_products WHERE id='product'").get().stock,17);
 assert.throws(()=>holds.reserve(c,[{id:'product',quantity:21}],shop.cart),/الكمية/);assert.equal(holds.active(c.account_id).items,changed.items);assert.equal(holds.active(c.account_id).expires_at,h.expires_at);assert.equal(db.prepare("SELECT stock FROM shop_products WHERE id='product'").get().stock,17);
 holds.reserve(c,body().items,shop.cart);const o=await shop.create(c,body(),crypto.randomUUID());assert.equal(data.order(o.id).release_after,h.expires_at);assert.equal(holds.active(c.account_id).order_id,o.id);assert.equal(db.prepare("SELECT stock FROM shop_products WHERE id='product'").get().stock,18);
 await assert.rejects(shop.create(c,body(),crypto.randomUUID()),/طلب دفع/);assert.equal(db.prepare("SELECT count(*) n FROM shop_orders WHERE account_id=?").get(c.account_id).n,1);
 assert.equal(await shop.releaseExpired(o.id,true),true);assert.equal(await shop.releaseExpired(o.id,true),false);assert.equal(holds.active(c.account_id),undefined);assert.equal(db.prepare("SELECT stock FROM shop_products WHERE id='product'").get().stock,20);
});
test('100 simultaneous verified buyers cannot reserve more than ten units; expiry restores them exactly once',async()=>{
 const holds=require('../server/shop-holds');db.prepare("INSERT INTO shop_products(id,name,price,weight,stock,active) VALUES('race','منتج اختبار التزامن',9900,500,10,1)").run();
 const clients=Array.from({length:100},()=>customer());const cookies=clients.map(c=>{const tok=crypto.randomBytes(32).toString('hex');db.prepare('INSERT INTO customer_sessions VALUES(?,?,?,?,?)').run(crypto.createHash('sha256').update(tok).digest('hex'),c.account_id,Date.now(),Date.now(),Date.now()+600000);return 'shipping-customer='+tok;});
 const responses=await Promise.all(cookies.map((auth,i)=>request('/api/shop/hold',{items:[{id:'race',quantity:1}]},auth,{'X-Forwarded-For':'198.51.100.'+(i+1)})));
 assert.equal(responses.filter(r=>r.status===200).length,10);assert.equal(responses.filter(r=>r.status===409).length,90);assert.equal(db.prepare("SELECT stock FROM shop_products WHERE id='race'").get().stock,0);assert.equal(holds.reserved('race'),10);
 const publicCatalog=await(await request('/api/shop/catalog',undefined,'')).json();assert.equal(publicCatalog.enabled,true);const catalog=publicCatalog.products.find(p=>p.id==='race');assert.equal(catalog.availability,'temporarily_unavailable');assert.equal(catalog.stock,undefined);assert.equal(catalog.reserved,undefined);
 db.prepare("UPDATE shop_holds SET expires_at=? WHERE order_id IS NULL AND items LIKE '%\"race\"%'").run(Date.now()-1);holds.expireDrafts();holds.expireDrafts();assert.equal(db.prepare("SELECT stock FROM shop_products WHERE id='race'").get().stock,10);assert.equal(holds.reserved('race'),0);
 assert.equal((await request('/api/shop/hold',{items:[{id:'race',quantity:1}]},'')).status,401);
});
test('hold duration setting affects new holds only; expired draft and cross-account reload never renew it',async()=>{
 const holds=require('../server/shop-holds'),prior=data.settings(),c=customer();try{
 setSetting('shop_settings',JSON.stringify({...prior,holdMinutes:2}));const h=holds.reserve(c,[{id:'race',quantity:1}],shop.cart);assert.ok(h.expires_at<=Date.now()+120000);
 setSetting('shop_settings',JSON.stringify({...prior,holdMinutes:9}));assert.equal(holds.reserve(c,[{id:'race',quantity:1}],shop.cart).expires_at,h.expires_at);
 const tok=crypto.randomBytes(32).toString('hex');db.prepare('INSERT INTO customer_sessions VALUES(?,?,?,?,?)').run(crypto.createHash('sha256').update(tok).digest('hex'),c.account_id,Date.now(),Date.now(),Date.now()+600000);const auth='shipping-customer='+tok;
 const own=await(await request('/api/shop/hold',undefined,auth)).json();assert.equal(own.hold.expiresAt,h.expires_at);assert.notEqual((await(await request('/api/shop/hold')).json()).hold?.id,h.id);
 db.prepare('UPDATE shop_holds SET expires_at=? WHERE id=?').run(Date.now()-1,h.id);const expired=await(await request('/api/shop/hold',undefined,auth)).json();assert.equal(expired.hold,null);const later=holds.reserve(c,[{id:'race',quantity:1}],shop.cart);assert.notEqual(later.id,h.id);assert.ok(later.expires_at>Date.now()+539000);
 assert.equal((await request('/api/admin/shop/settings',{...prior,holdMinutes:0},adminCookie)).status,400);assert.equal((await request('/api/admin/shop/settings',{...prior,holdMinutes:31},adminCookie)).status,400);
 }finally{setSetting('shop_settings',JSON.stringify(prior));}
});
test('deadline does not release stock until an unused intent is canceled and confirmed; consumed or unreachable intents retain units',async()=>{
 const holds=require('../server/shop-holds');
 const o=await createFor(body(),crypto.randomUUID());await life.startIntentPayment(o.id,'1');db.prepare('UPDATE shop_orders SET release_after=? WHERE order_id=?').run(Date.now()-1,o.id);db.prepare('UPDATE shop_holds SET expires_at=? WHERE order_id=?').run(Date.now()-1,o.id);
 const before=db.prepare("SELECT stock FROM shop_products WHERE id='product'").get().stock;assert.equal(await shop.releaseExpired(o.id),true);assert.equal(db.prepare("SELECT stock FROM shop_products WHERE id='product'").get().stock,before+2);assert.equal(holds.active(data.order(o.id).account_id),undefined);
 const uncertain=await createFor(body(),crypto.randomUUID()),intent=await life.startIntentPayment(uncertain.id,'1');db.prepare('UPDATE shop_orders SET release_after=? WHERE order_id=?').run(Date.now()-1,uncertain.id);db.prepare('UPDATE shop_holds SET expires_at=? WHERE order_id=?').run(Date.now()-1,uncertain.id);const original=gw.cancelMoyasarIntent;
 try{gw.cancelMoyasarIntent=async id=>{intents.get(id).status='fulfilled';};assert.equal(await shop.releaseExpired(uncertain.id),false);}finally{gw.cancelMoyasarIntent=original;}
 assert.equal(data.order(uncertain.id).inventory_state,'reserved');assert.ok(holds.active(data.order(uncertain.id).account_id));
 const attempt=db.prepare('SELECT * FROM invoice_attempts WHERE order_id=?').get(uncertain.id),payment={id:'late-'+crypto.randomUUID(),amount:3699,currency:'SAR',status:'paid',refunded:0,metadata:{order_id:uncertain.id,attempt_id:attempt.attempt_id},source:{company:'mada'}};paymentMap.set(payment.id,payment);await life.attachPayment(uncertain.id,payment.id);assert.equal(data.order(uncertain.id).inventory_state,'sold');assert.equal(holds.active(data.order(uncertain.id).account_id),undefined);assert.equal(await shop.releaseExpired(uncertain.id),false);
 const offline=await createFor(body(),crypto.randomUUID());await life.startIntentPayment(offline.id,'1');const get=gw.getMoyasarIntent;try{gw.getMoyasarIntent=async()=>{throw Error('fixture unavailable');};await assert.rejects(shop.releaseExpired(offline.id,true));assert.equal(data.order(offline.id).inventory_state,'reserved');}finally{gw.getMoyasarIntent=get;}
});

test('inclusive shop tax totals remain exact for one or many bundles, including shipping',()=>{
 const {breakdown}=require('../public/shop/pricing');
 assert.deepEqual(breakdown(9900,0,1500),{subtotalBeforeTax:8609,shippingBeforeTax:0,tax:1291,total:9900,vatRateBps:1500});
 assert.deepEqual(breakdown(19800,0,1500),{subtotalBeforeTax:17217,shippingBeforeTax:0,tax:2583,total:19800,vatRateBps:1500});
 for(let n=1;n<=100;n++){for(const shipping of [0,1699]){const b=breakdown(9900*n,shipping,1500);assert.equal(b.subtotalBeforeTax+b.shippingBeforeTax+b.tax,b.total);assert.equal(b.total,9900*n+shipping);}}
 assert.equal(breakdown(9900,0,null),null);assert.equal(breakdown(9900.5,0,1500),null);assert.equal(breakdown(9900,0,10001),null);assert.equal(breakdown(9900,0,0).tax,0);
});
test('shop tax disclosure uses the order snapshot; admin controls the optional former price',async()=>{
 const accounting=require('../server/shop-accounting'),prior=data.settings(),costs=accounting.settings();
 try{
 setSetting('shop_settings',JSON.stringify({...prior,shippingIncluded:true,taxIncluded:true}));setSetting('shop_accounting',JSON.stringify({...costs,vatRateBps:1500}));
 db.prepare("UPDATE shop_products SET price=9900,compare_at=14900,stock=20 WHERE id='product'").run();
 const o=await createFor({...body(),expectedTotal:19800},crypto.randomUUID());assert.equal(o.taxBreakdown.tax,2583);assert.equal(o.taxBreakdown.subtotalBeforeTax,17217);assert.equal(o.total,19800);
 setSetting('shop_accounting',JSON.stringify({...costs,vatRateBps:500}));assert.equal(shop.view(o.id).taxBreakdown.vatRateBps,1500);assert.equal(shop.view(o.id).taxBreakdown.total,19800);
 const catalog=await(await request('/api/shop/catalog',undefined,'')).json();assert.equal(catalog.vatRateBps,500);assert.equal(catalog.products.find(p=>p.id==='product').compareAt,14900);assert.doesNotMatch(JSON.stringify(o.taxBreakdown),/cost|fee|margin|profit/);
 const p=db.prepare("SELECT * FROM shop_products WHERE id='product'").get(),payload={...p,active:true,compareAt:9900};assert.equal((await request('/api/admin/shop/products',payload,adminCookie)).status,400);
 const saved=await request('/api/admin/shop/products',{...payload,compareAt:15900},adminCookie);assert.equal(saved.status,200);assert.equal((await saved.json()).products.find(p=>p.id==='product').compareAt,15900);
 const next=db.prepare("SELECT * FROM shop_products WHERE id='product'").get();assert.equal((await request('/api/admin/shop/products',{...next,active:true,compareAt:0},adminCookie)).status,200);assert.equal(db.prepare("SELECT compare_at FROM shop_products WHERE id='product'").get().compare_at,0);
 }finally{setSetting('shop_settings',JSON.stringify(prior));setSetting('shop_accounting',JSON.stringify(costs));}
});

test('single-name recipient can review and update an unpaid order without changing its total, inventory or ID',async()=>{
 db.prepare("UPDATE shop_products SET stock=30,price=1000 WHERE id='product'").run();
 const o=await createFor({...body(),address:{...body().address,name:'أحمد'}},crypto.randomUUID());
 const original=torod.updateOrder,stock=db.prepare("SELECT stock FROM shop_products WHERE id='product'").get().stock,deadline=o.reservationExpiresAt;let calls=0;
 torod.updateOrder=async(id,d)=>{calls++;assert.equal(id,'provider-'+o.id);assert.equal(d.recipientName,'سارة');assert.equal(d.cityId,1);assert.equal(d.address,'شارع جديد مبنى 15');};
 try{assert.equal(o.canEditAddress,true);const changed=await shop.updateAddress(account,o.id,{address:{name:'سارة',cityId:1,districtId:11,address:'شارع جديد مبنى 15'},expectedTotal:o.total});assert.equal(changed.id,o.id);assert.equal(changed.total,o.total);assert.equal(changed.reservationExpiresAt,deadline);assert.equal(changed.address.name,'سارة');assert.equal(changed.address.city,'الرياض');assert.equal(changed.addressUpdatePending,false);assert.equal(db.prepare("SELECT stock FROM shop_products WHERE id='product'").get().stock,stock);assert.equal(calls,0);assert.equal(JSON.parse(db.prepare('SELECT details FROM shop_cost_snapshots WHERE order_id=?').get(o.id).details).shippingQuoted,1200);
 await assert.rejects(shop.updateAddress({...account,account_id:'unauthorized'},o.id,{}),/غير موجود/);assert.equal(calls,0);
 await life.startIntentPayment(o.id,'1');assert.equal(shop.view(o.id).canEditAddress,false);await assert.rejects(shop.updateAddress(account,o.id,{address:{name:'سارة',cityId:1,districtId:11,address:'شارع جديد مبنى 15'},expectedTotal:o.total}),/بدء الدفع/);assert.equal(calls,0);
 }finally{torod.updateOrder=original;}
});
test('ambiguous provider address updates persist and block payment until exact-target retry confirms success',async()=>{
 db.prepare("UPDATE shop_products SET stock=30,price=1000 WHERE id='product'").run();const o=await createFor(body(),crypto.randomUUID()),original=torod.updateOrder;
 db.prepare('UPDATE checkout_meta SET provider_order_id=? WHERE order_id=?').run('legacy-provider-order',o.id);
 const b={address:{name:'أحمد',cityId:1,districtId:11,address:'شارع السلام مبنى 12'},expectedTotal:o.total};
 try{torod.updateOrder=async()=>{throw Error('fixture provider timeout');};await assert.rejects(shop.updateAddress(account,o.id,b),/timeout/);assert.equal(shop.view(o.id).addressUpdatePending,true);assert.equal(shop.view(o.id).address.cityId,2);await assert.rejects(life.startIntentPayment(o.id,'1'),/تحديث العنوان/);assert.equal(db.prepare('SELECT count(*) n FROM invoice_attempts WHERE order_id=?').get(o.id).n,0);
 await assert.rejects(shop.updateAddress(account,o.id,{...b,address:{...b.address,address:'عنوان مختلف مبنى 22'}}),/غير محسوم/);
 torod.updateOrder=async()=>({});const updated=await shop.updateAddress(account,o.id,b);assert.equal(updated.addressUpdatePending,false);assert.equal(updated.address.cityId,1);
 }finally{torod.updateOrder=original;}
});
test('address changes reject altered totals, unsupported routes, expired holds and overlapping writes',async()=>{
 db.prepare("UPDATE shop_products SET stock=30,price=1000 WHERE id='product'").run();const o=await createFor(body(),crypto.randomUUID()),original=torod.updateOrder,oldRate=torod.quoteWithoutOrder;
 let calls=0;torod.updateOrder=async()=>{calls++;};const b={address:{name:'أحمد',cityId:1,districtId:11,address:'شارع السلام مبنى 12'},expectedTotal:o.total};
 try{await assert.rejects(shop.updateAddress(account,o.id,{...b,expectedTotal:1}),/إجمال/);torod.quoteWithoutOrder=async()=>[];await assert.rejects(shop.updateAddress(account,o.id,b),/غير متاحة/);torod.quoteWithoutOrder=oldRate;assert.equal(calls,0);await life.locked(o.id,()=>assert.rejects(shop.updateAddress(account,o.id,b),/قيد المعالجة/));
 db.prepare('UPDATE shop_orders SET release_after=? WHERE order_id=?').run(Date.now()-1,o.id);await assert.rejects(shop.updateAddress(account,o.id,b),/انتهاء الحجز/);assert.equal(calls,0);
 }finally{torod.updateOrder=original;torod.quoteWithoutOrder=oldRate;}
});
test('seller information is admin controlled, optional and preserved by old settings clients',async()=>{
 const prior=data.settings();try{let r=await request('/api/admin/shop/settings',{...prior,legalName:'منشأة اختبار',returnPolicy:'نص سياسة معتمد',terms:'',privacyPolicy:'بيانات الاختبار'},adminCookie);assert.equal(r.status,200);let catalog=await(await request('/api/shop/catalog',undefined,'')).json();assert.equal(catalog.information.legalName,'منشأة اختبار');assert.equal(catalog.information.terms,'');r=await request('/api/admin/shop/settings',prior,adminCookie);assert.equal(r.status,200);catalog=await(await request('/api/shop/catalog',undefined,'')).json();assert.equal(catalog.information.returnPolicy,'نص سياسة معتمد');}finally{setSetting('shop_settings',JSON.stringify(prior));}
});

test('OTP server accepts each advertised Saudi phone format without sending a message',()=>{for(const p of ['0550000001','550000001','966550000001','+966550000001'])assert.equal(require('../server/authentica').phone(p),'+966550000001');});

async function confirmedShopPayment(o,status='paid'){
 await life.startIntentPayment(o.id,'1');const a=db.prepare('SELECT * FROM invoice_attempts WHERE order_id=?').get(o.id);
 const p={id:'pay-'+crypto.randomUUID(),amount:o.total,currency:'SAR',status,refunded:0,metadata:{order_id:o.id,attempt_id:a.attempt_id},source:{type:'creditcard',company:'mada'}};
 paymentMap.set(p.id,p);await life.attachPayment(o.id,p.id);return p;
}
test('new shop checkout stays local through address editing and intent; confirmed payment creates one provider order',async()=>{
 db.prepare("UPDATE shop_products SET stock=30,price=1000 WHERE id='product'").run();expectedPaymentAmount=3699;
 const original=torod.createOrder,partners=torod.courierPartners;let creates=0;
 try{
 torod.createOrder=async(d,id)=>{creates++;assert.equal(life.meta(life.rowFor(id)).payment_state,'paid');assert.equal(data.order(id).inventory_state,'sold');assert.equal(d.recipientName,'اسم معدل');return {orderId:'paid-provider-'+id};};
 torod.courierPartners=async()=>{throw Error('Unpaid shop must use orderless quote');};
 const key=crypto.randomUUID(),o=await createFor(body(),key);assert.equal(life.meta(life.rowFor(o.id)).provider_order_id,null);assert.equal(creates,0);assert.equal(life.rowFor(o.id).state,'created');
 await shop.updateAddress(account,o.id,{address:{...body().address,name:'اسم معدل'},expectedTotal:o.total});await life.startIntentPayment(o.id,'1');assert.equal(creates,0);
 await confirmedShopPayment(o);assert.equal(creates,1);assert.equal(life.meta(life.rowFor(o.id)).provider_order_id,'paid-provider-'+o.id);
 await life.sync(o.id);await life.sync(o.id);assert.equal(creates,1);assert.equal((await createFor(body(),key)).id,o.id);assert.equal(creates,1);
 }finally{torod.createOrder=original;torod.courierPartners=partners;}
});
test('failed payment and abandoned checkout never create Torod orders',async()=>{
 db.prepare("UPDATE shop_products SET stock=30 WHERE id='product'").run();expectedPaymentAmount=3699;const original=torod.createOrder;let creates=0;torod.createOrder=async()=>{creates++;throw Error('Unexpected create');};
 try{const abandoned=await createFor(body(),crypto.randomUUID());await shop.releaseExpired(abandoned.id,true);const failed=await createFor(body(),crypto.randomUUID());await confirmedShopPayment(failed,'failed');await life.sync(failed.id);assert.equal(creates,0);assert.equal(life.meta(life.rowFor(failed.id)).provider_order_id,null);}
 finally{torod.createOrder=original;}
});
test('paid provider create timeout preserves payment and stock, recovers reference and never duplicates the create',async()=>{
 db.prepare("UPDATE shop_products SET stock=30 WHERE id='product'").run();expectedPaymentAmount=3699;const original=torod.createOrder,find=torod.findOrder;let creates=0;
 try{torod.createOrder=async()=>{creates++;throw Error('fixture lost create response');};torod.findOrder=async()=>null;
 const o=await createFor(body(),crypto.randomUUID());await confirmedShopPayment(o);assert.equal(creates,1);assert.equal(shop.view(o.id).paymentStatus,'paid');assert.equal(data.order(o.id).inventory_state,'sold');assert.equal(life.meta(life.rowFor(o.id)).shipping_state,'order_unknown');
 await life.sync(o.id);assert.equal(creates,1);assert.equal(await shop.releaseExpired(o.id,true),false);
 torod.findOrder=async(id,reference)=>{assert.equal(reference,torod.numericReference(o.id));return {order_id:'recovered-paid-order'};};
 await life.sync(o.id);assert.equal(creates,1);assert.equal(life.meta(life.rowFor(o.id)).provider_order_id,'recovered-paid-order');assert.equal(life.rowFor(o.id).state,'paid');await life.sync(o.id);assert.equal(creates,1);
 }finally{torod.createOrder=original;torod.findOrder=find;}
});

test('simultaneous payment callbacks cannot create two provider orders; definitive rejection needs admin retry',async()=>{
 db.prepare("UPDATE shop_products SET stock=30 WHERE id='product'").run();expectedPaymentAmount=3699;
 const original=torod.createOrder;let creates=0,entered,release;const started=new Promise(r=>entered=r),gate=new Promise(r=>release=r);
 try{
 torod.createOrder=async(d,id)=>{creates++;entered();await gate;return {orderId:'concurrent-'+id};};
 const o=await createFor(body(),crypto.randomUUID());const first=confirmedShopPayment(o);await started;
 await assert.rejects(life.sync(o.id),/قيد المعالجة/);release();await first;await life.sync(o.id);assert.equal(creates,1);
 torod.createOrder=async()=>{creates++;throw Object.assign(Error('fixture definitive refusal'),{definitiveRejection:true});};
 const rejected=await createFor(body(),crypto.randomUUID());await confirmedShopPayment(rejected);assert.equal(creates,2);assert.equal(life.meta(life.rowFor(rejected.id)).shipping_state,'order_failed');await life.sync(rejected.id,'worker');assert.equal(creates,2);
 torod.createOrder=async(d,id)=>{creates++;return {orderId:'admin-retried-'+id};};await life.sync(rejected.id,'admin');assert.equal(creates,3);assert.equal(shop.view(rejected.id).paymentStatus,'paid');
 }finally{release?.();torod.createOrder=original;}
});
