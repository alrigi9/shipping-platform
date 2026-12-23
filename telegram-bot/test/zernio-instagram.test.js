'use strict';
// Tests for the Zernio Instagram channel: the API client (zernio.js),
// the transport that adapts Zernio to the Bot brain's Telegram-shaped
// interface (zernio-instagram.js), and the webhook receiver
// (zernio-webhook.js). Mocked fetch and a real local HTTP server; no
// network, no credentials. The final test drives the real Bot class
// with the transport to prove the brain wiring end to end.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ZernioClient, verifySignature } = require('../zernio');
const { ZernioInstagramTransport, eventToUpdate, convertSend } = require('../zernio-instagram');
const { startWebhookServer } = require('../zernio-webhook');
const { Bot } = require('../bot');

const ACCOUNT_ID = '6b2b0040945203b2d2776d6a';
const CONVERSATION_ID = 'conv-ig-1';

function okJson(data) {
  return { ok: true, status: 200, json: async () => ({ success: true, data }) };
}

// A ZernioClient whose fetch records every call and answers a sent id.
function recordingClient() {
  const calls = [];
  const fetchMock = async (url, options = {}) => {
    calls.push({ url, options });
    return okJson({ messageId: 'mid-1', conversationId: CONVERSATION_ID });
  };
  return { client: new ZernioClient('KEY123', fetchMock), calls };
}

function igEvent(overrides = {}) {
  return {
    id: 'evt-1',
    event: 'message.received',
    timestamp: '2026-12-22T23:00:00Z',
    account: { accountId: ACCOUNT_ID },
    message: {
      id: 'm-1',
      conversationId: CONVERSATION_ID,
      platform: 'instagram',
      platformMessageId: 'pm-1',
      direction: 'incoming',
      text: 'هلا، أبي أشحن طرد',
      attachments: [],
      sender: { id: 'ig-user-1', name: 'Sara', username: 'sara.k' },
      sentAt: '2026-12-22T23:00:00Z',
      isRead: false,
    },
    ...overrides,
  };
}

const silentLogger = { log() {}, warn() {}, error() {} };

// ---------- ZernioClient ----------

test('sendMessage posts to the inbox endpoint with Bearer auth and idempotency key', async () => {
  const { client, calls } = recordingClient();
  const data = await client.sendMessage(CONVERSATION_ID, { accountId: ACCOUNT_ID, message: 'هلا فيك' }, { idempotencyKey: 'evt-9' });
  assert.equal(data.messageId, 'mid-1');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, `https://zernio.com/api/v1/inbox/conversations/${CONVERSATION_ID}/messages`);
  assert.equal(calls[0].options.method, 'POST');
  assert.equal(calls[0].options.headers.Authorization, 'Bearer KEY123');
  assert.equal(calls[0].options.headers['Idempotency-Key'], 'evt-9');
  assert.deepEqual(JSON.parse(calls[0].options.body), { accountId: ACCOUNT_ID, message: 'هلا فيك' });
});

test('a Zernio error becomes a readable error with the HTTP status', async () => {
  const fetchMock = async () => ({ ok: false, status: 400, json: async () => ({ success: false, error: 'Text must be 640 characters or less when buttons are attached' }) });
  const client = new ZernioClient('KEY123', fetchMock);
  await assert.rejects(
    client.sendMessage(CONVERSATION_ID, { accountId: ACCOUNT_ID, message: 'x' }),
    (e) => e.status === 400 && e.message.includes('640 characters'),
  );
});

test('sendDocument uploads the PDF as a multipart attachment', async () => {
  const { client, calls } = recordingClient();
  const data = await client.sendDocument(CONVERSATION_ID, { accountId: ACCOUNT_ID, buffer: Buffer.from('%PDF-1.4 fake'), filename: 'waybill-291.pdf', caption: 'بوليصتك' });
  assert.equal(data.messageId, 'mid-1');
  const form = calls[0].options.body;
  assert.ok(form instanceof FormData);
  assert.equal(form.get('accountId'), ACCOUNT_ID);
  assert.equal(form.get('message'), 'بوليصتك');
  assert.equal(form.get('attachment').name, 'waybill-291.pdf');
  assert.equal(calls[0].options.headers.Authorization, 'Bearer KEY123');
});

// ---------- signature verification ----------

