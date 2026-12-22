'use strict';
// Minimal Zernio API v1 client for the inbox (DM) endpoints the ShipChat
// Instagram channel needs. Docs: https://docs.zernio.com/products/messaging
// and https://docs.zernio.com/messages/send-inbox-message.
// The API key is injected by the caller (from the environment, see
// instagram-config.js); it is sent as a Bearer token and never logged.
// `fetch` is injected for tests; production passes the global fetch.
const crypto = require('node:crypto');

const API_BASE = 'https://zernio.com/api/v1';

class ZernioError extends Error {
  constructor(message, status, body) {
    super(message);
    this.name = 'ZernioError';
    this.status = status;
    this.body = body || null;
  }
}

class ZernioClient {
  constructor(apiKey, fetchImpl = fetch, baseUrl = API_BASE) {
    if (!apiKey) throw new Error('Zernio API key is required.');
    this.apiKey = apiKey;
    this.fetch = fetchImpl;
    this.baseUrl = String(baseUrl || API_BASE).replace(/\/$/, '');
  }

  // POST a JSON body to a v1 path. Returns the parsed `data` object.
  // A 200 means Zernio accepted the request; delivery is reported later
  // through message.sent / message.delivered / message.failed webhooks.
  async postJson(path, body, { idempotencyKey } = {}) {
    const headers = {
      Authorization: `Bearer ${this.apiKey}`,
      'Content-Type': 'application/json',
    };
    if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey;
    const res = await this.fetch(`${this.baseUrl}${path}`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(35_000),
    });
    const json = await res.json().catch(() => null);
    if (!res.ok || json?.success === false) {
      const detail = json?.error || json?.message || '';
      throw new ZernioError(`Zernio POST ${path} failed: HTTP ${res.status} ${detail}`.trim(), res.status, json);
    }
    return json?.data ?? json;
  }

  // Send a message in an existing conversation. `body` carries accountId
  // plus one content shape: message, buttons (<=3), quickReplies (<=13),
  // or attachmentUrl/attachmentType. Buttons are
  // {type:'postback', title, payload} or {type:'url', title, url};
  // quick replies are {title, payload}. A tap on either comes back on the
  // message.received webhook carrying the payload.
  async sendMessage(conversationId, body, { idempotencyKey } = {}) {
    if (!conversationId) throw new Error('conversationId is required.');
    if (!body?.accountId) throw new Error('accountId is required.');
    return this.postJson(`/inbox/conversations/${encodeURIComponent(conversationId)}/messages`, body, { idempotencyKey });
  }

  // Send a file (the waybill PDF) as a multipart upload: the send
  // endpoint accepts an `attachment` file field instead of attachmentUrl.
  // Instagram accepts PDF files up to 25 MB this way.
  async sendDocument(conversationId, { accountId, buffer, filename, caption } = {}) {
    if (!conversationId) throw new Error('conversationId is required.');
    if (!accountId) throw new Error('accountId is required.');
    if (!buffer) throw new Error('document buffer is required.');
    const form = new FormData();
    form.append('accountId', String(accountId));
    if (caption) form.append('message', String(caption));
    form.append('attachment', new Blob([buffer], { type: 'application/pdf' }), filename || 'document.pdf');
    const res = await this.fetch(`${this.baseUrl}/inbox/conversations/${encodeURIComponent(conversationId)}/messages`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${this.apiKey}` },
      body: form,
      signal: AbortSignal.timeout(60_000),
    });
    const json = await res.json().catch(() => null);
    if (!res.ok || json?.success === false) {
      const detail = json?.error || json?.message || '';
      throw new ZernioError(`Zernio sendDocument failed: HTTP ${res.status} ${detail}`.trim(), res.status, json);
    }
    return json?.data ?? json;
  }

  // Typing indicator. Best-effort by design: Zernio answers 200 even
  // when the platform call fails, and callers ignore errors anyway.
  async sendTyping(conversationId, accountId) {
    if (!conversationId || !accountId) return null;
    return this.postJson(`/inbox/conversations/${encodeURIComponent(conversationId)}/typing`, { accountId });
  }
}

// Verify a v1 webhook signature: X-Zernio-Signature is the lowercase hex
// HMAC-SHA256 of the raw request body, keyed by the endpoint's secret
// (the secret chosen when the endpoint was created — Zernio never
// generates one). Compare before parsing the body.
// https://docs.zernio.com/webhooks#signatures
function verifySignature(rawBody, signature, secret) {
  if (!secret || typeof signature !== 'string' || !signature) return false;
  const expected = crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
  const given = Buffer.from(signature.toLowerCase(), 'utf8');
  const wanted = Buffer.from(expected, 'utf8');
  return given.length === wanted.length && crypto.timingSafeEqual(given, wanted);
}

module.exports = { ZernioClient, ZernioError, verifySignature, API_BASE };
