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

const holds=require('../server/shop-holds'),ops=require('../server/shop-operations'),labels=require('../server/shop-labels');
function client(i){const c=customer(),tok=crypto.randomBytes(32).toString('hex');db.prepare('INSERT INTO customer_sessions VALUES(?,?,?,?,?)').run(crypto.createHash('sha256').update(tok).digest('hex'),c.account_id,Date.now(),Date.now(),Date.now()+600000);return {...c,cookie:'shipping-customer='+tok,ip:'198.18.'+Math.floor(i/250)+'.'+(i%250+1),key:crypto.randomUUID()};}
async function call(c,url,body,headers={}){const start=performance.now(),r=await request(url,body,c.cookie,{'X-Forwarded-For':c.ip,...headers}),json=await r.json();return {status:r.status,json,ms:performance.now()-start};}
const ids=[];let buyers=[];
test('200 concurrent checkout/payment clients preserve stock, identity, retries and capacity',async()=>{
 setSetting('shop_settings',JSON.stringify({...data.settings(),shippingIncluded:true}));db.prepare("UPDATE shop_products SET stock=200,price=9900,weight=1000 WHERE id='product'").run();expectedPaymentAmount=9900;
 let walletReads=0;torod.getWalletBalance=async()=>{walletReads++;await new Promise(r=>setTimeout(r,25));return {wallet_balance:10000,currency:'SAR'};};
 const payload={items:[{id:'product',quantity:1}],address:{name:'أحمد',cityId:2,districtId:22,address:'شارع الاختبار 1'},expectedTotal:9900};buyers=Array.from({length:200},(_,i)=>client(i));
 const metrics={};async function burst(name,fn){const start=performance.now(),rows=await Promise.all(buyers.map(fn));assert.ok(rows.every(r=>r.status===200),name+': '+JSON.stringify(rows.filter(r=>r.status!==200).slice(0,3)));const timings=rows.map(r=>r.ms).sort((a,b)=>a-b);metrics[name]={count:rows.length,ms:Math.round(performance.now()-start),p95Ms:Math.round(timings[189])};return rows;}
 await burst('hold',c=>call(c,'/api/shop/hold',{items:payload.items},{'X-Forwarded-For':'198.19.1.1'}));assert.equal(holds.metrics()[0].available,0);assert.equal(holds.metrics()[0].reserved,200);
 const rejected=await Promise.all(Array.from({length:20},(_,i)=>call(client(200+i),'/api/shop/hold',{items:payload.items})));assert.ok(rejected.every(r=>r.status===409));
 await burst('quote',c=>call(c,'/api/shop/quote',{items:payload.items,cityId:2}));
 const orders=await burst('create',c=>call(c,'/api/shop/orders',payload,{'Idempotency-Key':c.key}));orders.forEach((r,i)=>{ids.push(r.json.order.id);buyers[i].id=r.json.order.id;assert.match(r.json.order.id,/^shop[0-9]{10}$/);});assert.equal(new Set(ids).size,200);
 await burst('retry',c=>call(c,'/api/shop/orders',payload,{'Idempotency-Key':c.key}));assert.equal(db.prepare('SELECT count(*) n FROM shop_orders').get().n,200);assert.equal(holds.metrics()[0].reserved,200);
 await burst('intent',c=>call(c,'/api/shop/orders/'+c.id+'/intent',{}));
 for(const c of buyers){const a=db.prepare('SELECT * FROM invoice_attempts WHERE order_id=?').get(c.id);c.payment='volume-'+c.id;paymentMap.set(c.payment,{id:c.payment,amount:9900,currency:'SAR',status:'paid',refunded:0,metadata:{order_id:c.id,attempt_id:a.attempt_id},source:{type:'creditcard',company:'mada'}});}
 await burst('paid',c=>call(c,'/api/shop/orders/'+c.id+'/attach',{paymentId:c.payment}));await burst('duplicatePaid',c=>call(c,'/api/shop/orders/'+c.id+'/attach',{paymentId:c.payment}));
 const inventory=holds.metrics()[0];assert.equal(inventory.available,0);assert.equal(inventory.reserved,0);assert.equal(inventory.sold,200);assert.equal(shippingCalls,0);assert.equal(ops.list({orderScope:'paid',pageSize:50}).total,200);
 const catalog=await(await request('/api/shop/catalog',undefined,'',{'X-Forwarded-For':'198.19.0.1'})).json();assert.equal(catalog.products[0].availability,'sold_out');
 console.log('SHOP_VOLUME_METRICS '+JSON.stringify({clients:200,walletReads,metrics,inventory,peakMemoryMiB:Math.ceil(process.resourceUsage().maxRSS/1024)}));
});
test('restock receipt reopens selling once; oversubscription and expired drafts cannot change sold stock',async()=>{
 const recovery=require('../server/shop-recovery');recovery.addBatch({id:'volume-opening-200-units',productId:'product',kind:'opening',quantity:200,unitCost4:330000,note:'اختبار الرصيد الافتتاحي'});
 const receipt={id:'volume-receipt-50-units',productId:'product',kind:'purchase',quantity:50,unitCost4:330000,note:'اختبار إضافة دفعة',productVersion:db.prepare("SELECT version FROM shop_products WHERE id='product'").get().version};recovery.addBatch(receipt);recovery.addBatch(receipt);assert.equal(holds.metrics()[0].available,50);
 const catalog=await(await request('/api/shop/catalog',undefined,'',{'X-Forwarded-For':'198.19.0.2'})).json();assert.equal(catalog.products[0].availability,'available');
 const clients=Array.from({length:200},(_,i)=>client(500+i));const results=await Promise.all(clients.map(c=>call(c,'/api/shop/hold',{items:[{id:'product',quantity:1}]})));assert.equal(results.filter(r=>r.status===200).length,50);assert.equal(results.filter(r=>r.status===409).length,150);assert.equal(holds.metrics()[0].available,0);
 db.prepare("UPDATE shop_holds SET expires_at=? WHERE state='active' AND order_id IS NULL").run(Date.now()-1);holds.expireDrafts();holds.expireDrafts();assert.equal(holds.metrics()[0].available,50);assert.equal(holds.metrics()[0].sold,200);assert.equal(holds.metrics()[0].reserved,0);
});
test('mixed quantities atomically consume only actual units across 200 buyers',async()=>{
 db.prepare("INSERT INTO shop_products(id,name,price,weight,stock,active) VALUES('mixed','اختبار كميات',9900,1000,200,1)").run();const clients=Array.from({length:200},(_,i)=>({...client(900+i),quantity:i%3+1}));const results=await Promise.all(clients.map(c=>call(c,'/api/shop/hold',{items:[{id:'mixed',quantity:c.quantity}]})));
 const won=results.reduce((n,r,i)=>n+(r.status===200?clients[i].quantity:0),0),inventory=holds.metrics().find(p=>p.id==='mixed');assert.equal(won,200);assert.equal(inventory.available,0);assert.equal(inventory.reserved,200);assert.ok(results.every(r=>[200,409].includes(r.status)));
});
test('50-waybill PDF, explicit printed confirmation, reprints and filters preserve an auditable workflow',async()=>{
 const setup=await request('/api/admin/setup',{password:'shop-volume-test-password',setupToken:'shop-fixture'},'');adminCookie=setup.headers.get('set-cookie').split(';')[0];const chosen=ids.slice(0,50);
 let batch=await ops.bulk({ids:chosen,action:'preparing',versions:Object.fromEntries(chosen.map(id=>[id,0]))});assert.ok(batch.every(r=>r.ok));assert.equal(ops.list({orderScope:'paid',status:'preparing'}).total,50);assert.equal(ops.list({orderScope:'paid'}).summary.new,150);
 for(const id of chosen)db.prepare('INSERT INTO shipments(order_id,tracking_id,aws_label) VALUES(?,?,?)').run(id,'track-'+id,'https://labels.example/'+id+'.pdf');
 const {PDFDocument}=require('pdf-lib'),label=require('../server/label'),original=label.download,pdf=await PDFDocument.create();pdf.addPage([100,150]);const bytes=Buffer.from(await pdf.save());
 try{label.download=async()=>bytes;const r=await request('/api/admin/shop/orders/labels',{ids:chosen},adminCookie);assert.equal(r.status,200);assert.equal((await PDFDocument.load(await r.arrayBuffer())).getPageCount(),50);assert.equal(ops.list({orderScope:'paid',printing:'exported',pageSize:50}).total,50);assert.equal(ops.list({printing:'printed'}).total,0);
  const printing=Object.fromEntries(chosen.map(id=>[id,labels.state(id)]));const marked=await request('/api/admin/shop/orders/bulk',{ids:chosen,action:'printed',printing},adminCookie);assert.equal(marked.status,200);assert.ok((await marked.json()).results.every(r=>r.ok));assert.equal(ops.list({printing:'printed'}).total,50);assert.equal(ops.list({printing:'unprinted'}).total,0);
  await ops.print(chosen);assert.ok(chosen.every(id=>labels.state(id).printedAt));assert.equal(labels.state(chosen[0]).exports,2);
  label.download=async()=>{throw Error('fixture missing label');};await assert.rejects(ops.print(chosen));assert.equal(labels.state(chosen[0]).exports,2);
  const old=labels.state(chosen[0]);db.prepare('UPDATE shipments SET aws_label=? WHERE order_id=?').run('https://labels.example/replaced.pdf',chosen[0]);assert.equal(labels.state(chosen[0]).printedAt,null);assert.throws(()=>labels.confirm(chosen[0],{...old,printed:true}),/تغيرت/);assert.equal(ops.list({printing:'unprinted'}).total,1);
  assert.equal((await request('/api/admin/shop/orders/bulk',{ids:chosen,action:'printed',printing},cookie)).status,401);
 }finally{label.download=original;}
});

