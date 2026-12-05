'use strict';
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shipping-test-'));
process.env.DB_PATH = path.join(dir, 'app.db');
process.env.APP_MODE = 'test';
process.env.APP_REVISION = 'test-revision';
process.env.ADMIN_SETUP_TOKEN = 'test-only-setup-token';
const app = require('../server/app');
const { db } = require('../server/db');
const server = app.listen(0, '127.0.0.1');
const ready = new Promise(resolve => server.once('listening', resolve));
let adminToken;
async function request(route, body, headers = {}) {
  await ready;
  return fetch(`http://127.0.0.1:${server.address().port}${route}`, {
    ...(body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }),
    headers: { 'Content-Type': 'application/json', ...headers },
  });
}
after(async () => {
  await new Promise(resolve => server.close(resolve));
  db.close();
  fs.rmSync(dir, { recursive: true });
});
test('health exposes the deployed revision and the homepage loads', async () => {
  const health = await (await request('/api/health')).json();
  assert.equal(health.ok, true);
  assert.equal(health.revision, 'test-revision');
  assert.equal(health.mode, 'test');
  const home = await request('/');
  assert.equal(home.status, 200);
  assert.match(await home.text(), /منصة الشحن/);
});
test('short admin passwords are rejected without creating an account or session', async () => {
  for (const password of ['', '12345']) {
    const response = await request('/api/admin/setup', { password }, { 'x-setup-token': process.env.ADMIN_SETUP_TOKEN });
    assert.notEqual(response.status, 200);
    assert.match((await response.json()).error, /6 أحرف على الأقل/);
    assert.equal(db.prepare('SELECT count(*) AS n FROM admin_auth').get().n, 0);
    assert.equal(db.prepare('SELECT count(*) AS n FROM admin_sessions').get().n, 0);
  }
});
test('first admin requires the private setup token and can only be created once', async () => {
  const body = { password: 'test-password-not-a-real-secret' };
  assert.equal((await request('/api/admin/setup', body)).status, 403);
  assert.equal((await request('/api/admin/setup', body, { 'x-setup-token': 'incorrect' })).status, 403);
  const setup = await request('/api/admin/setup', body, { 'x-setup-token': process.env.ADMIN_SETUP_TOKEN });
  assert.equal(setup.status, 200);
  adminToken = (await setup.json()).token;
  assert.ok(adminToken);
  assert.equal((await request('/api/admin/setup', body, { 'x-setup-token': process.env.ADMIN_SETUP_TOKEN })).status, 409);
  assert.equal((await request('/api/admin/login', body)).status, 200);
});
test('admin settings require authentication and persist across a new process', async () => {
  assert.equal((await request('/api/admin/settings')).status, 401);
  const saved = await request('/api/admin/settings', { marginValue: 12 }, { 'x-admin-token': adminToken });
  assert.equal(saved.status, 200);
  assert.equal((await saved.json()).marginValue, 12);
  const persisted = execFileSync(process.execPath, ['-e', 'const {db,getSetting}=require("./server/db"); console.log(getSetting("margin_value")); db.close();'], { env: process.env, encoding: 'utf8' });
  assert.equal(persisted.trim(), '12');
});
test('invalid address codes are rejected without contacting a shipping provider', async () => {
  assert.equal((await request('/api/address/lookup?shortAddress=invalid')).status, 400);
});
test('cash on delivery is rejected before contacting the shipping provider', async () => {
  const response = await request('/api/orders', {
    recipientName: 'Test recipient', recipientPhone: '0500000000',
    cityId: 3, districtId: 1, address: 'Test address', itemDescription: 'Test item',
    orderTotal: 100, weightKg: 1, payment: 'COD',
  });
  assert.notEqual(response.status, 200);
  assert.match((await response.json()).error, /الدفع مسبق فقط/);
});

