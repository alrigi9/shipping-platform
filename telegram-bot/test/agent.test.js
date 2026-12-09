'use strict';
// Unit tests for the Gemini agent (agent.js): JSON parsing, field
// sanitization, and the respond() contract with a mocked fetch.
// No network, no credentials.
const test = require('node:test');
const assert = require('node:assert/strict');
const { GeminiAgent, parseJsonReply, sanitizeFields, normalizeDigits } = require('../agent');

test('Arabic/Persian digits are normalized for amounts, weight, phone and short address', () => {
  assert.equal(normalizeDigits('١٠٠ ٥ ۲٫۵'), '100 5 2.5');
  assert.deepEqual(sanitizeFields({
    orderTotal: '١٠٠', weightKg: '٥', noOfBox: '۲',
    senderPhone: '٠٥٥٠٠٠٠٠٠٠', shortCode: 'ABCD١٢٣٤',
  }), { orderTotal: 100, weightKg: 5, noOfBox: 2, senderPhone: '0550000000', shortCode: 'ABCD1234' });
  assert.deepEqual(sanitizeFields({ orderTotal: true, weightKg: [5] }), {});
});

test('Gemini receives normalized numeric input before field extraction', async () => {
  const agent = new GeminiAgent('test-key', 'test-model', async (_url, options) => {
    const body = JSON.parse(options.body);
    assert.equal(body.contents[0].parts.at(-1).text, 'العميل: شنطة 100 ريال 5 كيلو');
    return { ok: true, json: async () => ({ candidates: [{ content: { parts: [{ text: '{"fields":{},"reply":"تمام"}' }] } }] }) };
  });
  await agent.respond('شنطة ١٠٠ ريال ٥ كيلو', [], {});
});

test('parseJsonReply reads plain JSON', () => {
  const parsed = parseJsonReply('{"fields": {"weightKg": 2}, "reply": "تمام", "wantsCancel": false}');
  assert.equal(parsed.fields.weightKg, 2);
  assert.equal(parsed.reply, 'تمام');
});

test('parseJsonReply reads JSON inside a code fence', () => {
  const parsed = parseJsonReply('```json\n{"fields": {}, "reply": "وش اسمك؟"}\n```');
  assert.equal(parsed.reply, 'وش اسمك؟');
});

test('parseJsonReply returns null for non-JSON text', () => {
  assert.equal(parseJsonReply('أهلاً بك!'), null);
  assert.equal(parseJsonReply(''), null);
});

test('sanitizeFields keeps valid fields and normalizes phones', () => {
  const out = sanitizeFields({
    senderName: '  محمد  ',
    senderPhone: '+966550000000',
    recipientPhone: '0551111111',
    weightKg: '2.5',
    orderTotal: '200',
    shipmentType: 'cold',
    noOfBox: 2,
  });
  assert.equal(out.senderName, 'محمد');
  assert.equal(out.senderPhone, '0550000000');
  assert.equal(out.recipientPhone, '0551111111');
  assert.equal(out.weightKg, 2.5);
  assert.equal(out.orderTotal, 200);
  assert.equal(out.shipmentType, 'cold');
  assert.equal(out.noOfBox, 2);
});

test('sanitizeFields drops invalid values instead of storing them', () => {
  const out = sanitizeFields({
    senderPhone: '12345', // not a Saudi mobile
    recipientPhone: '05511111', // too short
    weightKg: 99, // above the 30 kg server limit
    orderTotal: -5,
    shipmentType: 'express', // not a server type
    senderShortCode: 'ABCD123', // 7 chars, not 4+4
    noOfBox: 1.5,
  });
  assert.deepEqual(out, {});
});

test('sanitizeFields accepts a valid National Address short code', () => {
  const out = sanitizeFields({ shortCode: 'rrrd2929' });
  assert.equal(out.shortCode, 'RRRD2929');
});

test('respond() returns fields and reply from a mocked Gemini call', async () => {
  const fetchMock = async (url, options) => {
    assert.match(url, /gemini-3\.5-flash-lite:generateContent/);
    assert.equal(options.headers['x-goog-api-key'], 'test-key');
    const body = JSON.parse(options.body);
    assert.equal(body.generationConfig.responseMimeType, 'application/json');
    return {
      ok: true,
      json: async () => ({
        candidates: [{ content: { parts: [{ text: '{"fields": {"weightKg": 2}, "reply": "تمام، كم قيمة الشحنة؟", "wantsCancel": false}' }] } }],
      }),
    };
  };
  const agent = new GeminiAgent('test-key', 'gemini-3.5-flash-lite', fetchMock);
  const res = await agent.respond('الوزن 2 كيلو', [], {});
  assert.equal(res.fields.weightKg, 2);
  assert.match(res.reply, /قيمة الشحنة/);
  assert.equal(res.wantsCancel, false);
});

test('respond() never invents a price and falls back safely on failure', async () => {
  const failingFetch = async () => { throw new Error('network down'); };
  const agent = new GeminiAgent('test-key', 'gemini-3.5-flash-lite', failingFetch);
  const res = await agent.respond('مرحبا', [], {});
  assert.deepEqual(res.fields, {});
  assert.equal(typeof res.reply, 'string');
  assert.ok(res.reply.length > 0);
  assert.doesNotMatch(res.reply, /16\.99|13\.99/);
});

test('respond() treats a non-JSON model reply as no extraction', async () => {
  const fetchMock = async () => ({
    ok: true,
    json: async () => ({
      candidates: [{ content: { parts: [{ text: 'أهلاً! كيف أقدر أساعدك؟' }] } }],
    }),
  });
  const agent = new GeminiAgent('test-key', 'gemini-3.5-flash-lite', fetchMock);
  const res = await agent.respond('مرحبا', [], {});
  assert.deepEqual(res.fields, {});
  assert.equal(typeof res.reply, 'string');
});
