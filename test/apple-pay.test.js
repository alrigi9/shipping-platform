'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const source = fs.readFileSync(require('node:path').join(__dirname, '../public/apple-pay.js'), 'utf8');
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
function fixture(overrides = {}) {
  const sessions = [], requests = [], events = [];
  class Session {
    static STATUS_SUCCESS = 1;
    static STATUS_FAILURE = 0;
    constructor(version, request) { this.request = request; sessions.push(this); }
    begin() { events.push('begin'); }
    abort() { events.push('abort'); }
    completeMerchantValidation(value) { events.push('merchant'); }
    completePayment(value) { events.push('complete:' + value.status); }
  }
  const context = vm.createContext({ ApplePaySession: Session, location: { hostname: 'shipchat.app' }, fetch: async (url, options) => {
    requests.push({ url, body: JSON.parse(options.body) });
    return { ok: true, json: async () => url.endsWith('/initiate') ? { merchant: 'fixture' } : { id: 'payment-fixture', status: 'paid' } };
  } });
  vm.runInContext(source, context);
  const options = {
    amount: 2100, isCurrent: () => true,
    loadConfig: async () => { events.push('config'); return { publishableKey: 'pk_test_fixture' }; },
    prepare: async () => { events.push('prepare'); return { payment_intent: { id: 'intent-fixture', client_secret: 'pi_secret_fixture' } }; },
    completed: async payment => { events.push('attached:' + payment.id); }, ...overrides,
  };
  return { context, options, sessions, requests, events, open: () => context.openApplePay(options) };
}
const authorization = { payment: { token: { fixture: true } } };

test('Apple Pay begins synchronously, without waiting for SDK/config/intent', async () => {
  const f = fixture(), pending = f.open();
  assert.deepEqual(f.events, ['begin']);
  assert.equal(f.sessions[0].request.total.amount, '21.00');
  assert.equal(f.requests.length, 0);
  f.sessions[0].oncancel();
  await pending;
});

test('merchant validation and authorization use approved single-use intent; duplicate callback cannot charge twice', async () => {
  const f = fixture(), pending = f.open(), session = f.sessions[0];
  await session.onvalidatemerchant({ validationURL: 'https://apple.example/validation' });
  await Promise.all([session.onpaymentauthorized(authorization), session.onpaymentauthorized(authorization)]);
  await pending;
  assert.equal(f.requests.length, 2);
  assert.equal(f.requests[0].body.domain_name, 'shipchat.app');
  assert.equal(f.requests[1].url, 'https://api.moyasar.com/v1/payment_intents/intent-fixture/fulfill');
  assert.equal(f.requests[1].body.client_secret, 'pi_secret_fixture');
  assert.equal(f.requests[1].body.source.type, 'applepay');
  assert.equal(f.requests[1].body.source.token, JSON.stringify(authorization.payment.token));
  assert.equal(f.requests[1].body.amount, undefined);
  assert.deepEqual(f.events, ['begin', 'config', 'merchant', 'prepare', 'complete:1', 'attached:payment-fixture']);
});

test('cancel during delayed config never validates a closed sheet or submits payment', async () => {
  const config = deferred(), f = fixture({ loadConfig: () => config.promise }), pending = f.open();
  const validation = f.sessions[0].onvalidatemerchant({ validationURL: 'https://apple.example/validation' });
  f.sessions[0].oncancel();
  await pending;
  config.resolve({ publishableKey: 'pk_test_fixture' });
  await validation;
  assert.equal(f.requests.length, 0);
});

test('changed order while preparing intent cannot fulfill payment', async () => {
  const prepared = deferred(); let current = true;
  const f = fixture({ prepare: () => prepared.promise, isCurrent: () => current }), pending = f.open();
  const authorizationPending = f.sessions[0].onpaymentauthorized(authorization);
  current = false;
  prepared.resolve({ payment_intent: { id: 'stale', client_secret: 'pi_secret_stale' } });
  await authorizationPending;
  await pending;
  assert.equal(f.requests.length, 0);
  assert.ok(f.events.includes('abort'));
});

test('server refusal (already paid/pending/amount mismatch) never fulfills a second payment', async () => {
  const f = fixture({ prepare: async () => false }), pending = f.open();
  await f.sessions[0].onpaymentauthorized(authorization);
  await pending;
  assert.equal(f.requests.length, 0);
});

