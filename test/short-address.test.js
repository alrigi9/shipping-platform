'use strict';
// Optional National Address short-code lookup: server mapping + endpoint.
// Torod is fully mocked (token, catalogs, get-address-details) — no live
// keys, no network. Local HTTP requests go through the real fetch.
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'short-address-'));
process.env.DB_PATH = path.join(dir, 'app.db');
process.env.APP_MODE = 'test';
process.env.ADMIN_SETUP_TOKEN = 'short-address-fixture';
process.env.SECRETS_KEY_FILE = path.join(dir, 'key');
fs.writeFileSync(process.env.SECRETS_KEY_FILE, crypto.randomBytes(32));
process.env.SECRETS_ENCRYPTION = 'enabled';
process.env.TOROD_CLIENT_ID = 'short-address-fixture';
process.env.TOROD_CLIENT_SECRET = 'short-address-fixture';

const realFetch = global.fetch;
const calls = [];
// Saudi Post field names (PascalCase), as Torod's get-address-details was
// first expected to return them; one fixture also covers the snake_case
// shape. The REAL shape was confirmed live with MKGA2655 on 2026-12-06:
// city/district arrive as nested *_data objects and the street address is
// a single "address" line — that fixture is MKGA2655 below.
const ADDRESS = { BuildingNumber: '8228', Street: 'King Abdulaziz Road', District: 'Al Amal', City: 'Riyadh', PostCode: '12643', AdditionalNumber: '2121', RegionName: 'Ar Riyadh' };
const REAL_ADDRESS = { address: '2655 Al Qadi Al Ishbili - As Salam Dist. KHULAYS 25534 - 6938', latitude: 22.1032974, longitude: 39.3170053, district_data: { id: 868, district_id: 10201105006, name_ar: 'حي السلام', name_en: 'As Salam Dist.' }, city_data: { id: 2119, cities_id: 2119, city_name: 'Khulays', city_name_ar: 'خليص' }, region_data: { region_id: 2, region_name: 'Makkah', region_name_ar: 'منطقة مكة المكرمة' }, country_data: { id: 1, country_name: 'Saudi Arabia', country_name_ar: 'السعودية', country_code: 'SA', country_phone_code: '966', currency_code: 'SAR' }, postal_code: '25534', short_address: 'MKGA2655', national_address_id: '2553426556938' };
global.fetch = async (url, opts = {}) => {
  const u = new URL(url);
  if (u.hostname === '127.0.0.1') return realFetch(url, opts);
  calls.push(u.pathname + (u.search || ''));
  if (u.pathname.endsWith('/token')) return Response.json({ data: { bearer_token: 'short-address-fixture' } });
  if (u.pathname === '/en/api/get-all/countries') return Response.json({ status: true, data: [{ id: 1, country_name: 'Saudi Arabia', country_code: 'SA' }] });
  if (u.pathname === '/en/api/get-all/regions') return Response.json({ status: true, data: [{ region_id: 1, region_name_ar: 'الرياض' }, { region_id: 2, region_name_ar: 'مكة المكرمة' }] });
  if (u.pathname === '/en/api/get-all/cities') {
    const data = u.searchParams.get('region_id') === '1'
      ? [{ id: 3, city_name_ar: 'الرياض', city_name: 'Riyadh' }, { id: 4, city_name_ar: 'جدة', city_name: 'Jeddah' }]
      : u.searchParams.get('region_id') === '2'
        ? [{ id: 2119, city_name_ar: 'خليص', city_name: 'Khulays' }]
        : [];
    return Response.json({ status: true, data });
  }
  if (u.pathname === '/en/api/get-all/districts') {
    const data = u.searchParams.get('cities_id') === '3'
      ? [{ id: 1, name_ar: 'حي الأمل', name_en: 'Al Amal' }, { id: 2, name_ar: 'حي العليا', name_en: 'Al Olaya' }]
      : u.searchParams.get('cities_id') === '2119'
        ? [{ id: 868, name_ar: 'حي السلام', name_en: 'As Salam Dist.' }]
        : [];
    return Response.json({ status: true, data });
  }
  if (u.pathname === '/en/api/get-address-details') {
    let code = '';
    try { code = String(opts.body?.get?.('address') || ''); } catch { /* fall through to text parse */ }
    if (!code && typeof opts.body?.text === 'function') {
      const text = await opts.body.text();
      const m = text.match(/name="address"\r?\n\r?\n([^\r\n]+)/);
      code = m ? m[1].trim() : '';
    }
    calls.push('lookup:' + code);
    if (code === 'RRRD2929') return Response.json({ status: true, data: ADDRESS });
    if (code === 'MKGA2656') return Response.json({status:true,data:{...REAL_ADDRESS,city_data:{...REAL_ADDRESS.city_data,city_name_ar:'اسم مختلف',city_name:'Different'},district_data:{...REAL_ADDRESS.district_data,name_ar:'اسم مختلف',name_en:'Different'}}});
    if (code === 'MKGA2657') return Response.json({status:true,data:{...REAL_ADDRESS,country_data:{country_code:'AE',country_name:'United Arab Emirates'}}});
    if (code === 'MKGA2655') return Response.json({ status: true, data: REAL_ADDRESS });
    if (code === 'QQQQ2222') return Response.json({ status: true, data: { address: '1 Nowhere St - No District NOWHERE 00000 - 1111', district_data: { id: 999, district_id: 999, name_ar: 'حي غير موجود', name_en: 'No District' }, city_data: { id: 7777, cities_id: 7777, city_name: 'Nowhere City', city_name_ar: 'مدينة غير موجودة' }, postal_code: '00000', short_address: 'QQQQ2222' } });
    if (code === 'SSSS1111') return Response.json({ status: true, data: { building_number: '100', street_name: 'شارع الملك فهد', district_name: 'حي الأمل', city_name: 'الرياض', postal_code: '12211', additional_number: '3333' } });
    if (code === 'ZZZZ0000') return Response.json({ status: true, data: { ...ADDRESS, City: 'Nowhere', District: 'No District' } });
    return new Response(JSON.stringify({ status: false, message: 'The address is not valid' }), { status: 406, headers: { 'Content-Type': 'application/json' } });
  }
  throw new Error('Unexpected provider route: ' + u.pathname);
};

