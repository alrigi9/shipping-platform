'use strict';
/**
 * Torod Merchant API client.
 * Sandbox base: https://demo.stage.torod.co/en/api/
 * Live base:    https://api.torod.co/en/api/   (via TOROD_BASE_URL env)
 * Auth: POST /token multipart form-data {client_id, client_secret}
 *       -> data.bearer_token (24h). All other calls: Accept: application/json,
 *       Authorization: Bearer <token>, POST bodies multipart form-data.
 * Field names below are the Postman-proven ones — the dashboard docs use
 * different names (customer_name etc.) and Torod rejects them with 422.
 */
const { db } = require('./db');

const BASE = (process.env.TOROD_BASE_URL || 'https://demo.stage.torod.co/en/api/').replace(/\/$/, '') + '/';
const WAREHOUSE_DEFAULT = process.env.TOROD_WAREHOUSE || 'LMH19721c3e';

function getConfig() {
  const row = db.prepare('SELECT * FROM torod_config WHERE id = 1').get();
  const clientId = row?.client_id || process.env.TOROD_CLIENT_ID || '';
  const clientSecret = row?.client_secret || process.env.TOROD_CLIENT_SECRET || '';
  return { row, clientId, clientSecret };
}

function mask(id) {
  if (!id || id.length < 8) return '****';
  return id.slice(0, 4) + '••••••' + id.slice(-4);
}

function formData(fields) {
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) {
    if (v === undefined || v === null || v === '') continue;
    fd.append(k, String(v));
  }
  return fd;
}