test('200 new buyers can verify concurrently, retry safely and read accounts behind NAT without relaxing SMS protections',async()=>{
 const otp=require('../server/authentica'),realFetch=global.fetch;let sends=0,verifies=0;
 global.fetch=async(url,options)=>{if(String(url).startsWith('http://127.0.0.1:'))return realFetch(url,options);assert.ok(String(url).startsWith('https://api.authentica.sa/api/v2/'));const body=JSON.parse(options.body||'{}');if(String(url).endsWith('/send-otp')){sends++;return new Response(JSON.stringify({success:true}));}if(String(url).endsWith('/verify-otp')){verifies++;return new Response(JSON.stringify({status:body.otp==='123456'}));}assert.ok(String(url).endsWith('/balance'));return new Response(JSON.stringify({success:true,data:{balance:1000}}));};
 try{
  await otp.save({token:'fixture-volume-otp-token',templateId:1,dailyLimit:500,phoneDailyLimit:10,enabled:false});setSetting('authentica_tested','true');await otp.save({templateId:1,dailyLimit:500,phoneDailyLimit:10,enabled:true});
  const fresh=await Promise.all(Array.from({length:220},async(_,i)=>{const ip='198.51.'+Math.floor(i/200)+'.'+(i%200+1),r=await request('/api/customer/session',undefined,'',{'X-Forwarded-For':ip});return {ip,cookie:r.headers.get('set-cookie').split(';')[0],number:'558'+String(i).padStart(6,'0'),key:crypto.randomUUID()};}));
  const sent=await Promise.all(fresh.map(c=>call(c,'/api/customer/otp/send',{phone:c.number,requestId:c.key})));assert.ok(sent.every(r=>r.status===200));assert.equal(sends,220);
  const replay=await call(fresh[0],'/api/customer/otp/send',{phone:fresh[0].number,requestId:fresh[0].key});assert.equal(replay.status,200);assert.equal(sends,220);
  assert.equal((await call({...fresh[0],ip:'203.0.113.1'},'/api/customer/otp/send',{phone:fresh[0].number,requestId:crypto.randomUUID()})).status,429);assert.equal(sends,220);
  const logins=await Promise.all(fresh.slice(0,200).map(async(c,i)=>{const r=await request('/api/customer/otp/verify',{challengeId:sent[i].json.challengeId,otp:'123456'},c.cookie,{'X-Forwarded-For':c.ip});assert.equal(r.status,200);return {...c,cookie:r.headers.get('set-cookie').split(';')[0]};}));assert.equal(verifies,200);
  const profiles=await Promise.all(logins.map(c=>call({...c,ip:'198.19.2.1'},'/api/account')));assert.ok(profiles.every(r=>r.status===200));
  setSetting('authentica_daily_limit',230);
  const nearCap=await Promise.all(Array.from({length:20},(_,i)=>call({cookie:'',ip:'203.0.113.'+(i+10)},'/api/customer/otp/send',{phone:'557'+String(i).padStart(6,'0'),requestId:crypto.randomUUID()})));assert.equal(nearCap.filter(r=>r.status===200).length,10);assert.equal(nearCap.filter(r=>r.status===429).length,10);assert.equal(sends,230);assert.equal(db.prepare('SELECT count(*) n FROM otp_events').get().n,230);
 }finally{global.fetch=realFetch;}
});

