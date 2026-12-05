'use strict';
/**
 * Payment gateways.
 * MOYASAR (primary): Invoices API. Basic Auth (secret key as username,
 * empty password). Moyasar sits behind Cloudflare and rejects requests
 * that look like bare server calls — every request MUST carry the
 * browser-like User-Agent below (proven: same call with curl/Node fetch
 * and no UA returns Cloudflare 403, with this UA it returns 201).
 * Live keys are REJECTED while APP_MODE=test (default).
 */
const { db } = require('./db');

const APP_MODE = (process.env.APP_MODE || 'test').toLowerCase();
if (!['test', 'live'].includes(APP_MODE)) throw new Error('APP_MODE must be test or live');
const IS_TEST = APP_MODE === 'test';
const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120 Safari/537.36';

function assertTestKey(kind, key) {
  if (!IS_TEST && key && !/^(pk|sk)_live_/.test(key)) throw new Error('وضع التشغيل الفعلي يتطلب مفاتيح إنتاج صحيحة: ' + kind);
  if (IS_TEST && key && (key.startsWith('pk_live_') || key.startsWith('sk_live_'))) {
    throw new Error(`مفاتيح اللايف مرفوضة في الوضع التجريبي (${kind}) — استخدم مفاتيح الاختبار (pk_test_ / sk_test_).`);
  }
}

function assertConfigured(gateway) {
  if (gateway !== 'moyasar') throw new Error('بوابة الدفع غير مدعومة.');
  const key = moyasarConfig().secretKey;
  if (!key) throw new Error('بوابة الدفع غير جاهزة؛ حاول لاحقًا.');
  assertTestKey(gateway, key);
}

// ---------- Moyasar ----------
function moyasarConfig() {
  const row = db.prepare('SELECT * FROM moyasar_config WHERE id = 1').get();
  return {
    publishableKey: row?.publishable_key || process.env.MOYASAR_PUBLISHABLE_KEY || '',
    secretKey: row?.secret_key || process.env.MOYASAR_SECRET_KEY || '',
    verified: !!row?.verified,
  };
}

function moyasarHeaders(secretKey) {
  const auth = Buffer.from(`${secretKey}:`).toString('base64');
  return {
    Authorization: `Basic ${auth}`,
    'Content-Type': 'application/json',
    Accept: 'application/json',
    'User-Agent': BROWSER_UA,
    'Accept-Language': 'en-US,en;q=0.9',
    'Cache-Control': 'no-cache',
  };
}

async function moyasarFetch(path, { method = 'GET', body } = {}) {
  const { secretKey } = moyasarConfig();
  if (!secretKey) throw new Error('مفاتيح ميسر غير مضبوطة — أدخلها من الأدمن (#/admin).');
  assertTestKey('Moyasar', secretKey);
  const res = await fetch(`https://api.moyasar.com/v1${path}`, {
    method,
    signal: AbortSignal.timeout(20000),
    headers: moyasarHeaders(secretKey),
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  const looksCloudflare = /cloudflare|attention required/i.test(text) && res.status === 403;
  if (looksCloudflare) {
    throw new Error('ميسر ردّ بصفحة Cloudflare (حظر/تحدي على عنوان هذا السيرفر) بدل ردّ الـ API (HTTP 403) — هذا مو رفض للمفاتيح نفسها. اطلب من ميسر السماح لعنوان السيرفر.');
  }
  let json = null;
  try { json = JSON.parse(text); } catch { /* raw */ }
  if (!res.ok) {
    const msg = (json && (json.message || json.errors?.[0]?.message || JSON.stringify(json))) || text.slice(0, 300);
    const err = new Error(`رفض ميسر الطلب (HTTP ${res.status}): ${msg}`);
    err.status = res.status;
    err.creationRejected = [400, 401, 403, 404, 405, 415, 422].includes(res.status);
    throw err;
  }
  return json;
}

/** Create a Moyasar invoice. amountSar in SAR (converted to halalas). */
async function createMoyasarInvoice({ orderId, amountSar, description }) {
  const amount = Math.round(Number(amountSar) * 100); // halalas
  const json = await moyasarFetch('/invoices', {
    method: 'POST',
    body: { amount, currency: 'SAR', description: description || `Shipment ${orderId}`, metadata: {order_id:String(orderId)} },
  });
  if (!json || typeof json.id !== 'string' || !json.id || typeof json.url !== 'string') throw new Error('لم يرجع مزود الدفع رابطًا ورقمًا صالحين؛ يحتاج الطلب مراجعة.');
  db.prepare(
    `INSERT INTO payments (id, gateway, order_id, amount_sar, status) VALUES (?, 'moyasar', ?, ?, 'initiated')
     ON CONFLICT(id) DO UPDATE SET status = 'initiated', updated_at = datetime('now')`
  ).run(String(json.id), String(orderId), Number(amountSar));
  return { id: String(json.id), url: json.url, status: json.status, amountFormat: json.amount_format };
}

async function getMoyasarInvoice(id) {
  const json = await moyasarFetch(`/invoices/${encodeURIComponent(id)}`);
  const status = String(json.status || '').toLowerCase();
  db.prepare("UPDATE payments SET status = ?, updated_at = datetime('now') WHERE id = ?").run(status, String(id));
  return { id: String(json.id), status, url: json.url, amountFormat: json.amount_format, raw: json };
}

module.exports = {
  APP_MODE,
  IS_TEST,
  BROWSER_UA,
  assertTestKey,
  assertConfigured,
  moyasarConfig,
  createMoyasarInvoice,
  getMoyasarInvoice,
};