async function torodRaw(method, endpoint, { fields, token } = {}) {
  const url = BASE + endpoint.replace(/^\//, '');
  const headers = { Accept: 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const opts = { method, headers };
  if (fields) opts.body = formData(fields);
  const res = await fetch(url, opts);
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* keep raw text */ }
  if (!res.ok) {
    const msg = (json && (json.message || JSON.stringify(json.errors || json))) || text.slice(0, 500);
    const err = new Error(`Torod ${method} ${endpoint} -> HTTP ${res.status}: ${msg}`);
    err.status = res.status;
    err.body = json || text;
    throw err;
  }
  return json;
}

/** Fetch (and cache) a Bearer token. Throws with Torod's own message on failure. */
async function getToken(force = false) {
  const { row, clientId, clientSecret } = getConfig();
  if (!clientId || !clientSecret) {
    throw new Error('مفاتيح طرود غير مضبوطة — أدخل Client ID و Client Secret من الأدمن (#/admin).');
  }
  if (!force && row?.token && row?.token_expires_at && new Date(row.token_expires_at) > new Date(Date.now() + 60_000)) {
    return row.token;
  }
  const json = await torodRaw('POST', 'token', { fields: { client_id: clientId, client_secret: clientSecret } });
  const token = json?.data?.bearer_token || json?.data?.access_token || json?.data?.token || json?.bearer_token;
  if (!token) {
    throw new Error(`رد طرود على طلب التوكن ما فيه توكن صالح: ${JSON.stringify(json).slice(0, 400)}`);
  }
  const expires = new Date(Date.now() + 23 * 60 * 60 * 1000).toISOString();
  db.prepare(
    `INSERT INTO torod_config (id, client_id, client_secret, token, token_expires_at, updated_at)
     VALUES (1, ?, ?, ?, ?, datetime('now'))
     ON CONFLICT(id) DO UPDATE SET token = excluded.token, token_expires_at = excluded.token_expires_at, updated_at = datetime('now')`
  ).run(clientId, clientSecret, token, expires);
  return token;
}

async function authed(method, endpoint, fields) {
  let token = await getToken();
  try {
    return await torodRaw(method, endpoint, { fields, token });
  } catch (e) {
    // Token may have expired server-side even if our cache says otherwise.
    if (e.status === 401) {
      token = await getToken(true);
      return await torodRaw(method, endpoint, { fields, token });
    }
    throw e;
  }
}

/** Create a Torod order. `o` uses the frontend field names; maps to Postman fields. */
async function createOrder(o) {
  const referenceId = String(Date.now()).slice(-12) + String(Math.floor(Math.random() * 90) + 10);
  const phone = String(o.recipientPhone || '').replace(/^0/, '966');
  const json = await authed('POST', 'order/create', {
    name: o.recipientName,
    email: o.email,
    phone_number: phone,
    item_description: o.itemDescription,
    order_total: o.orderTotal,
    payment: o.payment, // Prepaid | COD | Bank
    weight: o.weightKg,
    no_of_box: o.noOfBox || 1,
    type: 'address_city',
    address: o.address,
    city_id: o.cityId,
    district_id: o.districtId,
    order_type: 'normal',
    reference_id: referenceId,
  });
  const d = json?.data || {};
  return { orderId: String(d.order_id), status: d.status, raw: json };
}

/** Courier partners for an order. Price field is `rate` (NOT price/shipping_price). */
async function courierPartners(orderId, warehouse, type = 'normal') {
  const json = await authed('POST', 'courier/partners', {
    order_id: orderId,
    warehouse: warehouse || WAREHOUSE_DEFAULT,
    type,
    filter_by: 'cheapest',
  });
  const list = Array.isArray(json?.data) ? json.data : [];
  return list.map((c) => ({
    id: c.id,
    partnerId: c.id,
    name: c.name,
    title: c.title || c.name,
    rate: Number(c.rate ?? c.price ?? c.shipping_price ?? 0),
    codFee: Number(c.cod_fee ?? 0),
    days: parseDays(c.approximate_delivery_time),
    deliveryTime: c.approximate_delivery_time || '',
    pickupStatus: c.pickup_status || '',
    warning: c.warning || '',
  }));
}

function parseDays(s) {
  if (!s) return null;
  const m = String(s).match(/(\d+)\s*(day|hour)/i);
  if (!m) return null;
  return m[2].toLowerCase().startsWith('hour') ? Math.max(1, Math.round(Number(m[1]) / 24)) : Number(m[1]);
}

/** Ship an order. Returns tracking data. */
async function shipOrder(orderId, warehouse, courierPartnerId, type = 'normal') {
  const json = await authed('POST', 'order/ship/process', {
    order_id: orderId,
    warehouse: warehouse || WAREHOUSE_DEFAULT,
    type,
    courier_partner_id: courierPartnerId,
  });
  const d = json?.data || {};
  return {
    trackingId: String(d.tracking_id || ''),
    awsLabel: d.aws_label || '',
    trackingUrl: d.tracking_url || '',
    status: d.status || 'Ready For Pickup',
    raw: json,
  };
}

async function getCities(regionId = 1) {
  const token = await getToken();
  const url = `${BASE}get-all/cities?region_id=${regionId}`;
  const res = await fetch(url, { headers: { Accept: 'application/json', Authorization: `Bearer ${token}` } });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Torod cities HTTP ${res.status}`);
  return Array.isArray(json?.data) ? json.data : [];
}

async function getDistricts(cityId) {
  const token = await getToken();
  const url = `${BASE}get-all/districts?cities_id=${cityId}`;
  const res = await fetch(url, { headers: { Accept: 'application/json', Authorization: `Bearer ${token}` } });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Torod districts HTTP ${res.status}`);
  return Array.isArray(json?.data) ? json.data : [];
}

async function getWalletBalance() {
  const json = await authed('GET', 'get-wallet-balance');
  return json?.data ?? json;
}

async function getOverview() {
  const orders = await authed('GET', 'order/list').catch(() => null);
  const shipments = await authed('GET', 'shipments/list').catch(() => null);
  return { orders: orders?.data ?? orders, shipments: shipments?.data ?? shipments };
}

module.exports = {
  BASE,
  WAREHOUSE_DEFAULT,
  getConfig,
  mask,
  getToken,
  createOrder,
  courierPartners,
  shipOrder,
  getCities,
  getDistricts,
  getWalletBalance,
  getOverview,
};