test('merchant failure rejects cleanly and does not submit payment', async () => {
  const f = fixture();
  f.context.fetch = async () => ({ ok: false, json: async () => ({}) });
  const pending = f.open();
  const rejected = assert.rejects(pending, /Apple Pay/);
  await f.sessions[0].onvalidatemerchant({ validationURL: 'https://apple.example/validation' });
  await rejected;
  assert.deepEqual(f.events, ['begin', 'config', 'abort']);
});

test('declined Apple payment is recorded and never reports sheet success', async () => {
  const f = fixture();
  f.context.fetch = async () => ({ ok: true, json: async () => ({ id: 'declined', status: 'failed' }) });
  const pending = f.open(), rejected = assert.rejects(pending, /Apple Pay/);
  await f.sessions[0].onpaymentauthorized(authorization);
  await rejected;
  assert.ok(f.events.includes('attached:declined'));
  assert.ok(f.events.includes('complete:0'));
  assert.ok(!f.events.includes('complete:1'));
});

test('cancel during authorization keeps lock until server reconciliation completes', async () => {
  const finish = deferred(), f = fixture({ completed: () => finish.promise }), pending = f.open();
  let settled = false; pending.then(() => { settled = true; });
  const authorizationPending = f.sessions[0].onpaymentauthorized(authorization);
  await new Promise(setImmediate);
  f.sessions[0].oncancel();
  await new Promise(setImmediate);
  assert.equal(settled, false);
  finish.resolve();
  await authorizationPending;
  await pending;
  assert.equal(settled, true);
});

test('invalid amount cannot open a sheet', async () => {
  const f = fixture({ amount: NaN });
  await assert.rejects(f.open(), /مبلغ/);
  assert.equal(f.sessions.length, 0);
});

test('sheet closing error cannot prevent attachment of an existing charge', async () => {
  const f = fixture(), pending = f.open();
  f.sessions[0].completePayment = () => { throw new Error('sheet closed'); };
  await f.sessions[0].onpaymentauthorized(authorization);
  await pending;
  assert.ok(f.events.includes('attached:payment-fixture'));
});

for (const responseKind of ['consumed', 'unknown', 'malformed', 'network']) {
  test('Apple Pay ' + responseKind + ' response stops without reporting success or exposing provider details', async () => {
    const f = fixture();
    f.context.fetch = async () => { if (responseKind === 'network') throw new Error('confidential network details'); return { ok: false, status: 422, json: async () => {
      if (responseKind === 'malformed') throw new Error('HTML containing confidential provider details');
      return { type: responseKind === 'consumed' ? 'intent_not_fulfillable' : 'api_error', message: 'confidential provider details' };
    } }; };
    const pending = f.open();
    const rejected = assert.rejects(pending, error => {
      assert.match(error.message, /حالة الطلب/);
      assert.doesNotMatch(error.message, /confidential/);
      assert.match(error.checkoutReason, /^applepay_/);
      assert.equal(error.providerStatus, responseKind === 'network' ? undefined : 422);
      if (responseKind === 'consumed') assert.match(error.message, /مستخدمة أو منتهية/);
      return true;
    });
    await f.sessions[0].onpaymentauthorized(authorization);
    await rejected;
    assert.ok(!f.events.includes('complete:1'));
    assert.ok(!f.events.some(event => event.startsWith('attached:')));
  });
}

test('mada-only shop sheet rejects other networks before creating an intent or charging',async()=>{
 const f=fixture({supportedNetworks:['mada']}),pending=f.open(),rejected=assert.rejects(pending,/مدى/);
 assert.deepEqual(Array.from(f.sessions[0].request.supportedNetworks),['mada']);
 await f.sessions[0].onpaymentauthorized({payment:{token:{paymentMethod:{network:'Visa'}}}});await rejected;
 assert.equal(f.requests.length,0);assert.ok(!f.events.includes('prepare'));assert.ok(f.events.includes('abort'));
});
test('mada-only shop sheet completes mada authorization normally',async()=>{
 const f=fixture({supportedNetworks:['mada']}),pending=f.open();
 await f.sessions[0].onpaymentauthorized({payment:{token:{paymentMethod:{network:'Mada'}}}});await pending;
 assert.ok(f.events.includes('complete:1'));assert.ok(f.events.includes('attached:payment-fixture'));
});
