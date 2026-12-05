'use strict';
/**
 * Torod Merchant API client.
 * Sandbox base: https://demo.stage.torod.co/en/api/
 * Live base:    https://torod.co/en/api/   (via TOROD_BASE_URL env)
 * Auth: POST /token multipart form-data {client_id, client_secret}
 *       -> data.bearer_token (24h). All other calls: Accept: application/json,
 *       Authorization: Bearer <token>, POST bodies multipart form-data.
 * Field names below are the Postman-proven ones — the dashboard docs use
 * different names (customer_name etc.) and Torod rejects them with 422.
 */
const { db, reserveOrderNumber } = require('./db');
const crypto = require('crypto');

const BASE = (process.env.TOROD_BASE_URL || 'https://demo.stage.torod.co/en/api/').replace(/\/$/, '') + '/';
const mode = (process.env.APP_MODE || 'test').toLowerCase();
const expectedBase = mode === 'live' ? 'https://torod.co/en/api/' : 'https://demo.stage.torod.co/en/api/';
if (BASE !== expectedBase) throw new Error('بيئة طرود لا تطابق وضع تشغيل المنصة.');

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
  const opts = { method, headers, signal: AbortSignal.timeout(20000) };
  if (fields) opts.body = formData(fields);
  const res = await fetch(url, opts);
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* keep raw text */ }
  if (!res.ok || json?.status === false) {
    // Torod's 422 validation errors come back as an OBJECT in `message`
    // (e.g. {short_address: ["..."]}); stringify it so the real reason is
    // visible instead of "[object Object]".
    const rawMsg = json && (json.message ?? json.errors);
    const msg = (typeof rawMsg === 'string' && rawMsg)
      || (rawMsg ? JSON.stringify(rawMsg) : '')
      || (json ? JSON.stringify(json) : '')
      || text.slice(0, 500);
    const err = new Error(`Torod ${method} ${endpoint} -> HTTP ${res.status}: ${msg}`);
    err.status = res.status;
    err.definitiveRejection = [400,401,403,404,405,415,422].includes(res.status);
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

/** One pickup location per sender/order; no shared demo warehouse.
 * Torod's docs require `warehouse` to be alphanumeric only (e.g. ABC001);
 * keep it short (10 chars) — a long code is rejected with 422. */
async function createPickupAddress(sender) {
  const warehouse = 'SP' + crypto.randomBytes(4).toString('hex');
  const json = await authed('POST', 'create/address', {
    warehouse_name: sender.name,
    warehouse,
    contact_name: sender.name,
    phone_number: sender.phone,
    email: sender.email,
    type: 'normal',
    district_id: sender.districtId,
    locate_address: [sender.city, sender.district, sender.address].join('، '),
  });
  if (json?.status === false || json?.data?.warehouse !== warehouse) {
    throw new Error('لم يؤكد مزود الشحن عنوان استلام المرسل.');
  }
  return warehouse;
}

/** The number Torod accepts as a merchant reference.
 * The platform's own order number is `sh` + 10 digits (e.g. sh0000000001),
 * but Torod requires a NUMERIC-ONLY reference_id — the proven working flow
 * used numeric references. The numeric reference is the order sequence
 * (the 10 digits of the `sh` number), zero-padded: unique per order,
 * never reused, and stable across retries of the same order. */
function numericReference(orderNumber) {
  const m = /^sh([0-9]{10})$/.exec(String(orderNumber || ''));
  if (!m) throw new Error('رقم الطلب غير صالح.');
  return m[1];
}

/** Create a Torod order. `o` uses the frontend field names; maps to Postman fields.
 * The `sh...` number stays the platform's internal/display order number;
 * Torod receives only the numeric sequence as `order_id` / `reference_id`. */
async function createOrder(o, reservedNumber) {
  const referenceId = reservedNumber || reserveOrderNumber();
  const numericRef = numericReference(referenceId);
  const phone = String(o.recipientPhone || '').replace(/^0/, '966');
  const json = await authed('POST', 'order/create', {
    name: o.recipientName,
    email: o.email,
    phone_number: phone,
    item_description: o.itemDescription,
    order_total: o.orderTotal,
    payment: 'Prepaid', // Prepaid only — the platform does not offer COD or Bank.
    weight: o.weightKg,
    no_of_box: o.noOfBox || 1,
    type: 'address_city',
    address: o.address,
    city_id: o.cityId,
    district_id: o.districtId,
    order_type: 'normal',
    order_id: numericRef,
    reference_id: numericRef,
  });
  const d = json?.data || {};
  if (d.order_id == null || !String(d.order_id).trim()) throw new Error('لم يرجع مزود الشحن رقم طلب صالحًا.');
  db.prepare('UPDATE order_numbers SET provider_order_id=? WHERE sequence=?').run(String(d.order_id), Number(referenceId.slice(2)));
  return { orderId: String(d.order_id), orderNumber: referenceId, status: d.status, raw: json };
}

/** Courier partners for an order. Price field is `rate` (NOT price/shipping_price). */
async function courierPartners(orderId, warehouse, type = 'normal') {
  if (!warehouse) throw new Error('عنوان استلام المرسل مطلوب.');
  const json = await authed('POST', 'courier/partners', {
    order_id: orderId,
    warehouse,
    type,
    filter_by: 'cheapest',
  });
  const list = Array.isArray(json?.data) ? json.data : [];
  return list.map((c) => ({
    id: c.id,
    partnerId: c.id,
    name: c.title_arabic || c.name || c.title,
    providerName: c.name || c.title,
    title: c.title_arabic || c.title || c.name,
    rate: Number(c.rate ?? c.price ?? c.shipping_price ?? 0),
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
  if (!warehouse) throw new Error('عنوان استلام المرسل مطلوب.');
  const json = await authed('POST', 'order/ship/process', {
    order_id: orderId,
    warehouse,
    type,
    courier_partner_id: courierPartnerId,
  });
  const d = json?.data || {};
  return {
    shipmentId: d.shipment_id == null ? null : String(d.shipment_id),
    trackingId: String(d.tracking_id || ''),
    awsLabel: d.aws_label || '',
    trackingUrl: d.tracking_url || '',
    status: d.status || 'Ready For Pickup',
    raw: json,
  };
}

const catalogs = new Map();
async function catalog(endpoint, query, normalize) {
  const key = endpoint + '?' + new URLSearchParams(query);
  const previous = catalogs.get(key);
  if (previous && previous.expires > Date.now()) return previous.promise;
  const promise = (async () => {
    const out = [], seen = new Set();
    for (let page = 1; page <= 100; page++) {
      const json = await authed('GET', key + '&page=' + page);
      if (!Array.isArray(json?.data)) throw new Error('رد قائمة العناوين غير صالح.');
      for (const raw of json.data) {
        const item = normalize(raw);
        if (seen.has(item.id)) throw new Error('تعذر إكمال صفحات قائمة العناوين.');
        seen.add(item.id); out.push(item);
      }
      if (json.data.length < 50) return out;
    }
    throw new Error('قائمة العناوين تجاوزت الحد المتوقع.');
  })();
  if (catalogs.size >= 256) catalogs.clear();
  catalogs.set(key, { expires: Date.now() + 3600_000, promise });
  try { return await promise; } catch (e) { catalogs.delete(key); throw e; }
}
function getRegions() {
  return catalog('get-all/regions', { country_id: 1 }, r => ({ id: r.region_id || r.id, name: r.region_name_ar || r.region_name }));
}
async function getCities(regionId) {
  if (regionId) return catalog('get-all/cities', { region_id: regionId }, c => ({ ...c, id: c.id || c.cities_id, name: c.city_name_ar || c.name_ar || c.city_name || c.name, name_en: c.city_name || c.name_en }));
  const regions = await getRegions();
  const cities = [];
  for (let i = 0; i < regions.length; i += 3) {
    const batch = await Promise.all(regions.slice(i, i + 3).map(r => getCities(r.id)));
    cities.push(...batch.flat());
  }
  return [...new Map(cities.map(c => [c.id, c])).values()];
}
async function getDistricts(cityId) {
  if (!Number.isInteger(cityId) || cityId <= 0) throw new Error('اختر المدينة أولًا.');
  return catalog('get-all/districts', { cities_id: cityId }, d => ({ ...d, id: d.id, name: d.name_ar || d.name_en || d.name }));
}

// ---------- National Address short-code lookup (Option A) ----------
// Torod's Merchant API documents a "Get Address Details" endpoint, but the
// public Postman collection does not publish its exact path (downloading the
// collection needs a Postman API key), and Torod's own short-code resolver
// is a separate SA Commerce Pro service (api.ext.torod.co, site key +
// credits) — not the Merchant API. So this tries the Merchant-API candidate
// paths, in order, and normalises whatever shape comes back. If none of
// them returns usable address data, it returns null and the caller shows
// "العنوان الوطني غلط، تأكد من الرمز" and offers manual entry instead.
// (If Torod later confirms a different canonical path, add it at the front
// of ADDRESS_LOOKUP_CANDIDATES.)
const ADDRESS_LOOKUP_CANDIDATES = [{ method: 'POST', endpoint: () => 'get-address-details', fields: code => ({ address: code }) }];

function strField(d, keys) {
  for (const k of keys) {
    const v = d[k];
    if (v !== undefined && v !== null && String(v).trim() !== '') return String(v).trim();
  }
  return '';
}
function numField(d, keys) {
  for (const k of keys) {
    const n = Number(d[k]);
    if (Number.isFinite(n) && n > 0) return n;
  }
  return null;
}
function normName(s) {
  return String(s || '').trim().toLowerCase().replace(/[\s_-]+/g, ' ');
}
// Match a city/district name against a Torod list whose item shape is not
// documented — compare against every string field of every item.
function matchIdByName(list, name, idKeys) {
  const target = normName(name);
  if (!target) return null;
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const id = numField(item, idKeys);
    if (!id) continue;
    const names = Object.values(item).filter((v) => typeof v === 'string').map(normName);
    if (names.some((n) => n === target)) return id;
  }
  return null;
}
async function matchCityId(cityName) {
  try {
    const cities = await getCities();
    return matchIdByName(cities, cityName, ['id', 'city_id', 'cityId']);
  } catch { return null; }
}
async function matchDistrictId(cityId, districtName) {
  try {
    const districts = await getDistricts(cityId);
    return matchIdByName(districts, districtName, ['id', 'district_id', 'districtId']);
  } catch { return null; }
}

// Normalise one address record from any candidate endpoint into
// { shortAddress, cityId, cityName, districtId, districtName, address, zipCode }
// or null when it carries no usable address information.
async function normalizeAddressData(d, code) {
  if (!d || typeof d !== 'object') return null;
  const address = strField(d, ['address', 'full_address', 'street_address', 'address_line', 'short_address_text']);
  const cityName = strField(d, ['city_name', 'cityName', 'city', 'city_title']);
  const districtName = strField(d, ['district_name', 'districtName', 'district', 'district_title']);
  let cityId = numField(d, ['city_id', 'cityId', 'cityID']);
  let districtId = numField(d, ['district_id', 'districtId', 'districtID']);
  if (!address && !cityName && !districtName && !cityId && !districtId) return null;
  if (cityName && !cityId) cityId = await matchCityId(cityName);
  if (districtName && !districtId && cityId) districtId = await matchDistrictId(cityId, districtName);
  return {
    shortAddress: strField(d, ['short_address', 'shortAddress', 'short_code']) || code,
    cityId: cityId || null,
    cityName: cityName || '',
    districtId: districtId || null,
    districtName: districtName || '',
    address: address || [cityName, districtName].filter(Boolean).join(' — '),
    zipCode: strField(d, ['zip_code', 'zipCode', 'postcode', 'postal_code']),
  };
}

/** Look up a National Address short code (4 letters + 4 digits) at Torod.
 *  Returns the normalised address or null when nothing was found. Throws
 *  only when Torod keys are not configured (fail fast, before probing). */
async function lookupAddressByShortCode(shortCode) {
  const code = String(shortCode || '').trim().toUpperCase();
  if (!/^[A-Z]{4}\d{4}$/.test(code)) return null;
  await getToken(); // Fail fast if Torod keys are missing (throws a clear error).
  for (const cand of ADDRESS_LOOKUP_CANDIDATES) {
    try {
      const json = cand.method === 'POST'
        ? await authed('POST', cand.endpoint(), cand.fields(code))
        : await authed('GET', cand.endpoint(code));
      const data = Array.isArray(json?.data) ? json.data[0] : (json?.data || json);
      if (!data || typeof data !== 'object') continue;
      const norm = await normalizeAddressData(data, code);
      if (norm) return norm;
    } catch (e) {
      // 404/422/empty from one candidate — try the next one.
      if (![404, 406, 422].includes(e.status)) throw e;
      continue;
    }
  }
  return null;
}

async function pickupLocations() {
  const out=[]; const seen=new Set();
  for(let page=1;page<=100;page++) {
    const json=await authed('GET','address/list?page='+page);
    if(!Array.isArray(json?.data)) throw new Error('رد عناوين الاستلام غير صالح.');
    for(const item of json.data) { if(seen.has(item.warehouse)) throw new Error('تعذر إكمال صفحات عناوين الاستلام.'); seen.add(item.warehouse);out.push({warehouse:item.warehouse,name:item.warehouse_name,city:item.city}); }
    if(json.data.length<10) return out;
  }
  throw new Error('قائمة عناوين الاستلام كبيرة؛ حدد العنوان من حساب المزود.');
}
async function allCouriers() {
  const json = await authed('GET', 'get-all/courier/partners');
  if (!Array.isArray(json?.data)) throw new Error('رد قائمة شركات الشحن غير صالح.');
  return json.data.map(c => ({ id: c.id, partnerId: c.id, name: c.title_arabic || c.name || c.title || String(c.id) }));
}
async function quoteWithoutOrder(input) {
  const json = await authed('POST', 'courier/partners/list', {
    warehouse: input.warehouse, customer_city_id: input.cityId, weight: input.weight,
    order_total: input.orderTotal, no_of_box: input.boxes, payment: 'Prepaid', type: 'normal', filter_by: 'cheapest', is_insurance: 0,
  });
  if (!Array.isArray(json?.data)) throw new Error('رد أسعار شركات الشحن غير صالح.');
  return json.data.map(c => ({id:c.id,partnerId:c.id,providerName:c.name||c.title,name:c.title_arabic||c.name||c.title,rate:Number(c.rate),days:parseDays(c.approximate_delivery_time),deliveryTime:c.approximate_delivery_time||''}));
}

// A missing record is not proof that an ambiguous write failed.
async function findOrder(providerId, reference) {
  const seen=new Set();
  for(let page=1;page<=100;page++) {
    const json=await authed('GET','order/list?page='+page);
    if(!Array.isArray(json?.data)) throw new Error('رد متابعة الطلب غير صالح.');
    const matches=json.data.filter(o=>(providerId && String(o.order_id)===String(providerId)) || (reference && [o.order_id,o.reference_id].some(v=>String(v)===reference)));
    if(matches.length>1) throw new Error('أكثر من طلب يطابق المرجع؛ يلزم مراجعة.');
    if(matches.length)return matches[0];
    for(const o of json.data){if(seen.has(String(o.order_id)))throw new Error('تعذر إكمال صفحات متابعة الطلب.');seen.add(String(o.order_id));}
    if(json.data.length<10)return null;
  }
  throw new Error('تعذر العثور على الطلب ضمن صفحات المتابعة المتاحة.');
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
  getConfig,
  mask,
  getToken,
  numericReference,
  createPickupAddress,
  createOrder,
  findOrder,
  courierPartners,
  shipOrder,
  getCities,
  getDistricts,
  lookupAddressByShortCode,
  pickupLocations,
  allCouriers,
  quoteWithoutOrder,
  getWalletBalance,
  getOverview,
};