const app = require('../server/app');
const { db } = require('../server/db');
const server = app.listen(0, '127.0.0.1');
const ready = new Promise(r => server.once('listening', r));
async function req(route) { await ready; return fetch('http://127.0.0.1:' + server.address().port + route); }
after(async () => { await new Promise(r => server.close(r)); db.close(); global.fetch = realFetch; fs.rmSync(dir, { recursive: true, force: true }); });

test('valid short code maps to city, district and street address', async () => {
  const res = await req('/api/address/lookup?code=RRRD2929');
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.ok, true);
  assert.equal(body.shortAddress, 'RRRD2929');
  assert.deepEqual(body.city, { id: 3, name: 'الرياض' });
  assert.deepEqual(body.district, { id: 1, name: 'حي الأمل' });
  assert.match(body.address, /8228 King Abdulaziz Road/);
  assert.match(body.address, /12643/);
  assert.equal(body.postalCode, '12643');
  assert.equal(body.matched, true);
  assert.deepEqual(body.unmatched, []);
  assert.ok(calls.includes('lookup:RRRD2929'), 'the code travels as the address field');
});

test('snake_case response shape maps the same way', async () => {
  const res = await req('/api/address/lookup?code=SSSS1111');
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.deepEqual(body.city, { id: 3, name: 'الرياض' });
  assert.deepEqual(body.district, { id: 1, name: 'حي الأمل' });
  assert.match(body.address, /100 شارع الملك فهد/);
  assert.equal(body.postalCode, '12211');
  assert.equal(body.matched, true);
});

