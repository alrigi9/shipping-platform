'use strict';
// Regression tests for the two owner address rules (2026-12-12):
// 1) Branch drop-off: the sender's district IS his address. Once the
//    sender district is known, no detailed sender street address is
//    required, asked for, or missing; the district name is sent to the
//    backend as the sender address. A detailed address, when given,
//    still wins.
// 2) Recipient district fallback: a recipient district name that matches
//    no catalog district of the city does NOT stop the flow at the
//    district picker. The bot continues with a valid default district
//    of the city as the district ID and preserves the customer's
//    written district name and full address text exactly as written.
//    No district text at all keeps the normal district prompt.
// 3) Picker skip: a city/district value from the customer's own text
//    that resolves to a single exact catalog match is accepted
//    directly — the location picker never opens for it. The picker is
//    only for missing, ambiguous, or unmatched values.
// The end-to-end case uses the real pasted store message shape (Safi
// abaya company, Jeddah/Al Zahra -> Samira Mohammed, Ahad Rafidah,
// "بيت بوعمار" district text, 3 abayas, 10 kg).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Bot } = require('../bot');
const { Session } = require('../session');
const { missingRequiredFields } = require('../extraction');

// ---------- stubs (same shapes as bot.integration.test.js) ----------

class StubTelegram {
  constructor() {
    this.sent = [];
    this.documents = [];
    this.answers = [];
    this.edits = [];
    this.messageSeq = 0;
  }
  async getUpdates() { return []; }
  async sendMessage(chatId, text, extra = {}) {
    this.sent.push({ chatId, text, extra });
    this.messageSeq += 1;
    return { message_id: this.messageSeq };
  }
  async sendChatAction() {}
  async answerCallbackQuery(id, text) { this.answers.push({ id, text }); return true; }
  async editMessageText(chatId, messageId, text, extra = {}) {
    this.edits.push({ chatId, messageId, text, extra });
    return true;
  }
  async sendDocument(chatId, buffer, filename, caption) {
    this.documents.push({ chatId, buffer, filename, caption });
    return { message_id: 999 };
  }
}

const CITIES = [
  { id: 3, cities_id: 3, name: 'الرياض', name_en: 'Riyadh' },
  { id: 2108, cities_id: 2108, name: 'جدة', name_en: 'Jeddah' },
  { id: 3101, cities_id: 3101, name: 'أحد رفيدة', name_en: 'Ahad Rafidah' },
];
const DISTRICTS = {
  3: [{ id: 101, name: 'النرجس' }],
  2108: [{ id: 210, name: 'الزهراء' }, { id: 211, name: 'الروضة' }],
  // Ahad Rafidah's catalog districts deliberately do NOT include
  // "بيت بوعمار" — the first entry is the expected fallback.
  3101: [{ id: 501, name: 'الواديين' }, { id: 502, name: 'الشعف' }],
};
const COURIERS = [
  { partnerId: '1', id: '1', name: 'سمسا', priceSar: 16.99, regularPriceSar: 21, days: 2, available: true },
];

class StubShipChat {
  async ensureSession() { return { ok: true }; }
  async customerSession() { return { ok: true, enabled: false, authenticated: false, phone: null }; }
  async sendOtp(phone) { return { challengeId: 'challenge-1', phone, status: 'accepted' }; }
  async verifyOtp() { return { ok: true, authenticated: true, phone: null }; }
  async getAddresses() { return { ok: true, addresses: [] }; }
  async getCities() { return { ok: true, data: CITIES }; }
  async getDistricts(cityId) { return { ok: true, data: DISTRICTS[Number(cityId)] || [] }; }
  async lookupShortAddress() { throw new Error('not used in this test'); }
  async createOrder(body, idempotencyKey) {
    this.lastOrderBody = body;
    return { ok: true, orderId: 'sh0000000100', orderNumber: 'sh0000000100', state: 'created', idempotencyKey: idempotencyKey || 'k1' };
  }
  async getOrder(orderId) { return { ok: true, id: orderId, orderNumber: orderId, state: 'created', result: null }; }
  async getCouriers() { return { ok: true, couriers: COURIERS }; }
  async createInvoice() { return { ok: true, id: 'inv-1', invoiceId: 'inv-1', url: 'https://pay.moyasar.test/inv-1', status: 'initiated', canRetry: true }; }
  async createEmbeddedCheckout() { return { ok: true, url: 'https://shipchat.app/telegram-checkout/' + 'a'.repeat(32) + '#checkout=' + 'b'.repeat(64) }; }
  async syncOrder(orderId) { return { ok: true, id: orderId, state: 'awaiting_payment', result: null }; }
  async downloadLabel() { return Buffer.from('%PDF-1.4 test waybill'); }
}

