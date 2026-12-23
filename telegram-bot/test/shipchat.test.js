'use strict';
// Unit tests for the ShipChat HTTP client (shipchat.js): cookie jar,
// request building, and error handling — all with a mocked fetch.
// No network, no credentials.
const test = require('node:test');
const assert = require('node:assert/strict');
const { ShipChatClient, ShipChatError, CookieJar } = require('../shipchat');

function jsonResponse(status, body, setCookie = []) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get: (name) => (name.toLowerCase() === 'retry-after' ? null : null),
      getSetCookie: () => setCookie,
    },
    text: async () => JSON.stringify(body),
  };
}

test('CookieJar stores cookies and renders a Cookie header', () => {
  const jar = new CookieJar();
  assert.equal(jar.header(), undefined);
  jar.storeFrom({ getSetCookie: () => ['shipping=abc123; Path=/; HttpOnly', 'shipping-customer=xyz; Path=/; Max-Age=7776000'] });
  assert.equal(jar.header(), 'shipping=abc123; shipping-customer=xyz');
  jar.storeFrom({ getSetCookie: () => ['shipping=def456; Path=/'] });
  assert.equal(jar.header(), 'shipping=def456; shipping-customer=xyz');
});

test('request sends JSON and keeps the server Arabic error', async () => {
  const seen = [];
  const fetchMock = async (url, options) => {
    seen.push({ url, options });
    return jsonResponse(400, { ok: false, error: 'اختر مدينة صحيحة.' });
  };
  const client = new ShipChatClient('http://127.0.0.1:3000', fetchMock);
  await assert.rejects(
    client.request('/api/orders', { method: 'POST', body: { a: 1 }, idempotencyKey: 'test-key-1234567890' }),
    (e) => e instanceof ShipChatError && e.message === 'اختر مدينة صحيحة.' && e.status === 400,
  );
  assert.equal(seen[0].options.headers['Content-Type'], 'application/json');
  assert.equal(seen[0].options.headers['Idempotency-Key'], 'test-key-1234567890');
  // No Origin header: the server only rejects a *mismatched* Origin.
  assert.equal(seen[0].options.headers.Origin, undefined);
});

test('request carries cookies from earlier responses', async () => {
  const seen = [];
  const fetchMock = async (url, options) => {
    seen.push(options.headers.Cookie);
    if (seen.length === 1) return jsonResponse(200, { ok: true }, ['shipping=abc123; Path=/']);
    return jsonResponse(200, { ok: true, orders: [] });
  };
  const client = new ShipChatClient('http://127.0.0.1:3000', fetchMock);
  await client.request('/api/session');
  await client.request('/api/orders');
  assert.equal(seen[0], undefined);
  assert.equal(seen[1], 'shipping=abc123');
});

test('requestWithRetry retries once on 429 and then succeeds', async () => {
  let calls = 0;
  const fetchMock = async () => {
    calls += 1;
    if (calls === 1) {
      return {
        ok: false,
        status: 429,
        headers: { get: (name) => (name.toLowerCase() === 'retry-after' ? '0' : null), getSetCookie: () => [] },
        text: async () => JSON.stringify({ ok: false, error: 'محاولات كثيرة' }),
      };
    }
    return jsonResponse(200, { ok: true, data: [] });
  };
  const client = new ShipChatClient('http://127.0.0.1:3000', fetchMock);
  const res = await client.requestWithRetry('/api/cities');
  assert.deepEqual(res.data, []);
  assert.equal(calls, 2);
});

test('createOrder returns the order and keeps the idempotency key', async () => {
  const fetchMock = async () => jsonResponse(200, { ok: true, orderId: 'sh0000000001', orderNumber: 'sh0000000001', state: 'created' });
  const client = new ShipChatClient('http://127.0.0.1:3000', fetchMock);
  const res = await client.createOrder({ senderName: 'x' }, 'my-key-1234567890abcdef');
  assert.equal(res.orderId, 'sh0000000001');
  assert.equal(res.idempotencyKey, 'my-key-1234567890abcdef');
});

test('downloadLabel returns PDF bytes and throws a readable error otherwise', async () => {
  const pdf = Buffer.from('%PDF-1.4 fake');
  const fetchMock = async (url) => {
    assert.match(url, /\/api\/orders\/sh1\/label$/);
    return {
      ok: true,
      status: 200,
      headers: { getSetCookie: () => [] },
      arrayBuffer: async () => pdf,
    };
  };
  const client = new ShipChatClient('http://127.0.0.1:3000', fetchMock);
  const out = await client.downloadLabel('sh1');
  assert.ok(Buffer.isBuffer(out));
  assert.equal(out.toString(), '%PDF-1.4 fake');
});
test('label download accepts PDF bytes only, not a successful HTML or pending JSON response',async()=>{
 for(const [status,body,valid]of [[200,'%PDF-1.7\nfixture',true],[200,'<html>not a label</html>',false],[202,'{"pending":true}',false]]){
  const client=new ShipChatClient('http://127.0.0.1:3000',async()=>new Response(body,{status}));if(valid)assert.match((await client.downloadLabel('fixture')).toString(),/^%PDF-/);else await assert.rejects(()=>client.downloadLabel('fixture'),/PDF/);
 }
});

test('OTP send and verify never automatically repeat a rate-limited request',async()=>{
 for(const action of ['send','verify']){
  let calls=0;const client=new ShipChatClient('http://fixture',async()=>{calls++;return jsonResponse(429,{ok:false,error:'وصل هذا الرقم لحد الرسائل اليومي.'});});
  await assert.rejects(()=>action==='send'?client.sendOtp('0550000000'):client.verifyOtp('challenge','123456'),e=>e.status===429);
  assert.equal(calls,1);
 }
});
test('OTP feedback exposes customer validation but hides transport/provider details',()=>{
 const {otpErrorMessage}=require('../shipchat');
 assert.match(otpErrorMessage(new ShipChatError('وصل هذا الرقم لحد الرسائل اليومي. استخدم الرمز الأخير أو حاول لاحقًا.',429),true),/حد رسائل.*24 ساعة/);
 assert.equal(otpErrorMessage(new ShipChatError('انتظر دقيقة قبل طلب رمز جديد.',429),true),'انتظر دقيقة قبل طلب رمز جديد.');
 assert.doesNotMatch(otpErrorMessage(new Error('internal-secret'),true),/internal-secret/);
 assert.doesNotMatch(otpErrorMessage(new ShipChatError('provider-secret',502),false),/provider-secret/);
});

test('embedded checkout forwards the channel variant only when one is requested',async()=>{
 const seen=[];
 const client=new ShipChatClient('http://fixture',async(url,options)=>{seen.push({url,body:JSON.parse(options.body)});return jsonResponse(200,{ok:true,url:'https://shipchat.app/checkout/'+'a'.repeat(32)});});
 await client.createEmbeddedCheckout('order-1','inv-1');
 await client.createEmbeddedCheckout('order-1','inv-1',{variant:'neutral'});
 assert.equal(seen[0].url,'http://fixture/api/orders/order-1/telegram-checkout');
 assert.deepEqual(seen[0].body,{invoiceId:'inv-1'});
 assert.deepEqual(seen[1].body,{invoiceId:'inv-1',variant:'neutral'});
});
