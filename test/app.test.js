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
  let orderSeq = 0, paymentSeq = 0, ships = 0;
  process.env.TOROD_CLIENT_ID = 'isolated-client';
  process.env.TOROD_CLIENT_SECRET = 'isolated-secret';
  process.env.MOYASAR_SECRET_KEY = 'sk_test_isolated';
  process.env.TAP_SECRET_KEY = 'sk_test_isolated';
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
      if (u.pathname.endsWith('/order/create')) return response({ data: { order_id: 'order-' + ++orderSeq } });
      if (u.pathname.endsWith('/courier/partners')) return response({ data: [{ id: 7, name: 'Carrier', rate: 20 }] });
      if (u.pathname.endsWith('/order/ship/process')) { ships++; await new Promise(r => setTimeout(r, 20)); return response({ data: { tracking_id: 'tracking-' + fields.order_id, aws_label: 'https://labels.example/waybill.pdf' } }); }
    }
    if (u.hostname === 'api.moyasar.com' || u.hostname === 'api.tap.company') {
      if (options.method === 'POST') {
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
    const created = await request('/api/orders', { ...body, sender: { name: 'Forged nested sender' } });
    assert.equal(created.status, 200);
    const cookie = created.headers.get('set-cookie').split(';')[0];
    const headers = { Cookie: cookie };
    const id = (await created.json()).orderId;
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
    const id2 = (await second.json()).orderId;
    await request('/api/couriers', { orderId: id2 }, h2);
    assert.notEqual(calls.filter(c => c.path.endsWith('/create/address'))[1].fields.warehouse, pickup.warehouse);
    assert.equal((await request('/api/ship', { ...shipBody, orderId: id2 }, h2)).status, 400);
    assert.equal((await request('/api/couriers', { orderId: id }, h2)).status, 404);
    const tap = await (await request('/api/charges/tap', { orderId: id2, courierPartnerId: 7, amountSar: 0.01, returnUrl: 'https://attacker.example/' }, h2)).json();
    assert.equal(invoices.get(tap.id).amount, 22.4);
    invoices.get(tap.id).status = 'CAPTURED';
    assert.equal((await request('/api/ship', { orderId: id2, courierPartnerId: 7, gateway: 'tap', paymentId: tap.id }, h2)).status, 200);
    assert.equal(ships, 2);
  } finally { global.fetch = originalFetch; }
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