test('verifySignature accepts the documented HMAC and rejects tampering', () => {
  const secret = 'whsec-test';
  const raw = Buffer.from(JSON.stringify({ id: 'evt-1', event: 'message.received' }));
  const signature = crypto.createHmac('sha256', secret).update(raw).digest('hex');
  assert.equal(verifySignature(raw, signature, secret), true);
  assert.equal(verifySignature(raw, signature, 'other-secret'), false);
  assert.equal(verifySignature(Buffer.from('{}'), signature, secret), false);
  assert.equal(verifySignature(raw, '', secret), false);
  assert.equal(verifySignature(raw, signature, ''), false);
  assert.equal(verifySignature(raw, undefined, secret), false);
});

// ---------- event conversion ----------

test('a text DM becomes a Telegram-shaped message update keyed by conversation', () => {
  const update = eventToUpdate(igEvent(), 7);
  assert.equal(update.update_id, 7);
  assert.equal(update.message.chat.id, CONVERSATION_ID);
  assert.equal(update.message.chat.type, 'private');
  assert.equal(update.message.text, 'هلا، أبي أشحن طرد');
  assert.equal(update.message.from.first_name, 'Sara');
});

test('a button tap becomes a callback_query with our payload decoded', () => {
  const event = igEvent();
  event.message.text = null;
  event.metadata = { postbackPayload: 'cb:role:tok123:sender', postbackTitle: 'أنا المرسل' };
  const update = eventToUpdate(event, 8);
  assert.equal(update.message, undefined);
  assert.equal(update.callback_query.data, 'role:tok123:sender');
  assert.equal(update.callback_query.message.chat.id, CONVERSATION_ID);
});

test('a reply-keyboard tap (tx: payload) comes back as a plain message', () => {
  const event = igEvent();
  event.metadata = { postbackPayload: 'tx:الرئيسية' };
  const update = eventToUpdate(event, 9);
  assert.equal(update.message.text, 'الرئيسية');
});

test('outgoing, non-Instagram, standby and test events are ignored', () => {
  const outgoing = igEvent(); outgoing.message.direction = 'outgoing';
  assert.equal(eventToUpdate(outgoing, 1), null);
  const whatsapp = igEvent(); whatsapp.message.platform = 'whatsapp';
  assert.equal(eventToUpdate(whatsapp, 1), null);
  const standby = igEvent(); standby.metadata = { standby: true };
  assert.equal(eventToUpdate(standby, 1), null);
  const sample = igEvent(); sample.test = true;
  assert.equal(eventToUpdate(sample, 1), null);
  const other = igEvent(); other.event = 'message.sent';
  assert.equal(eventToUpdate(other, 1), null);
});

// ---------- markup conversion ----------

test('convertSend: up to three inline buttons ride as Meta postback buttons', () => {
  const { body, list } = convertSend('اختر:', { reply_markup: { inline_keyboard: [[
    { text: 'أنا المرسل', callback_data: 'role:t:sender' },
    { text: 'أنا المستلم', callback_data: 'role:t:recipient' },
  ]] } });
  assert.equal(list, null);
  assert.deepEqual(body.buttons, [
    { type: 'postback', title: 'أنا المرسل', payload: 'cb:role:t:sender' },
    { type: 'postback', title: 'أنا المستلم', payload: 'cb:role:t:recipient' },
  ]);
});

test('convertSend: a lone payment link becomes a url button; web_app becomes url too', () => {
  const hosted = convertSend('ادفع هنا', { reply_markup: { inline_keyboard: [[{ text: 'ادفع في المتصفح', url: 'https://pay.example/1' }]] } });
  assert.deepEqual(hosted.body.buttons, [{ type: 'url', title: 'ادفع في المتصفح', url: 'https://pay.example/1' }]);
  const embedded = convertSend('ادفع هنا', { reply_markup: { inline_keyboard: [[{ text: 'ادفع داخل تيلجرام', web_app: { url: 'https://shipchat.app/telegram-checkout/abc' } }]] } });
  assert.deepEqual(embedded.body.buttons, [{ type: 'url', title: 'ادفع داخل تيلجرام', url: 'https://shipchat.app/telegram-checkout/abc' }]);
});

test('convertSend: mid-size menus become quick replies, long text avoids the button template', () => {
  const keyboard = Array.from({ length: 6 }, (_, i) => [{ text: `مدينة ${i}`, callback_data: `pick:t:item:${i}` }]);
  const { body } = convertSend('اختر المدينة:', { reply_markup: { inline_keyboard: keyboard } });
  assert.equal(body.buttons, undefined);
  assert.equal(body.quickReplies.length, 6);
  assert.equal(body.quickReplies[0].payload, 'cb:pick:t:item:0');

  const longText = 'x'.repeat(700);
  const small = convertSend(longText, { reply_markup: { inline_keyboard: [[{ text: 'تأكيد', callback_data: 'confirm' }]] } });
  assert.equal(small.body.buttons, undefined);
  assert.deepEqual(small.body.quickReplies, [{ title: 'تأكيد الشحنة', payload: 'cb:confirm' }]);
});

