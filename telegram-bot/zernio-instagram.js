'use strict';
// Zernio Instagram transport: presents the same client interface the
// ShipChat Bot brain uses for Telegram (sendMessage / sendDocument /
// sendChatAction / answerCallbackQuery / editMessageText / getUpdates /
// call), backed by Zernio's inbox API and its message.received webhook.
//
// Inbound: the webhook handler (zernio-webhook.js) passes each verified
// event to acceptEvent(), which converts it into a Telegram-shaped
// update and queues it; Bot.start() drains the queue through
// getUpdates() exactly like Telegram long-polling. The conversation id
// is the chat id, so the brain keeps one session per Instagram thread.
//
// Outbound: Telegram reply markup is translated to Meta shapes —
//   inline callback buttons -> postback buttons (<=3, short text) or
//     quick replies (<=13); longer menus fall back to a numbered text
//     list whose replies are mapped back to the same callback data;
//   url / web_app buttons -> url buttons, or plain "label: url" lines
//     when they cannot ride along;
//   reply-keyboard buttons -> quick replies that re-deliver their label
//     as a plain message (Telegram reply-keyboard semantics);
//   request_contact / request_location buttons are dropped (Instagram
//     has no contact sharing; the brain collects phones as typed text).
// Payloads are prefixed (cb: / tx:) so a tap can be routed back to a
// callback_query or a message update without ambiguity.
//
// Test mode: with repliesEnabled=false every send is logged and dropped
// and the webhook handler never queues events, so the channel can be
// deployed and watched without ever answering a customer.

const {title:buttonTitle}=require('./instagram-ui');
const { randomUUID } = require('node:crypto');

const CALLBACK_PREFIX = 'cb:';
const TEXT_PREFIX = 'tx:';
const MAX_BUTTONS = 3; // Meta button template limit (Zernio `buttons`)
const MAX_QUICK_REPLIES = 13; // Meta quick reply limit
const BUTTON_TEXT_LIMIT = 640; // Meta: message <= 640 chars with buttons

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const clip = (text, max = 20) => {
  const value = String(text ?? '');
  return value.length > max ? value.slice(0, max) : value;
};

// Translate one Bot send (text + Telegram reply_markup) into a Zernio
// send body plus, for oversized menus, a numbered-list lookup the
// transport keeps per conversation. Pure: exported for tests.
function convertSend(text, extra = {}) {
  const markup = extra?.reply_markup || {};
  let message = String(text ?? '');
  const body = { message };
  let list = null;

  const appendLines = (lines) => {
    if (!lines.length) return;
    body.message = [body.message, ...lines].filter((line) => line !== '').join('\n');
  };

  if (Array.isArray(markup.keyboard)) {
    const taps = [];
    for (const row of markup.keyboard) {
      for (const button of row || []) {
        if (!button || button.request_contact || button.request_location) continue;
        if (button.text) taps.push({ title: buttonTitle(button), payload: TEXT_PREFIX + button.text });
      }
    }
    if (taps.length) body.quickReplies = taps.slice(0, MAX_QUICK_REPLIES);
    return { body, list };
  }

  if (!Array.isArray(markup.inline_keyboard)) return { body, list };

  const callbacks = [];
  const links = [];
  const ordered = [];
  for (const row of markup.inline_keyboard) {
    for (const button of row || []) {
      if (!button || !button.text) continue;
      if (button.callback_data) {
        callbacks.push({ title: buttonTitle(button), payload: CALLBACK_PREFIX + button.callback_data });
        ordered.push({ type:'postback', title:buttonTitle(button), payload:CALLBACK_PREFIX + button.callback_data });
      } else if (button.url || button.web_app?.url) {
        const url=button.url || button.web_app.url;
        links.push({ title:buttonTitle(button), url });
        ordered.push({ type:'url', title:buttonTitle(button), url });
      }
    }
  }
  const linkLines = () => links.map((link) => `${link.title}: ${link.url}`);

  if (!callbacks.length) {
    if (links.length >= 1 && links.length <= MAX_BUTTONS && body.message.length <= BUTTON_TEXT_LIMIT) {
      body.buttons = links.map((link) => ({ type: 'url', title: clip(link.title), url: link.url }));
    } else {
      appendLines(linkLines());
    }
    return { body, list };
  }

  if (callbacks.length + links.length <= MAX_BUTTONS && body.message.length <= BUTTON_TEXT_LIMIT) {
    body.buttons = ordered;
    return { body, list };
  }

  if (callbacks.length <= MAX_QUICK_REPLIES) {
    body.quickReplies = callbacks.map((b) => ({ title: clip(b.title), payload: b.payload }));
    appendLines(linkLines());
    return { body, list };
  }

  // Too many options for Meta's interactive shapes: number them in the
  // text and remember what each number (or exact label) means.
  list = new Map();
  const lines = callbacks.map((b, index) => {
    list.set(String(index + 1), b.payload.slice(CALLBACK_PREFIX.length));
    list.set(b.title, b.payload.slice(CALLBACK_PREFIX.length));
    return `${index + 1}. ${b.title}`;
  });
  appendLines([...lines, ...linkLines(), 'اكتب رقم الخيار أو اسمه.']);
  return { body, list };
}