test('sender pickup, private ownership, server pricing and one-time fulfillment survive hostile requests', async () => {
  const originalFetch = global.fetch;
  const calls = [], invoices = new Map();
  let orderSeq = 0, paymentSeq = 0, ships = 0, rejectOrder=false, rejectPayment=false, ambiguousPayment=false;
  process.env.TOROD_CLIENT_ID = 'isolated-client';
  process.env.TOROD_CLIENT_SECRET = 'isolated-secret';
  process.env.MOYASAR_SECRET_KEY = 'sk_test_isolated';
  const response = data => new Response(JSON.stringify(data), { status: 200, headers: { 'Content-Type': 'application/json' } });
  global.fetch = async (url, options = {}) => {
    if (String(url).startsWith('http://127.0.0.1:')) return originalFetch(url, options);
    const u = new URL(url), fields = options.body instanceof FormData ? Object.fromEntries(options.body) : JSON.parse(options.body || '{}');
    calls.push({ path: u.pathname, fields });
    if (u.hostname === 'demo.stage.torod.co') {
      if (u.pathname.endsWith('/regions')) return response({ data: [{ region_id: 1, region_name_ar: 'Region' }] });
      if (u.pathname.endsWith('/cities')) return response({ data: [{ id: 3, city_name_ar: 'Riyadh' }, { id: 4, city_name_ar: 'Jeddah' }] });
      if (u.pathname.endsWith('/districts')) return response({ data: [{ id: 1, name_ar: 'District A' }, { id: 2, name_ar: 'District B' }] });
      if (u.pathname.endsWith('/token')) return response({ data: { bearer_token: 'isolated-token' } });
      if (u.pathname.endsWith('/create/address')) return response({ status: true, data: { warehouse: fields.warehouse } });
      if (u.pathname.endsWith('/order/create')) {
        assert.match(fields.order_id,/^sh[0-9]{10}$/);assert.equal(fields.reference_id,fields.order_id);
        if(rejectOrder)return new Response(JSON.stringify({message:'rejected fixture order'}),{status:422});
        return response({ data: { order_id: 'provider-' + ++orderSeq } });
      }
      if (u.pathname.endsWith('/courier/partners')) return response({ data: [{ id: 7, name: 'Carrier', rate: 20 }] });
      if (u.pathname.endsWith('/order/ship/process')) { ships++; await new Promise(r => setTimeout(r, 20)); return response({ data: { tracking_id: 'tracking-' + fields.order_id, aws_label: 'https://labels.example/waybill.pdf' } }); }
    }
    if (u.hostname === 'api.moyasar.com') {
      if (options.method === 'POST') {
        if(rejectPayment)return new Response(JSON.stringify({message:'invalid request'}),{status:422});
        if(ambiguousPayment)throw new Error('provider timeout');
        const id = 'payment-' + ++paymentSeq;
        const value = { id, status: 'initiated', amount: fields.amount, currency: fields.currency, url: 'https://payments.example/' + id };
        invoices.set(id, value); return response(value);
      }
      const value = invoices.get(u.pathname.split('/').pop());
      if (value) return response(value);
    }
    throw new Error('Unexpected external request in isolated test: ' + u.pathname);
  };
  try {
    const body = {
      senderName: 'Sender One', senderPhone: '0500000001', senderEmail: 'sender@example.test',
      senderCity: 'Riyadh', senderDistrict: 'District A', senderCityId: 3, senderDistrictId: 1, senderAddress: 'Sender street 10',
      recipientName: 'Recipient One', recipientPhone: '0500000002', email: 'recipient@example.test',
      city: 'Jeddah', district: 'District B', cityId: 4, districtId: 2, address: 'Recipient street 20',
      itemDescription: 'A parcel', orderTotal: 100, weightKg: 1, noOfBox: 1, payment: 'Prepaid',
    };
    assert.equal((await request('/api/orders', { ...body, senderName: '' })).status, 400);
    assert.equal(calls.length, 0);
    const created = await request('/api/orders', { ...body, orderNumber:'sh9999999999', sender: { name: 'Forged nested sender' } });
    assert.equal(created.status, 200);
    const cookie = created.headers.get('set-cookie').split(';')[0];
    const headers = { Cookie: cookie };
    const createdData = await created.json(), id = createdData.orderId;
    assert.equal(createdData.orderNumber,'sh0000000001');
    assert.equal(calls.find(c=>c.path.endsWith('/order/create')).fields.order_id,createdData.orderNumber);
    assert.equal((await (await request('/api/orders/'+id,undefined,headers)).json()).orderNumber,createdData.orderNumber);
    const pickup = calls.find(c => c.path.endsWith('/create/address')).fields;
    assert.equal(pickup.contact_name, body.senderName);
    assert.equal(pickup.phone_number, body.senderPhone);
    assert.equal(pickup.type, 'normal');
    assert.ok(pickup.locate_address.includes(body.senderAddress));
    assert.equal((await request('/api/couriers', { orderId: id })).status, 404);
    const quotes = await (await request('/api/couriers', { orderId: id, warehouse: 'ATTACKER' }, headers)).json();
    assert.equal(calls.find(c => c.path.endsWith('/courier/partners')).fields.warehouse, pickup.warehouse);
    const q = quotes.couriers[0];
    assert.equal(q.priceSar, 22.4); // Existing configured 12% margin.
    const pay = await (await request('/api/invoices/moyasar', { orderId: id, courierPartnerId: 7, amountSar: 0.01 }, headers)).json();
    assert.equal(invoices.get(pay.id).amount, 2240);
    assert.equal((await request('/api/invoices/moyasar/' + pay.id)).status, 404);
    assert.equal((await request('/api/invoices/moyasar/..%2Fpayments', undefined, headers)).status, 404);
    assert.equal((await request('/api/shipments')).status, 200);
    const shipBody = { orderId: id, courierPartnerId: 7, gateway: 'moyasar', paymentId: pay.id, warehouse: 'ATTACKER', recipientName: '<img src=x onerror=alert(1)>', quotedPriceSar: 0.01 };
    assert.equal((await request('/api/ship', shipBody)).status, 404);
    assert.equal((await request('/api/ship', shipBody, headers)).status, 400);
    const invoice = invoices.get(pay.id); invoice.status = 'paid'; invoice.currency = 'USD';
    assert.equal((await request('/api/ship', shipBody, headers)).status, 400);
    invoice.currency = 'SAR'; invoice.amount = 1;
    assert.equal((await request('/api/ship', shipBody, headers)).status, 400);
    invoice.amount = 2240;
    const raced = await Promise.all([request('/api/ship', shipBody, headers), request('/api/ship', shipBody, headers)]);
    assert.deepEqual(raced.map(r => r.status).sort(), [200, 409]);
    assert.equal(ships, 1);
    assert.equal((await request('/api/ship', shipBody, headers)).status, 200);
    assert.equal(ships, 1);
    assert.equal(calls.find(c => c.path.endsWith('/order/ship/process')).fields.warehouse, pickup.warehouse);
    const privateList = await (await request('/api/shipments', undefined, headers)).json();
    assert.equal(privateList.shipments.length, 1);
    assert.equal(privateList.shipments[0].recipient_name, body.recipientName);
    assert.equal(privateList.shipments[0].price_sar, 22.4);
    assert.deepEqual((await (await request('/api/shipments')).json()).shipments, []);
    const second = await request('/api/orders', { ...body, senderName: 'Sender Two', senderAddress: 'Another street 30' });
    const h2 = { Cookie: second.headers.get('set-cookie').split(';')[0] };
    const secondData = await second.json(), id2 = secondData.orderId;
    assert.equal(secondData.orderNumber,'sh0000000002');
    await request('/api/couriers', { orderId: id2 }, h2);
    assert.notEqual(calls.filter(c => c.path.endsWith('/create/address'))[1].fields.warehouse, pickup.warehouse);
    assert.equal((await request('/api/ship', { ...shipBody, orderId: id2 }, h2)).status, 400);
    assert.equal((await request('/api/couriers', { orderId: id }, h2)).status, 404);
    assert.equal((await request('/api/charges/tap', { orderId:id2,courierPartnerId:7 }, h2)).status,404);
    assert.equal((await request('/api/admin/tap', undefined, {'x-admin-token':adminToken})).status,404);
    const secondPay=await (await request('/api/invoices/moyasar',{orderId:id2,courierPartnerId:7},h2)).json();
    invoices.get(secondPay.id).status='expired';
    const terminal=await (await request('/api/invoices/moyasar',{orderId:id2,courierPartnerId:7},h2)).json();
    assert.equal(terminal.requiresReview,true);
    assert.equal(terminal.id,secondPay.id);
    assert.equal(paymentSeq,2,'no second payment created for expired invoice');
    const review=await (await request('/api/admin/orders/review',undefined,{'x-admin-token':adminToken})).json();
    assert.ok(review.orders.some(o=>o.id===id2));
    assert.equal((await request('/api/ship',{orderId:id2,courierPartnerId:7,gateway:'moyasar',paymentId:secondPay.id},h2)).status,409);
    assert.equal((await request('/api/orders/'+id,undefined,h2)).status,404);
    assert.equal((await request('/api/orders/'+id+'/label',undefined,h2)).status,404);
    assert.equal((await request('/api/orders/'+id+'/label',undefined,headers)).status,409,'unverified label branding blocks customer download');
    assert.match(privateList.shipments[0].aws_label,/^\/api\/orders\/.+\/label$/);
    assert.equal(privateList.shipments[0].tracking_url,'');
    assert.equal(q.basePriceSar,undefined);assert.equal(q.feePolicy,undefined);
    assert.deepEqual((await (await request('/api/orders')).json()).orders,[]);
    const third = await request('/api/orders', body, headers);
    const id3 = (await third.json()).orderId;
    await request('/api/couriers', { orderId: id3 }, headers);
    delete process.env.MOYASAR_SECRET_KEY;
    assert.equal((await request('/api/invoices/moyasar', { orderId: id3, courierPartnerId: 7 }, headers)).status, 400);
    assert.equal(db.prepare('SELECT state FROM customer_orders WHERE id=?').get(id3).state, 'created', 'missing configuration must not reserve a payment');
    process.env.MOYASAR_SECRET_KEY = 'sk_test_isolated';
    rejectPayment=true;
    assert.equal((await request('/api/invoices/moyasar',{orderId:id3,courierPartnerId:7},headers)).status,422);
    assert.equal(db.prepare('SELECT state FROM customer_orders WHERE id=?').get(id3).state,'created');
    rejectPayment=false;ambiguousPayment=true;
    assert.equal((await request('/api/invoices/moyasar',{orderId:id3,courierPartnerId:7},headers)).status,400);
    assert.equal(db.prepare('SELECT state FROM customer_orders WHERE id=?').get(id3).state,'payment_creating');
    ambiguousPayment=false;
    assert.equal((await request('/api/invoices/moyasar',{orderId:id3,courierPartnerId:7},headers)).status,409);
    const financial=await (await request('/api/admin/shipments',undefined,{'x-admin-token':adminToken})).json();
    assert.equal(financial.shipments[0].financial.costSar,20);
    assert.equal(financial.shipments[0].financial.profitSar,null,'unknown fees are not silently zero');
    assert.equal(financial.shipments[0].sender.name,body.senderName);
    assert.equal(financial.shipments[0].order_number,'sh0000000001');
    const search=await (await request('/api/admin/shipments?search=sh0000000001',undefined,{'x-admin-token':adminToken})).json();
    assert.equal(search.total,1);
    assert.equal(privateList.shipments[0].order_number,'sh0000000001');
    rejectOrder=true;assert.equal((await request('/api/orders',body,headers)).status,422);rejectOrder=false;
    const afterFailure=await (await request('/api/orders',body,headers)).json();
    assert.equal(afterFailure.orderNumber,'sh0000000005','failed attempts are reserved and never recycled');
    assert.equal((await request('/api/admin/shipments')).status,401);

  } finally { global.fetch = originalFetch; }
});