function makeBot() {
  const telegram = new StubTelegram();
  const shipchat = new StubShipChat();
  const agent = { respond: async () => ({ fields: {}, reply: '', wantsCancel: false }) };
  const pendingDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shipchat-pending-'));
  const bot = new Bot({
    telegram,
    agent,
    shipchatBaseUrl: 'http://127.0.0.1:3000',
    catalogTtlMs: 60_000,
    paymentPollIntervalMs: 3_600_000,
    paymentPollMaxAttempts: 40,
    shipchatClientFactory: () => shipchat,
    pendingPaymentsPath: path.join(pendingDir, 'pending.json'),
  });
  return { bot, telegram, shipchat };
}

const update = (chatId, text, messageId = 1) => ({
  update_id: messageId,
  message: { message_id: messageId, chat: { id: chatId }, text },
});
const callback = (chatId, data, messageId = 50) => ({
  update_id: 100 + messageId,
  callback_query: { id: `cb-${messageId}`, data, message: { message_id: messageId, chat: { id: chatId } } },
});
async function chooseRole(bot, chatId, role) {
  // Address/parser fixture starts after the separately tested identity gate.
  const s=bot.sessionFor(chatId);s.chooseRole(role);
  await bot.locations.start(chatId,s,{});
}

// The real pasted store message (verbatim shape from the owner).
const STORE_MESSAGE = [
  'اسم المرسل: Safi abaya company',
  'رقم جوال المرسل: 560767250',
  'المدينة: جدة',
  'الحي: الزهراء',
  'اسم مستلم الشحنة: سميره محمد',
  'رقم جوال مستلم الشحنة: 533541381',
  'المدينة: أحد رفيدة',
  'الحي: بيت بوعمار، 3106 شارع الصوامع 63،  عسير 62425',
  'عدد الكراتين: 1',
  'وزن الشحنة: 10 كجم',
  'محتوى الشحنة: 3 عبايات',
  'المبلغ: 30',
].join('\n');
const FULL_ADDRESS = 'بيت بوعمار، 3106 شارع الصوامع 63، عسير 62425';
// What the extraction layer returns for that message (phones in the
// normalized 05 form the sanitizer accepts; NO senderAddress at all).
const CASE_FIELDS = {
  senderName: 'Safi abaya company', senderPhone: '0560767250',
  senderCity: 'جدة', senderDistrict: 'الزهراء',
  recipientName: 'سميره محمد', recipientPhone: '0533541381',
  city: 'أحد رفيدة', district: 'بيت بوعمار', address: FULL_ADDRESS,
  itemDescription: '3 عبايات', orderTotal: 30, weightKg: 10, noOfBox: 1,
};
const COMPLETE_FIELDS = {
  senderName: 'Safi abaya company', senderPhone: '0560767250',
  senderCity: 'جدة', senderCityId: 2108, senderDistrict: 'الزهراء', senderDistrictId: 210, senderAddress: '',
  recipientName: 'سميره محمد', recipientPhone: '0533541381',
  city: 'أحد رفيدة', cityId: 3101, district: '', districtId: null, address: FULL_ADDRESS,
  itemDescription: '3 عبايات', orderTotal: 30, weightKg: 10, noOfBox: 1,
};