// Convert one Zernio message.received event into a Telegram-shaped
// update. Returns null for events the brain must not see (other
// platforms, outgoing echoes, standby threads owned by another app,
// test samples). Pure apart from the update id: exported for tests.
function eventToUpdate(event, updateId) {
  if (!event || event.event !== 'message.received' || event.test) return null;
  const message = event.message || {};
  if (message.platform !== 'instagram' || message.direction !== 'incoming') return null;
  const metadata = event.metadata || message.metadata || {};
  if (metadata.standby) return null;
  const conversationId = message.conversationId;
  if (!conversationId) return null;
  const sender = message.sender || {};
  const from = {
    id: sender.id || conversationId,
    first_name: sender.name || sender.username || '',
    username: sender.username || undefined,
  };
  const chat = { id: conversationId, type: 'private' };
  const date = Math.floor(Date.parse(message.sentAt || event.timestamp || '') / 1000) || Math.floor(Date.now() / 1000);

  // A button / quick-reply tap: the payload we sent comes back under
  // metadata (postbackPayload per Zernio's receiving docs; interactiveId
  // for interactive replies). Ours are prefixed; a foreign payload is
  // treated as callback data as-is.
  const payload = metadata.postbackPayload || metadata.quickReplyPayload || metadata.payload
    || (metadata.interactiveType ? metadata.interactiveId : null);
  if (payload) {
    if (payload.startsWith(TEXT_PREFIX)) {
      return { update_id: updateId, message: { message_id: message.id, chat, from, date, text: payload.slice(TEXT_PREFIX.length) } };
    }
    const data = payload.startsWith(CALLBACK_PREFIX) ? payload.slice(CALLBACK_PREFIX.length) : payload;
    return { update_id: updateId, callback_query: { id: String(event.id || message.id || updateId), data, from, message: { message_id: message.id, chat, from, date } } };
  }

  const text=message.text||message.message||'';
  const attachments=message.attachments||[];
  // Meta emits an extra non-interactive phone/link template after the text.
  // Real postbacks above, text, images, voice and mixed attachments still pass.
  if(!text.trim()&&attachments.length&&attachments.every(a=>a.type==='template'))return null;
  return { update_id: updateId, message: { message_id: message.id, chat, from, date, text } };
}

class ZernioInstagramTransport {
  constructor({ client, accountId = null, repliesEnabled = false, logger = console } = {}) {
    if (!client) throw new Error('A ZernioClient is required.');
    this.client = client;
    this.accountId = accountId || null; // fallback sending account (env)
    this.repliesEnabled = !!repliesEnabled;
    this.logger = logger;
    this.queue = []; // Telegram-shaped updates waiting for getUpdates
    this.waiters = new Set();
    this.nextUpdateId = 1;
    this.conversationAccounts = new Map(); // conversationId -> accountId
    this.pendingLists = new Map(); // conversationId -> Map(key -> callback_data)
    // Channel capabilities the brain and delivery queue branch on
    // (Telegram's client defines none, so its behaviour is unchanged):
    // - consolidatedDelivery: one summary + the PDF exactly once, no
    //   follow-up delivery card (Instagram cannot edit it into place,
    //   and a card's buttons invite duplicate label copies);
    // - neutralCheckout: payment links use /checkout/, not
    //   /telegram-checkout/.
    this.capabilities = Object.freeze({ consolidatedDelivery: true, neutralCheckout: true, channel:'instagram', nativeReplyKeyboard:false });
  }

  // ---------- inbound ----------