test('carrier sale rules and payment fee snapshots stay private, validated and financially consistent',async()=>{
  const pricing=require('../server/pricing');
  const headers={'x-admin-token':adminToken};
  assert.equal((await request('/api/admin/fees',{mada:{percent:1,fixed:1},taxIncluded:true,taxPercent:0})).status,401);
  assert.equal((await request('/api/admin/fees',{mada:{percent:-1,fixed:1},taxIncluded:true,taxPercent:0},headers)).status,400);
  assert.equal((await request('/api/admin/couriers/7/pricing',{type:'percent',value:25},headers)).status,200);
  await request('/api/admin/fees',{mada:{percent:1,fixed:1},visa:{percent:2,fixed:1},mastercard:{percent:3,fixed:1},taxIncluded:false,taxPercent:15},headers);
  const quote=pricing.applyPricing([{partnerId:7,name:'Carrier',rate:20}])[0];
  assert.equal(quote.priceSar,25);
  await request('/api/admin/fees',{mada:{percent:99,fixed:99},taxIncluded:true,taxPercent:0},headers);
  assert.deepEqual(pricing.financials(quote,{raw:{payments:[{status:'paid',source:{company:'mada'}}]}}),{costSar:20,saleSar:25,feeSar:1.44,profitSar:3.56,feeSource:'configured_estimate',network:'mada',percent:1,fixed:1,taxIncluded:false,taxPercent:15});
  const provider=pricing.financials(quote,{raw:{payments:[{status:'paid',fee:200,source:{company:'mada'}}]}});
  assert.equal(provider.feeSar,2);assert.equal(provider.profitSar,3);assert.equal(provider.feeSource,'provider_estimate');
  await request('/api/admin/couriers/7/pricing',{type:'fixed',value:5},headers);
  assert.equal(pricing.applyPricing([{partnerId:7,rate:30}])[0].priceSar,35);
  await request('/api/admin/couriers/7/pricing',{type:'sale',value:40},headers);
  assert.equal(pricing.applyPricing([{partnerId:7,rate:30}])[0].priceSar,40);
  await request('/api/admin/couriers/7/pricing',{type:'sale',value:40,enabled:false},headers);
  assert.equal(pricing.applyPricing([{partnerId:7,rate:30}]).length,0);
  assert.equal((await request('/api/admin/settings',{marginValue:-20},headers)).status,400);
  await request('/api/admin/settings',{disabledCouriers:['Legacy Carrier']},headers);
  assert.equal(pricing.applyPricing([{partnerId:8,name:'الشركة',providerName:'Legacy Carrier',rate:20}]).length,0,'legacy English-name exclusions survive Arabic display names');
});