test('store message: carriers reached with no sender street question and no recipient district picker', async (t) => {
  const { bot, telegram, shipchat } = makeBot();
  t.after(() => bot.stop());
  const chatId = 700;
  await bot.handleUpdate(update(chatId, '/start'));
  await chooseRole(bot, chatId, 'sender');
  bot.agent.respond = async () => ({ fields: { ...CASE_FIELDS }, wantsCancel: false });
  await bot.handleUpdate(update(chatId, STORE_MESSAGE));

  // Picker-skip rule: every geography value in the message resolves to
  // a single exact catalog match (or the recipient-district fallback),
  // so NO location picker opens at all — the flow lands on the review.
  const session = bot.sessionFor(chatId);
  assert.equal(session.pendingChoice, null);
  assert.equal(session.fields.senderCityId, 2108);
  assert.equal(session.fields.senderDistrictId, 210);
  assert.equal(session.fields.cityId, 3101);

  // The sender street address was never asked for.
  assert.ok(!telegram.sent.some(m => /اكتب عنوان المرسل/.test(m.text)));
  // The fallback was announced, and the review shows the address as written.
  assert.ok(telegram.sent.some(m => /مو موجود بقائمة أحياء أحد رفيدة/.test(m.text)));
  assert.equal(session.stage, 'review');
  const review = telegram.sent.at(-1).text;
  assert.match(review, /بيت بوعمار/);
  assert.match(review, /3106 شارع الصوامع/);
  assert.match(review, /عنوان الاستلام: الزهراء/);

  // Confirm -> order created -> carrier list.
  await bot.handleUpdate(callback(chatId, 'confirm'));
  assert.equal(session.stage, 'choosing_carrier');
  const body = shipchat.lastOrderBody;
  assert.ok(body, 'order was created');
  assert.equal(body.senderAddress, 'الزهراء', 'district name sent as the sender address');
  assert.equal(body.senderDistrictId, 210);
  assert.equal(body.districtId, 501, 'valid fallback district id (first district of the city)');
  assert.equal(body.district, 'بيت بوعمار', 'written district name preserved');
  assert.equal(body.address, FULL_ADDRESS, 'full written recipient address preserved');
  assert.equal(body.weightKg, 10);
  assert.equal(body.noOfBox, 1);
});

test('store message with RAW 9-digit phones: normalized, ZERO picker interactions, carriers reached', async (t) => {
  const { bot, telegram, shipchat } = makeBot();
  t.after(() => bot.stop());
  const chatId = 703;
  await bot.handleUpdate(update(chatId, '/start'));
  await chooseRole(bot, chatId, 'sender');
  // Same extraction as CASE_FIELDS but with the phones exactly as pasted
  // in the store message: bare 9-digit numbers, no leading 0.
  bot.agent.respond = async () => ({
    fields: { ...CASE_FIELDS, senderPhone: '560767250', recipientPhone: '533541381' },
    wantsCancel: false,
  });
  await bot.handleUpdate(update(chatId, STORE_MESSAGE));
  const session = bot.sessionFor(chatId);
  // Phase 1: the bare numbers are stored in the standard 05 form.
  assert.equal(session.fields.senderPhone, '0560767250', 'bare sender phone normalized');
  assert.equal(session.fields.recipientPhone, '0533541381', 'bare recipient phone normalized');
  // Phase 2: not one location picker opened on the way to the review —
  // no pending choice and no picker list was ever rendered.
  assert.equal(session.pendingChoice, null);
  assert.ok(!telegram.sent.some(m => /اختر من الأزرار أو اكتب الاسم للبحث/.test(m.text)),
    'no location picker was rendered');
  assert.equal(session.fields.senderCityId, 2108);
  assert.equal(session.fields.senderDistrictId, 210);
  assert.equal(session.fields.cityId, 3101);
  assert.equal(session.fields.districtId, 501, 'recipient district fallback still applies');
  assert.equal(session.stage, 'review');
  await bot.handleUpdate(callback(chatId, 'confirm'));
  assert.equal(session.stage, 'choosing_carrier');
  const body = shipchat.lastOrderBody;
  assert.ok(body, 'order was created');
  assert.equal(body.senderPhone, '0560767250');
  assert.equal(body.recipientPhone, '0533541381');
});