  // Feed one verified webhook event. Returns {accepted, reason?}.
  acceptEvent(event) {
    const accountId = event?.account?.accountId || event?.account?.id || null;
    if (this.accountId && accountId && accountId !== this.accountId) {
      return { accepted: false, reason: 'other-account' };
    }
    const update = eventToUpdate(event, this.nextUpdateId);
    if (!update) return { accepted: false, reason: 'ignored' };
    this.nextUpdateId += 1;
    const conversationId = event.message.conversationId;
    if (accountId) this.conversationAccounts.set(conversationId, accountId);

    // A plain-text reply may be a tap on a numbered fallback list.
    if (update.message && this.pendingLists.has(conversationId)) {
      const data = this.resolveListTap(conversationId, update.message.text);
      if (data) {
        const tapped = {
          update_id: update.update_id,
          callback_query: { id: update.callback_query?.id || String(event.id || update.update_id), data, from: update.message.from, message: update.message },
        };
        this.enqueue(tapped);
        return { accepted: true };
      }
    }
    this.enqueue(update);
    return { accepted: true };
  }

  resolveListTap(conversationId, text) {
    const list = this.pendingLists.get(conversationId);
    if (!list) return null;
    const key = String(text || '').trim();
    const data = list.get(key) || list.get(key.replace(/\s+/g, ' '));
    if (data) this.pendingLists.delete(conversationId);
    return data || null;
  }

  enqueue(update) {
    this.queue.push(update);
    for (const wake of this.waiters) wake();
    this.waiters.clear();
  }

  // Telegram-style long poll used by Bot.start().
  async getUpdates(offset = 0, timeoutSeconds = 30) {
    this.queue = this.queue.filter((update) => update.update_id >= offset);
    const deadline = Date.now() + Math.max(0, timeoutSeconds) * 1000;
    for (;;) {
      const ready = this.queue.filter((update) => update.update_id >= offset);
      if (ready.length) return ready;
      const remaining = deadline - Date.now();
      if (remaining <= 0) return [];
      await Promise.race([
        new Promise((resolve) => this.waiters.add(resolve)),
        sleep(Math.min(remaining, 1000)),
      ]);
    }
  }

  // ---------- outbound ----------

  accountFor(conversationId) {
    return this.conversationAccounts.get(String(conversationId)) || this.accountId;
  }

  async sendMessage(chatId, text, extra = {}) {
    const conversationId = String(chatId);
    if (!this.repliesEnabled) {
      this.logger.log?.('[zernio-instagram] test mode: send dropped (replies disabled)');
      return { message_id: 0, dropped: true };
    }
    const accountId = this.accountFor(conversationId);
    if (!accountId) throw new Error('Zernio account id is unknown for this conversation; set ZERNIO_INSTAGRAM_ACCOUNT_ID.');
    const { body, list } = convertSend(text, extra);
    if (list) this.pendingLists.set(conversationId, list);
    else this.pendingLists.delete(conversationId);
    const data = await this.client.sendMessage(conversationId, { accountId, ...body }, { idempotencyKey: randomUUID() });
    return { message_id: data?.messageId || data?.id || 0 };
  }

  // Waybill PDF: uploaded through the same send endpoint as a multipart
  // attachment (Instagram accepts PDF up to 25 MB).
  async sendDocument(chatId, buffer, filename, caption) {
    const conversationId = String(chatId);
    if (!this.repliesEnabled) {
      this.logger.log?.('[zernio-instagram] test mode: document send dropped (replies disabled)');
      return { message_id: 0, dropped: true };
    }
    const accountId = this.accountFor(conversationId);
    if (!accountId) throw new Error('Zernio account id is unknown for this conversation; set ZERNIO_INSTAGRAM_ACCOUNT_ID.');
    const data = await this.client.sendDocument(conversationId, { accountId, buffer, filename, caption });
    return { message_id: data?.messageId || data?.id || 0 };
  }

  async sendChatAction(chatId) {
    if (!this.repliesEnabled) return;
    try {
      await this.client.sendTyping(String(chatId), this.accountFor(chatId));
    } catch {
      // Typing indicator is best-effort, like on Telegram.
    }
  }

  async answerCallbackQuery() {
    return true; // Instagram has no callback acknowledgement toast.
  }

  async editMessageText() {
    // Instagram DMs cannot be edited. The delivery queue treats a
    // non-403 failure as "send a fresh message instead", which is the
    // behaviour we want for the payment card.
    const err = new Error('editMessageText is not supported on Instagram.');
    err.status = 400;
    throw err;
  }

  async call() {
    return true; // Bot API housekeeping (setMyCommands etc.) has no Zernio equivalent.
  }
}

module.exports = { ZernioInstagramTransport, eventToUpdate, convertSend, CALLBACK_PREFIX, TEXT_PREFIX };