test('real Torod shape (city_data/district_data + single address line) maps fully', async () => {
  const res = await req('/api/address/lookup?code=MKGA2655');
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.ok, true);
  assert.equal(body.shortAddress, 'MKGA2655');
  assert.deepEqual(body.city, { id: 2119, name: 'خليص' });
  assert.deepEqual(body.district, { id: 868, name: 'حي السلام' });
  assert.match(body.address, /2655 Al Qadi Al Ishbili/);
  assert.match(body.address, /6938/);
  assert.match(body.address, /25534/);
  assert.equal(body.postalCode, '25534');
  assert.equal(body.matched, true);
  assert.deepEqual(body.unmatched, []);
  assert.equal(body.debug, undefined, 'the temporary debug echo is gone');
});

test('lookup IDs absent from the Saudi shipping catalog remain unmatched', async () => {
  const res = await req('/api/address/lookup?code=QQQQ2222');
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.city, null);
  assert.equal(body.district, null);
  assert.match(body.address, /1 Nowhere St/);
  assert.equal(body.postalCode, '00000');
  assert.equal(body.matched, false);
  assert.deepEqual(body.unmatched, ['city','district']);
});

test('catalog IDs resolve a changed provider spelling to valid local selections',async()=>{
 const body=await (await req('/api/address/lookup?code=MKGA2656')).json();
 assert.deepEqual(body.city,{id:2119,name:'خليص'});assert.deepEqual(body.district,{id:868,name:'حي السلام'});assert.equal(body.matched,true);
});
test('non-Saudi lookup cannot be accepted through overlapping city IDs',async()=>{
 const response=await req('/api/address/lookup?code=MKGA2657');assert.equal(response.status,400);assert.match((await response.json()).error,/داخل السعودية/);
});

test('unknown short code returns a clear Arabic error', async () => {
  const res = await req('/api/address/lookup?code=ABCD1234');
  assert.equal(res.status, 404);
  const body = await res.json();
  assert.equal(body.ok, false);
  assert.match(body.error, /غير صحيح أو غير مسجل/);
  assert.equal(body.city, undefined);
});

test('malformed codes are rejected without a provider call', async () => {
  for (const code of ['ABC', 'ABCD123', '12345678', 'ABCD12345', 'ABC 1234']) {
    const before = calls.filter(c => c.includes('get-address-details')).length;
    const res = await req('/api/address/lookup?code=' + encodeURIComponent(code));
    assert.equal(res.status, 400, code);
    assert.match((await res.json()).error, /4 أحرف ثم 4 أرقام/);
    assert.equal(calls.filter(c => c.includes('get-address-details')).length, before, 'no provider call for ' + code);
  }
});

test('missing code is a validation error without a provider call', async () => {
  const before = calls.filter(c => c.includes('get-address-details')).length;
  const res = await req('/api/address/lookup');
  assert.equal(res.status, 400);
  assert.match((await res.json()).error, /4 أحرف ثم 4 أرقام/);
  assert.equal(calls.filter(c => c.includes('get-address-details')).length, before);
});

test('unmatched city and district still return the address text with raw names', async () => {
  const res = await req('/api/address/lookup?code=ZZZZ0000');
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.city, null);
  assert.equal(body.district, null);
  assert.equal(body.cityName, 'Nowhere');
  assert.equal(body.districtName, 'No District');
  assert.match(body.address, /8228 King Abdulaziz Road/);
  assert.equal(body.matched, false);
  assert.deepEqual(body.unmatched, ['city', 'district']);
});

test('homepage contains the optional short-address fields', async () => {
  const res = await req('/');
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.match(html, /id="senderShortAddress"/);
  assert.match(html, /id="shortAddress"/);
  assert.match(html, /كيف تبي تدخل عنوان المرسل/);
  assert.match(html, /كيف تبي تدخل عنوان المستلم/);
  assert.match(html, /address-entry\.js/);
  assert.match(html, /id="senderShortFetch"/);
  assert.match(html, /id="shortFetch"/);
});
