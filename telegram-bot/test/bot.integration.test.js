'use strict';
// End-to-end test: a full scripted order through the real Bot class with
// stubbed transports (Telegram + Gemini + ShipChat backend). No network,
// no credentials. The stubs return the same shapes the real services
// return (see ENDPOINTS.md); the backend fixture uses the real flat
// sale prices SMSA/J&T/Aramex 16.99, RedBox 13.99.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Bot, carrierListText } = require('../bot');
const { loadPendingPayments, savePendingPayments } = require('../pendingPayments');

// ---------- stubs ----------

class StubTelegram {
  constructor() {
    this.sent = []; // {chatId, text, extra}
    this.documents = []; // {chatId, buffer, filename, caption}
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

  async answerCallbackQuery(id, text) {
    this.answers.push({ id, text });
    return true;
  }

  async editMessageText(chatId, messageId, text, extra = {}) {
    this.edits.push({ chatId, messageId, text, extra });
    return true;
  }

  async sendDocument(chatId, buffer, filename, caption) {
    this.documents.push({ chatId, buffer, filename, caption });
    return { message_id: 999 };
  }
}

// Rule-based stand-in for the Gemini agent: extracts the same fields
// from the scripted messages and asks for the next missing group.
class StubAgent {
  async respond(text, history, current) {
    const fields = {};
    const has = (re) => re.test(text);
    if (/الرياض/.test(text)) fields.senderCity = 'الرياض';
    if (/النرجس/.test(text)) fields.senderDistrict = 'النرجس';
    if (/جدة/.test(text)) fields.city = 'جدة';
    if (/الروضة/.test(text)) fields.district = 'الروضة';
    const w = text.match(/(\d+(?:\.\d+)?)\s*كيلو/);
    if (w) fields.weightKg = Number(w[1]);
    const v = text.match(/قيمتها\s*(\d+)/);
    if (v) fields.orderTotal = Number(v[1]);
    if (/ملابس/.test(text)) fields.itemDescription = 'ملابس';
    const name = text.match(/اسمي\s+(\S+)/);
    if (name) fields.senderName = name[1];
    const senderPhone = text.match(/جوال[يي]\s+(05\d{8})/);
    if (senderPhone) fields.senderPhone = senderPhone[1];
    const senderAddr = text.match(/عنواني\s+(.+?)(?:\s+و|$)/);
    if (senderAddr) fields.senderAddress = senderAddr[1];
    const recip = text.match(/المستلم\s+(\S+)/);
    if (recip) fields.recipientName = recip[1];
    const recipPhone = text.match(/جوالها\s+(05\d{8})/);
    if (recipPhone) fields.recipientPhone = recipPhone[1];
    const recipAddr = text.match(/عنوانها\s+(.+)$/);
    if (recipAddr) fields.address = recipAddr[1];
    void has;
    void current;
    const merged = { ...current, ...fields };
    const missing = [];
    if (!merged.senderName) missing.push('اسم المرسل');
    if (!merged.senderPhone) missing.push('جوال المرسل');
    if (!merged.senderAddress) missing.push('عنوان المرسل');
    if (!merged.recipientName) missing.push('اسم المستلم');
    if (!merged.recipientPhone) missing.push('جوال المستلم');
    if (!merged.address) missing.push('عنوان المستلم');
    const reply = missing.length
      ? `تمام، باقي: ${missing.join('، ')}.`
      : 'تمام، البيانات كاملة.';
    return { fields, reply, wantsCancel: false };
  }
}

const CITIES = [
  { id: 3, cities_id: 3, name: 'الرياض', name_en: 'Riyadh' },
  { id: 2108, cities_id: 2108, name: 'جدة', name_en: 'Jeddah' },
];
const DISTRICTS = {
  3: [{ id: 101, name: 'النرجس' }, { id: 1, name: 'حي العمل' }],
  2108: [{ id: 201, name: 'الروضة' }, { id: 202, name: 'الحمراء' }],
};
const COURIERS = [
  { partnerId: '69', id: '69', name: 'ريدبوكس', priceSar: 13.99, regularPriceSar: 16.99, days: 2, available: true },
  { partnerId: '1', id: '1', name: 'سمسا', priceSar: 16.99, regularPriceSar: 21, days: 2, available: true },
  { partnerId: '2', id: '2', name: 'أرامكس', priceSar: 16.99, regularPriceSar: 21, days: 3, available: true },
  { partnerId: '3', id: '3', name: 'جي آند تي', priceSar: 16.99, regularPriceSar: 21, days: 2, available: true },
];

class StubShipChat {
  constructor({ otpEnabled = false } = {}) {
    this.otpEnabled = otpEnabled;
    this.otpSent = [];
    this.otpVerified = [];
    this.orders = {};
    this.syncCalls = 0;
  }

  async ensureSession() { return { ok: true }; }

  async customerSession() {
    return { ok: true, enabled: this.otpEnabled, authenticated: !!this.authenticated, phone: this.authenticated ? this.authPhone : null };
  }

  async sendOtp(phone) {
    this.otpSent.push(phone);
    return { challengeId: 'challenge-1', phone, status: 'accepted' };
  }

  async verifyOtp(challengeId, otp) {
    this.otpVerified.push({ challengeId, otp });
    if (otp !== '123456') throw new Error('رمز التحقق غير صحيح أو انتهت صلاحيته.');
    this.authenticated = true;
    this.authPhone = this.otpSent.at(-1);
    return { ok: true, authenticated: true, phone: this.authPhone };
  }

  async getAddresses() { this.addressReads=(this.addressReads || 0)+1; return {ok:true,addresses:this.savedAddresses || []}; }

  async getCities() { return { ok: true, data: CITIES }; }

  async getDistricts(cityId) { return { ok: true, data: DISTRICTS[Number(cityId)] || [] }; }

  async lookupShortAddress() { throw new Error('not used in this test'); }

  async createOrder(body, idempotencyKey) {
    this.lastOrderBody = body;
    const orderId = 'sh0000000099';
    this.orders[orderId] = { id: orderId, state: 'created', ...body };
    return { ok: true, orderId, orderNumber: orderId, state: 'created', idempotencyKey: idempotencyKey || 'k1' };
  }

  async getOrder(orderId) {
    const order = this.orders[orderId];
    return { ok: true, id: orderId, orderNumber: orderId, state: order?.state || 'created', result: order?.result || null };
  }

  async getCouriers() { return { ok: true, couriers: COURIERS }; }

  async createInvoice(orderId, courierPartnerId) {
    return { ok: true, id: 'inv-1', invoiceId: 'inv-1', url: 'https://pay.moyasar.test/inv-1', status: 'initiated', canRetry: true };
  }

  async createEmbeddedCheckout(orderId, invoiceId) {
    this.checkoutRequested={orderId,invoiceId};
    return {ok:true,url:'https://shipchat.app/telegram-checkout/'+'a'.repeat(32)+'#checkout='+'b'.repeat(64)};
  }

  async syncOrder(orderId) {
    this.syncCalls += 1;
    if (this.syncCalls >= 2) {
      const result = { orderNumber: orderId, trackingId: '291758770148', status: 'Ready For Pickup', priceSar: 16.99, awsLabel: `/api/orders/${orderId}/label` };
      this.orders[orderId].state = 'shipped';
      this.orders[orderId].result = result;
      return { ok: true, id: orderId, state: 'shipped', result };
    }
    return { ok: true, id: orderId, state: 'awaiting_payment', result: null };
  }

