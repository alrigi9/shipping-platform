'use strict';
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), crypto = require('node:crypto');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shipchat-partner-test-'));
process.env.APP_MODE = 'test'; process.env.PUBLIC_ORIGIN = 'https://shipchat.app';
process.env.DB_PATH = path.join(dir, 'app.db'); process.env.SECRETS_KEY_FILE = path.join(dir, 'key');
const ADMIN_PW = 'partner-test-pass' + 'word-2026';
process.env.ADMIN_SETUP_TOKEN = 'partner-' + 'fixture';
fs.writeFileSync(process.env.SECRETS_KEY_FILE, crypto.randomBytes(32), { mode: 0o600 });
const app = require('../server/app'), { db } = require('../server/db');
const torod = require('../server/torod'), gw = require('../server/gateways'), label = require('../server/label');
const pricing = require('../server/pricing'), partnerApi = require('../server/partner-api');
const server = app.listen(0, '127.0.0.1'), ready = new Promise((r) => server.once('listening', r));
after(async () => { await new Promise((r) => server.close(r)); db.close(); fs.rmSync(dir, { recursive: true }); });

// ---- provider fixtures (same mocking style as shop.test.js) ----
torod.getCities = async () => [{ id: 3, name: 'الرياض', name_en: 'Riyadh' }, { id: 2108, name: 'جدة', name_en: 'Jeddah' }];
torod.getDistricts = async (id) => Number(id) === 3 ? [{ id: 1, name: 'العمل', name_en: 'Al Amal' }] : [{ id: 50, name: 'الروضة', name_en: 'Ar Rawdah' }];
torod.createPickupAddress = async () => 'WH-FIXTURE';
torod.createOrder = async () => ({ orderId: 'provider-order-1' });
torod.findOrder = async () => null;
torod.courierPartners = async () => [
  { partnerId: 7, id: 7, name: 'SMSA', rate: 12, days: 3, deliveryTime: '3 days' },
  { partnerId: 9, id: 9, name: 'Unpriced Carrier', rate: 5, days: 5, deliveryTime: '5 days' },
];
torod.shipOrder = async () => ({ trackingId: 'TRACK123', awsLabel: 'https://labels.example/waybill.pdf', status: 'Ready For Pickup' });
torod.getWalletBalance = async () => ({ wallet_balance: 100000, currency: 'SAR' });
torod.lookupShortAddress = async (code) => {
  if (code === 'RRRD2929') return { shortAddress: code, city: { id: 3, name: 'الرياض' }, district: { id: 1, name: 'العمل' }, cityName: 'الرياض', districtName: 'العمل', address: '2929 شارع الاختبار، مبنى 5', postalCode: '12345', matched: true, unmatched: [] };
  const e = new Error('The address is not valid'); e.status = 404; throw e;
};
gw.assertConfigured = () => {};
gw.moyasarConfig = () => ({ publishableKey: 'pk_test_fixture', secretKey: 'fixture' });
const invoices = new Map();
gw.createMoyasarInvoice = async ({ orderId, amountSar }) => {
  const id = 'inv-' + orderId;
  const raw = { id, status: 'initiated', amount: Math.round(amountSar * 100), currency: 'SAR', url: 'https://checkout.moyasar.com/invoices/' + id, expired_at: new Date(Date.now() + 1800000).toISOString(), amount_format: amountSar.toFixed(2) + ' SAR', payments: [] };
  invoices.set(id, raw);
  return { id, url: raw.url, status: raw.status, amountFormat: raw.amount_format, raw };
};
gw.getMoyasarInvoice = async (id) => { const raw = invoices.get(id); return { id, status: raw.status, raw }; };
label.download = async () => Buffer.from('%PDF-1.4 fixture');
pricing.saveRule('7', { type: 'sale', value: 16.99, enabled: true });