test('label proxy rejects private and encoded destinations and pins public DNS across redirects',async()=>{
  const {download,publicIPv4}=require('../server/label');
  for(const ip of ['127.0.0.1','10.1.2.3','169.254.169.254','172.16.0.1','192.168.1.1','100.64.0.1','::1','224.0.0.1'])assert.equal(publicIPv4(ip),false);
  assert.equal(publicIPv4('8.8.8.8'),true);
  for(const url of ['http://example.com/a.pdf','https://user:pass@example.com/a.pdf','https://example.com:444/a.pdf'])await assert.rejects(download(url));
  const dns=require('node:dns').promises,https=require('node:https'),{EventEmitter}=require('node:events');
  const oldLookup=dns.lookup,oldGet=https.get;let mode='pdf',getCalls=0;
  dns.lookup=async host=>[{address:host==='private.test'||host==='127.0.0.1'?'127.0.0.1':'8.8.8.8',family:4}];
  https.get=(url,opts,cb)=>{
    getCalls++;opts.lookup(url.hostname,{all:true},(e,result)=>assert.equal(result[0].address,'8.8.8.8'));
    const req=new EventEmitter();req.destroy=e=>req.emit('error',e);
    process.nextTick(()=>{
      const res=new EventEmitter();res.headers={};res.resume=()=>{};res.statusCode=mode==='redirect'?302:200;res.headers.location='https://private.test/metadata';res.destroy=e=>res.emit('error',e);
      cb(res);if(mode!=='redirect'){res.emit('data',Buffer.from(mode==='pdf'?'%PDF-1.7 harmless fixture':'<html>not a PDF</html>'));res.emit('end');}req.emit('close');
    });return req;
  };
  try{
    await assert.rejects(download('https://2130706433/a.pdf'));assert.equal(getCalls,0);
    assert.match((await download('https://public.test/label.pdf')).toString(),/^%PDF-/);
    mode='html';await assert.rejects(download('https://public.test/label.pdf'),/ملف البوليصة/);
    mode='redirect';await assert.rejects(download('https://public.test/label.pdf'),/وجهة البوليصة/);
    assert.equal(getCalls,3,'redirect to private address is rejected before request');
  }finally{dns.lookup=oldLookup;https.get=oldGet;}
});