test('session: a known sender district satisfies the address requirement; a given address still wins', () => {
  const s = new Session(1);
  s.chooseRole('sender');
  Object.assign(s.fields, { ...COMPLETE_FIELDS, district: 'بيت بوعمار', districtId: 501 });
  assert.equal(s.missingFields().includes('senderAddress'), false);
  assert.equal(s.isComplete(), true);
  assert.equal(s.orderBody().senderAddress, 'الزهراء');
  assert.match(s.summary(), /عنوان الاستلام: الزهراء/);
  s.fields.senderAddress = 'شارع الملك عبدالعزيز، مبنى 4';
  assert.equal(s.orderBody().senderAddress, 'شارع الملك عبدالعزيز، مبنى 4');
  assert.match(s.summary(), /عنوان الاستلام: شارع الملك عبدالعزيز، مبنى 4/);
  // No district known yet: the detailed address is still a missing field.
  const s2 = new Session(2);
  s2.chooseRole('sender');
  assert.ok(s2.missingFields().includes('senderAddress'));
});

test('extraction: missingRequiredFields treats a known sender district as the sender address', () => {
  const base = {
    senderName: 'Safi abaya company', senderPhone: '0560767250', senderCity: 'جدة',
    senderDistrict: 'الزهراء', senderAddress: '',
    recipientName: 'سميره محمد', recipientPhone: '0533541381', city: 'أحد رفيدة',
    district: 'بيت بوعمار', address: FULL_ADDRESS,
    itemDescription: '3 عبايات', orderTotal: 30, weightKg: 10,
  };
  assert.deepEqual(missingRequiredFields(base), []);
  assert.deepEqual(missingRequiredFields({ ...base, senderDistrict: '' }), ['senderDistrict', 'senderAddress']);
});

test('a recipient district that DOES match is now accepted directly (picker-skip rule)', async (t) => {
  // Superseded behavior: a matching district used to open the picker
  // for a tap confirmation. Under the picker-skip rule a single exact
  // match from the customer's text is accepted in place instead, and
  // the fallback stays unused.
  const { bot } = makeBot();
  t.after(() => bot.stop());
  const chatId = 701;
  await chooseRole(bot, chatId, 'sender');
  const session = bot.sessionFor(chatId);
  Object.assign(session.fields, { ...COMPLETE_FIELDS, district: 'الشعف', districtId: null });
  const progressed = await bot.resolveGeography(chatId, session);
  assert.equal(progressed, true);
  assert.equal(session.pendingChoice, null);
  assert.equal(session.fields.districtId, 502, 'the exact-match district id, not the fallback');
  assert.equal(session.fields.district, 'الشعف');
});

test('no recipient district text at all keeps the normal district prompt', async (t) => {
  const { bot, telegram } = makeBot();
  t.after(() => bot.stop());
  const chatId = 702;
  await chooseRole(bot, chatId, 'sender');
  const session = bot.sessionFor(chatId);
  Object.assign(session.fields, { ...COMPLETE_FIELDS, district: '', districtId: null, address: '' });
  assert.equal(await bot.recipientDistrictFallback(chatId, session), false);
  await bot.promptMissing(chatId, session);
  assert.match(telegram.sent.at(-1).text, /اختر حي المستلم/);
  assert.equal(session.fields.districtId, null);
});