test('convertSend: oversized menus fall back to a numbered list the transport can resolve', () => {
  const keyboard = Array.from({ length: 15 }, (_, i) => [{ text: `حي ${i}`, callback_data: `pick:t:item:${i}` }]);
  const { body, list } = convertSend('اختر الحي:', { reply_markup: { inline_keyboard: keyboard } });
  assert.equal(body.buttons, undefined);
  assert.equal(body.quickReplies, undefined);
  assert.ok(body.message.includes('1. حي 0'));
  assert.ok(body.message.includes('15. حي 14'));
  assert.equal(list.get('3'), 'pick:t:item:2');
  assert.equal(list.get('حي 5'), 'pick:t:item:5');
});

test('convertSend: reply keyboards drop contact requests and reuse labels as text taps', () => {
  const { body } = convertSend('أرسل جوالك', { reply_markup: { keyboard: [[{ text: 'مشاركة جوالي', request_contact: true }], [{ text: 'إلغاء' }]] } });
  assert.deepEqual(body.quickReplies, [{ title: 'إلغاء', payload: 'tx:إلغاء' }]);
});

// ---------- transport ----------

test('transport queues accepted events for getUpdates and filters other accounts', async () => {
  const { client } = recordingClient();
  const transport = new ZernioInstagramTransport({ client, accountId: ACCOUNT_ID, repliesEnabled: true, logger: silentLogger });
  assert.deepEqual(transport.acceptEvent(igEvent()), { accepted: true });
  const updates = await transport.getUpdates(0, 0);
  assert.equal(updates.length, 1);
  assert.equal(updates[0].message.chat.id, CONVERSATION_ID);

  const foreign = igEvent({ id: 'evt-2', account: { accountId: 'someone-else' } });
  assert.deepEqual(transport.acceptEvent(foreign), { accepted: false, reason: 'other-account' });
  assert.deepEqual(await transport.getUpdates(2, 0), []);
});

test('transport resolves a numbered-list reply back into a callback', async () => {
  const { client, calls } = recordingClient();
  const transport = new ZernioInstagramTransport({ client, accountId: ACCOUNT_ID, repliesEnabled: true, logger: silentLogger });
  const keyboard = Array.from({ length: 15 }, (_, i) => [{ text: `حي ${i}`, callback_data: `pick:t:item:${i}` }]);
  await transport.sendMessage(CONVERSATION_ID, 'اختر الحي:', { reply_markup: { inline_keyboard: keyboard } });
  assert.equal(calls.length, 1);
  const answer = igEvent({ id: 'evt-3' });
  answer.message.text = '4';
  assert.deepEqual(transport.acceptEvent(answer), { accepted: true });
  const updates = await transport.getUpdates(0, 0);
  assert.equal(updates.length, 1);
  assert.equal(updates[0].callback_query.data, 'pick:t:item:3');
});

test('test mode drops every send without calling Zernio', async () => {
  const { client, calls } = recordingClient();
  const transport = new ZernioInstagramTransport({ client, accountId: ACCOUNT_ID, repliesEnabled: false, logger: silentLogger });
  assert.deepEqual(await transport.sendMessage(CONVERSATION_ID, 'هلا'), { message_id: 0, dropped: true });
  assert.deepEqual(await transport.sendDocument(CONVERSATION_ID, Buffer.from('%PDF'), 'w.pdf', 'cap'), { message_id: 0, dropped: true });
  assert.equal(calls.length, 0);
});

test('transport sendMessage returns the Zernio message id for delivery receipts', async () => {
  const { client } = recordingClient();
  const transport = new ZernioInstagramTransport({ client, accountId: ACCOUNT_ID, repliesEnabled: true, logger: silentLogger });
  assert.deepEqual(await transport.sendMessage(CONVERSATION_ID, 'هلا'), { message_id: 'mid-1' });
  assert.deepEqual(await transport.sendDocument(CONVERSATION_ID, Buffer.from('%PDF'), 'w.pdf', 'cap'), { message_id: 'mid-1' });
  // Instagram cannot edit a sent DM: the delivery queue must fall back
  // to a fresh message, which it does for any non-403 edit failure.
  await assert.rejects(transport.editMessageText(CONVERSATION_ID, 'mid-1', 'x'), (e) => e.status === 400);
});

// ---------- webhook handler ----------