test('order numbers persist across processes, reserve concurrently and stop at ten digits',async()=>{
  const {promisify}=require('node:util'),exec=promisify(require('node:child_process').execFile);
  const last=db.prepare('SELECT max(sequence) n FROM order_numbers').get().n;
  const script='const {db,reserveOrderNumber}=require("./server/db");console.log(JSON.stringify(Array.from({length:10},reserveOrderNumber)));db.close();';
  const children=await Promise.all(Array.from({length:4},()=>exec(process.execPath,['-e',script],{env:process.env})));
  const numbers=children.flatMap(r=>JSON.parse(r.stdout));
  assert.equal(new Set(numbers).size,40);for(const n of numbers)assert.match(n,/^sh[0-9]{10}$/);
  assert.deepEqual(numbers.map(n=>Number(n.slice(2))).sort((a,b)=>a-b),Array.from({length:40},(_,i)=>last+i+1));
  const restarted=execFileSync(process.execPath,['-e','const {db,reserveOrderNumber}=require("./server/db");console.log(reserveOrderNumber());db.close();'],{env:process.env,encoding:'utf8'}).trim();
  assert.equal(restarted,'sh'+String(last+41).padStart(10,'0'));
  const boundary='const assert=require("node:assert/strict");const {db,reserveOrderNumber}=require("./server/db");db.prepare("INSERT INTO order_numbers(sequence) VALUES(?)").run(9999999998);assert.equal(reserveOrderNumber(),"sh9999999999");assert.throws(reserveOrderNumber,/الحد المسموح/);db.close();';
  execFileSync(process.execPath,['-e',boundary],{env:{...process.env,DB_PATH:path.join(dir,'sequence-limit.db')}});
});

test('password change revokes old sessions and login attempts are bounded', async () => {
  const changed = await request('/api/admin/change-password', { currentPassword: 'test-password-not-a-real-secret', newPassword: 'new-password-not-real' }, { 'x-admin-token': adminToken });
  assert.equal(changed.status, 200);
  assert.equal((await request('/api/admin/settings', undefined, { 'x-admin-token': adminToken })).status, 401);
  let limited = false;
  for (let i = 0; i < 12; i++) {
    if ((await request('/api/admin/login', { password: 'wrong' })).status === 429) { limited = true; break; }
  }
  assert.ok(limited);
});
