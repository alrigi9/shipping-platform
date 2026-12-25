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
const secrets=require('./secrets');
const requests=require('./torod-requests');
function requestScope(){return BASE+crypto.createHash('sha256').update(getConfig().clientId).digest('hex');}
const {SHIPPING_EMAIL} = require('./contact');

const BASE = (process.env.TOROD_BASE_URL || 'https://demo.stage.torod.co/en/api/').replace(/\/$/, '') + '/';
const mode = (process.env.APP_MODE || 'test').toLowerCase();
const expectedBase = mode === 'live' ? 'https://torod.co/en/api/' : 'https://demo.stage.torod.co/en/api/';
if (BASE !== expectedBase) throw new Error('بيئة طرود لا تطابق وضع تشغيل المنصة.');

function getConfig() {
  const row = db.prepare('SELECT * FROM torod_config WHERE id = 1').get();
  if(row)for(const field of ['client_id','client_secret','token'])row[field]=secrets.open(row[field],'torod_config.'+field);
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

async function torodRaw(method,endpoint,options={}){return requests.run(requestScope(),()=>performTorodRequest(method,endpoint,options));}
async function performTorodRequest(method, endpoint, { fields, token } = {}) {
  const scope=requestScope();requests.assertReady(scope);
  const url = BASE + endpoint.replace(/^\//, '');
  const headers = { Accept: 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const opts = { method, headers, signal: AbortSignal.timeout(20000) };
  if (fields) opts.body = formData(fields);
  const res = await fetch(url, opts);
  if(res.status===429){await res.body?.cancel();throw requests.rateLimited(scope,res.headers.get('retry-after'));}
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
  if(method==='POST'&&/^order\//.test(endpoint)&&endpoint!=='order/track')requests.clearOrderPages();
  return json;
}

/** Fetch (and cache) a Bearer token. Throws with Torod's own message on failure. */
let tokenRequest=null;
async function getToken(force=false){
 const scope=requestScope();if(tokenRequest?.scope===scope)return tokenRequest.promise;
 const entry={scope,promise:loadToken(force)};tokenRequest=entry;try{return await entry.promise;}finally{if(tokenRequest===entry)tokenRequest=null;}
}
async function loadToken(force = false) {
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
    throw new Error('لم يرجع مزود الشحن رمز اتصال صالحًا.');
  }
  const expires = new Date(Date.now() + 23 * 60 * 60 * 1000).toISOString();
  db.prepare(
    `INSERT INTO torod_config (id, client_id, client_secret, token, token_expires_at, updated_at)
     VALUES (1, ?, ?, ?, ?, datetime('now'))
     ON CONFLICT(id) DO UPDATE SET token = excluded.token, token_expires_at = excluded.token_expires_at, updated_at = datetime('now')`
  ).run(secrets.seal(clientId,'torod_config.client_id'),secrets.seal(clientSecret,'torod_config.client_secret'),secrets.seal(token,'torod_config.token'),expires);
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
 * keep it short (10 chars) — a long code is rejected with 422.
 * Type is `address_city` (address description + city_id) on purpose:
 * with type `normal`, Torod validates `locate_address` against the
 * district and rejects free-text user addresses with 422
 * ("The address is not match with the district id") — a real street a
 * customer types by hand does not have to be a Google-mappable address.
 * `address_city` takes the address as a plain description, so any
 * customer-typed street works. */
async function createPickupAddress(sender, reservedWarehouse) {
  const warehouse = reservedWarehouse || 'SP' + crypto.randomBytes(4).toString('hex');
  if(!/^[A-Za-z0-9]{1,20}$/.test(warehouse))throw new Error('معرف عنوان الاستلام غير صحيح.');
  const json = await authed('POST', 'create/address', {
    warehouse_name: sender.name,
    warehouse,
    contact_name: sender.name,
    phone_number: sender.phone,
    email: SHIPPING_EMAIL,
    type: 'address_city',
    city_id: await providerCityId(sender.cityId),
    address: [sender.city, sender.district, sender.address].join('، '),
  });
  if (json?.status === false || json?.data?.warehouse !== warehouse) {
    throw new Error('لم يؤكد مزود الشحن عنوان استلام المرسل.');
  }
  return warehouse;
}

/** The number Torod accepts as a merchant reference.
 * The platform's order number is `sh` or `shop` + 10 digits (shared sequence),
 * but Torod requires a NUMERIC-ONLY reference_id — the proven working flow
 * used numeric references. The numeric reference is the order sequence
 * (the 10 digits of either order prefix), zero-padded: unique per order,
 * never reused, and stable across retries of the same order. */
function numericReference(orderNumber) {
  const m = /^(?:sh|shop)([0-9]{10})$/.exec(String(orderNumber || ''));
  if (!m) throw new Error('رقم الطلب غير صالح.');
  return m[1];
}

/** Create a Torod order. `o` uses the frontend field names; maps to Postman fields.
 * The `sh...` / `shop...` number stays the platform's internal/display order number;
 * Torod receives only the numeric sequence as `order_id` / `reference_id`. */
async function createOrder(o, reservedNumber) {
  const referenceId = reservedNumber || reserveOrderNumber();
  const numericRef = numericReference(referenceId);
  const phone = String(o.recipientPhone || '').replace(/^0/, '966');
  const json = await authed('POST', 'order/create', {
    name: o.recipientName,
    email: SHIPPING_EMAIL,
    phone_number: phone,
    item_description: o.itemDescription,
    order_total: o.orderTotal,
    payment: 'Prepaid', // Prepaid only — the platform does not offer COD or Bank.
    weight: o.weightKg,
    no_of_box: o.noOfBox || 1,
    type: 'address_city',
    address: o.address,
    city_id: await providerCityId(o.cityId),
    district_id: o.districtId,
    // order_type stays 'normal': Torod picks the shipment service type
    // (normal/cold/quick) when listing courier partners and when shipping,
    // not at order creation — the type is passed to courierPartners and
    // shipOrder instead. Do not send cold/quick here.
    order_type: 'normal',
    order_id: numericRef,
    reference_id: numericRef,
  });
  const d = json?.data || {};
  if (d.order_id == null || !String(d.order_id).trim()) throw new Error('لم يرجع مزود الشحن رقم طلب صالحًا.');
  db.prepare('UPDATE order_numbers SET provider_order_id=? WHERE sequence=?').run(String(d.order_id), Number(numericRef));
  return { orderId: String(d.order_id), orderNumber: referenceId, status: d.status, raw: json };
}

// Official Update Order: https://docs.torod.co/docs/torod-references/4477f8413842f-update-order
async function updateOrder(orderId,o){
 const json=await authed('POST','order/update',{order_id:String(orderId),name:o.recipientName,email:SHIPPING_EMAIL,phone_number:String(o.recipientPhone).replace(/^0/,'966'),item_description:o.itemDescription,order_total:o.orderTotal,payment:'Prepaid',weight:o.weightKg,no_of_box:o.noOfBox||1,type:'address_city',address:o.address,city_id:await providerCityId(o.cityId),district_id:o.districtId});
 if(json?.status!==true||String(json?.data?.order_id)!==String(orderId)||json?.data?.tracking_id)throw new Error('لم يؤكد مزود الشحن تحديث العنوان. أعد الحفظ قبل الدفع.');
 return json.data;
}

/** Courier partners for an order. Price field is `rate` (NOT price/shipping_price). */
async function courierPartners(orderId, warehouse, type = 'normal') {
  if (!warehouse) throw new Error('عنوان استلام المرسل مطلوب.');
  const list = await courierResponse('courier/partners', {order_id:orderId,warehouse,type,filter_by:'cheapest'});
  return list.map(mapCourier);
}
async function courierResponse(endpoint,fields) {
  let json;
  try {json=await authed('POST',endpoint,fields);}
  catch(error){
    // This specific provider response means no service for this route/type.
    if(error.status===406&&error.body?.status===true&&/^no shippers available[.!]?$/i.test(String(error.body.message||'').trim()))return [];
    throw error;
  }
  if(!Array.isArray(json?.data))throw new Error('رد أسعار شركات الشحن غير صالح.');
  return json.data;
}
function mapCourier(c) {
  const value=c.rate??c.price??c.shipping_price;
  return {id:c.id,partnerId:c.id,name:c.title_arabic||c.name||c.title,
    providerName:c.name||c.title,title:c.title_arabic||c.title||c.name,
    rate:value==null||String(value).trim()===''?NaN:Number(value),
    days:parseDays(c.approximate_delivery_time),deliveryTime:c.approximate_delivery_time||'',
    pickupStatus:c.pickup_status||'',warning:c.warning||''};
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

const catalogs = require('./address-catalog');
async function catalog(endpoint, query, normalize, options={}) {
  const key = endpoint + '?' + new URLSearchParams(query);
  return catalogs.read(BASE,key,async () => {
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
  },{allowEmpty:endpoint!=='get-all/regions',...options});
}
function getCountries(options={}) {
  return catalog('get-all/countries', {}, c => ({ id: c.id || c.country_id, name: c.country_name || c.name, name_ar: c.country_name_ar || c.name_ar, code: iso2Code(c.country_code, c.country_iso_code, c.country_name) }),options);
}
// Two-letter country code from Torod's country fields, mirroring Torod's own
// WooCommerce plugin (iso2_code): a 2-letter alpha code wins, then the
// 3-letter codes it maps (KSA/SAU -> SA, ...), then the English name.
const ISO3_TO_ISO2 = { KSA: 'SA', SAU: 'SA', ARE: 'AE', UAE: 'AE', KWT: 'KW', BHR: 'BH', OMN: 'OM', QAT: 'QA', EGY: 'EG', JOR: 'JO', GBR: 'GB', UK: 'GB', USA: 'US', TUR: 'TR' };
function iso2Code(code1, code2, name) {
  const c1 = String(code1 || '').trim().toUpperCase();
  const c2 = String(code2 || '').trim().toUpperCase();
  if (/^[A-Z]{2}$/.test(c1)) return c1;
  if (/^[A-Z]{2}$/.test(c2)) return c2;
  if (ISO3_TO_ISO2[c1]) return ISO3_TO_ISO2[c1];
  if (ISO3_TO_ISO2[c2]) return ISO3_TO_ISO2[c2];
  if (/saudi/i.test(String(name || ''))) return 'SA';
  return '';
}
// Saudi Arabia's Torod country id, looked up live from /get-all/countries by
// its ISO code 'SA' — never guessed. City records carry no country field
// (Torod only links country -> region -> city), so the country is fixed
// here, at the regions call, and every city list descends from it.
// Cached provider data remains usable offline; never guess a country ID.
async function getSaudiCountryId(options={}) {
  const countries = await getCountries(options);
  const matches = countries.filter(c => String(c.code || '').toUpperCase() === 'SA');
  if(matches.length!==1||!Number.isSafeInteger(Number(matches[0].id))||Number(matches[0].id)<=0)
    throw new Error('تعذر التحقق من دولة السعودية لدى مزود الشحن. حاول مجددًا.');
  return Number(matches[0].id);
}
async function getRegions(options={}) {
  const countryId = await getSaudiCountryId(options);
  return catalog('get-all/regions', { country_id: countryId }, r => ({ id: r.region_id || r.id, name: r.region_name_ar || r.region_name }),options);
}
// Torod recognises the provider city id `cities_id`, NOT the local `id`:
// the two differ for many rows (Neom: id 5476, cities_id 5218; مليح:
// id 3563, cities_id 3564), so sending the local id makes the districts
// endpoint fail ("تعذر إكمال الطلب لدى مزود الشحن") or return another
// city's districts. Torod's own WooCommerce plugin does the same
// (`$id = $city['cities_id'] ?? ($city['id'] ?? '')`) and sends that id
// as order/create `city_id`. Accept either ID for saved addresses, but only
// after finding it in the Saudi catalog. Unknown IDs never reach the provider.
async function providerCityId(cityId) {
  const n = Number(cityId);
  if (!Number.isSafeInteger(n) || n <= 0) throw new Error('اختر مدينة داخل السعودية.');
  const cities = await getCities();
  const city = cities.find(c => Number(c.id) === n || Number(c.cities_id) === n);
  const provider = Number(city?.cities_id ?? city?.id);
  if (!city || !Number.isSafeInteger(provider) || provider <= 0) throw new Error('اختر مدينة داخل السعودية من القائمة.');
  return provider;
}
// City priority order (owner request): the biggest / most-shipped-to cities
// come first in every city list (form search, chat), the rest alphabetically.
// Matching is on the normalized name (Arabic letters normalized like the
// carrier allowlist, spaces/hyphens removed, case-insensitive) so variants
// such as "مكة" / "مكة المكرمة" / "Makkah" / "Mecca" all match one entry,
// and an English name in either the name or name_en field also matches.
const CITY_PRIORITY = [
  ['الرياض', 'Riyadh'],
  ['جدة', 'Jeddah'],
  ['مكة المكرمة', 'مكة', 'Makkah', 'Mecca'],
  ['المدينة المنورة', 'المدينة', 'Madinah', 'Medina'],
  ['الدمام', 'Dammam'],
  ['الخبر', 'Al Khobar', 'Khobar'],
  ['الطائف', 'Taif'],
  ['بريدة', 'Buraidah', 'Buraydah'],
  ['تبوك', 'Tabuk'],
  ['أبها', 'Abha'],
  ['خميس مشيط', 'Khamis Mushait'],
  ['حائل', 'Hail'],
  ['الجبيل', 'Jubail'],
  ['ينبع', 'Yanbu'],
  ['نجران', 'Najran'],
  ['جازان', 'Jazan'],
  ['الأحساء', 'الهفوف', 'Al Ahsa', 'Al-Ahsa', 'Hofuf', 'Al Hasa'],
  ['الظهران', 'Dhahran'],
  ['القطيف', 'Qatif'],
  ['عرعر', 'Arar'],
];
function normalizeCityName(v) {
  return String(v || '').normalize('NFKD').toLowerCase().replace(/[\s\-]/g, '').replace(/[أإآ]/g, 'ا').replace(/ة/g, 'ه').replace(/ى/g, 'ي').replace(/[ً-ٰٟـ]/g, '');
}
const CITY_PRIORITY_NORM = CITY_PRIORITY.map(names => new Set(names.map(normalizeCityName)));
function cityPriorityIndex(c) {
  const names = [c?.name, c?.name_en, c?.city_name_ar, c?.city_name, c?.name_ar].map(normalizeCityName).filter(Boolean);
  for (let i = 0; i < CITY_PRIORITY_NORM.length; i++) {
    if (names.some(n => CITY_PRIORITY_NORM[i].has(n))) return i;
  }
  return Infinity;
}
function sortCities(cities) {
  return [...(cities || [])].sort((a, b) => {
    // Compare priority ranks directly: Infinity - Infinity is NaN, so never
    // subtract when both ranks are equal — fall through to alphabetical.
    const pa = cityPriorityIndex(a), pb = cityPriorityIndex(b);
    if (pa !== pb) return pa - pb;
    return String(a?.name || '').localeCompare(String(b?.name || ''), 'ar');
  });
}
// The provider list contains duplicate rows for the same place (المستجدة
// as id 749 and 2541; مليح as 307, 3240 and 3563; عينونة 2373–2376;
// جليل 2111/2112) and only one of each duplicate's ids is recognised by
// the provider. Keep one row per normalized city name. Which row is the
// live one cannot be proven without a provider call, so the rule is the
// best-supported heuristic: the current record carries the largest
// provider id — it fits both duplicate pairs the live investigation
// could check (المستجدة: 2541 works, 749 fails; مليح: the working
// provider id 3564 belongs to the largest-id row 3563). Ties keep the
// first row. If a city still fails after deploy, the stale row must be
// removed by a server-side sweep against Torod.
function dedupeCities(cities) {
  const byName = new Map();
  for (const c of cities || []) {
    const key = normalizeCityName(c?.name || c?.city_name_ar || c?.city_name || c?.name_ar || '');
    if (!key) continue;
    const prev = byName.get(key);
    if (!prev) { byName.set(key, c); continue; }
    const prevProvider = Number(prev.cities_id ?? prev.id) || 0;
    const curProvider = Number(c.cities_id ?? c.id) || 0;
    if (curProvider > prevProvider) byName.set(key, c);
  }
  return [...byName.values()];
}
async function getCities(regionId,options={}) {
  if (regionId) {
    // Verify membership before reading even a cached regional city list.
    const regions = await getRegions(options);
    if (!regions.some(r => Number(r.id) === Number(regionId))) return [];
    return sortCities(dedupeCities(await catalog('get-all/cities', { region_id: regionId }, c => ({ ...c, id: c.id || c.cities_id, name: c.city_name_ar || c.name_ar || c.city_name || c.name, name_en: c.city_name || c.name_en }),options)));
  }
  // Cache key carries the Saudi scope: aggregates cached by older code (which
  // fetched regions with a hardcoded country id) are never reused, so a stale
  // cached list cannot reintroduce non-Saudi cities. The boot warm-up rebuilds
  // it from the Saudi regions above.
  return catalogs.read(BASE,'cities:all:sa',async()=>{
  const regions = await getRegions(options);
  const cities = [];
  for (let i = 0; i < regions.length; i += 3) {
    const batch = await Promise.all(regions.slice(i, i + 3).map(r => getCities(r.id,options)));
    cities.push(...batch.flat());
  }
  return sortCities(dedupeCities([...new Map(cities.map(c => [Number(c.id), c])).values()]));
  },options);
}
async function getDistricts(cityId,options={}) {
  if (!Number.isInteger(cityId) || cityId <= 0) throw new Error('اختر المدينة أولًا.');
  return catalog('get-all/districts', { cities_id: await providerCityId(cityId) }, d => ({ ...d, id: d.id, name: d.name_ar || d.name_en || d.name }),options);
}

// ---------- optional National Address short-code lookup ----------
// Torod `get-address-details` resolves a Saudi National Address short code
// (4 letters + 4 digits, e.g. RRRD2929) to the full registered address.
// The published collection does not document the success shape, so fields
// are read defensively: Saudi Post's own field names (BuildingNumber,
// Street, District, City, PostCode, AdditionalNumber, RegionName) in
// PascalCase or snake_case, Arabic variants, or a full-address string.
// City/district names are matched against the cached catalog with the same
// normalization as the city sort, so an English name from Torod still finds
// the Arabic catalog row (and vice versa). When a name cannot be matched,
// the raw name is still returned so the client fills the text and lets the
// customer pick the city/district from the list.
const SHORT_ADDRESS_RE = /^[A-Za-z]{4}\d{4}$/;
function normalizeShortAddress(code) {
  return String(code || '').trim().toUpperCase().replace(/[\s-]/g, '');
}
function pickField(obj, ...names) {
  if (!obj || typeof obj !== 'object') return '';
  const lower = {};
  for (const [k, v] of Object.entries(obj)) lower[String(k).toLowerCase()] = v;
  for (const n of names) {
    const v = lower[String(n).toLowerCase()];
    if (v !== undefined && v !== null && String(v).trim() !== '') return String(v).trim();
  }
  return '';
}
function nameKeys(value) {
  const n = normalizeCityName(value);
  if (!n) return [];
  const keys = [n];
  // A district may arrive as "حي الأمل" while the catalog stores "Al Amal"
  // (or vice versa); a city may arrive as "Ar Riyadh" while the catalog
  // stores "Riyadh". Try the name with the common prefix stripped too.
  const stripped = n.replace(/^(حي|حى|alhayy)/, '').replace(/^(ar|al|el|at)/, '');
  if (stripped && stripped !== n) keys.push(stripped);
  return keys;
}
function matchCatalogName(name, items) {
  const want = nameKeys(name);
  if (!want.length) return null;
  const matches=(items || []).filter(item => [item?.name, item?.name_en, item?.city_name_ar, item?.city_name, item?.name_ar, item?.title].some(v => {
    if (!v) return false;
    const have = nameKeys(v);
    return have.some(h => want.includes(h));
  }));
  return matches.length===1?matches[0]:null;
}
// Torod's real get-address-details shape, confirmed live with MKGA2655:
// the street address is a single line — "<building> <street> - <district>
// <CITY> <postal> - <additional>" — while city/district arrive as nested
// *_data objects. Returns null unless the line starts with a building no.
function parseTorodAddressLine(line, postalCode) {
  const segs = String(line || '').split(/\s+-\s+/);
  if (!segs.length) return null;
  const m = segs[0].trim().match(/^(\d+)\s+(.+)$/);
  if (!m) return null;
  let additional = '';
  const last = segs[segs.length - 1].trim();
  if (segs.length > 1 && /^\d+$/.test(last) && last !== String(postalCode || '')) additional = last;
  return { building: m[1], street: m[2].trim(), additional };
}
async function lookupShortAddress(code) {
  const short = normalizeShortAddress(code);
  if (!SHORT_ADDRESS_RE.test(short)) {
    const e = new Error('اكتب العنوان المختصر بصيغته الصحيحة: 4 أحرف ثم 4 أرقام، مثال: RRRD2929.');
    e.status = 400; throw e;
  }
  let json;
  try {
    json = await authed('POST', 'get-address-details', { address: short });
  } catch (e) {
    // Unregistered code: Torod answers 406 "The address is not valid"
    // (or a 200 with status:false and the same message).
    if (e.status === 406 || /address is not valid/i.test(e.message || '')) {
      const err = new Error('العنوان المختصر غير صحيح أو غير مسجل في العنوان الوطني. تأكد منه أو أدخل العنوان يدويًا.');
      err.status = 404; throw err;
    }
    if (e.status) {
      const err = new Error('تعذر جلب العنوان الآن. حاول لاحقًا أو أدخل العنوان يدويًا.');
      err.status = 502; throw err;
    }
    throw e;
  }
  const raw = Array.isArray(json?.data) ? json.data[0] : (json?.data && typeof json.data === 'object' ? json.data : (json || {}));
  // Real shape (live): city_data {id, cities_id, city_name, city_name_ar},
  // district_data {id, district_id, name_ar, name_en}; older/other shapes
  // keep working through the top-level field fallbacks below.
  const cityData = (raw.city_data && typeof raw.city_data === 'object') ? raw.city_data : null;
  const districtData = (raw.district_data && typeof raw.district_data === 'object') ? raw.district_data : null;
  const cityName = pickField(cityData, 'city_name_ar', 'city_name', 'cityname', 'city')
    || pickField(raw, 'city', 'city_name', 'cityname', 'city_name_ar', 'city_ar', 'city_name_en');
  const districtName = pickField(districtData, 'name_ar', 'name_en', 'district_name', 'district')
    || pickField(raw, 'district', 'district_name', 'districtname', 'district_name_ar', 'district_ar', 'district_name_en');
  let street = pickField(raw, 'street', 'street_name', 'streetname', 'street_name_ar', 'street_ar');
  let building = pickField(raw, 'building_number', 'buildingnumber', 'building_no', 'building');
  let additional = pickField(raw, 'additional_number', 'additionalnumber', 'secondary_number');
  const postalCode = pickField(raw, 'postal_code', 'postcode', 'post_code', 'zip_code', 'zipcode');
  let fullAddress = pickField(raw, 'full_address', 'address1', 'address_1', 'formatted_address');
  if (!street && !building) {
    const line = pickField(raw, 'address');
    if (line) {
      const parsed = parseTorodAddressLine(line, postalCode);
      if (parsed) {
        building = parsed.building;
        street = parsed.street;
        if (!additional) additional = parsed.additional;
      }
      if (!fullAddress) fullAddress = line;
    }
  }
  const parts = [];
  if (building && street) parts.push(building + ' ' + street);
  else if (street) parts.push(street);
  else if (building) parts.push('مبنى ' + building);
  if (additional) parts.push('رقم إضافي ' + additional);
  if (postalCode) parts.push('الرمز البريدي ' + postalCode);
  const address = parts.join('، ') || fullAddress;
  const unmatched = [];
  let city = null, district = null;
  // A lookup ID is not automatically a selectable shipping ID. Resolve it
  // against the Saudi catalog and the districts of that exact city.
  const country=raw.country_data;
  if(country&&iso2Code(country.country_code,country.country_iso_code,country.country_name)&&iso2Code(country.country_code,country.country_iso_code,country.country_name)!=='SA'){
    const error=new Error('الشحن متاح للعناوين داخل السعودية فقط.');error.status=400;throw error;
  }
  const cities=await getCities();
  const matchId=(items,ids,fields)=>{
    for(const id of ids){if(!Number.isSafeInteger(Number(id))||Number(id)<=0)continue;const matches=items.filter(item=>fields.some(field=>Number(item[field])===Number(id)));if(matches.length===1)return matches[0];}
    return null;
  };
  const foundCity=matchId(cities,[cityData?.cities_id,cityData?.id],['id','cities_id'])||matchCatalogName(cityName,cities);
  if(foundCity)city={id:Number(foundCity.id),name:foundCity.name};else unmatched.push('city');
  if(city){
    const districts=await getDistricts(city.id);
    const found=matchId(districts,[districtData?.id,districtData?.district_id],['id','district_id'])||matchCatalogName(districtName,districts);
    if(found)district={id:Number(found.id),name:found.name};else unmatched.push('district');
  }else unmatched.push('district');
  return { shortAddress: short, city, district, cityName, districtName, address, postalCode, matched: unmatched.length === 0, unmatched };
}

let catalogRefresh=null;
let catalogJob={running:false,completed:0,total:0,failed:0};
function catalogStatus(){return {catalogs:catalogs.status(BASE),job:{...catalogJob}};}
function refreshCatalogs(){
 if(catalogRefresh)return catalogStatus();
 const districtIds=catalogs.status(BASE).filter(r=>r.updated_at&&r.catalog_key.startsWith('get-all/districts?cities_id=')).map(r=>Number(new URLSearchParams(r.catalog_key.split('?')[1]).get('cities_id')));
 catalogJob={running:true,completed:0,total:1+districtIds.length,failed:0};
 catalogRefresh=(async()=>{
  try{await getCities(undefined,{refresh:true});}catch{catalogJob.failed++;}finally{catalogJob.completed++;}
  for(let i=0;i<districtIds.length;i+=3)await Promise.all(districtIds.slice(i,i+3).map(async id=>{try{await getDistricts(id,{refresh:true});}catch{catalogJob.failed++;}finally{catalogJob.completed++;}}));
 })().finally(()=>{catalogJob.running=false;catalogRefresh=null;});
 return catalogStatus();
}

async function pickupLocations() {
  const out=[]; const seen=new Set();
  for(let page=1;page<=100;page++) {
    const json=await authed('GET','address/list?page='+page);
    if(!Array.isArray(json?.data)) throw new Error('رد عناوين الاستلام غير صالح.');
    let added=0;
    for(const item of json.data) { if(!item.warehouse||seen.has(item.warehouse))continue;seen.add(item.warehouse);added++;out.push({warehouse:item.warehouse,name:item.warehouse_name,city:item.city}); }
    // Some provider pages overlap or repeat their last page. Keep unique addresses.
    if(json.data.length<10||added===0)return out;
  }
  throw new Error('قائمة عناوين الاستلام كبيرة؛ حدد العنوان من حساب المزود.');
}
async function allCouriers() {
  const json = await authed('GET', 'get-all/courier/partners');
  if (!Array.isArray(json?.data)) throw new Error('رد قائمة شركات الشحن غير صالح.');
  return json.data.map(c => ({ id: c.id, partnerId: c.id, name: c.title_arabic || c.name || c.title || String(c.id) }));
}
async function quoteWithoutOrder(input) {
  const fields={warehouse:input.warehouse,customer_city_id:await providerCityId(input.cityId),weight:input.weight,order_total:input.orderTotal,no_of_box:input.boxes,payment:'Prepaid',type:'normal',filter_by:'cheapest',is_insurance:0};
  const scope=requestScope();requests.assertReady(scope);
  const list=await requests.quoteRead(scope+':'+JSON.stringify(fields),()=>courierResponse('courier/partners/list',fields));
  return list.map(mapCourier);
}

// A public price quote needs a pickup address (warehouse) in the
// departure city, but Torod only lists the addresses this account
// already created (one per sender/order). Match an existing pickup to
// the departure city by name (Arabic or English) or by catalog id.
// Returns {warehouse, city} or null when no pickup exists for the city
// — the quote endpoint then tells the visitor to use the form, which
// creates the pickup from their own address. Never invent a warehouse:
// a wrong-city pickup would quote wrong prices.
async function warehouseForCity(cityId) {
  const n = Number(cityId);
  if (!Number.isSafeInteger(n) || n <= 0) {
    const e = new Error('اختر مدينة انطلاق من القائمة.');
    e.status = 400; throw e;
  }
  const cities = await getCities();
  const city = cities.find(c => Number(c.id) === n || Number(c.cities_id) === n);
  if (!city) {
    const e = new Error('اختر مدينة انطلاق من القائمة.');
    e.status = 400; throw e;
  }
  const pickups = await pickupLocations();
  const names = [city.name, city.name_en, city.city_name_ar, city.city_name, city.name_ar]
    .map(normalizeCityName).filter(Boolean);
  const ids = new Set([Number(city.id), Number(city.cities_id)].filter(v => Number.isSafeInteger(v) && v > 0));
  const match = pickups.find(p => {
    const pc = String(p?.city || '').trim();
    if (!pc) return false;
    if (ids.has(Number(pc))) return true;
    return names.includes(normalizeCityName(pc));
  });
  return match ? { warehouse: match.warehouse, city: { id: Number(city.id), name: city.name } } : null;
}

// Track an issued label directly. The account's list is newest-first and can
// contain more than 100 pages; list scanning cannot reliably find older labels.
// POST /order/track is read-only and its response may omit both identifiers.
async function findShipment(providerId,trackingId,{shared=false}={}){
 const tracking=String(trackingId||'').trim();
 if(!providerId||!tracking||tracking.length>100)throw Error('بيانات متابعة البوليصة غير مكتملة.');
 const scope=requestScope();requests.assertReady(scope);
 const load=async()=>{
  const json=await authed('POST','order/track',{tracking_id:tracking}),data=json?.data;
  if(!data||Array.isArray(data)||typeof data!=='object')throw Error('رد متابعة الشحنة غير صالح.');
  if(data.tracking_id!=null&&String(data.tracking_id)!==tracking)throw Error('رقم تتبع المزود لا يطابق البوليصة المحفوظة.');
  if(data.order_id!=null&&String(data.order_id)!==String(providerId))throw Error('مرجع الشحنة لا يطابق الطلب المحفوظ.');
  // Prefer Torod's current shipment state to carrier-specific descriptions or
  // unsorted historic events. Never infer delivery from an event in the past.
  const raw=[data.shipment_status,data.current_status].find(v=>typeof v==='string'&&v.trim());
  if(!raw)throw Error('لم يرجع مزود الشحن حالة متابعة حالية.');
  const states={READY_FOR_PICKUP:['Ready For Pickup','بانتظار تسليم الطرد للناقل'],CREATED:['Created','أُنشئت الشحنة'],PICKED_UP:['Picked Up','استلمه الناقل'],IN_TRANSIT:['In Transit','في الطريق'],OUT_FOR_DELIVERY:['Out For Delivery','خرج للتوصيل'],DELIVERED:['Delivered','تم التوصيل'],CANCELLED:['Cancelled','ملغاة لدى الناقل'],CANCELED:['Cancelled','ملغاة لدى الناقل'],RETURNED:['Returned','مرتجع']};
  const known=states[raw.trim().toUpperCase().replace(/[\s-]+/g,'_')];
  return {order_id:String(providerId),tracking_id:tracking,status:known?.[0]||raw.trim().slice(0,200),statusArabic:known?.[1]||''};
 };
 return shared?requests.orderPage(scope+':track:'+providerId+':'+tracking,load,120000):load();
}

// A missing record is not proof that an ambiguous write failed.
async function findOrder(providerId, reference, {shared=false,trackingId=null}={}) {
  if(trackingId)return findShipment(providerId,trackingId,{shared});
  const seen=new Set();
  for(let page=1;page<=100;page++) {
    const scope=requestScope();requests.assertReady(scope);
    const load=()=>authed('GET','order/list?page='+page);
    const json=await (shared?requests.orderPage(scope+':'+page,load):load());
    if(!Array.isArray(json?.data)) throw new Error('رد متابعة الطلب غير صالح.');
    const unique=[...new Map(json.data.filter(o=>o?.order_id!=null).map(o=>[String(o.order_id),o])).values()];
    const matches=unique.filter(o=>(providerId && String(o.order_id)===String(providerId)) || (reference && [o.order_id,o.reference_id].some(v=>String(v)===reference)));
    if(matches.length>1) throw new Error('أكثر من طلب يطابق المرجع؛ يلزم مراجعة.');
    if(matches.length)return matches[0];
    let added=0;for(const o of unique){const key=String(o.order_id);if(!seen.has(key)){seen.add(key);added++;}}
    if(json.data.length<10)return null;
    if(!added)throw new Error('تعذر إكمال صفحات متابعة الطلب؛ أعاد المزود الصفحة نفسها.');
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

async function verifyCredentials(clientId,clientSecret){const json=await torodRaw('POST','token',{fields:{client_id:clientId,client_secret:clientSecret}});if(!(json?.data?.bearer_token||json?.data?.access_token||json?.data?.token||json?.bearer_token))throw new Error('لم يؤكد مزود الشحن بيانات الربط.');}
module.exports = {
  verifyCredentials,
  BASE,
  getConfig,
  mask,
  getToken,
  numericReference,
  createPickupAddress,
  createOrder,
  updateOrder,
  findOrder,
  courierPartners,
  shipOrder,
  catalogStatus, refreshCatalogs,
  getCities,
  sortCities,
  dedupeCities,
  providerCityId,
  getSaudiCountryId,
  getDistricts,
  lookupShortAddress,
  normalizeShortAddress,
  pickupLocations,
  allCouriers,
  quoteWithoutOrder,
  warehouseForCity,
  getWalletBalance,
  getOverview,
};
