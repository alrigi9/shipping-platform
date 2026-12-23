'use strict';
// ShipChat server client. Talks to the same HTTP API the website uses
// (see ENDPOINTS.md); it never calls Torod or Moyasar and never prices
// anything itself. One client instance = one Telegram chat, with its own
// cookie jar, so each customer owns their orders exactly like a website
// guest (own `shipping` cookie, own OTP session).
//
// `fetch` is injected for tests; production passes the global fetch.
// Errors from the server keep the server's Arabic message when present.
const crypto = require('node:crypto');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Minimal cookie jar: keeps name=value pairs from Set-Cookie headers.
class CookieJar {
  constructor() {
    this.cookies = new Map();
  }

  header() {
    if (!this.cookies.size) return undefined;
    return [...this.cookies.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
  }

  storeFrom(headers) {
    const setCookies = typeof headers.getSetCookie === 'function' ? headers.getSetCookie() : [];
    for (const line of setCookies) {
      const pair = line.split(';', 1)[0];
      const eq = pair.indexOf('=');
      if (eq <= 0) continue;
      const name = pair.slice(0, eq).trim();
      const value = pair.slice(eq + 1).trim();
      // An empty value with an expiry in the past clears the cookie.
      if (!value) this.cookies.delete(name);
      else this.cookies.set(name, value);
    }
  }
}

function newIdempotencyKey() {
  return crypto.randomUUID();
}

function newRequestId() {
  return crypto.randomUUID();
}

class ShipChatError extends Error {
  constructor(message, status) {
    super(message);
    this.name = 'ShipChatError';
    this.status = status;
  }
}

class ShipChatClient {
  constructor(baseUrl, fetchImpl = fetch) {
    this.baseUrl = baseUrl.replace(/\/$/, '');
    this.fetch = fetchImpl;
    this.jar = new CookieJar();
  }

