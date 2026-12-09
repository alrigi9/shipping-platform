'use strict';
// Minimal Telegram Bot API client. Only the methods the bot needs.
// The token is sent in the URL path (Bot API auth) and is never logged.
// `fetch` is injected for tests; production passes the global fetch.
const API_BASE = 'https://api.telegram.org';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

class TelegramClient {
  constructor(token, fetchImpl = fetch) {
    if (!token) throw new Error('Telegram bot token is required.');
    this.token = token;
    this.fetch = fetchImpl;
  }

  url(method) {
    return `${API_BASE}/bot${this.token}/${method}`;
  }

  // POST a Bot API method. Retries once on Telegram 429, waiting the
  // retry_after the API asks for (plus a small margin).
  async call(method, body = {}, { retries = 1 } = {}) {
    const res = await this.fetch(this.url(method), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(35_000),
    });
    const json = await res.json().catch(() => null);
    if (res.status === 429 && retries > 0) {
      const wait = Math.min(60, Number(json?.parameters?.retry_after || 1) + 1) * 1000;
      await sleep(wait);
      return this.call(method, body, { retries: retries - 1 });
    }
    if (!res.ok || json?.ok !== true) {
      const err = new Error(`Telegram ${method} failed: HTTP ${res.status} ${json?.description || ''}`.trim());
      err.status = res.status;
      err.telegram = true;
      err.telegramDescription = json?.description || '';
      throw err;
    }
    return json.result;
  }

  // Long-poll for updates. Returns the array of updates (possibly empty).
  async getUpdates(offset, timeoutSeconds = 30) {
    return this.call('getUpdates', { offset, timeout: timeoutSeconds, allowed_updates: ['message', 'callback_query'] });
  }

  async sendMessage(chatId, text, extra = {}) {
    return this.call('sendMessage', { chat_id: chatId, text, ...extra });
  }

  async sendChatAction(chatId, action) {
    try {
      await this.call('sendChatAction', { chat_id: chatId, action });
    } catch {
      // Typing indicator is best-effort; a failure must not break the flow.
    }
  }

  async answerCallbackQuery(callbackQueryId, text) {
    if(!callbackQueryId)return;
    const body = { callback_query_id: callbackQueryId };
    if (text) body.text = text;
    return this.call('answerCallbackQuery', body);
  }

  async editMessageText(chatId, messageId, text, extra = {}) {
    return this.call('editMessageText', { chat_id: chatId, message_id: messageId, text, ...extra });
  }

  // Upload a file (waybill PDF) to a chat. Telegram cannot fetch the
  // ShipChat label URL itself (it needs the customer's cookie), so the
  // bot downloads the PDF first and uploads the bytes here.
  async sendDocument(chatId, buffer, filename, caption) {
    const form = new FormData();
    form.append('chat_id', String(chatId));
    form.append('document', new Blob([buffer], { type: 'application/pdf' }), filename);
    if (caption) form.append('caption', caption);
    const res = await this.fetch(this.url('sendDocument'), {
      method: 'POST',
      body: form,
      signal: AbortSignal.timeout(60_000),
    });
    const json = await res.json().catch(() => null);
    if (!res.ok || json?.ok !== true) {
      const err = new Error(`Telegram sendDocument failed: HTTP ${res.status} ${json?.description || ''}`.trim());
      err.status = res.status;
      err.telegram = true;
      throw err;
    }
    return json.result;
  }
}

module.exports = { TelegramClient, API_BASE };
