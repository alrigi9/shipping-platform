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