async function withServer(options, run) {
  const server = startWebhookServer({ port: 0, host: '127.0.0.1', logger: silentLogger, ...options });
  await new Promise((resolve) => server.on('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    await run(base);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

function signedPost(base, pathName, event, secret) {
  const raw = JSON.stringify(event);
  const signature = crypto.createHmac('sha256', secret).update(raw).digest('hex');
  return fetch(`${base}${pathName}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Zernio-Signature': signature },
    body: raw,
  });
}

test('webhook: a signed message.received is queued when replies are enabled', async () => {
  const { client } = recordingClient();
  const transport = new ZernioInstagramTransport({ client, accountId: ACCOUNT_ID, repliesEnabled: true, logger: silentLogger });
  await withServer({ transport, secret: 'whsec', repliesEnabled: true }, async (base) => {
    const res = await signedPost(base, '/webhooks/zernio/instagram', igEvent(), 'whsec');
    assert.equal(res.status, 200);
    assert.equal((await res.json()).ok, true);
    const updates = await transport.getUpdates(0, 0);
    assert.equal(updates.length, 1);
    assert.equal(updates[0].message.text, 'هلا، أبي أشحن طرد');
  });
});

test('webhook: bad signatures, duplicates and wrong paths behave per the Zernio contract', async () => {
  const { client } = recordingClient();
  const transport = new ZernioInstagramTransport({ client, accountId: ACCOUNT_ID, repliesEnabled: true, logger: silentLogger });
  await withServer({ transport, secret: 'whsec', repliesEnabled: true }, async (base) => {
    const bad = await signedPost(base, '/webhooks/zernio/instagram', igEvent(), 'wrong-secret');
    assert.equal(bad.status, 401);
    assert.deepEqual(await transport.getUpdates(0, 0), []);

    const first = await signedPost(base, '/webhooks/zernio/instagram', igEvent(), 'whsec');
    assert.equal(first.status, 200);
    const dupe = await signedPost(base, '/webhooks/zernio/instagram', igEvent(), 'whsec');
    assert.equal(dupe.status, 200);
    assert.equal((await dupe.json()).duplicate, true);
    assert.equal((await transport.getUpdates(0, 0)).length, 1);

    const wrongPath = await signedPost(base, '/webhooks/other', igEvent({ id: 'evt-x' }), 'whsec');
    assert.equal(wrongPath.status, 404);
  });
});

test('webhook: test mode acknowledges and logs but never queues an event', async () => {
  const { client, calls } = recordingClient();
  const transport = new ZernioInstagramTransport({ client, accountId: ACCOUNT_ID, repliesEnabled: false, logger: silentLogger });
  await withServer({ transport, secret: 'whsec', repliesEnabled: false }, async (base) => {
    const res = await signedPost(base, '/webhooks/zernio/instagram', igEvent(), 'whsec');
    assert.equal(res.status, 200);
    assert.equal((await res.json()).mode, 'test');
    assert.deepEqual(await transport.getUpdates(0, 0), []);
    assert.equal(calls.length, 0);
  });
});

test('webhook: without a configured secret the endpoint fails closed', async () => {
  const { client } = recordingClient();
  const transport = new ZernioInstagramTransport({ client, accountId: ACCOUNT_ID, repliesEnabled: true, logger: silentLogger });
  await withServer({ transport, secret: '', repliesEnabled: true }, async (base) => {
    const res = await signedPost(base, '/webhooks/zernio/instagram', igEvent(), 'whsec');
    assert.equal(res.status, 503);
    assert.deepEqual(await transport.getUpdates(0, 0), []);
  });
});

// ---------- brain wiring ----------

test('the Bot brain answers a first Instagram DM with the role picker through Zernio', async () => {
  const { client, calls } = recordingClient();
  const transport = new ZernioInstagramTransport({ client, accountId: ACCOUNT_ID, repliesEnabled: true, logger: silentLogger });
  const pendingPaymentsPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ig-bot-')), 'pending.json');
  const bot = new Bot({
    telegram: transport,
    agent: { respond: async () => ({ fields: {}, wantsCancel: false }) },
    shipchatBaseUrl: 'http://127.0.0.1:9', // unreachable; the first-DM path never calls it
    pendingPaymentsPath,
  });
  try {
    assert.deepEqual(transport.acceptEvent(igEvent()), { accepted: true });
    const [update] = await transport.getUpdates(0, 0);
    await bot.handleUpdate(update);
    // Exactly one Zernio send: the welcome + role buttons as postbacks.
    assert.equal(calls.length, 1);
    const body = JSON.parse(calls[0].options.body);
    assert.equal(body.accountId, ACCOUNT_ID);
    assert.ok(body.message.includes('شيب شات'));
    assert.equal(body.buttons.length, 3);
    assert.ok(body.buttons.every((b) => b.type === 'postback' && b.payload.startsWith('cb:role:')));
    assert.ok(body.buttons.some((b) => b.payload.endsWith(':sender')));
    assert.ok(body.buttons.some((b) => b.payload.endsWith(':broker')));
  } finally {
    bot.stop();
  }
});

test('the transport declares the Instagram channel capabilities', () => {
  const { client } = recordingClient();
  const transport = new ZernioInstagramTransport({ client, accountId: ACCOUNT_ID, repliesEnabled: true, logger: silentLogger });
  assert.deepEqual({ ...transport.capabilities }, { consolidatedDelivery: true, neutralCheckout: true, channel:'instagram', nativeReplyKeyboard:false });
});

// The brain asks the server for the checkout page variant the channel
// declares: neutral /checkout/ on Instagram, /telegram-checkout/ elsewhere.
test('the brain mints the neutral checkout path only for channels that declare it', async () => {
  const seen = [];
  const shipchatClientFactory = () => ({
    createEmbeddedCheckout: async (orderId, invoiceId, { variant } = {}) => {
      seen.push(variant);
      const segment = variant === 'neutral' ? 'checkout' : 'telegram-checkout';
      return { ok: true, url: `https://shipchat.app/${segment}/${'a'.repeat(32)}#checkout=${'b'.repeat(64)}` };
    },
  });
  const pendingPaymentsPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ig-checkout-')), 'pending.json');
  const base = { agent: {}, shipchatBaseUrl: 'http://127.0.0.1:9', shipchatClientFactory, pendingPaymentsPath };
  const igBot = new Bot({ ...base, telegram: new ZernioInstagramTransport({ client: recordingClient().client, accountId: ACCOUNT_ID, repliesEnabled: true, logger: silentLogger }) });
  const tgBot = new Bot({ ...base, telegram: { sendMessage: async () => ({ message_id: 1 }), editMessageText: async () => true, sendDocument: async () => ({ message_id: 2 }) } });
  try {
    const igSession = { orderId: 'o-ig', invoiceId: 'inv-1', checkoutUrl: null };
    await igBot.prepareEmbeddedCheckout('chat-ig', igSession);
    assert.match(igSession.checkoutUrl, /^https:\/\/shipchat\.app\/checkout\/a{32}#checkout=b{64}$/);
    const tgSession = { orderId: 'o-tg', invoiceId: 'inv-1', checkoutUrl: null };
    await tgBot.prepareEmbeddedCheckout('chat-tg', tgSession);
    assert.match(tgSession.checkoutUrl, /^https:\/\/shipchat\.app\/telegram-checkout\/a{32}#checkout=b{64}$/);
    assert.deepEqual(seen, ['neutral', 'telegram']);
  } finally {
    igBot.stop();
    tgBot.stop();
  }
});


test('automatic non-interactive templates are ignored, while text, postbacks and real media survive',()=>{
 const e=igEvent();e.message.text='';e.message.attachments=[{type:'template'}];
 assert.equal(eventToUpdate(e,1),null);
 e.metadata={postbackPayload:'cb:confirm'};assert.equal(eventToUpdate(e,2).callback_query.data,'confirm');
 delete e.metadata;e.message.text='0550000000';assert.equal(eventToUpdate(e,3).message.text,'0550000000');
 e.message.text='';e.message.attachments.push({type:'image'});assert.ok(eventToUpdate(e,4));
 e.message.attachments=[{type:'audio'}];assert.ok(eventToUpdate(e,5));
 e.message.attachments=[];e.message.message='رسالة حقيقية';assert.equal(eventToUpdate(e,6).message.text,'رسالة حقيقية');
});

test('Instagram button labels are short without losing actions and display-name cleanup stays optional',()=>{
 const ui=require('../instagram-ui');assert.equal(ui.suggestedName('أحمد الرايقي | Ahmed 🪄♾️'),'أحمد الرايقي');
 assert.equal(ui.suggestedName('Sam 🪄 Ali'),'Sam Ali');
 const r=convertSend('راجع الشحنة',{reply_markup:{inline_keyboard:[[{text:'✅ تأكيد وإظهار شركات الشحن',callback_data:'confirm'}],[{text:'مستودعاتي وعناويني — للمرسل',callback_data:'address:token:s'}]]}});
 assert.deepEqual(r.body.buttons.map(x=>x.title),['تأكيد الشحنة','عناويني']);assert.equal(r.body.buttons[1].payload,'cb:address:token:s');
});