  async request(path, { method = 'GET', body, headers = {}, idempotencyKey } = {}) {
    const url = this.baseUrl + path;
    const cookie = this.jar.header();
    const res = await this.fetch(url, {
      method,
      headers: {
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...(cookie ? { Cookie: cookie } : {}),
        ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}),
        ...headers,
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(30_000),
    });
    this.jar.storeFrom(res.headers);
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* non-JSON body */ }
    if (res.status === 429) {
      const retryAfter = Math.max(1, Number(res.headers.get('Retry-After') || 5));
      const err = new ShipChatError(json?.error || 'محاولات كثيرة؛ انتظر قليلًا ثم حاول مرة أخرى.', 429);
      err.retryAfterSeconds = retryAfter;
      throw err;
    }
    if (!res.ok || (json && json.ok === false)) {
      throw new ShipChatError(json?.error || `تعذر إكمال الطلب لدى المنصة (HTTP ${res.status}).`, res.status);
    }
    return json;
  }

  // Same request with one retry on 429, waiting the Retry-After the
  // server asks for. Only for safe-to-retry reads and idempotent calls.
  async requestWithRetry(path, options = {}) {
    try {
      return await this.request(path, options);
    } catch (e) {
      if (e.status === 429 && e.retryAfterSeconds) {
        await sleep(Math.min(60, e.retryAfterSeconds) * 1000);
        return this.request(path, options);
      }
      throw e;
    }
  }

  async ensureSession() {
    await this.requestWithRetry('/api/session');
  }

  async customerSession() {
    return this.requestWithRetry('/api/customer/session');
  }

  async sendOtp(phone) {
    return this.request('/api/customer/otp/send', {
      method: 'POST',
      body: { phone, requestId: newRequestId() },
    });
  }

  async verifyOtp(challengeId, otp) {
    return this.request('/api/customer/otp/verify', {
      method: 'POST',
      body: { challengeId, otp },
    });
  }

  async workspace(body){return this.request('/api/telegram/workspaces',{method:'POST',body});}
  async quote(from,to,weight){return this.requestWithRetry('/api/quote?'+new URLSearchParams({from,to,weight}));}
  async reportDelivery(orderId,body){return this.request(`/api/orders/${encodeURIComponent(orderId)}/telegram-delivery`,{method:'POST',body});}
  async deliveryControl(orderId){return this.requestWithRetry(`/api/telegram/delivery/${encodeURIComponent(orderId)}`);}
  async instagramJourney(body){return this.request('/api/instagram/journey',{method:'POST',body});}
  async journey(body){return this.request('/api/telegram/journey',{method:'POST',body});}
  async getOrders(page=1){return this.requestWithRetry('/api/orders?page='+page);}
  async support(orderId,stage='checkout'){return this.request('/api/chat/support',{method:'POST',body:{requestId:newRequestId(),category:orderId?'shipment':'other',stage,...(orderId?{orderId}:{})}});}
  async supportReply(id){return this.requestWithRetry('/api/chat/support/'+encodeURIComponent(id));}
  async supportReplies(){return this.requestWithRetry('/api/chat/support');}
  async getCities() {
    return this.requestWithRetry('/api/cities');
  }

  async getAddresses() {
    return this.requestWithRetry('/api/account/addresses');
  }

  async getDistricts(cityId) {
    return this.requestWithRetry(`/api/districts?city_id=${encodeURIComponent(cityId)}`);
  }

  async lookupShortAddress(code) {
    return this.requestWithRetry(`/api/address/lookup?code=${encodeURIComponent(code)}`);
  }

  // Creates the order on the server (which creates the Torod order).
  // Returns {orderId, orderNumber, state, reused}. The caller keeps the
  // returned idempotencyKey to retry the same attempt safely.
  async createOrder(fields, idempotencyKey = newIdempotencyKey()) {
    const result = await this.request('/api/orders', {
      method: 'POST',
      body: fields,
      idempotencyKey,
    });
    return { ...result, idempotencyKey };
  }

  async getOrder(orderId) {
    return this.requestWithRetry(`/api/orders/${encodeURIComponent(orderId)}`);
  }

  async getCouriers(orderId) {
    return this.requestWithRetry('/api/couriers', { method: 'POST', body: { orderId } });
  }

  async createInvoice(orderId, courierPartnerId, { renew = false, previousInvoiceId } = {}) {
    return this.requestWithRetry('/api/invoices/moyasar', {
      method: 'POST',
      body: { orderId, courierPartnerId, renew, previousInvoiceId },
    });
  }

  async createEmbeddedCheckout(orderId, invoiceId, { variant } = {}) {
    return this.requestWithRetry(`/api/orders/${encodeURIComponent(orderId)}/telegram-checkout`, {
      method:'POST', body:{invoiceId,...(variant ? {variant} : {})},
    });
  }

  async retryCreation(orderId) {
    return this.requestWithRetry(`/api/orders/${encodeURIComponent(orderId)}/retry-creation`, { method: 'POST', body: {} });
  }

  async createWaybillLink(orderId) {
    return this.requestWithRetry(`/api/orders/${encodeURIComponent(orderId)}/waybill-link`, {method:'POST',body:{}});
  }

  // Refresh payment state from Moyasar and issue the shipment when
  // paid (fulfill). Returns the order view; `result` is present once
  // the waybill is issued.
  async syncOrder(orderId) {
    return this.requestWithRetry(`/api/orders/${encodeURIComponent(orderId)}/sync`, { method: 'POST', body: {} });
  }

  // Downloads the waybill PDF bytes. Returns a Buffer.
  async downloadLabel(orderId) {
    const url = `${this.baseUrl}/api/orders/${encodeURIComponent(orderId)}/label`;
    const cookie = this.jar.header();
    const res = await this.fetch(url, {
      headers: cookie ? { Cookie: cookie } : {},
      signal: AbortSignal.timeout(60_000),
    });
    this.jar.storeFrom(res.headers);
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      let message = `تعذر تحميل البوليصة (HTTP ${res.status}).`;
      try { message = JSON.parse(text)?.error || message; } catch { /* keep default */ }
      throw new ShipChatError(message, res.status);
    }
    const buf = Buffer.from(await res.arrayBuffer());
    if (res.status!==200||buf.length>20*1024*1024||buf.subarray(0,5).toString()!=='%PDF-') throw new ShipChatError('ملف البوليصة لم يجهز بصيغة PDF؛ سنعيد المحاولة.', 502);
    return buf;
  }
}

// Only expose deliberate customer-facing API validation errors, never raw transport errors.
function otpErrorMessage(error, sending) {
  if (error instanceof ShipChatError && [400, 409, 429, 503].includes(error.status)) {
    if (/حد الرسائل اليومي/.test(error.message)) return 'وصل رقمك لحد رسائل التحقق المسموح خلال 24 ساعة. حاول لاحقًا بعد انتهاء الحد.';
    return error.message;
  }
  return sending ? 'تعذر تأكيد إرسال الرمز الآن. انتظر قليلًا ثم حاول مجددًا.' : 'تعذر التحقق الآن. راجع الرمز أو حاول لاحقًا.';
}
module.exports = { otpErrorMessage, ShipChatClient, ShipChatError, CookieJar, newIdempotencyKey, newRequestId };