test('box-count filters compose with printing and status before pagination; print versions cover only selected orders',async()=>{
 for(let i=0;i<ids.length;i++)db.prepare('UPDATE shop_orders SET items=? WHERE order_id=?').run(JSON.stringify([{id:'product',name:'باكج اختبار',quantity:i%3+1,price:9900}]),ids[i]);
 assert.equal(ops.list({boxCount:'2',orderScope:'paid',pageSize:50}).total,67);assert.equal(ops.list({boxCount:'2',orderScope:'paid',pageSize:50}).ids.length,50);assert.equal(ops.list({boxCount:'2',pageSize:50,page:2}).ids.length,17);
 assert.equal(ops.list({boxCount:'2',status:'preparing',printing:'printed'}).total,17);assert.equal(ops.list({boxCount:'1',printing:'unprinted'}).total,1);
 for(const boxCount of ['0','-1','1.5','abc','100001',"1 OR 1=1"])assert.throws(()=>ops.list({boxCount}),/عدد بوكسات/);
 const original=db.prepare('SELECT items FROM shop_orders WHERE order_id=?').get(ids[199]).items;db.prepare('UPDATE shop_orders SET items=? WHERE order_id=?').run(JSON.stringify([{id:'product',quantity:1},{id:'mixed',quantity:1}]),ids[199]);assert.ok(ops.list({boxCount:2,search:ids[199]}).ids.includes(ids[199]));db.prepare('UPDATE shop_orders SET items=? WHERE order_id=?').run(original,ids[199]);
 const label=require('../server/label'),download=label.download,{PDFDocument}=require('pdf-lib'),pdf=await PDFDocument.create();pdf.addPage([100,150]);const bytes=Buffer.from(await pdf.save());try{label.download=async()=>bytes;const r=await request('/api/admin/shop/orders/labels',{ids:[ids[0]]},adminCookie);assert.equal(r.status,200);assert.deepEqual(JSON.parse(r.headers.get('x-shop-print-versions')),{[ids[0]]:labels.state(ids[0]).version});assert.equal((await PDFDocument.load(await r.arrayBuffer())).getPageCount(),1);}finally{label.download=download;}
 const filtered=await request('/api/admin/shop/orders?orderScope=paid&boxCount=3&pageSize=50',undefined,adminCookie);assert.equal(filtered.status,200);assert.equal((await filtered.json()).total,66);
});