  async downloadLabel() { return Buffer.from('%PDF-1.4 test waybill'); }
}

function makeBot({ otpEnabled = false } = {}) {
  const telegram = new StubTelegram();
  const agent = new StubAgent();
  const shipchat = new StubShipChat({ otpEnabled });
  // Each test bot gets its own temp pending-payments file, so tests
  // never touch the real pending-payments.json next to the bot.
  const pendingDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shipchat-pending-'));
  const pendingPaymentsPath = path.join(pendingDir, 'pending.json');
  const bot = new Bot({
    telegram,
    agent,
    shipchatBaseUrl: 'http://127.0.0.1:3000',
    catalogTtlMs: 60_000,
    paymentPollIntervalMs: 3_600_000, // never fires during the test
    paymentPollMaxAttempts: 40,
    shipchatClientFactory: () => shipchat,
    pendingPaymentsPath,
  });
  return { bot, telegram, agent, shipchat, pendingPaymentsPath };
}

const update = (chatId, text, messageId = 1) => ({
  update_id: messageId,
  message: { message_id: messageId, chat: { id: chatId }, text },
});
const callback = (chatId, data, messageId = 50) => ({
  update_id: 100 + messageId,
  callback_query: { id: `cb-${messageId}`, data, message: { message_id: messageId, chat: { id: chatId } } },
});

// Fixture for pre-existing tests that begin after the explicit role choice.
function recipientSession(bot, chatId) {
  const session=bot.sessionFor(chatId);
  if (!session.creatorRole && !session.orderId) session.chooseRole('recipient');
  return session;
}
// Collection fixtures deliberately start after the entry gate. The real role
// callback, OTP failure, reuse and full progression are exercised below.
async function chooseCollectionRole(bot,chatId,role) {
  if(role==='broker')return bot.handleUpdate(callback(chatId,`role:${bot.sessionFor(chatId).roleToken}:${role}`));
  const s=bot.sessionFor(chatId);
  if(!s.chooseRole(role))return;
  return bot.locations.start(chatId,s,{});
}

function seedDetails(bot, chatId) {
  Object.assign(recipientSession(bot, chatId).fields, {
    senderName: 'محمد', senderPhone: '0550000000', senderCity: 'الرياض', senderCityId: 3,
    senderDistrict: 'النرجس', senderDistrictId: 101, senderAddress: 'شارع الملك فهد',
    recipientName: 'سارة', recipientPhone: '0551111111', city: 'جدة', cityId: 2108,
    district: 'الروضة', districtId: 201, address: 'شارع التحلية',
    itemDescription: 'شنطة', orderTotal: 100, weightKg: 5,
  });
}

test('a hallucinated confirmation cannot hide missing fields or invent an order', async (t) => {
  const { bot, telegram, shipchat } = makeBot();
  t.after(() => bot.stop());
  seedDetails(bot, 42);
  recipientSession(bot, 42).fields.orderTotal = null;
  bot.agent.respond = async () => ({ fields: {}, reply: 'تم اعتماد طلبك وتجهيز الشحنة. تلقى رابط الدفع برسالة نصية.', wantsCancel: false });
  for (const text of ['كمل', 'وين شركات الشحن؟', 'عطني رابط عشان ادفع']) {
    await bot.handleUpdate(update(42, text));
    assert.match(telegram.sent.at(-1).text, /كم قيمة المحتويات بالريال/);
    assert.doesNotMatch(telegram.sent.at(-1).text, /تم اعتماد|تلقى رابط الدفع/);
    assert.equal(shipchat.lastOrderBody, undefined);
    assert.equal(recipientSession(bot, 42).stage, 'collecting');
  }
  assert.ok(recipientSession(bot, 42).history.filter(h => h.role === 'assistant').every(h => !/تم اعتماد/.test(h.text)));
});

test('screenshot flow: Arabic amounts -> review -> text confirmation -> OTP -> carrier buttons -> hosted payment button', async (t) => {
  const { bot, telegram, shipchat } = makeBot({ otpEnabled: true });
  t.after(() => bot.stop());
  seedDetails(bot, 43);
  Object.assign(recipientSession(bot, 43).fields, { itemDescription: '', orderTotal: null, weightKg: null });
  bot.agent.respond = async () => ({ fields: { itemDescription: 'شنطة', orderTotal: '١٠٠', weightKg: '٥' }, reply: 'تم اعتماد طلبك', wantsCancel: false });
  await bot.handleUpdate(update(43, 'شنطه\n١٠٠ ريال\n٥ كيلو'));
  assert.equal(recipientSession(bot, 43).stage, 'review');
  assert.equal(telegram.sent.at(-1).extra.reply_markup.inline_keyboard[0][0].callback_data, 'confirm');
  assert.doesNotMatch(telegram.sent.at(-1).text, /تم اعتماد/);
  await bot.handleUpdate(update(43, 'كمل'));
  assert.equal(recipientSession(bot, 43).stage, 'verifying');
  assert.equal(shipchat.lastOrderBody, undefined);
  await bot.handleUpdate(update(43, '١٢٣٤٥٦'));
  assert.equal(shipchat.lastOrderBody.orderTotal, 100);
  assert.equal(shipchat.lastOrderBody.weightKg, 5);
  assert.equal(recipientSession(bot, 43).stage, 'choosing_carrier');
  await bot.handleUpdate(update(43, 'وين الشركات؟'));
  assert.equal(telegram.sent.at(-1).extra.reply_markup.inline_keyboard.length, 4);
  await bot.handleUpdate(callback(43, 'carrier:1'));
  assert.equal(recipientSession(bot, 43).stage, 'awaiting_payment');
  await bot.handleUpdate(update(43, 'وين رابط الدفع؟'));
  assert.equal(telegram.sent.at(-1).extra.reply_markup.inline_keyboard[0][0].web_app.url, 'https://shipchat.app/telegram-checkout/'+'a'.repeat(32)+'#checkout='+'b'.repeat(64));
  assert.equal(shipchat.syncCalls, 0, 'no payment or fulfillment during this flow');
  assert.equal(telegram.documents.length, 0);
});

test('old confirmation buttons cannot bypass missing fields or restart payment', async (t) => {
  const { bot, telegram, shipchat } = makeBot();
  t.after(() => bot.stop());
  await bot.handleUpdate(callback(44, 'confirm'));
  assert.equal(shipchat.lastOrderBody, undefined);
  assert.equal(shipchat.otpSent.length, 0);
  assert.match(telegram.sent.at(-1).text, /أنت في هذه الشحنة/);
  recipientSession(bot, 44).stage = 'review';
  await bot.handleUpdate(callback(44, 'confirm'));
  assert.match(telegram.sent.at(-1).text, /أرسل اسم المستلم/);
  assert.equal(shipchat.lastOrderBody, undefined);
});

test('a new order clears the previous model conversation', async (t) => {
  const { bot } = makeBot();
  t.after(() => bot.stop());
  recipientSession(bot, 45).history.push({ role: 'user', text: 'old order private details' });
  await bot.handleUpdate(update(45, '/new'));
  await chooseCollectionRole(bot,45,'recipient');
  assert.ok(!recipientSession(bot, 45).history.some(h => /old order/.test(h.text)));
});

test('a corrected district gets its catalog ID refreshed and the next actual missing field is requested', async (t) => {
  const { bot, telegram } = makeBot();
  t.after(() => bot.stop());
  seedDetails(bot, 46);
  recipientSession(bot, 46).fields.weightKg = null;
  bot.agent.respond = async () => ({ fields: { district: 'الحمراء' }, reply: 'الطلب جاهز', wantsCancel: false });
  await bot.handleUpdate(update(46, 'حي المستلم الحمراء'));
  await choosePending(bot,46);
  assert.equal(recipientSession(bot, 46).fields.districtId, 202);
  assert.match(telegram.sent.at(-1).text, /كم وزن الشحنة بالكيلو/);
  assert.equal(recipientSession(bot, 46).history.at(-1).text, telegram.sent.at(-1).text);
});

test('carrier comparison keeps final price, duration and handoff without repeated terms', () => {
  const text = carrierListText([{ name: 'شركة تجريبية', priceSar: 22.74, regularPriceSar:30, days:'2', service: {
    method:'branch',label: 'تسليم الشحنة للفرع', notices: ['تنبيه تجريبي'], warning: 'Provider warning',
  } }]);
  assert.match(text, /22\.74 ريال/);
  assert.match(text, /يومان · تسليم للفرع/);
  assert.doesNotMatch(text, /بدل|30|تنبيه تجريبي|Provider warning|رقم الطلب/);
});

test('selected carrier conditions stay visible before payment and full terms do not create another invoice',async(t)=>{
  const {bot,telegram,shipchat}=makeBot();t.after(()=>bot.stop());
  const session=recipientSession(bot, 90);
  session.stage='choosing_carrier';session.orderId='test-order';session.orderNumber='test-order';
  session.couriers=[{partnerId:'1',name:'SMSA',priceSar:16.99,days:2,service:{method:'branch',notices:['بحسب شروط الشركة: لا يمكن إلغاء الشحنة أو استرداد قيمتها بعد طباعة البوليصة.'],warning:'Provider full terms'}}];
  let invoices=0;const create=shipchat.createInvoice.bind(shipchat);shipchat.createInvoice=async(...args)=>{invoices++;return create(...args);};
  await bot.handleUpdate(callback(90,'carrier:1'));
  const payment=telegram.sent.at(-1);
  assert.match(payment.text,/تسليم للفرع/);
  assert.match(payment.text,/لا إلغاء أو استرداد بعد طباعة البوليصة/);
  assert.doesNotMatch(payment.text,/Provider full terms/);
  assert.equal(payment.extra.reply_markup.inline_keyboard[0][0].web_app.url,'https://shipchat.app/telegram-checkout/'+'a'.repeat(32)+'#checkout='+'b'.repeat(64));
  assert.equal(payment.extra.reply_markup.inline_keyboard[2][0].callback_data,'order:test-order:terms');
  await bot.handleUpdate(callback(90,'order:test-order:terms'));
  assert.match(telegram.sent.at(-1).text,/Provider full terms/);
  assert.equal(invoices,1);
  assert.equal(shipchat.syncCalls,0);
  assert.equal(session.stage,'awaiting_payment');
});

async function choosePending(bot, chatId) {
  for (let attempt=0; attempt<8 && recipientSession(bot, chatId).pendingChoice; attempt++) {
    const choice=recipientSession(bot, chatId).pendingChoice;
    assert.ok(choice.options.length, 'matching backend location exists');
    await bot.handleUpdate(callback(chatId, `pick:${choice.token}:item:0`));
  }
  assert.equal(recipientSession(bot, chatId).pendingChoice, null);
}

test('guided order asks contact, city, district and address for recipient then sender before shipment details',async(t)=>{
  const {bot,telegram,shipchat}=makeBot({otpEnabled:true});t.after(()=>bot.stop());
  const id=90,s=recipientSession(bot, id);
  bot.agent.respond=async()=>{throw new Error('simple guided replies must work without Gemini');};
  const last=()=>telegram.sent.at(-1);
  const keys=()=>last().extra.reply_markup?.inline_keyboard?.flat().map(b=>b.callback_data).filter(k=>!k.startsWith('address:')&&!['flow:back','flow:edit','home','workspace:location'].includes(k)) || [];
  await bot.handleUpdate(update(id,'/new'));
  await chooseCollectionRole(bot,id,'recipient');
  assert.match(last().text,/المستلم.*اسمك وجوالك/);
  assert.deepEqual(keys(),[]);
  for (const stale of ['loc:city','loc:senderCity','loc:district','edit']) {
    await bot.handleUpdate(callback(id,stale));
    assert.equal(s.pendingChoice,null);
    assert.deepEqual(keys(),[]);
  }
  await bot.handleUpdate(update(id,'سارة أحمد'));
  assert.equal(s.fields.recipientName,'سارة أحمد');
  assert.equal(last().text.split('\n').at(-1),'أرسل جوال المستلم.');
  assert.deepEqual(keys(),[]);
  await bot.handleUpdate(update(id,'٠٥٥١١١١١١١'));
  assert.deepEqual(keys(),['loc:city']);
  await bot.handleUpdate(callback(id,'loc:city'));
  assert.equal(s.pendingChoice.field,'city');
  assert.doesNotMatch(last().text,/نتيجة|من \d+/);
  await bot.handleUpdate(update(id,'Jiddah'));
  await bot.handleUpdate(callback(id,`pick:${s.pendingChoice.token}:item:0`));
  assert.equal(s.fields.cityId,2108);
  assert.equal(s.pendingChoice.field,'district');
  await bot.handleUpdate(update(id,'الروضة'));
  await bot.handleUpdate(callback(id,`pick:${s.pendingChoice.token}:item:0`));
  assert.equal(last().text.split('\n').at(-1),'اكتب عنوان المستلم: الشارع ورقم المبنى أو وصف المكان.');
  assert.deepEqual(keys(),[]);
  await bot.handleUpdate(update(id,'شارع التحلية مبنى 5'));
  assert.equal(last().text.split('\n').at(-1),'أرسل اسم المرسل وجوال المرسل.');
  assert.deepEqual(keys(),[]);
  await bot.handleUpdate(update(id,'محمد أحمد 0550000000'));
  assert.deepEqual(keys(),['loc:senderCity']);
  await bot.handleUpdate(callback(id,'loc:city'));
  assert.equal(s.pendingChoice,null,'old recipient button cannot switch the current side');
  await bot.handleUpdate(update(id,'الرياض'));
  // Picker-skip rule: a typed city/district that exactly matches one
  // catalog entry is accepted directly — no confirmation picker.
  assert.equal(s.pendingChoice,null);
  assert.equal(s.fields.senderCityId,3);
  await bot.handleUpdate(update(id,'النرجس'));
  assert.equal(s.pendingChoice,null);
  assert.equal(s.fields.senderDistrictId,101);
  // Owner rule (2026-12-12): the sender's district is his address
  // (branch drop-off) — no sender street-address prompt follows.
  assert.equal(last().text.split('\n').at(-1),'وش محتويات الشحنة؟');
  await bot.handleUpdate(update(id,'كتب'));
  assert.equal(last().text.split('\n').at(-1),'كم وزن الشحنة بالكيلو؟');
  await bot.handleUpdate(update(id,'٥'));
  assert.equal(last().text.split('\n').at(-1),'كم قيمة المحتويات بالريال؟');
  await bot.handleUpdate(update(id,'١٠٠'));
  assert.equal(s.stage,'review');
  assert.deepEqual(keys(),['confirm','workspace:review']);
  assert.equal(s.fields.recipientPhone,'0551111111');
  assert.equal(s.fields.senderPhone,'0550000000');
  assert.equal(s.fields.weightKg,5);
  assert.equal(s.fields.orderTotal,100);
  assert.equal(shipchat.addressReads,undefined);
  assert.equal(shipchat.otpSent.length,0);
  assert.equal(shipchat.lastOrderBody,undefined);
});

test('cities supplied before contact details stay pending and cannot jump ahead of the contact prompt',async(t)=>{
  const {bot,telegram,shipchat}=makeBot();t.after(()=>bot.stop());
  await chooseCollectionRole(bot,91,'recipient');
  bot.agent.respond=async()=>({fields:{city:'جدة',district:'الروضة'},wantsCancel:false});
  await bot.handleUpdate(update(91,'الشحنة رايحة جدة حي الروضة'));
  assert.equal(recipientSession(bot, 91).pendingChoice,null);
  assert.equal(telegram.sent.at(-1).text.split('\n').at(-1),'أرسل اسم المستلم وجوال المستلم.');
  assert.ok(telegram.sent.at(-1).extra.reply_markup);
  await bot.handleUpdate(update(91,'سارة 0551111111'));
  // Picker-skip rule: the city/district supplied earlier came from the
  // customer's own text and match exactly, so once the contact step
  // unblocks them they are accepted directly — still no picker.
  assert.equal(recipientSession(bot, 91).pendingChoice,null);
  assert.equal(recipientSession(bot, 91).fields.cityId,2108);
  assert.equal(recipientSession(bot, 91).fields.districtId,201);
  assert.equal(shipchat.lastOrderBody,undefined);
});

test('combined contact rows work without Gemini and preserve the other participant',async(t)=>{
  for (const [index,row] of ['سالم 0551111111 الروضة شارع التحلية','سالم\n0551111111\nالروضة\nشارع التحلية'].entries()) {
    const {bot,telegram}=makeBot();t.after(()=>bot.stop());
    const chatId=80+index;seedDetails(bot,chatId);
    Object.assign(recipientSession(bot, chatId).fields,{recipientName:'',recipientPhone:'',district:'',districtId:null,address:'',weightKg:null});
    bot.agent.respond=async()=>{throw new Error('structured row must work without Gemini');};
    await bot.handleUpdate(update(chatId,row));
    const f=recipientSession(bot, chatId).fields;
    assert.equal(f.recipientName,'سالم');assert.equal(f.recipientPhone,'0551111111');
    assert.equal(f.address,'شارع التحلية');assert.equal(f.senderName,'محمد');
    // Picker-skip rule: the row's district exactly matches one catalog
    // district of the city, so it is accepted directly — no picker.
    assert.equal(f.districtId,201);
    assert.equal(recipientSession(bot, chatId).pendingChoice,null);
    await choosePending(bot,chatId);
    assert.equal(telegram.sent.at(-1).text.split('\n').at(-1),'كم وزن الشحنة بالكيلو؟');
    assert.ok(telegram.sent.at(-1).text.length<100);
    assert.doesNotMatch(telegram.sent.at(-1).text,/بعد اكتمال|تحقق الجوال|إنشاء الطلب/);
  }
});
test('a contact row pasted while district search is open is collected rather than searched as a place name',async(t)=>{
  const {bot,telegram}=makeBot();t.after(()=>bot.stop());seedDetails(bot,82);
  Object.assign(recipientSession(bot, 82).fields,{recipientName:'',recipientPhone:'',district:'',districtId:null,address:''});
  await bot.handleUpdate(callback(82,'loc:district'));
  bot.agent.respond=async()=>{throw new Error('must not call Gemini for this row');};
  await bot.handleUpdate(update(82,'سالم 0551111111 الروضة شارع التحلية'));
  await choosePending(bot,82);
  assert.equal(recipientSession(bot, 82).stage,'review');
  assert.equal(telegram.sent.at(-1).extra.reply_markup.inline_keyboard[0][0].callback_data,'confirm');
});
test('collection prompts stay compact and only show controls for the current participant',async(t)=>{
  const {bot,telegram}=makeBot();t.after(()=>bot.stop());seedDetails(bot,83);
  Object.assign(recipientSession(bot, 83).fields,{recipientName:'',recipientPhone:'',address:''});
  await bot.promptMissing(83,recipientSession(bot, 83));
  const message=telegram.sent.at(-1);
  assert.ok(message.text.length<150);
  assert.doesNotMatch(message.text,/بعد اكتمال|تحقق الجوال|أزرار الدفع/);
  assert.ok(message.extra.reply_markup.inline_keyboard.flat().some(b=>b.callback_data==='flow:back'));
  assert.equal(message.text.split('\n').at(-1),'أرسل اسم المستلم وجوال المستلم.');
});

test('city search uses API choices for Arabic variants and English aliases, including a single match', async (t) => {
  const {bot,telegram}=makeBot(); t.after(()=>bot.stop());
  bot.agent.respond=async()=>{throw new Error('search must not use the model');};
  await bot.handleUpdate(update(61,'/new'));
  await chooseCollectionRole(bot,61,'recipient');
  assert.ok(telegram.sent.at(-1).extra.reply_markup);
  seedDetails(bot,61);
  Object.assign(recipientSession(bot, 61).fields,{senderCity:'',senderCityId:null,senderDistrict:'',senderDistrictId:null});
  for (const name of ['جده','جدة','Jeddah','jeddah','Jiddah']) {
    await bot.handleUpdate(callback(61,'loc:senderCity'));
    await bot.handleUpdate(update(61,name));
    const p=recipientSession(bot, 61).pendingChoice;
    assert.equal(p.options.length,1);
    assert.equal(p.options[0].id,2108);
    assert.equal(recipientSession(bot, 61).fields.senderCityId,null,'no hidden automatic choice');
    assert.match(telegram.sent.at(-1).text,/مدينة المرسل/);
  }
  await bot.handleUpdate(callback(61,`pick:${recipientSession(bot, 61).pendingChoice.token}:item:0`));
  assert.equal(recipientSession(bot, 61).fields.senderCityId,2108);
  assert.equal(recipientSession(bot, 61).pendingChoice.field,'senderDistrict');
  await bot.handleUpdate(update(61,'حي الروضة'));
  const p=recipientSession(bot, 61).pendingChoice;
  assert.equal(p.options.length,1);
  await bot.handleUpdate(callback(61,`pick:${p.token}:item:0`));
  assert.equal(recipientSession(bot, 61).fields.senderDistrictId,201);
});

test('API pages have at most eight results, preserve fields on back and reject stale buttons', async (t) => {
  const {bot,telegram,shipchat}=makeBot(); t.after(()=>bot.stop());
  shipchat.getCities=async()=>({data:Array.from({length:19},(_,i)=>({id:i+1,name:`مدينة تجريبية ${i+1}`}))});
  Object.assign(recipientSession(bot, 62).fields,{senderName:'محمد',recipientName:'سارة',recipientPhone:'0551111111'});
  await bot.handleUpdate(callback(62,'loc:city'));
  const first=recipientSession(bot, 62).pendingChoice.token;
  const controls=telegram.sent.at(-1).extra.reply_markup.inline_keyboard.flat();
  assert.equal(controls.filter(b=>b.callback_data.includes(':item:')).length,8);
  assert.ok(controls.every(b=>Buffer.byteLength(b.callback_data)<=64));
  await bot.handleUpdate(callback(62,`pick:${first}:page:1`));
  const second=recipientSession(bot, 62).pendingChoice.token;
  assert.notEqual(first,second);
  assert.match(telegram.sent.at(-1).text,/صفحة 2/);
  await bot.handleUpdate(callback(62,`pick:${first}:item:0`));
  assert.equal(recipientSession(bot, 62).fields.cityId,null);
  assert.match(telegram.answers.at(-1).text,/انتهت صلاحية/);
  await bot.handleUpdate(callback(62,`pick:${second}:back`));
  assert.equal(recipientSession(bot, 62).fields.senderName,'محمد');
  assert.equal(recipientSession(bot, 62).pendingChoice,null);
});

test('changing a selected city clears its district, keeps other shipment fields and fetches the new districts', async (t) => {
  const {bot}=makeBot(); t.after(()=>bot.stop()); seedDetails(bot,63);
  Object.assign(recipientSession(bot, 63).fields,{senderAddressId:'saved-old',senderAddressVersion:1});
  await bot.showReview(63,recipientSession(bot, 63));
  await bot.handleUpdate(callback(63,'edit'));
  await bot.handleUpdate(callback(63,'loc:senderCity'));
  const p=recipientSession(bot, 63).pendingChoice;
  const i=p.options.findIndex(c=>c.id===2108);
  await bot.handleUpdate(callback(63,`pick:${p.token}:item:${i}`));
  const s=recipientSession(bot, 63);
  assert.equal(s.fields.senderCityId,2108);
  assert.equal(s.fields.senderDistrictId,null);
  assert.equal(s.fields.senderDistrict,'');
  assert.equal(s.fields.senderName,'محمد');
  assert.equal(s.fields.weightKg,5);
  assert.equal(s.fields.districtId,201);
  assert.equal(s.fields.senderAddressId,undefined);
  assert.equal(s.pendingChoice.cityId,2108);
  assert.ok(s.pendingChoice.options.every(d=>[201,202].includes(d.id)));
});

test('empty searches and a cold catalog offer recovery without passing search text to Gemini', async (t) => {
  const {bot,telegram,shipchat}=makeBot(); t.after(()=>bot.stop());
  let ready=false;
  shipchat.getCities=async()=>ready ? {data:CITIES} : {loading:true};
  bot.agent.respond=async()=>{throw new Error('must not reach model');};
  Object.assign(recipientSession(bot, 64).fields,{recipientName:'سارة',recipientPhone:'0551111111'});
  await bot.handleUpdate(callback(64,'loc:city'));
  assert.match(telegram.sent.at(-1).text,/تعذر تحميل/);
  ready=true;
  await bot.handleUpdate(update(64,'اسم غير موجود'));
  assert.match(telegram.sent.at(-1).text,/ما لقيت نتائج/);
  const p=recipientSession(bot, 64).pendingChoice;
  await bot.handleUpdate(callback(64,`pick:${p.token}:all`));
  assert.equal(recipientSession(bot, 64).pendingChoice.options.length,2);
  assert.equal(recipientSession(bot, 64).fields.recipientName,'سارة');
});

test('retired saved-address buttons never load account addresses or send OTP', async (t) => {
  const {bot,telegram,shipchat}=makeBot({otpEnabled:true}); t.after(()=>bot.stop());
  shipchat.authenticated=true;
  shipchat.savedAddresses=[{id:'existing-address',name:'عنوان قديم'}];
  await chooseCollectionRole(bot,65,'recipient');
  const initialReads=shipchat.addressReads;
  for (const action of ['saved:s','saved:r','login-address:s','login-address:r']) {
    await bot.handleUpdate(callback(65,action));
    assert.equal(recipientSession(bot, 65).pendingChoice,null);
    assert.equal(recipientSession(bot, 65).stage,'collecting');
    assert.equal(telegram.sent.at(-1).text.split('\n').at(-1),'أرسل اسم المستلم وجوال المستلم.');
  }
  assert.equal(shipchat.addressReads,initialReads);
  assert.equal(shipchat.otpSent.length,0);
  assert.equal(shipchat.lastOrderBody,undefined);
  assert.deepEqual(shipchat.savedAddresses,[{id:'existing-address',name:'عنوان قديم'}]);
});

test('address buttons cannot edit an issued order or reveal account data in a group', async (t) => {
  const {bot,shipchat}=makeBot(); t.after(()=>bot.stop());
  seedDetails(bot,67); recipientSession(bot, 67).orderId='existing-order'; recipientSession(bot, 67).stage='awaiting_payment';
  await bot.handleUpdate(callback(67,'loc:senderCity'));
  assert.equal(recipientSession(bot, 67).stage,'awaiting_payment');
  assert.equal(recipientSession(bot, 67).pendingChoice,null);
  const group=callback(68,'saved:s'); group.callback_query.message.chat.type='group';
  await bot.handleUpdate(group);
  assert.equal(bot.sessions.has(68),false);
  assert.equal(shipchat.addressReads,undefined);
});

test('sharing a phone while a picker is open preserves the picker and other collected data', async(t)=>{
  const {bot}=makeBot();t.after(()=>bot.stop());
  bot.agent.respond=async()=>{throw new Error('contact does not need Gemini');};
  Object.assign(recipientSession(bot, 69).fields,{recipientName:'سارة',recipientPhone:'0551111111'});
  await bot.handleUpdate(callback(69,'loc:city'));
  await bot.handleUpdate({message:{chat:{id:69,type:'private'},contact:{phone_number:'+966550000000'}}});
  assert.equal(recipientSession(bot, 69).fields.senderPhone,'');
  assert.equal(recipientSession(bot, 69).fields.recipientPhone,'0551111111','out-of-step shared contact must not overwrite a participant');
  assert.equal(recipientSession(bot, 69).pendingChoice.field,'city');
  assert.equal(recipientSession(bot, 69).stage,'needs_city');
});

// ---------- the full order ----------

test('full order: collect -> review -> carriers -> payment link -> waybill', async (t) => {
  const { bot, telegram, shipchat } = makeBot();
  t.after(() => bot.stop());
  const chatId = 888209277;

  await bot.handleUpdate(update(chatId, '/new'));
  await chooseCollectionRole(bot,chatId,'recipient');
  assert.match(telegram.sent.at(-1).text, /المستلم/);

  // No price is mentioned anywhere before the backend returns one.
  const noPriceYet = () => telegram.sent.every((m) => !/16\.99|13\.99/.test(m.text));
  await bot.handleUpdate(update(chatId, 'أبغى أشحن ملابس من الرياض حي النرجس لجدة حي الروضة، الوزن 2 كيلو، وقيمتها 200 ريال', 2));
  await choosePending(bot,chatId);
  assert.ok(noPriceYet(), 'no price before the carrier list');
  assert.match(telegram.sent.at(-1).text, /أرسل اسم المستلم/);

  await bot.handleUpdate(update(chatId, 'المستلم سارة جوالها 0551111111 وعنوانها شارع التحلية 5', 3));
  await choosePending(bot,chatId);
  assert.ok(noPriceYet());
  await bot.handleUpdate(update(chatId, 'اسمي محمد جوالي 0550000000 وعنواني شارع الملك فهد 10', 4));
  await choosePending(bot,chatId);
  // Review summary shown, with confirm button, still no price.
  const review = telegram.sent.at(-1);
  assert.match(review.text, /محمد/);
  assert.match(review.text, /سارة/);
  assert.match(review.text, /الرياض/);
  assert.match(review.text, /جدة/);
  assert.ok(noPriceYet());
  assert.equal(review.extra.reply_markup.inline_keyboard[0][0].callback_data, 'confirm');

  await bot.handleUpdate(callback(chatId, 'confirm'));
  // Order created with the website field names.
  assert.equal(shipchat.lastOrderBody.senderName, 'محمد');
  assert.equal(shipchat.lastOrderBody.senderCityId, 3);
  assert.equal(shipchat.lastOrderBody.senderDistrictId, 101);
  assert.equal(shipchat.lastOrderBody.cityId, 2108);
  assert.equal(shipchat.lastOrderBody.districtId, 201);
  assert.equal(shipchat.lastOrderBody.weightKg, 2);
  assert.equal(shipchat.lastOrderBody.orderTotal, 200);
  // Final backend prices in provider order, without the discount comparison.
  const carriers = telegram.sent.at(-1);
  assert.match(carriers.text, /ريدبوكس — 13\.99 ريال/);
  assert.match(carriers.text, /سمسا — 16\.99 ريال/);
  assert.ok(carriers.text.indexOf('ريدبوكس') < carriers.text.indexOf('سمسا'), 'cheapest first');
  assert.equal(carriers.extra.reply_markup.inline_keyboard.filter(row=>row[0].callback_data.startsWith('carrier:')).length, 4);

  await bot.handleUpdate(callback(chatId, 'carrier:1', 51));
  const pay = telegram.sent.at(-1);
  assert.match(pay.text, /سمسا — 16\.99 ريال/);
  assert.equal(pay.extra.reply_markup.inline_keyboard[0][0].web_app.url, 'https://shipchat.app/telegram-checkout/'+'a'.repeat(32)+'#checkout='+'b'.repeat(64));

  // Payment watch: first sync still unpaid, second sync ships.
  const session = recipientSession(bot, chatId);
  await bot.checkPayment(chatId, session);
  assert.equal(telegram.documents.length, 0);
  await bot.checkPayment(chatId, session);
  assert.equal(telegram.documents.length, 1);
  assert.match(telegram.documents[0].filename, /291758770148/);
  assert.match(telegram.documents[0].caption, /291758770148/);
  assert.match(telegram.documents[0].caption, /16\.99/);
  assert.equal(session.stage, 'done');
});

test('OTP gate: confirm asks for the SMS code, then the order proceeds', async (t) => {
  const { bot, telegram, shipchat } = makeBot({ otpEnabled: true });
  t.after(() => bot.stop());
  const chatId = 777;

  await bot.handleUpdate(update(chatId, '/new'));
  await chooseCollectionRole(bot,chatId,'recipient');
  await bot.handleUpdate(update(chatId, 'أبغى أشحن ملابس من الرياض حي النرجس لجدة حي الروضة، الوزن 2 كيلو، وقيمتها 200 ريال', 2));
  await choosePending(bot,chatId);
  await bot.handleUpdate(update(chatId, 'المستلم سارة جوالها 0551111111 وعنوانها شارع التحلية 5', 3));
  await choosePending(bot,chatId);
  await bot.handleUpdate(update(chatId, 'اسمي محمد جوالي 0550000000 وعنواني شارع الملك فهد 10', 4));
  await choosePending(bot,chatId);
  await bot.handleUpdate(callback(chatId, 'confirm'));
  // This flow selected recipient: verification belongs to that creator.
  assert.deepEqual(shipchat.otpSent, ['0551111111']);
  assert.equal(shipchat.lastOrderBody, undefined);
  assert.match(telegram.sent.at(-1).text, /رمز تحقق/);

  await bot.handleUpdate(update(chatId, '000000', 5));
  assert.match(telegram.sent.at(-1).text, /غير صحيح/);
  assert.equal(shipchat.lastOrderBody, undefined);

  await bot.handleUpdate(update(chatId, '123456', 6));
  assert.ok(telegram.sent.some((m) => /تم تأكيد جوالك/.test(m.text)));
  assert.equal(shipchat.lastOrderBody.senderName, 'محمد');
});

test('/cancel resets the session', async (t) => {
  const { bot, telegram } = makeBot();
  t.after(() => bot.stop());
  const chatId = 555;
  await bot.handleUpdate(update(chatId, '/new'));
  await chooseCollectionRole(bot,chatId,'recipient');
  await bot.handleUpdate(update(chatId, 'أبغى أشحن ملابس من الرياض لجدة', 2));
  await bot.handleUpdate(update(chatId, '/cancel', 3));
  assert.match(telegram.sent.at(-1).text, /تم إغلاق المسودة/);
  assert.equal(recipientSession(bot, chatId).fields.senderCity, '');
});


test('embedded checkout failures retain the same invoice as a hosted fallback',async(t)=>{
  const {bot,telegram,shipchat}=makeBot();t.after(()=>bot.stop());
  const session=recipientSession(bot, 98);session.stage='choosing_carrier';session.orderId='fixture';session.orderNumber='fixture';session.couriers=COURIERS;
  shipchat.createEmbeddedCheckout=async()=>{throw new Error('temporary unavailable');};
  await bot.handleUpdate(callback(98,'carrier:1'));
  const button=telegram.sent.at(-1).extra.reply_markup.inline_keyboard[0][0];
  assert.equal(button.web_app,undefined);assert.equal(button.url,'https://pay.moyasar.test/inv-1');
  assert.equal(session.invoiceId,'inv-1');assert.equal(shipchat.syncCalls,0);
});
test('renewed invoice receives a fresh embedded link bound to its invoice',async(t)=>{
  const {bot,telegram,shipchat}=makeBot();t.after(()=>bot.stop());
  const s=recipientSession(bot, 99);s.orderId='fixture';s.selectedCourier=COURIERS[0];s.invoiceId='old';
  shipchat.createInvoice=async()=>({invoiceId:'new',url:'https://pay.moyasar.test/new'});
  await bot.renewInvoice(99,s);
  assert.deepEqual(shipchat.checkoutRequested,{orderId:'fixture',invoiceId:'new'});
  assert.ok(telegram.sent.at(-1).extra.reply_markup.inline_keyboard[0][0].web_app);
  assert.equal(shipchat.syncCalls,0);
});

// Live 2026-12-09 (order sh0000000028): the payment was deducted but the
// waybill was not issued yet, and the bot said nothing — the customer
// only saw the website's "تعذر تأكيد الدفع الآن" page. Once the server
// moves the order out of awaiting_payment, the bot must say the payment
// was received and the waybill is being issued, exactly once.
test('payment received but waybill not yet issued: the bot says so once and never asks to pay again', async (t) => {
  const { bot, telegram, shipchat } = makeBot();
  t.after(() => bot.stop());
  const chatId = 606;
  const session = recipientSession(bot, chatId);
  session.stage = 'awaiting_payment';
  session.orderId = 'sh0000000099';
  session.orderNumber = 'sh0000000099';
  session.paymentUrl = 'https://pay.moyasar.test/inv-1';
  session.selectedCourier = { name: 'سمسا', priceSar: 16.99 };
  session.paymentPolls = 0;
  shipchat.syncOrder = async () => ({ ok: true, id: session.orderId, state: 'paid', result: null });
  await bot.checkPayment(chatId, session);
  await bot.checkPayment(chatId, session);
  const acks = telegram.sent.filter((m) => /تم استلام الدفع/.test(m.text));
  assert.equal(acks.length, 1, 'acknowledged exactly once');
  assert.match(acks[0].text, /جاري إصدار البوليصة/);
  assert.match(acks[0].text, /لا تدفع مرة ثانية/);
  assert.equal(session.stage, 'awaiting_payment');
  // A later sync with tracking delivers the waybill as usual.
  shipchat.syncOrder = async () => ({
    ok: true, id: session.orderId, state: 'shipped',
    result: { orderNumber: session.orderId, trackingId: '291758770148', status: 'Ready For Pickup', priceSar: 16.99, awsLabel: `/api/orders/${session.orderId}/label` },
  });
  await bot.checkPayment(chatId, session);
  assert.equal(telegram.documents.length, 1);
  assert.equal(session.stage, 'done');
});

// The watch stops after paymentPollMaxAttempts, but the payment may
// confirm later. The refresh button must re-sync and restart the watch
// instead of leaving the customer silent.
test('after the payment watch expires, the refresh button re-syncs and restarts the watch', async (t) => {
  const { bot, telegram, shipchat } = makeBot();
  t.after(() => bot.stop());
  const chatId = 607;
  const session = recipientSession(bot, chatId);
  session.stage = 'awaiting_payment';
  session.orderId = 'sh0000000099';
  session.orderNumber = 'sh0000000099';
  session.paymentUrl = 'https://pay.moyasar.test/inv-1';
  session.selectedCourier = { name: 'سمسا', priceSar: 16.99 };
  session.paymentPolls = 39;
  shipchat.syncOrder = async () => ({ ok: true, id: session.orderId, state: 'awaiting_payment', result: null });
  await bot.checkPayment(chatId, session);
  assert.equal(session.paymentPolls, 40);
  assert.equal(session.paymentWatchTimer, null);
  const maxMsg = telegram.sent.at(-1);
  assert.match(maxMsg.text, /بانتظار تأكيد الدفع/);
  assert.equal(maxMsg.extra.reply_markup.inline_keyboard[1][0].callback_data, 'order:sh0000000099:refresh');
  await bot.handleUpdate(callback(chatId, 'refresh_payment'));
  assert.equal(telegram.answers.at(-1).text, 'جاري التحقق من حالة الدفع…');
  assert.equal(session.stage, 'awaiting_payment');
  assert.notEqual(session.paymentWatchTimer, null, 'watch restarted');
  assert.ok(session.paymentPolls>=40, 'durable monitoring continues beyond the old cutoff');
});

// OTP: if the SMS never arrives, the customer was stuck in VERIFYING
// with no way forward except /start (which drops the order). The
// resend button sends a new code for the same phone.
test('OTP resend sends a new code and updates the challenge; it does nothing outside verification', async (t) => {
  const { bot, telegram, shipchat } = makeBot({ otpEnabled: true });
  t.after(() => bot.stop());
  const chatId = 608;
  const session = recipientSession(bot, chatId);
  session.stage = 'verifying';
  session.otpPhone = '0551111111';
  session.challengeId = 'challenge-0';
  await bot.handleUpdate(callback(chatId, 'resend_otp'));
  assert.deepEqual(shipchat.otpSent, ['0551111111']);
  assert.equal(session.challengeId, 'challenge-1');
  const sent = telegram.sent.at(-1);
  assert.match(sent.text, /رمز تحقق جديدًا/);
  assert.match(sent.text, /0551111111/);
  assert.equal(sent.extra.reply_markup.inline_keyboard[0][0].callback_data, 'resend_otp');
  // Outside VERIFYING the button is a no-op (stale message).
  session.stage = 'collecting';
  const sentCount = shipchat.otpSent.length;
  await bot.handleUpdate(callback(chatId, 'resend_otp'));
  assert.equal(shipchat.otpSent.length, sentCount);
  assert.equal(telegram.answers.at(-1).text, 'لا يوجد تحقق جارٍ حاليًا.');
});

test('a wrong OTP code offers the resend button instead of only /start', async (t) => {
  const { bot, telegram } = makeBot({ otpEnabled: true });
  t.after(() => bot.stop());
  const chatId = 609;
  const session = recipientSession(bot, chatId);
  session.stage = 'verifying';
  session.otpPhone = '0551111111';
  session.challengeId = 'challenge-1';
  await bot.handleUpdate(update(chatId, '000000'));
  const msg = telegram.sent.at(-1);
  assert.match(msg.text, /غير صحيح/);
  assert.equal(msg.extra.reply_markup.inline_keyboard[0][0].callback_data, 'resend_otp');
  assert.equal(session.stage, 'verifying', 'still waiting for the code');
});

// A payment in flight is recorded durably, survives a process restart,
// and is still delivered after the new process resumes the watch.
test('a payment in flight is recorded, survives a restart, and is delivered after resume', async (t) => {
  const { bot, telegram, shipchat, pendingPaymentsPath } = makeBot();
  t.after(() => bot.stop());
  const chatId = 610;

  await bot.handleUpdate(update(chatId, '/new'));
  await chooseCollectionRole(bot,chatId,'recipient');
  await bot.handleUpdate(update(chatId, 'أبغى أشحن ملابس من الرياض حي النرجس لجدة حي الروضة، الوزن 2 كيلو، وقيمتها 200 ريال', 2));
  // Guided flow (#15) asks recipient first: one picker confirmation after
  // each message, recipient details before sender details.
  await choosePending(bot, chatId);
  await bot.handleUpdate(update(chatId, 'المستلم سارة جوالها 0551111111 وعنوانها شارع التحلية 5', 3));
  await choosePending(bot, chatId);
  await bot.handleUpdate(update(chatId, 'اسمي محمد جوالي 0550000000 وعنواني شارع الملك فهد 10', 4));
  await choosePending(bot, chatId);
  await bot.handleUpdate(callback(chatId, 'confirm'));
  await bot.handleUpdate(callback(chatId, 'carrier:1', 51));
  assert.equal(recipientSession(bot, chatId).stage, 'awaiting_payment');

  // The record is on disk before any restart happens.
  const records = loadPendingPayments(pendingPaymentsPath);
  assert.equal(records.length, 1);
  assert.equal(records[0].orderId, 'sh0000000099');
  assert.equal(records[0].chatId, chatId);
  assert.equal(records[0].courierName, 'سمسا');
  assert.equal(records[0].selectedCourier.partnerId,'1');
  assert.match(records[0].checkoutUrl,/shipchat.app\/telegram-checkout/);

  // Simulate a restart: a fresh Bot on the same file, same backend.
  const telegram2 = new StubTelegram();
  const bot2 = new Bot({
    telegram: telegram2,
    agent: new StubAgent(),
    shipchatBaseUrl: 'http://127.0.0.1:3000',
    catalogTtlMs: 60_000,
    paymentPollIntervalMs: 3_600_000,
    paymentPollMaxAttempts: 40,
    shipchatClientFactory: () => shipchat,
    pendingPaymentsPath,
  });
  t.after(() => bot2.stop());
  await bot2.resumePendingPayments();
  const resumed = bot2.sessionFor(chatId);
  assert.equal(resumed.stage, 'awaiting_payment');
  assert.equal(resumed.orderId, 'sh0000000099');
  assert.equal(resumed.selectedCourier.name, 'سمسا');
  assert.equal(resumed.selectedCourier.partnerId,'1');
  assert.equal(resumed.checkoutUrl,records[0].checkoutUrl);
  assert.notEqual(resumed.paymentWatchTimer, null, 'watch resumed');

  // The resumed watch polls the same backend and delivers the waybill.
  await bot2.checkPayment(chatId, resumed);
  assert.equal(telegram2.documents.length, 0, 'first sync still unpaid');
  await bot2.checkPayment(chatId, resumed);
  assert.equal(telegram2.documents.length, 1);
  assert.match(telegram2.documents[0].filename, /291758770148/);
  assert.equal(resumed.stage, 'done');
  // Delivery forgets the record: a later restart has nothing to resume.
  assert.equal(loadPendingPayments(pendingPaymentsPath)[0].deliveryMessageId,999,'accepted document receipt retained across restarts');
});

// Resume must ignore stale records and must never clobber a live
// conversation that already has an order in progress.
test('resume migrates legacy pending records and never clobbers a live session', async (t) => {
  const { bot, pendingPaymentsPath } = makeBot();
  t.after(() => bot.stop());
  const now = Date.now();
  savePendingPayments(pendingPaymentsPath, [
    { chatId: 611, orderId: 'sh-stale', orderNumber: 'sh-stale', updatedAt: now - 3 * 60 * 60 * 1000 },
    { chatId: 612, orderId: 'sh-live', orderNumber: 'sh-live', updatedAt: now },
  ]);
  // Chat 612 already has a live session mid-collection.
  const live = recipientSession(bot, 612);
  live.fields.senderName = 'محمد';
  await bot.resumePendingPayments();
  assert.equal(bot.sessions.has(611), true, 'legacy pending orders remain tracked until resolved');
  assert.equal(recipientSession(bot, 612).stage, 'collecting', 'live session untouched');
  assert.equal(recipientSession(bot, 612).fields.senderName, 'محمد');
  assert.equal(recipientSession(bot, 612).orderId, null);
});

test('payment review, cancellation and refund never produce a paid acknowledgement',async(t)=>{
  const {bot,telegram,shipchat}=makeBot();t.after(()=>bot.stop());
  const s=recipientSession(bot, 950);s.stage='awaiting_payment';s.orderId='fixture';
  for(const state of ['payment_review','cancelled','refunded','order_creation_failed']) {
    shipchat.syncOrder=async()=>({state,lifecycle:{paymentState:'review'},result:null});
    await bot.checkPayment(950,s);
    assert.equal(s.paymentAcked,false);
  }
  assert.equal(telegram.sent.some(m=>/تم استلام الدفع/.test(m.text)),false);
});


for (const role of ['sender','recipient']) {
  test(`creator ${role}: own contact and location first, OTP for creator, immutable shipping direction`,async(t)=>{
    const {bot,telegram,shipchat}=makeBot({otpEnabled:true});t.after(()=>bot.stop());
    const id=1001,s=bot.sessionFor(id);
    bot.agent.respond=async()=>{throw new Error('guided input must not require a model');};
    await bot.handleUpdate(update(id,'/new'));
    const buttons=telegram.sent.at(-1).extra.reply_markup.inline_keyboard.flat();
    assert.deepEqual(buttons.map(b=>b.text),['📦 أنا المرسل','📬 أنا المستلم','👤 أنا وسيط شحن']);
    assert.equal(s.nextStep(),null);
    assert.equal(shipchat.otpSent.length,0);
    await chooseCollectionRole(bot,id,role);
    const sequence=role==='sender'?['sender','recipient']:['recipient','sender'];
    for(const side of sequence){
      assert.equal(s.nextStep().key,side+'Contact');
      await bot.handleUpdate(update(id,side==='sender'?'محمد أحمد 0550000000':'سارة أحمد 0551111111'));
      const city=side==='sender'?'senderCity':'city';
      assert.equal(s.nextStep().key,city);
      assert.equal(telegram.sent.at(-1).extra.reply_markup.inline_keyboard[0][0].callback_data,'loc:'+city);
      await bot.handleUpdate(update(id,side==='sender'?'الرياض':'جدة'));
      // Picker-skip rule: the typed city exactly matches one catalog
      // entry, so it is accepted directly — no confirmation picker.
      // The district was never typed, so its picker still opens from
      // the menu button, as the guided flow requires.
      assert.equal(s.pendingChoice,null);
      assert.equal(s.fields[city+'Id'],side==='sender'?3:2108);
      assert.equal(s.nextStep().key,side==='sender'?'senderDistrict':'district');
      await bot.handleUpdate(callback(id,'loc:'+(side==='sender'?'senderDistrict':'district')));
      assert.equal(s.pendingChoice.field,side==='sender'?'senderDistrict':'district');
      await bot.handleUpdate(callback(id,`pick:${s.pendingChoice.token}:item:0`));
      // The recipient still gives a street address; the sender does not
      // (owner rule 2026-12-12: his district is his address).
      if (side==='recipient') await bot.handleUpdate(update(id,'شارع التحلية مبنى 5'));
    }
    for(const text of ['كتب','٢','١٠٠']) await bot.handleUpdate(update(id,text));
    assert.equal(s.stage,'review');
    const phone=role==='sender'?'0550000000':'0551111111';
    assert.ok(telegram.sent.at(-1).text.includes('جوال صاحب الطلب: '+phone));
    await bot.handleUpdate(callback(id,'confirm'));
    assert.deepEqual(shipchat.otpSent,[phone]);
    assert.equal(shipchat.lastOrderBody,undefined);
    await bot.handleUpdate(update(id,'000000'));
    assert.equal(shipchat.lastOrderBody,undefined);
    await bot.handleUpdate(update(id,'123456'));
    assert.equal(shipchat.authPhone,phone);
    assert.equal(s.stage,'choosing_carrier');
    assert.equal(shipchat.lastOrderBody.senderPhone,'0550000000');
    assert.equal(shipchat.lastOrderBody.senderCityId,3);
    assert.equal(shipchat.lastOrderBody.senderAddress,'النرجس','sender district name is sent as the sender address (branch drop-off)');
    assert.equal(shipchat.lastOrderBody.recipientPhone,'0551111111');
    assert.equal(shipchat.lastOrderBody.cityId,2108);
    assert.equal(shipchat.lastOrderBody.address,'شارع التحلية مبنى 5');
    assert.equal(shipchat.addressReads,undefined);
    assert.equal(telegram.documents.length,0);
  });
}

test('role choice cannot be skipped by text, shared contacts or old buttons and resets between orders',async(t)=>{
  const {bot,telegram,shipchat}=makeBot();t.after(()=>bot.stop());const id=1002;
  const s=bot.sessionFor(id),empty={...s.fields};
  bot.agent.respond=async()=>{throw new Error('no extraction before role selection');};
  await bot.handleUpdate(update(id,'/new'));
  const oldToken=s.roleToken;
  for(const event of [update(id,'محمد 0550000000'),callback(id,'loc:city'),callback(id,'confirm'),{message:{chat:{id,type:'private'},contact:{phone_number:'0550000000'}}}]){
    await bot.handleUpdate(event);
    assert.equal(s.stage,'choosing_role');assert.deepEqual(s.fields,empty);
  }
  await bot.handleUpdate(callback(id,`role:${oldToken}:admin`));
  assert.equal(s.creatorRole,null);
  await chooseCollectionRole(bot,id,'sender');
  await bot.handleUpdate(callback(id,`role:${oldToken}:recipient`));
  assert.equal(s.creatorRole,'sender');
  await bot.handleUpdate(update(id,'/new'));
  assert.notEqual(s.roleToken,oldToken);assert.equal(s.creatorRole,null);
  await bot.handleUpdate(callback(id,`role:${oldToken}:sender`));
  assert.equal(s.creatorRole,null);assert.equal(shipchat.otpSent.length,0);
});

test('remembered authentication is reused only for the selected creator phone',async(t)=>{
  for(const same of [true,false]){
    const {bot,shipchat}=makeBot({otpEnabled:true});t.after(()=>bot.stop());const id=1003;
    seedDetails(bot,id);const s=bot.sessionFor(id);s.stage='review';
    shipchat.authenticated=true;shipchat.authPhone=same?'+966551111111':'+966550000000';
    await bot.handleUpdate(callback(id,'confirm'));
    if(same){assert.equal(shipchat.otpSent.length,0);assert.ok(shipchat.lastOrderBody);}
    else {assert.deepEqual(shipchat.otpSent,['0551111111']);assert.equal(shipchat.lastOrderBody,undefined);
      await bot.handleUpdate(update(id,'123456'));assert.equal(shipchat.authPhone,'0551111111');assert.ok(shipchat.lastOrderBody);}
  }
});

test('an OTP success without a matching authenticated creator cannot create an order',async(t)=>{
  const {bot,shipchat,telegram}=makeBot({otpEnabled:true});t.after(()=>bot.stop());const id=1004;
  seedDetails(bot,id);bot.sessionFor(id).stage='review';
  await bot.handleUpdate(callback(id,'confirm'));
  shipchat.verifyOtp=async()=>{shipchat.authenticated=true;shipchat.authPhone='0550000000';return {ok:true,authenticated:true,phone:shipchat.authPhone};};
  await bot.handleUpdate(update(id,'123456'));
  assert.equal(shipchat.lastOrderBody,undefined);assert.equal(bot.sessionFor(id).stage,'verifying');
  assert.ok(telegram.sent.at(-1).text.includes('مطابقة الجوال'));
});

test('pickup wording identifies the sender even when the creator is the recipient',()=>{
  assert.match(carrierListText([{name:'Fixture',priceSar:20,service:{method:'pickup'}}]),/استلام من عنوان المرسل/);
});

test('home preserves current work, new shipment clears transient state but keeps independent orders',async t=>{
 const {bot,telegram}=makeBot();t.after(()=>bot.stop());const s=recipientSession(bot,1100);s.fields.recipientName='سارة';s.workspace={nonce:'old'};s.undo=[{}];s.preferred={partnerId:'1'};
 await bot.handleUpdate(update(1100,'/start'));assert.equal(s.fields.recipientName,'سارة');assert.ok(telegram.sent.at(-1).extra.reply_markup.inline_keyboard.flat().some(x=>x.callback_data==='home:orders'));
 await bot.handleUpdate(callback(1100,'home:new'));assert.equal(s.creatorRole,null);assert.equal(s.workspace,null);assert.equal(s.undo.length,0);assert.equal(s.preferred,null);
});
test('questions preserve the requested field and back restores the preceding snapshot',async t=>{
 const {bot,telegram}=makeBot();t.after(()=>bot.stop());const s=recipientSession(bot,1101);
 await bot.handleUpdate(update(1101,'هل المندوب يستلم من بيتي؟'));assert.equal(s.fields.recipientName,'');assert.match(telegram.sent.at(-2).text,/التسليم تختلف/);assert.match(telegram.sent.at(-1).text,/اسم المستلم/);
 await bot.handleUpdate(update(1101,'سارة'));assert.equal(s.fields.recipientName,'سارة');await bot.handleUpdate(callback(1101,'flow:back'));assert.equal(s.fields.recipientName,'');assert.equal(s.creatorRole,'recipient');
});
test('draft storage is opt in, expires in two hours and never carries auth cookies or OTP',async t=>{
 const {bot}=makeBot();t.after(()=>bot.stop());const s=recipientSession(bot,1102);s.fields.recipientName='سارة';s.challengeId='private-otp';s.otpPhone='0551111111';
 assert.equal(fs.existsSync(bot.experience.draftPath),false);assert.equal(bot.experience.saveDraft(1102),true);const records=loadPendingPayments(bot.experience.draftPath);assert.equal(records[0].fields.recipientName,'سارة');assert.doesNotMatch(JSON.stringify(records),/challengeId|private-otp|cookies|otpPhone/);
 s.resetForNewOrder();await bot.experience.callback(1102,s,'draft',['restore']);assert.equal(s.fields.recipientName,'سارة');assert.equal(s.challengeId,null);records[0].expiresAt=Date.now()-1;savePendingPayments(bot.experience.draftPath,records);assert.equal(loadPendingPayments(bot.experience.draftPath).length,0);
});
test('workspace choices are nonce, step, role and catalog bound, and consumed once',async t=>{
 const {bot,telegram}=makeBot();t.after(()=>bot.stop());const s=recipientSession(bot,1103);Object.assign(s.fields,{recipientName:'سارة',recipientPhone:'0551111111'});
 s.workspace={nonce:'a'.repeat(24),mode:'location',field:'city',role:'recipient',orderId:null,expiresAt:Date.now()+10000};
 const data={nonce:s.workspace.nonce,action:'location',id:2108,name:'FAKE-NAME'};
 await bot.experience.webData(1103,s,JSON.stringify({...data,nonce:'wrong'}));assert.equal(s.fields.cityId,null);
 await bot.experience.webData(1103,s,JSON.stringify({...data,id:999999}));assert.equal(s.fields.cityId,null);
 await bot.experience.webData(1103,s,JSON.stringify(data));assert.equal(s.fields.cityId,2108);assert.notEqual(s.fields.city,'FAKE-NAME');assert.equal(s.workspace,null);
 await bot.experience.webData(1103,s,JSON.stringify(data));assert.match(telegram.sent.at(-1).text,/قديم/);assert.equal(s.fields.districtId,null);
});
test('review Mini App validates district membership atomically and ignores submitted payment fields',async t=>{
 const {bot}=makeBot();t.after(()=>bot.stop());seedDetails(bot,1104);const s=bot.sessionFor(1104);s.stage='review';
 s.workspace={nonce:'a'.repeat(24),mode:'review',role:'recipient',orderId:null,expiresAt:Date.now()+10000};const original=s.fields.senderName;
 await bot.experience.webData(1104,s,JSON.stringify({nonce:s.workspace.nonce,action:'review',fields:{senderName:'اسم جديد',senderCityId:3,senderDistrictId:201}}));assert.equal(s.fields.senderName,original);
 await bot.experience.webData(1104,s,JSON.stringify({nonce:s.workspace.nonce,action:'review',fields:{senderName:'اسم جديد',senderPhone:'bad'}}));assert.equal(s.fields.senderName,original);
 await bot.experience.webData(1104,s,JSON.stringify({nonce:s.workspace.nonce,action:'review',fields:{senderName:'اسم جديد',paid:true,priceSar:1}}));assert.equal(s.fields.senderName,'اسم جديد');assert.equal(s.fields.paid,undefined);assert.equal(s.orderId,null);
});
test('calculator selection re-reads server price and persists only a preference for final confirmation',async t=>{
 const {bot,shipchat}=makeBot();t.after(()=>bot.stop());const s=bot.sessionFor(1105);shipchat.quote=async()=>({carriers:[{partnerId:'1',priceSar:19.99}]});
 s.workspace={nonce:'a'.repeat(24),mode:'calculator',role:null,orderId:null,expiresAt:Date.now()+10000};await bot.experience.webData(1105,s,JSON.stringify({nonce:s.workspace.nonce,action:'calculator',from:3,to:2108,weight:20,partnerId:'1',priceSar:1}));
 assert.equal(s.preferred.priceSar,19.99);assert.equal(s.fields.weightKg,20);assert.equal(s.fields.senderCityId,3);assert.equal(s.fields.cityId,2108);assert.equal(s.stage,'choosing_role');assert.equal(s.orderId,null);assert.equal(shipchat.lastOrderBody,undefined);
});
test('support responses are delivered once, resume from disk, and stay bound to their ticket',async t=>{
 const {bot,shipchat,telegram}=makeBot();t.after(()=>bot.stop());shipchat.support=async()=>({id:'SC-fixture'});shipchat.supportReplies=async()=>({requests:[{id:'SC-other',response:'foreign'},{id:'SC-fixture',status:'open',response:'تمت مراجعة طلبك'}]});
 await bot.experience.support(1106,null,shipchat);await bot.experience.pollSupport();assert.equal(telegram.sent.filter(m=>m.text.includes('تمت مراجعة')).length,1);assert.equal(telegram.sent.some(m=>m.text.includes('foreign')),false);
 bot.experience.supportJobs=loadPendingPayments(bot.experience.supportPath);bot.experience.supportJobs[0].polledAt=0;await bot.experience.pollSupport();assert.equal(telegram.sent.filter(m=>m.text.includes('تمت مراجعة')).length,1);
});
test('history sign-in verifies its own phone without creating an order or overwriting a shipment draft',async t=>{
 const {bot,shipchat}=makeBot({otpEnabled:true});t.after(()=>bot.stop());const s=recipientSession(bot,1107);s.fields.recipientName='سارة';let reads=0;shipchat.getOrders=async()=>{reads++;return{orders:[],total:0};};
 await bot.handleUpdate(callback(1107,'account:login'));await bot.handleUpdate(update(1107,'0550000000'));assert.equal(s.historyLogin.phase,'code');assert.equal(reads,0);await bot.handleUpdate(update(1107,'000000'));assert.equal(reads,0);assert.equal(shipchat.lastOrderBody,undefined);await bot.handleUpdate(update(1107,'123456'));assert.equal(s.historyLogin,null);assert.equal(reads,1);assert.equal(s.fields.recipientName,'سارة');assert.equal(s.creatorRole,'recipient');assert.equal(shipchat.lastOrderBody,undefined);
});

test('sharing a contact at the account SMS limit shows the real send failure without asking for a code',async t=>{
 const {ShipChatError}=require('../shipchat');const {bot,shipchat,telegram}=makeBot({otpEnabled:true});t.after(()=>bot.stop());let sends=0;
 shipchat.sendOtp=async()=>{sends++;throw new ShipChatError('وصل هذا الرقم لحد الرسائل اليومي. استخدم الرمز الأخير أو حاول لاحقًا.',429);};
 await bot.handleUpdate(callback(1201,'account:login'));
 await bot.handleUpdate({message:{chat:{id:1201,type:'private'},contact:{phone_number:'+966 55 000 0000'}}});
 const s=bot.sessionFor(1201);assert.equal(s.historyLogin.phase,'phone');assert.equal(s.historyLogin.phone,'0550000000');assert.equal(sends,1);
 assert.match(telegram.sent.at(-1).text,/حد رسائل.*24 ساعة/);assert.doesNotMatch(telegram.sent.at(-1).text,/راجع.*الرمز|أرسلنا/);
 assert.equal(telegram.sent.at(-1).extra.reply_markup.inline_keyboard[0][0].callback_data,'account:resend');assert.equal(shipchat.lastOrderBody,undefined);
});
test('a failed history OTP resend preserves the existing challenge for verification',async t=>{
 const {ShipChatError}=require('../shipchat');const {bot,shipchat,telegram}=makeBot({otpEnabled:true});t.after(()=>bot.stop());shipchat.getOrders=async()=>({orders:[],total:0});
 await bot.handleUpdate(callback(1202,'account:login'));await bot.handleUpdate(update(1202,'0550000000'));
 const s=bot.sessionFor(1202),challenge=s.historyLogin.challengeId;
 shipchat.sendOtp=async()=>{throw new ShipChatError('انتظر دقيقة قبل طلب رمز جديد.',429);};
 await bot.handleUpdate(callback(1202,'account:resend'));assert.equal(s.historyLogin.phase,'code');assert.equal(s.historyLogin.challengeId,challenge);assert.match(telegram.sent.at(-1).text,/انتظر دقيقة/);
 await bot.handleUpdate(update(1202,'123456'));assert.equal(s.historyLogin,null);assert.equal(shipchat.lastOrderBody,undefined);
});

test('one successful verification is reused for the next shipment and account history',async t=>{
 const {bot,shipchat}=makeBot({otpEnabled:true});t.after(()=>bot.stop());const id=1300;
 seedDetails(bot,id);bot.sessionFor(id).stage='review';await bot.handleUpdate(callback(id,'confirm'));await bot.handleUpdate(update(id,'123456'));assert.equal(shipchat.otpSent.length,1);
 await bot.handleUpdate(update(id,'/new'));seedDetails(bot,id);bot.sessionFor(id).stage='review';await bot.handleUpdate(callback(id,'confirm'));
 assert.equal(shipchat.otpSent.length,1);assert.equal(bot.sessionFor(id).stage,'choosing_carrier');
 let reads=0;shipchat.getOrders=async()=>{reads++;return{orders:[],total:0};};await bot.handleUpdate(callback(id,'account:login'));assert.equal(reads,1);assert.equal(bot.sessionFor(id).historyLogin,null);assert.equal(shipchat.otpSent.length,1);
 shipchat.authenticated=false;await bot.handleUpdate(update(id,'/new'));seedDetails(bot,id);bot.sessionFor(id).stage='review';await bot.handleUpdate(callback(id,'confirm'));assert.equal(shipchat.otpSent.length,2);assert.equal(bot.sessionFor(id).stage,'verifying');
});

test('restored account sessions are checked by the server before history and rejected when revoked',async t=>{
 const {ShipChatClient}=require('../shipchat'),{Accounts}=require('../accounts');const {bot}=makeBot({otpEnabled:true});t.after(()=>bot.stop());let valid=true,reads=0,sends=0;
 const clientFactory=()=>new ShipChatClient('http://fixture',async(url,options)=>{
  const route=new URL(url).pathname;let body={ok:true};
  if(route==='/api/customer/session')body={...body,enabled:true,authenticated:valid&&options.headers.Cookie==='shipping-customer='+'e'.repeat(64),phone:'+966551111111',expiresAt:Date.now()+60000};
  else if(route==='/api/orders'){reads++;body={...body,orders:[],total:0};}
  else if(route==='/api/customer/otp/send')sends++;
  return new Response(JSON.stringify(body),{headers:{'content-type':'application/json'}});
 });
 const c=clientFactory();c.jar.cookies.set('shipping-customer','e'.repeat(64));bot.accounts.remember(1400,c,await c.customerSession());
 bot.clients.clear();bot.shipchatClientFactory=clientFactory;bot.accounts=new Accounts(bot);
 await bot.handleUpdate(callback(1400,'account:login'));assert.equal(reads,1);assert.equal(sends,0);assert.equal(bot.sessionFor(1400).historyLogin,null);
 valid=false;await bot.handleUpdate(callback(1400,'account:login'));assert.equal(reads,1);assert.equal(sends,0);assert.equal(bot.sessionFor(1400).historyLogin.phase,'phone');assert.equal(bot.accounts.rows.length,0);
});

for(const role of ['sender','recipient'])test(`saved account address fills ${role} without retyping or changing the stored warehouse`,async t=>{
 const {bot,shipchat,telegram}=makeBot({otpEnabled:true});t.after(()=>bot.stop());const id=1500,s=bot.sessionFor(id);shipchat.authenticated=true;shipchat.authPhone='0550000000';
 const saved={id:'owned-warehouse',version:3,label:'المستودع الرئيسي',name:'محمد أحمد',phone:'0550000000',city:'الرياض',cityId:3,district:'النرجس',districtId:101,address:'شارع الملك فهد مبنى 10',isDefault:true};shipchat.savedAddresses=[saved];
 await chooseCollectionRole(bot,id,role);assert.equal(s.pendingChoice.suggested,true);assert.deepEqual(telegram.sent.at(-1).extra.reply_markup.inline_keyboard.flat().map(b=>b.text),['استخدم العنوان','اختر عنوانًا آخر','عنوان جديد']);assert.equal(s.fields.senderName,'');assert.equal(s.fields.recipientName,'');
 await bot.handleUpdate(update(id,'مستودعاتي وعناويني'));assert.equal(s.pendingChoice.saved,true);assert.match(telegram.sent.at(-1).text,/المحفوظة|مستودعاتي/);
 await bot.handleUpdate(callback(id,`pick:${s.pendingChoice.token}:item:0`));
 if(role==='sender'){assert.equal(s.fields.senderName,saved.name);assert.equal(s.fields.senderPhone,saved.phone);assert.equal(s.fields.senderAddressId,saved.id);assert.equal(s.fields.senderAddressVersion,3);assert.equal(s.fields.senderCityId,3);assert.equal(s.fields.senderDistrictId,101);assert.equal(s.fields.senderAddress,saved.address);assert.equal(s.fields.recipientName,'');}
 else{assert.equal(s.fields.recipientName,saved.name);assert.equal(s.fields.recipientPhone,saved.phone);assert.equal(s.fields.cityId,3);assert.equal(s.fields.districtId,101);assert.equal(s.fields.address,saved.address);assert.equal(s.fields.senderAddressId,undefined);assert.equal(s.fields.senderName,'');}
 assert.equal(s.nextStep().group,role==='sender'?'recipient':'sender');assert.deepEqual(shipchat.savedAddresses,[saved]);assert.equal(shipchat.otpSent.length,0);assert.equal(shipchat.lastOrderBody,undefined);
});
test('saved addresses require account verification and resume the requested party after OTP',async t=>{
 const {bot,shipchat}=makeBot({otpEnabled:true});t.after(()=>bot.stop());const id=1501,s=bot.sessionFor(id);shipchat.savedAddresses=[];await chooseCollectionRole(bot,id,'sender');
 await bot.handleUpdate(callback(id,`address:${s.roleToken}:s`));assert.equal(shipchat.addressReads,undefined);assert.equal(shipchat.otpSent.length,0);
 await bot.handleUpdate(callback(id,`address:${s.roleToken}:s:login`));assert.equal(s.stage,'account_phone');
 await bot.handleUpdate({message:{chat:{id,type:'private'},contact:{phone_number:'0550000000'}}});assert.equal(s.stage,'verifying');
 await bot.handleUpdate(update(id,'000000'));assert.equal(shipchat.addressReads,undefined);
 await bot.handleUpdate(update(id,'123456'));assert.equal(s.pendingChoice.saved,true);assert.equal(s.pendingChoice.side,'s');assert.equal(shipchat.lastOrderBody,undefined);
});
test('saved address entry rejects old shipment tokens and the wrong participant',async t=>{
 const {bot,shipchat}=makeBot({otpEnabled:true});t.after(()=>bot.stop());const id=1502,s=bot.sessionFor(id);await chooseCollectionRole(bot,id,'recipient');
 await bot.handleUpdate(callback(id,`address:${s.roleToken}:s`));await bot.handleUpdate(callback(id,'address:oldtoken:r'));assert.equal(shipchat.addressReads,undefined);assert.equal(shipchat.otpSent.length,0);
});
test('shared contact supplies its name and phone together without replacing an existing name',async t=>{
 const {bot}=makeBot();t.after(()=>bot.stop());const id=1503,s=bot.sessionFor(id);await chooseCollectionRole(bot,id,'recipient');
 await bot.handleUpdate({message:{chat:{id,type:'private'},contact:{phone_number:'+966550000000',first_name:'Ahmed',last_name:'Ali'}}});assert.equal(s.fields.recipientName,'Ahmed Ali');assert.equal(s.fields.recipientPhone,'0550000000');assert.equal(s.nextStep().key,'city');
 s.fields.recipientPhone='';await bot.handleUpdate({message:{chat:{id,type:'private'},contact:{phone_number:'0550000000',first_name:'اسم مختلف'}}});assert.equal(s.fields.recipientName,'Ahmed Ali');
});
test('a changed saved warehouse is refreshed before applying its data',async t=>{
 const {bot,shipchat,telegram}=makeBot({otpEnabled:true});t.after(()=>bot.stop());const id=1504,s=bot.sessionFor(id);shipchat.authenticated=true;shipchat.authPhone='0550000000';shipchat.savedAddresses=[{id:'owned',version:1,label:'المستودع',city:'الرياض'}];await chooseCollectionRole(bot,id,'sender');await bot.handleUpdate(update(id,'مستودعاتي وعناويني'));const token=s.pendingChoice.token;shipchat.savedAddresses=[{id:'owned',version:2,label:'المستودع الجديد',city:'الرياض'}];await bot.handleUpdate(callback(id,`pick:${token}:item:0`));assert.equal(s.fields.senderName,'');assert.equal(s.pendingChoice.options[0].version,2);assert.ok(telegram.sent.some(m=>m.text.includes('تغير العنوان المحفوظ')));
});

test('default address is proposed automatically but applied only on explicit confirmation',async t=>{
 const {bot,shipchat,telegram}=makeBot({otpEnabled:true});t.after(()=>bot.stop());const id=1600,s=bot.sessionFor(id);shipchat.authenticated=true;shipchat.authPhone='0550000000';
 shipchat.savedAddresses=[{id:'default',version:1,label:'الرئيسي',name:'محمد',phone:'0550000000',city:'الرياض',cityId:3,district:'النرجس',districtId:101,address:'شارع الملك فهد',isDefault:true},{id:'second',version:1,label:'الثاني',city:'جدة'}];
 await chooseCollectionRole(bot,id,'sender');assert.equal(s.pendingChoice.suggested,true);assert.equal(s.fields.senderName,'');assert.match(telegram.sent.at(-1).text,/تستخدم عنوانك المحفوظ/);
 await bot.handleUpdate(callback(id,`pick:${s.pendingChoice.token}:item:0`));assert.equal(s.fields.senderAddressId,'default');assert.equal(s.nextStep().group,'recipient');assert.equal(shipchat.otpSent.length,0);
});
test('returning customer can choose a different address or enter a new one without altering defaults',async t=>{
 const {bot,shipchat}=makeBot({otpEnabled:true});t.after(()=>bot.stop());const id=1601,s=bot.sessionFor(id);shipchat.authenticated=true;shipchat.authPhone='0550000000';const addresses=[{id:'default',version:1,isDefault:true,label:'الرئيسي',city:'الرياض',district:'النرجس'},{id:'second',version:1,label:'الثاني',city:'جدة'}];shipchat.savedAddresses=addresses;
 await chooseCollectionRole(bot,id,'recipient');await bot.handleUpdate(callback(id,`pick:${s.pendingChoice.token}:other`));assert.equal(s.pendingChoice.options.length,2);assert.equal(s.pendingChoice.suggested,undefined);
 await bot.handleUpdate(update(id,'/new'));await chooseCollectionRole(bot,id,'recipient');await bot.handleUpdate(callback(id,`pick:${s.pendingChoice.token}:back`));assert.equal(s.pendingChoice,null);assert.equal(s.nextStep().key,'recipientContact');assert.deepEqual(shipchat.savedAddresses,addresses);assert.equal(shipchat.lastOrderBody,undefined);
});
test('Telegram profile names are suggestions only and editable without changing the other party',async t=>{
 for(const action of ['use','edit']){const {bot,shipchat,telegram}=makeBot({otpEnabled:true});t.after(()=>bot.stop());const id=1602,s=bot.sessionFor(id),event=callback(id,`role:${s.roleToken}:recipient`);event.callback_query.from={first_name:'Ahmed',last_name:'Ali'};
 s.chooseRole('recipient');await bot.locations.start(id,s,event.callback_query.from);assert.equal(s.fields.recipientName,'');assert.match(telegram.sent.at(-1).text,/اسمك في حسابك: Ahmed Ali/);assert.equal(shipchat.addressReads,undefined);
 const token=s.nameSuggestion.token;await bot.handleUpdate(callback(id,`name:${token}:${action}`));assert.equal(s.fields.recipientName,action==='use'?'Ahmed Ali':'');assert.equal(s.fields.senderName,'');assert.equal(s.nameSuggestion,null);assert.equal(shipchat.otpSent.length,0);
 if(action==='edit'){await bot.handleUpdate(update(id,'سارة أحمد'));assert.equal(s.fields.recipientName,'سارة أحمد');}
 await bot.handleUpdate(callback(id,`name:${token}:use`));assert.equal(s.fields.recipientName,action==='use'?'Ahmed Ali':'سارة أحمد');}
});
test('expired sessions do not reveal a saved default; failed address reads retain manual entry',async t=>{
 const {bot,shipchat,telegram}=makeBot({otpEnabled:true});t.after(()=>bot.stop());const id=1603,s=bot.sessionFor(id);shipchat.savedAddresses=[{id:'private',isDefault:true,label:'private-label'}];await chooseCollectionRole(bot,id,'sender');assert.equal(shipchat.addressReads,undefined);assert.equal(s.pendingChoice,null);assert.ok(telegram.sent.every(m=>!m.text.includes('private-label')));
 await bot.handleUpdate(update(id,'/new'));shipchat.authenticated=true;shipchat.getAddresses=async()=>{throw new Error('fixture failure');};await chooseCollectionRole(bot,id,'sender');assert.equal(s.pendingChoice,null);assert.ok(telegram.sent.at(-1).extra.reply_markup.keyboard);assert.ok(telegram.sent.some(m=>m.text.includes('تعذر تحميل عناوينك')));
});

test('broker verifies their own phone before collecting independent sender and recipient details',async t=>{
 const {bot,shipchat}=makeBot({otpEnabled:true});t.after(()=>bot.stop());const id=1700,s=bot.sessionFor(id);
 await chooseCollectionRole(bot,id,'broker');assert.equal(s.stage,'account_phone');assert.equal(s.fields.senderPhone,'');assert.equal(s.fields.recipientPhone,'');
 await bot.handleUpdate({message:{chat:{id,type:'private'},contact:{phone_number:'0552222222',first_name:'Broker'}}});assert.deepEqual(shipchat.otpSent,['0552222222']);assert.equal(s.fields.senderName,'');
 await bot.handleUpdate(update(id,'000000'));assert.equal(s.stage,'verifying');assert.equal(shipchat.lastOrderBody,undefined);
 await bot.handleUpdate(update(id,'123456'));assert.equal(s.nextStep().group,'sender');assert.equal(s.creatorPhone(),'0552222222');
 seedDetails(bot,id);s.stage='review';await bot.handleUpdate(callback(id,'confirm'));assert.equal(s.stage,'choosing_carrier');assert.deepEqual(shipchat.otpSent,['0552222222']);
 assert.equal(shipchat.lastOrderBody.creatorRole,'broker');assert.equal(shipchat.lastOrderBody.senderPhone,'0550000000');assert.equal(shipchat.lastOrderBody.recipientPhone,'0551111111');assert.equal(shipchat.lastOrderBody.brokerPhone,undefined);
 await bot.handleUpdate(update(id,'/new'));await chooseCollectionRole(bot,id,'broker');assert.equal(s.nextStep().group,'sender');assert.deepEqual(shipchat.otpSent,['0552222222']);
});
test('non-text messages keep brokers at OTP until successful verification',async t=>{
 const {bot,shipchat,telegram}=makeBot({otpEnabled:true});t.after(()=>bot.stop());
 const id=1750,s=bot.sessionFor(id);
 await chooseCollectionRole(bot,id,'broker');
 await bot.handleUpdate(update(id,'0552222222'));
 const challenge=s.challengeId;
 for(const content of [{text:''},{text:'   '},{photo:[{file_id:'fixture-photo'}]},{sticker:{file_id:'fixture-sticker'}}]){
  await bot.handleUpdate({message:{chat:{id,type:'private'},...content}});
  assert.equal(s.stage,'verifying');assert.equal(s.challengeId,challenge);
  assert.notEqual(shipchat.authenticated,true);assert.equal(shipchat.lastOrderBody,undefined);
  assert.match(telegram.sent.at(-1).text,/ما زلنا ننتظر رمز التحقق/);
  assert.doesNotMatch(telegram.sent.at(-1).text,/تفاصيل الشحنة/);
  assert.equal(telegram.sent.at(-1).extra.reply_markup.inline_keyboard[0][0].callback_data,'resend_otp');
 }
 assert.deepEqual(shipchat.otpSent,['0552222222']);
 await bot.handleUpdate(update(id,'000000'));assert.equal(s.stage,'verifying');
 await bot.handleUpdate(update(id,'123456'));
 assert.equal(shipchat.authenticated,true);assert.equal(s.stage,'collecting');assert.equal(s.nextStep().group,'sender');
});
test('non-text account login messages ask for OTP without reading orders or changing the draft',async t=>{
 const {bot,shipchat,telegram}=makeBot({otpEnabled:true});t.after(()=>bot.stop());
 const id=1751,s=recipientSession(bot,id);s.fields.recipientName='سارة';
 let reads=0;shipchat.getOrders=async()=>{reads++;return{orders:[],total:0};};
 await bot.handleUpdate(callback(id,'account:login'));await bot.handleUpdate(update(id,'0550000000'));
 const challenge=s.historyLogin.challengeId;
 await bot.handleUpdate({message:{chat:{id,type:'private'},text:''}});
 assert.equal(s.historyLogin.phase,'code');assert.equal(s.historyLogin.challengeId,challenge);
 assert.equal(reads,0);assert.equal(shipchat.lastOrderBody,undefined);assert.equal(s.fields.recipientName,'سارة');
 assert.match(telegram.sent.at(-1).text,/ما زلنا ننتظر رمز التحقق/);
 assert.equal(telegram.sent.at(-1).extra.reply_markup.inline_keyboard[0][0].callback_data,'account:resend');
 assert.deepEqual(shipchat.otpSent,['0550000000']);
 await bot.handleUpdate(update(id,'123456'));assert.equal(s.historyLogin,null);assert.equal(reads,1);
});
test('expired broker authentication rechecks the broker phone, never either shipping contact',async t=>{
 const {bot,shipchat}=makeBot({otpEnabled:true});t.after(()=>bot.stop());const id=1701,s=bot.sessionFor(id);shipchat.authenticated=true;shipchat.authPhone='0552222222';await chooseCollectionRole(bot,id,'broker');seedDetails(bot,id);s.stage='review';shipchat.authenticated=false;
 await bot.handleUpdate(callback(id,'confirm'));assert.deepEqual(shipchat.otpSent,['0552222222']);assert.equal(shipchat.lastOrderBody,undefined);await bot.handleUpdate(update(id,'123456'));assert.equal(s.stage,'choosing_carrier');assert.equal(s.fields.senderPhone,'0550000000');assert.equal(s.fields.recipientPhone,'0551111111');
});

test('own shared phone is suggested after /new and restart without granting verification',async t=>{
 const {bot,telegram,shipchat,pendingPaymentsPath}=makeBot({otpEnabled:true});t.after(()=>bot.stop());const id=1800,s=bot.sessionFor(id);
 await chooseCollectionRole(bot,id,'sender');await bot.handleUpdate({message:{chat:{id,type:'private'},from:{id},contact:{user_id:id,phone_number:'+966550000000',first_name:'Ahmed'}}});
 assert.equal(s.fields.senderPhone,'0550000000');assert.equal(bot.sharedPhone.get(id),'0550000000');assert.notEqual(shipchat.authenticated,true);
 await bot.handleUpdate(update(id,'/new'));await chooseCollectionRole(bot,id,'sender');await bot.handleUpdate(update(id,'أحمد محمد'));
 assert.match(telegram.sent.at(-1).text,/جوالك المنتهي بـ 0000/);assert.equal(s.fields.senderPhone,'');const stale=s.phoneSuggestion.token;
 await bot.handleUpdate(callback(id,`phone:${stale}:use`));assert.equal(s.fields.senderPhone,'0550000000');assert.equal(s.nextStep().key,'senderCity');assert.equal(s.fields.recipientPhone,'');
 seedDetails(bot,id);s.stage='review';await bot.handleConfirm(id,s);assert.deepEqual(shipchat.otpSent,['0550000000']);assert.equal(shipchat.lastOrderBody,undefined);
 const restarted=new Bot({telegram,agent:new StubAgent(),shipchatClientFactory:()=>shipchat,pendingPaymentsPath});t.after(()=>restarted.stop());
 await chooseCollectionRole(restarted,id,'recipient');await restarted.handleUpdate(update(id,'أحمد محمد'));const rs=restarted.sessionFor(id);assert.match(telegram.sent.at(-1).text,/جوالك المنتهي بـ 0000/);
 await restarted.handleUpdate(callback(id,`phone:${stale}:use`));assert.equal(rs.fields.recipientPhone,'');
 await restarted.handleUpdate(callback(id,`phone:${rs.phoneSuggestion.token}:use`));assert.equal(rs.fields.recipientPhone,'0550000000');assert.equal(rs.fields.senderPhone,'');
});
test('verified account phone can be reused without sharing and change-number preserves manual choice',async t=>{
 const {bot,telegram,shipchat}=makeBot({otpEnabled:true});t.after(()=>bot.stop());const id=1801,s=bot.sessionFor(id);shipchat.authenticated=true;shipchat.authPhone='0551111111';
 await chooseCollectionRole(bot,id,'sender');await bot.handleUpdate(update(id,'أحمد محمد'));assert.match(telegram.sent.at(-1).text,/1111/);const token=s.phoneSuggestion.token;
 await bot.handleUpdate(callback(id,`phone:${token}:edit`));assert.equal(s.fields.senderPhone,'');assert.equal(s.phoneSuggestion,null);
 await bot.handleUpdate(update(id,'0552222222'));assert.equal(s.fields.senderPhone,'0552222222');await bot.handleUpdate(callback(id,`phone:${token}:use`));assert.equal(s.fields.senderPhone,'0552222222');
 assert.equal(shipchat.otpSent.length,0);
});
test('another person contact cannot become own-phone suggestion and brokers never fill shipping contacts with own phone',async t=>{
 const {bot,shipchat,telegram}=makeBot({otpEnabled:true});t.after(()=>bot.stop());const id=1802,s=bot.sessionFor(id);
 await chooseCollectionRole(bot,id,'sender');await bot.handleUpdate({message:{chat:{id,type:'private'},from:{id},contact:{user_id:999,phone_number:'0553333333',first_name:'Other'}}});assert.equal(bot.sharedPhone.get(id),null);
 await bot.handleUpdate({message:{chat:{id,type:'private'},from:{id},contact:{user_id:id,phone_number:'0552222222'}}});
 shipchat.authenticated=true;shipchat.authPhone='0552222222';await bot.handleUpdate(update(id,'/new'));await chooseCollectionRole(bot,id,'broker');assert.equal(s.brokerPhone,'0552222222');assert.equal(s.phoneSuggestion,null);
 await bot.handleUpdate(update(id,'أحمد محمد'));assert.equal(s.fields.senderPhone,'');assert.doesNotMatch(telegram.sent.at(-1).text,/جوالك المنتهي/);assert.equal(shipchat.otpSent.length,0);
});

test('one identity card confirms profile name and remembered phone together; stale buttons cannot overwrite',async t=>{
 for(const role of ['sender','recipient']){
 const {bot,telegram,shipchat}=makeBot({otpEnabled:true});t.after(()=>bot.stop());const id=1900,s=bot.sessionFor(id);
 bot.sharedPhone.remember({chat:{id,type:'private'},from:{id},contact:{user_id:id,phone_number:'0550000000'}});
 const event=callback(id,`role:${s.roleToken}:${role}`);event.callback_query.from={first_name:'Ahmed',last_name:'Ali'};
 s.chooseRole(role);await bot.locations.start(id,s,event.callback_query.from);assert.match(telegram.sent.at(-1).text,/الاسم: Ahmed Ali/);assert.match(telegram.sent.at(-1).text,/0000/);assert.equal(s.fields[role+'Phone'],'');
 const token=s.identitySuggestion.token;await bot.handleUpdate(callback(id,`identity:${token}:use`));assert.equal(s.fields[role+'Name'],'Ahmed Ali');assert.equal(s.fields[role+'Phone'],'0550000000');assert.equal(s.fields[(role==='sender'?'recipient':'sender')+'Phone'],'');assert.equal(shipchat.otpSent.length,0);assert.notEqual(shipchat.authenticated,true);
 assert.equal(s.nameSuggestion,null);assert.equal(s.phoneSuggestion,null);
 await bot.handleUpdate(update(id,'/new'));await bot.handleUpdate(callback(id,`identity:${token}:use`));assert.equal(s.fields.senderPhone,'');assert.equal(s.fields.recipientPhone,'');
 }
});
test('editing the combined identity accepts a different name and phone without reviving the old suggestion',async t=>{
 const {bot,shipchat,telegram}=makeBot({otpEnabled:true});t.after(()=>bot.stop());const id=1901,s=bot.sessionFor(id);shipchat.authenticated=true;shipchat.authPhone='0550000000';
 const event=callback(id,`role:${s.roleToken}:sender`);event.callback_query.from={first_name:'Ahmed'};s.chooseRole('sender');await bot.locations.start(id,s,event.callback_query.from);const token=s.identitySuggestion.token;
 await bot.handleUpdate(callback(id,`identity:${token}:edit`));assert.equal(s.identitySuggestion,null);assert.equal(s.phoneSuggestion,null);
 await bot.handleUpdate(update(id,'خالد محمد 0552222222'));assert.equal(s.fields.senderName,'خالد محمد');assert.equal(s.fields.senderPhone,'0552222222');
 await bot.handleUpdate(callback(id,`identity:${token}:use`));assert.equal(s.fields.senderPhone,'0552222222');assert.equal(shipchat.otpSent.length,0);
});
test('remembered phone is offered explicitly in broker, account history and saved-address verification flows',async t=>{
 for(const purpose of ['broker','history','saved:s']){
 const {bot,shipchat}=makeBot({otpEnabled:true});t.after(()=>bot.stop());const id=1902,s=bot.sessionFor(id);shipchat.getOrders=async()=>({orders:[],total:0});
 // A previously verified account can expire; retain only a suggestion, never auth.
 bot.accounts.remember(id,shipchat,{authenticated:true,phone:'0552222222'});shipchat.authenticated=false;
 if(purpose==='broker')await chooseCollectionRole(bot,id,'broker');else if(purpose==='history')await bot.experience.login(id,s);else{await chooseCollectionRole(bot,id,'sender');await bot.locations.login(id,s,'s');}
 assert.equal(s.accountPhoneSuggestion.phone,'0552222222');assert.equal(shipchat.otpSent.length,0);const token=s.accountPhoneSuggestion.token;
 await bot.handleUpdate(callback(id,`accountphone:${token}:use`));assert.deepEqual(shipchat.otpSent,['0552222222']);assert.equal(s.fields.senderPhone,'');assert.equal(s.fields.recipientPhone,'');
 await bot.handleUpdate(callback(id,`accountphone:${token}:use`));assert.equal(shipchat.otpSent.length,1);assert.notEqual(shipchat.authenticated,true);
 await bot.handleUpdate(update(id,'111111'));assert.notEqual(shipchat.authenticated,true);assert.equal(shipchat.lastOrderBody,undefined);
 await bot.handleUpdate(update(id,'123456'));assert.equal(shipchat.authenticated,true);assert.equal(shipchat.lastOrderBody,undefined);
 }
});
test('changing a remembered account number uses the new number; cancelled login suggestions are inert',async t=>{
 const {bot,shipchat}=makeBot({otpEnabled:true});t.after(()=>bot.stop());const id=1903,s=bot.sessionFor(id);bot.sharedPhone.rememberVerified(id,{authenticated:true,phone:'0550000000'});
 await bot.experience.login(id,s);const token=s.accountPhoneSuggestion.token;await bot.handleUpdate(callback(id,`accountphone:${token}:edit`));
 await bot.handleUpdate(update(id,'0552222222'));assert.deepEqual(shipchat.otpSent,['0552222222']);await bot.handleUpdate(callback(id,`accountphone:${token}:use`));assert.equal(shipchat.otpSent.length,1);
 await bot.experience.home(id);await bot.experience.login(id,s);const stale=s.accountPhoneSuggestion.token;await bot.experience.home(id);await bot.handleUpdate(callback(id,`accountphone:${stale}:use`));assert.equal(shipchat.otpSent.length,1);
});
test('sharing own phone is hidden and rejected for another shipping party while real contact remains accepted',async t=>{
 const {bot,telegram,shipchat}=makeBot({otpEnabled:true});t.after(()=>bot.stop());const id=1904,s=bot.sessionFor(id);shipchat.authenticated=true;shipchat.authPhone='0552222222';await chooseCollectionRole(bot,id,'broker');
 const hasShare=m=>m.extra.reply_markup?.keyboard?.some(row=>row.some(b=>b.request_contact));assert.equal(telegram.sent.some(hasShare),false);
 await bot.handleUpdate({message:{chat:{id,type:'private'},from:{id},contact:{user_id:id,phone_number:'0552222222',first_name:'Broker'}}});assert.equal(s.fields.senderPhone,'');assert.equal(s.fields.senderName,'');
 await bot.handleUpdate({message:{chat:{id,type:'private'},from:{id},contact:{user_id:999,phone_number:'0551111111',first_name:'Customer'}}});assert.equal(s.fields.senderPhone,'0551111111');assert.equal(s.fields.senderName,'Customer');assert.equal(s.brokerPhone,'0552222222');
 // An already displayed reply keyboard is explicitly removed on transition.
 await bot.handleUpdate(update(id,'/new'));await chooseCollectionRole(bot,id,'sender');await bot.send(id,'شارك رقمك',{reply_markup:{keyboard:[[{text:'مشاركة جوالي',request_contact:true}]]}});
 const before=telegram.sent.length;await bot.handleUpdate({message:{chat:{id,type:'private'},from:{id},contact:{user_id:id,phone_number:'0552222222',first_name:'Owner'}}});assert.ok(telegram.sent.slice(before).some(m=>m.extra.reply_markup?.remove_keyboard));
});
test('progress labels identify stages and shipping parties instead of repeating ambiguous fraction',t=>{
 const {bot}=makeBot();t.after(()=>bot.stop());const s=bot.sessionFor(1905);s.chooseRole('recipient');assert.equal(bot.experience.progress(s),'المرحلة ١: بيانات المستلم');
 Object.assign(s.fields,{recipientName:'سارة',recipientPhone:'0551111111'});assert.equal(bot.experience.progress(s),'المرحلة ١: بيانات المستلم');
 Object.assign(s.fields,{city:'جدة',cityId:2,district:'الروضة',districtId:22,address:'شارع 1'});assert.equal(bot.experience.progress(s),'المرحلة ٢: بيانات المرسل');
 seedDetails(bot,1905);s.fields.weightKg=null;assert.equal(bot.experience.progress(s),'المرحلة ٣: تفاصيل الطرد');s.fields.weightKg=1;assert.equal(bot.experience.progress(s),'المرحلة ٤: مراجعة الشحنة');
});

// Real public entry: every role must pass server-confirmed identity before data collection.
for(const role of ['sender','recipient','broker'])test(`early verification: ${role} blocks shipment data and old buttons until OTP, then reuses same identity`,async t=>{
 const {bot,shipchat,telegram}=makeBot({otpEnabled:true});t.after(()=>bot.stop());
 const id=2100,s=bot.sessionFor(id),phone='0552222222';
 const event=callback(id,`role:${s.roleToken}:${role}`);event.callback_query.from={first_name:'Ahmed'};
 await bot.handleUpdate(event);assert.equal(s.stage,'account_phone');assert.equal(s.nameSuggestion,null);
 const initial={...s.fields};let modelCalls=0;bot.agent.respond=async()=>{modelCalls++;return {fields:{}};};
 await bot.handleUpdate(update(id,'شحنة من جدة إلى الرياض'));assert.deepEqual(s.fields,initial);assert.equal(shipchat.otpSent.length,0);
 await bot.handleUpdate(update(id,phone));assert.equal(s.stage,'verifying');assert.deepEqual(s.fields,initial);
 for(const action of ['flow:resume','flow:back','flow:edit','workspace:review','loc:city','confirm',`name:old:use`,`address:${s.roleToken}:s`]){
  await bot.handleUpdate(callback(id,action));assert.equal(s.stage,'verifying');assert.deepEqual(s.fields,initial);
 }
 await bot.handleUpdate({message:{chat:{id,type:'private'},web_app_data:{data:'{}'}}});assert.equal(s.stage,'verifying');
 await bot.handleUpdate(update(id,'000000'));assert.equal(s.stage,'verifying');assert.equal(shipchat.lastOrderBody,undefined);
 await bot.handleUpdate(update(id,'123456'));assert.equal(s.stage,'collecting');assert.equal(s.creatorPhone(),phone);assert.equal(modelCalls,0);
 if(role==='broker'){assert.equal(s.fields.senderPhone,'');assert.equal(s.fields.recipientPhone,'');assert.equal(s.nameSuggestion,null);}
 else{assert.equal(s.fields[role+'Phone'],phone);assert.equal(s.nameSuggestion.name,'Ahmed');}
 seedDetails(bot,id);if(role!=='broker')s.fields[role+'Phone']=phone;s.stage='review';
 await bot.handleUpdate(callback(id,'confirm'));assert.equal(s.stage,'choosing_carrier');assert.deepEqual(shipchat.otpSent,[phone]);
 await bot.handleUpdate(update(id,'/new'));await bot.handleUpdate(callback(id,`role:${s.roleToken}:${role}`));
 assert.equal(s.stage,'collecting');assert.equal(s.creatorPhone(),phone);assert.deepEqual(shipchat.otpSent,[phone]);
});

test('remembered but unverified number still requires OTP; another phone never inherits the current session',async t=>{
 const {bot,shipchat}=makeBot({otpEnabled:true});t.after(()=>bot.stop());const id=2101,s=bot.sessionFor(id);
 bot.sharedPhone.remember({chat:{id,type:'private'},from:{id},contact:{user_id:id,phone_number:'0552222222'}});
 await bot.handleUpdate(callback(id,`role:${s.roleToken}:sender`));assert.equal(s.stage,'account_phone');assert.equal(s.accountPhoneSuggestion.phone,'0552222222');
 shipchat.authenticated=true;shipchat.authPhone='0550000000';
 await bot.handleUpdate(callback(id,`accountphone:${s.accountPhoneSuggestion.token}:use`));assert.deepEqual(shipchat.otpSent,['0552222222']);assert.equal(s.stage,'verifying');assert.equal(s.fields.senderPhone,'');
 shipchat.verifyOtp=async()=>({authenticated:true,phone:'0550000000'});
 await bot.handleUpdate(update(id,'123456'));assert.equal(s.stage,'verifying');assert.equal(s.fields.senderPhone,'');
});

test('same-number session appearing before send or resend skips SMS without creating an order',async t=>{
 for(const resend of [false,true]){
 const {bot,shipchat}=makeBot({otpEnabled:true});t.after(()=>bot.stop());const id=2102,s=bot.sessionFor(id);
 await bot.handleUpdate(callback(id,`role:${s.roleToken}:recipient`));
 if(resend)await bot.handleUpdate(update(id,'0552222222'));
 shipchat.authenticated=true;shipchat.authPhone='0552222222';
 shipchat.sendOtp=async()=>({authenticated:true,phone:'0552222222'});
 if(resend)await bot.handleUpdate(callback(id,'resend_otp'));else await bot.handleUpdate(update(id,'0552222222'));
 assert.equal(s.stage,'collecting');assert.equal(s.fields.recipientPhone,'0552222222');assert.equal(shipchat.lastOrderBody,undefined);
 assert.equal(shipchat.otpSent.length,resend?1:0);
 }
});

test('identity service failure and disabled verification cannot unlock shipment entry',async t=>{
 const {bot,shipchat,telegram}=makeBot({otpEnabled:true});t.after(()=>bot.stop());const id=2103,s=bot.sessionFor(id);
 shipchat.customerSession=async()=>{throw new Error('offline');};
 await bot.handleUpdate(callback(id,`role:${s.roleToken}:sender`));assert.equal(s.stage,'account_phone');assert.match(telegram.sent.at(-1).text,/تعذر التحقق/);
 await bot.handleUpdate(callback(id,'flow:resume'));assert.equal(s.stage,'account_phone');assert.equal(s.nameSuggestion,null);
 shipchat.customerSession=async()=>({enabled:false,authenticated:false});shipchat.sendOtp=async()=>({enabled:false});
 await bot.handleUpdate(update(id,'0552222222'));assert.equal(s.stage,'account_phone');assert.equal(s.fields.senderPhone,'');
});

test('a route sentence at the sender city step resolves both catalog cities without retyping',async t=>{
 const {bot,telegram}=makeBot();t.after(()=>bot.stop());const id=2300,s=bot.sessionFor(id);
 await chooseCollectionRole(bot,id,'sender');Object.assign(s.fields,{senderName:'محمد',senderPhone:'0550000000'});
 await bot.handleUpdate(callback(id,'loc:senderCity'));assert.equal(s.pendingChoice.field,'senderCity');
 bot.agent.respond=async()=>{throw new Error('route parsing must not require the model');};
 await bot.handleUpdate(update(id,'شحنه من جدة للرياض'));
 assert.equal(s.fields.senderCityId,2108);assert.equal(s.fields.cityId,3);assert.equal(s.fields.senderPhone,'0550000000');
 assert.equal(s.nextStep().key,'senderDistrict');assert.ok(!telegram.sent.at(-1).text.includes('البحث: شحنه'));
});

test('ambiguous route cities stay unconfirmed instead of inventing catalog IDs',async t=>{
 const {bot,shipchat}=makeBot();t.after(()=>bot.stop());const id=2301,s=bot.sessionFor(id);
 shipchat.getCities=async()=>({data:[...CITIES,{id:4,name:'الرياض',name_en:'Riyadh'}]});
 await chooseCollectionRole(bot,id,'sender');Object.assign(s.fields,{senderName:'محمد',senderPhone:'0550000000'});
 await bot.handleUpdate(update(id,'من الرياض إلى جدة'));
 assert.equal(s.fields.senderCityId,null);assert.equal(s.fields.cityId,2108);assert.equal(s.nextStep().key,'senderCity');
});

test('Instagram payment remains a priced URL button and completion offers direct actions',async t=>{
 const {bot,telegram}=makeBot();t.after(()=>bot.stop());telegram.capabilities={channel:'instagram',consolidatedDelivery:true,nativeReplyKeyboard:false};
 seedDetails(bot,2302);const s=bot.sessionFor(2302);s.orderId='existing';s.stage='choosing_carrier';
 s.couriers=[{partnerId:'1',name:'SMSA',priceSar:16.99,service:{method:'branch',notices:['نص شروط طويل '.repeat(100)]}}];
 await bot.handleUpdate(callback(2302,'carrier:1'));
 const sent=telegram.sent.at(-1),body=require('../zernio-instagram').convertSend(sent.text,sent.extra).body;
 assert.equal(body.buttons[0].title,'ادفع 16.99 ريال');assert.equal(body.buttons[0].type,'url');assert.ok(body.message.length<640);assert.doesNotMatch(body.message,/https:/);
 s.stage='done';await bot.handleUpdate(update(2302,'هلا'));assert.deepEqual(telegram.sent.at(-1).extra.reply_markup.inline_keyboard.flat().map(x=>x.text),['شحنة جديدة','طلباتي','عرض البوليصة']);
});

test('Instagram records current step and normalized OTP failure, without message content or code',async t=>{
 const {bot,shipchat,telegram}=makeBot({otpEnabled:true});t.after(()=>bot.stop());const events=[];
 telegram.capabilities={channel:'instagram',nativeReplyKeyboard:false};shipchat.instagramJourney=async e=>events.push(e);
 const id=2303,s=bot.sessionFor(id);
 await bot.handleUpdate(callback(id,`role:${s.roleToken}:sender`));assert.equal(events.at(-1).step,'phone');
 await bot.handleUpdate(update(id,'0552222222'));assert.equal(events.at(-1).step,'otp');assert.equal(events.at(-1).otpSends,1);
 await bot.handleUpdate(update(id,'000000'));assert.equal(events.at(-1).reason,'otp_invalid');assert.equal(events.at(-1).otpAttempts,1);
 assert.doesNotMatch(JSON.stringify(events),/0552222222|000000/);
 await bot.handleUpdate(update(id,'123456'));assert.equal(events.at(-1).reason,'');assert.equal(events.at(-1).otpAttempts,2);assert.equal(s.fields.senderPhone,'0552222222');
 shipchat.instagramJourney=async()=>{throw new Error('metrics offline');};await bot.handleUpdate(update(id,'محمد'));assert.equal(s.fields.senderName,'محمد');
});

test('review cleans repeated district prefixes while keeping recipient address rules unchanged',async t=>{
 const {bot}=makeBot();t.after(()=>bot.stop());seedDetails(bot,2304);const s=bot.sessionFor(2304);s.fields.senderDistrict='حي النرجس';s.fields.district='حي الروضة';s.fields.address='23451 الرمز البريدي';
 assert.equal(s.isComplete(),true);assert.doesNotMatch(s.summary(),/حي حي/);assert.match(s.summary(),/23451 الرمز البريدي/);
});