// ---- helpers ----
async function req(route, { method = 'GET', body, key, cookie, idem } = {}) {
  await ready;
  const headers = { 'Content-Type': 'application/json' };
  if (key) headers['X-API-Key'] = key;
  if (cookie) headers.Cookie = cookie;
  if (idem) headers['Idempotency-Key'] = idem;
  const r = await fetch('http://127.0.0.1:' + server.address().port + route, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return r;
}
const asJson = async (r) => ({ status: r.status, data: await r.json() });
let adminCookie, keyA, keyB, partnerAId;
const orderBody = () => ({
  sender: { name: 'هشام', phone: '0539005812', cityId: 3, districtId: 1 },
  recipient: { name: 'محمد', phone: '0550000000', cityId: 2108, districtId: 50, address: 'شارع الأمير سلطان، عمارة 5' },
  itemDescription: 'ملابس', orderTotal: 200, weightKg: 2, noOfBox: 1, shipmentType: 'normal',
});

test('partner management requires the admin session and shows the key once', async () => {
  assert.equal((await req('/api/admin/partners', { method: 'POST', body: { name: 'Nope' } })).status, 401);
  const setup = await req('/api/admin/setup', { method: 'POST', body: { password: ADMIN_PW, setupToken: process.env.ADMIN_SETUP_TOKEN } });
  assert.equal(setup.status, 200);
  adminCookie = setup.headers.get('set-cookie').split(';')[0];
  const created = await asJson(await req('/api/admin/partners', { method: 'POST', body: { name: 'Fixture App A' }, cookie: adminCookie }));
  assert.equal(created.status, 201);
  assert.match(created.data.apiKey, /^scp_[A-Za-z0-9_-]{43}$/);
  keyA = created.data.apiKey; partnerAId = created.data.partner.id;
  const createdB = await asJson(await req('/api/admin/partners', { method: 'POST', body: { name: 'Fixture App B' }, cookie: adminCookie }));
  keyB = createdB.data.apiKey;
  const list = await asJson(await req('/api/admin/partners', { cookie: adminCookie }));
  assert.equal(list.data.partners.length, 2);
  assert.doesNotMatch(JSON.stringify(list.data), /scp_[A-Za-z0-9_-]{10}|key_hash/);
});

test('requests without a valid enabled key are rejected with coded errors', async () => {
  const noKey = await asJson(await req('/api/partner/v1/cities'));
  assert.equal(noKey.status, 401); assert.equal(noKey.data.error.code, 'UNAUTHORIZED'); assert.equal(noKey.data.ok, false);
  const badKey = await asJson(await req('/api/partner/v1/cities', { key: 'scp_wrong' }));
  assert.equal(badKey.status, 401); assert.equal(badKey.data.error.code, 'INVALID_API_KEY');
});

test('geography endpoints mirror the catalog and validate input', async () => {
  const cities = await asJson(await req('/api/partner/v1/cities', { key: keyA }));
  assert.deepEqual(cities.data.data, [{ id: 3, name: 'الرياض', nameEn: 'Riyadh' }, { id: 2108, name: 'جدة', nameEn: 'Jeddah' }]);
  const districts = await asJson(await req('/api/partner/v1/districts?cityId=3', { key: keyA }));
  assert.deepEqual(districts.data.data, [{ id: 1, name: 'العمل', nameEn: 'Al Amal' }]);
  const bad = await asJson(await req('/api/partner/v1/districts', { key: keyA }));
  assert.equal(bad.status, 400); assert.equal(bad.data.error.field, 'cityId');
  const look = await asJson(await req('/api/partner/v1/address/lookup?code=RRRD2929', { key: keyA }));
  assert.equal(look.status, 200); assert.equal(look.data.matched, true); assert.equal(look.data.city.id, 3);
  const missing = await asJson(await req('/api/partner/v1/address/lookup?code=ZZZZ9999', { key: keyA }));
  assert.equal(missing.status, 404); assert.equal(missing.data.error.code, 'SHORT_CODE_NOT_FOUND');
});

test('validation errors name the bad field', async () => {
  const noPhone = orderBody(); delete noPhone.recipient.phone;
  const r1 = await asJson(await req('/api/partner/v1/orders', { method: 'POST', body: noPhone, key: keyA }));
  assert.equal(r1.status, 400); assert.equal(r1.data.error.code, 'VALIDATION_ERROR'); assert.equal(r1.data.error.field, 'recipient.phone');
  const badWeight = { ...orderBody(), weightKg: 31 };
  const r2 = await asJson(await req('/api/partner/v1/orders', { method: 'POST', body: badWeight, key: keyA }));
  assert.equal(r2.status, 400); assert.equal(r2.data.error.field, 'weightKg');
  const badCity = orderBody(); badCity.sender.cityId = 999999;
  const r3 = await asJson(await req('/api/partner/v1/orders', { method: 'POST', body: badCity, key: keyA }));
  assert.equal(r3.status, 400); assert.equal(r3.data.error.field, 'sender.cityId');
  const badDistrict = orderBody(); badDistrict.recipient.districtId = 1; // belongs to Riyadh, not Jeddah
  const r4 = await asJson(await req('/api/partner/v1/orders', { method: 'POST', body: badDistrict, key: keyA }));
  assert.equal(r4.status, 400); assert.equal(r4.data.error.field, 'recipient.districtId');
  const badCode = orderBody(); badCode.sender = { name: 'هشام', phone: '0539005812', shortCode: 'ZZZZ9999' };
  const r5 = await asJson(await req('/api/partner/v1/orders', { method: 'POST', body: badCode, key: keyA }));
  assert.equal(r5.status, 404); assert.equal(r5.data.error.code, 'SHORT_CODE_NOT_FOUND'); assert.equal(r5.data.error.field, 'sender.shortCode');
});

test('sender district acts as the sender address when no detailed address is given', async () => {
  const created = await asJson(await req('/api/partner/v1/orders', { method: 'POST', body: orderBody(), key: keyA, idem: 'partner-test-order-0001' }));
  assert.equal(created.status, 201, JSON.stringify(created.data));
  assert.equal(created.data.order.state, 'created');
  assert.equal(created.data.order.stage, 'awaiting_carrier_selection');
  const row = db.prepare('SELECT * FROM customer_orders WHERE id=?').get(created.data.order.id);
  assert.equal(row.owner_hash, partnerApi.ownerHashFor({ id: partnerAId }));
  assert.equal(JSON.parse(row.details).sender.address, 'العمل');
  assert.deepEqual(JSON.parse(row.details).creator, { role: 'broker', accountId: 'partner:' + partnerAId, phone: null });
});

test('idempotency key replays the same order and rejects changed data', async () => {
  const first = await asJson(await req('/api/partner/v1/orders', { method: 'POST', body: orderBody(), key: keyA, idem: 'partner-test-order-0002' }));
  const replay = await asJson(await req('/api/partner/v1/orders', { method: 'POST', body: orderBody(), key: keyA, idem: 'partner-test-order-0002' }));
  assert.equal(first.status, 201); assert.equal(replay.status, 200); assert.equal(replay.data.reused, true);
  assert.equal(replay.data.order.id, first.data.order.id);
  const changed = await asJson(await req('/api/partner/v1/orders', { method: 'POST', body: { ...orderBody(), weightKg: 3 }, key: keyA, idem: 'partner-test-order-0002' }));
  assert.equal(changed.status, 409);
  const badKey = await asJson(await req('/api/partner/v1/orders', { method: 'POST', body: orderBody(), key: keyA, idem: 'short' }));
  assert.equal(badKey.status, 400); assert.equal(badKey.data.error.field, 'Idempotency-Key');
});

test('full flow: carriers -> payment link -> paid sync issues the waybill -> label downloads', async () => {
  const created = await asJson(await req('/api/partner/v1/orders', { method: 'POST', body: orderBody(), key: keyA, idem: 'partner-test-order-0003' }));
  const id = created.data.order.id;
  const carriers = await asJson(await req(`/api/partner/v1/orders/${id}/carriers`, { method: 'POST', body: {}, key: keyA }));
  assert.equal(carriers.status, 200, JSON.stringify(carriers.data));
  assert.equal(carriers.data.couriers.length, 1, 'only the Admin-enabled, priced carrier is offered');
  assert.equal(carriers.data.couriers[0].name, 'SMSA');
  assert.equal(carriers.data.couriers[0].priceSar, 16.99);
  const payment = await asJson(await req(`/api/partner/v1/orders/${id}/payment`, { method: 'POST', body: { courierPartnerId: 7 }, key: keyA }));
  assert.equal(payment.status, 200, JSON.stringify(payment.data));
  assert.match(payment.data.payment.url, /checkout\.moyasar\.com/);
  assert.equal(payment.data.order.state, 'awaiting_payment');
  assert.equal(db.prepare('SELECT count(*) n FROM shipments WHERE order_id=?').get(id).n, 0, 'no waybill before payment');
  const raw = invoices.get(payment.data.payment.invoiceId);
  raw.status = 'paid';
  raw.payments = [{ id: 'pay-fixture-1', invoice_id: raw.id, status: 'paid', amount: 1699, currency: 'SAR', refunded: 0, fee: 30, source: { company: 'mada', reference_number: 'ref1', message: '' } }];
  const synced = await asJson(await req(`/api/partner/v1/orders/${id}/sync`, { method: 'POST', body: {}, key: keyA }));
  assert.equal(synced.status, 200, JSON.stringify(synced.data));
  assert.equal(synced.data.order.state, 'shipped');
  assert.equal(synced.data.order.shipping.trackingId, 'TRACK123');
  assert.equal(synced.data.order.priceSar, 16.99);
  const labelRes = await req(`/api/partner/v1/orders/${id}/label`, { key: keyA });
  assert.equal(labelRes.status, 200);
  assert.match(labelRes.headers.get('content-type'), /application\/pdf/);
  assert.match(await labelRes.text(), /%PDF-1\.4 fixture/);
  const list = await asJson(await req('/api/partner/v1/orders', { key: keyA }));
  assert.ok(list.data.orders.some((o) => o.id === id && o.state === 'shipped'));
});

test('partners are isolated: another partner cannot see or list the order', async () => {
  const listA = await asJson(await req('/api/partner/v1/orders', { key: keyA }));
  const id = listA.data.orders[0].id;
  const foreign = await asJson(await req(`/api/partner/v1/orders/${id}`, { key: keyB }));
  assert.equal(foreign.status, 404); assert.equal(foreign.data.error.code, 'NOT_FOUND');
  const foreignLabel = await req(`/api/partner/v1/orders/${id}/label`, { key: keyB });
  assert.equal(foreignLabel.status, 404);
  const listB = await asJson(await req('/api/partner/v1/orders', { key: keyB }));
  assert.equal(listB.data.total, 0);
});

test('a short code can supply the sender geography and address', async () => {
  const body = orderBody();
  body.sender = { name: 'هشام', phone: '0539005812', shortCode: 'RRRD2929' };
  const created = await asJson(await req('/api/partner/v1/orders', { method: 'POST', body, key: keyA, idem: 'partner-test-order-0004' }));
  assert.equal(created.status, 201, JSON.stringify(created.data));
  const details = JSON.parse(db.prepare('SELECT details FROM customer_orders WHERE id=?').get(created.data.order.id).details);
  assert.equal(details.sender.cityId, 3); assert.equal(details.sender.districtId, 1);
  assert.match(details.sender.address, /شارع الاختبار/);
});

test('disabling a partner blocks its key immediately; rotating replaces it', async () => {
  const disabled = await asJson(await req(`/api/admin/partners/${partnerAId}/disable`, { method: 'POST', body: {}, cookie: adminCookie }));
  assert.equal(disabled.data.partner.enabled, false);
  const blocked = await asJson(await req('/api/partner/v1/cities', { key: keyA }));
  assert.equal(blocked.status, 401); assert.equal(blocked.data.error.code, 'PARTNER_DISABLED');
  const rotated = await asJson(await req(`/api/admin/partners/${partnerAId}/rotate`, { method: 'POST', body: {}, cookie: adminCookie }));
  assert.match(rotated.data.apiKey, /^scp_/);
  await req(`/api/admin/partners/${partnerAId}/enable`, { method: 'POST', body: {}, cookie: adminCookie });
  assert.equal((await asJson(await req('/api/partner/v1/cities', { key: keyA }))).status, 401, 'old key stays dead after rotation');
  const fresh = await asJson(await req('/api/partner/v1/cities', { key: rotated.data.apiKey }));
  assert.equal(fresh.status, 200);
  keyA = rotated.data.apiKey;
});
