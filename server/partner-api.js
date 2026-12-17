'use strict';
/**
 * Partner API (/api/partner/v1) — server-to-server integration for
 * third-party apps whose users order ShipChat waybills.
 *
 * A partner is a pre-verified broker-like creator: it authenticates
 * with a per-partner API key (no cookies, no per-order OTP) and every
 * order it creates is owned by a deterministic owner hash derived
 * from the partner id, so a partner only ever sees its own orders.
 *
 * This module is additive: it reuses the existing checkout/lifecycle
 * services (createOrderFor, startPayment, sync) and the same Torod /
 * pricing / carrier-policy primitives the website and Telegram bot
 * use. Prices are never computed here — they come from the stored
 * Admin pricing rules through pricing.applyPricing, exactly like the
 * internal /api/couriers route. The waybill is issued only after the
 * gateway confirms payment, through lifecycle.sync({fulfill:true}).
 *
 * Keys: generated here, stored ONLY as a SHA-256 hash in the
 * `partners` table, shown exactly once at creation/rotation. Manage
 * partners through the admin routes below (existing admin session) or
 * the server CLI: `node server/partner-admin.js`.
 */
const crypto = require('crypto');
const { db } = require('./db');
const torod = require('./torod');
const pricing = require('./pricing');
const carrierPolicy = require('./carrier-policy');
const carrierService = require('./carrier-service');
const wallet = require('./wallet');
const life = require('./lifecycle');
const checkout = require('./checkout');
const admin = require('./admin');

db.exec(`
CREATE TABLE IF NOT EXISTS partners (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  key_hash TEXT NOT NULL UNIQUE,
  key_prefix TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at TEXT DEFAULT (datetime('now')),
  last_used_at TEXT
);
CREATE INDEX IF NOT EXISTS partners_key_hash ON partners(key_hash);
`);

// ---------- errors ----------
class PartnerError extends Error {
  constructor(status, code, message, field) {
    super(message);
    this.status = status; this.code = code; this.field = field;
  }
}
const vfail = (field, message) => { throw new PartnerError(400, 'VALIDATION_ERROR', message, field); };
function sendError(res, e) {
  if (res.headersSent) return;
  if (e instanceof PartnerError) {
    return res.status(e.status).json({ ok: false, error: { code: e.code, message: e.message, ...(e.field ? { field: e.field } : {}) } });
  }
  const status = e && Number.isInteger(e.status) && e.status >= 400 && e.status < 600 ? e.status : 400;
  let message = (e && e.message) || 'Unexpected error.';
  // Same redaction rule as the platform error handler: provider names
  // and URLs never leak to outside callers.
  if (/torod|طرود|https?:\/\//i.test(message)) message = 'The shipping provider could not complete the request. Please retry later or contact ShipChat support.';
  const code = ({ 400: 'VALIDATION_ERROR', 401: 'UNAUTHORIZED', 403: 'FORBIDDEN', 404: 'NOT_FOUND', 409: 'CONFLICT', 429: 'RATE_LIMITED', 502: 'PROVIDER_ERROR', 503: 'SERVICE_UNAVAILABLE' })[status] || 'REQUEST_FAILED';
  res.status(status).json({ ok: false, error: { code, message } });
}
const wrap = (fn) => (req, res) => Promise.resolve(fn(req, res)).catch((e) => sendError(res, e));

// ---------- keys & partners ----------
const hashKey = (key) => crypto.createHash('sha256').update(String(key)).digest('hex');
function generateKey() { return 'scp_' + crypto.randomBytes(32).toString('base64url'); }
function ownerHashFor(partner) { return crypto.createHash('sha256').update('shipchat-partner-v1:' + partner.id).digest('hex'); }
function createPartner(name) {
  const apiKey = generateKey();
  const info = db.prepare('INSERT INTO partners(name,key_hash,key_prefix) VALUES(?,?,?)').run(name, hashKey(apiKey), apiKey.slice(0, 12));
  return { partner: db.prepare('SELECT * FROM partners WHERE id=?').get(info.lastInsertRowid), apiKey };
}
function rotatePartnerKey(id) {
  const apiKey = generateKey();
  const r = db.prepare('UPDATE partners SET key_hash=?,key_prefix=? WHERE id=?').run(hashKey(apiKey), apiKey.slice(0, 12), id);
  return r.changes ? apiKey : null;
}
function partnerView(p) {
  return { id: p.id, name: p.name, enabled: !!p.enabled, keyPrefix: p.key_prefix, createdAt: p.created_at, lastUsedAt: p.last_used_at };
}
function authenticate(req, res, next) {
  const bearer = String(req.get('Authorization') || '').replace(/^Bearer\s+/i, '');
  const key = req.get('X-API-Key') || bearer;
  if (!key) return sendError(res, new PartnerError(401, 'UNAUTHORIZED', 'Missing API key. Send it in the X-API-Key header.'));
  const partner = db.prepare('SELECT * FROM partners WHERE key_hash=?').get(hashKey(key));
  if (!partner) return sendError(res, new PartnerError(401, 'INVALID_API_KEY', 'The API key is not recognized.'));
  if (!partner.enabled) return sendError(res, new PartnerError(401, 'PARTNER_DISABLED', 'This partner account is disabled. Contact ShipChat.'));
  req.partner = partner;
  if (!partner.last_used_at || Date.now() - Date.parse(partner.last_used_at) > 60_000) {
    try { db.prepare("UPDATE partners SET last_used_at=datetime('now') WHERE id=?").run(partner.id); } catch { /* best effort */ }
  }
  next();
}

// ---------- validation & geography ----------
function reqStr(v, field, min, max) {
  if (typeof v !== 'string' || v.trim().length < min || v.trim().length > max) vfail(field, `${field} is required and must be ${min}-${max} characters.`);
  return v.trim();
}
function reqNum(v, field, max) {
  const n = Number(v);
  if (v === undefined || v === null || v === '' || !Number.isFinite(n) || n <= 0 || n > max) vfail(field, `${field} must be a number greater than 0 and at most ${max}.`);
  return n;
}
function phone(v, field) {
  const value = typeof v === 'string' ? v.replace(/[\s-]/g, '') : '';
  if (!/^(?:0|\+?966)?5\d{8}$/.test(value)) vfail(field, `${field} must be a Saudi mobile: 05xxxxxxxx, 9665xxxxxxxx, +9665xxxxxxxx or 5xxxxxxxx.`);
  return value;
}
function mapLookupError(e, field) {
  if (e && e.status === 400) vfail(field, 'The short address code must be 4 letters followed by 4 digits, e.g. RRRD2929.');
  if (e && e.status === 404) throw new PartnerError(404, 'SHORT_CODE_NOT_FOUND', 'The short address code is not registered in the National Address.', field);
  throw new PartnerError(502, 'PROVIDER_ERROR', 'The address lookup is unavailable right now. Retry later or send the full address.', field);
}
async function resolveParty(input, label, { addressRequired }) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) vfail(label, `${label} must be an object.`);
  const name = reqStr(input.name, label + '.name', 2, 200);
  const phoneNumber = phone(input.phone, label + '.phone');
  let cityId = input.cityId, districtId = input.districtId, address = input.address;
  if (input.shortCode !== undefined && input.shortCode !== null && input.shortCode !== '') {
    if (typeof input.shortCode !== 'string') vfail(label + '.shortCode', `${label}.shortCode must be a string.`);
    let look;
    try { look = await torod.lookupShortAddress(input.shortCode.trim()); } catch (e) { mapLookupError(e, label + '.shortCode'); }
    if (look.city && look.city.id) cityId = Number(look.city.id);
    if (look.district && look.district.id) districtId = Number(look.district.id);
    if (look.address) address = look.address;
  }
  if (!Number.isInteger(Number(cityId)) || Number(cityId) <= 0) vfail(label + '.cityId', `${label}.cityId is required: a city id from GET /api/partner/v1/cities.`);
  if (!Number.isInteger(Number(districtId)) || Number(districtId) <= 0) vfail(label + '.districtId', `${label}.districtId is required: a district id from GET /api/partner/v1/districts.`);
  cityId = Number(cityId); districtId = Number(districtId);
  const cities = await torod.getCities();
  const city = cities.find((c) => Number(c.id) === cityId || Number(c.cities_id) === cityId);
  if (!city) vfail(label + '.cityId', `${label}.cityId does not match any Saudi city in the catalog.`);
  cityId = Number(city.id);
  const districts = await torod.getDistricts(cityId);
  const district = districts.find((d) => Number(d.id) === districtId);
  if (!district) vfail(label + '.districtId', `${label}.districtId does not belong to the selected city.`);
  if (typeof address === 'string') address = address.trim();
  if (addressRequired) {
    if (typeof address !== 'string' || address.length < 5 || address.length > 500) vfail(label + '.address', `${label}.address is required (5-500 characters) unless a resolvable shortCode is given.`);
  } else if (typeof address !== 'string' || address.length < 5 || address.length > 500) {
    // Established ShipChat rule: the sender drops the parcel at the
    // carrier branch, so the sender district itself acts as the
    // sender address when no detailed address is given.
    address = district.name;
  }
  return { name, phone: phoneNumber, cityId, districtId, city: city.name, district: district.name, address };
}
async function buildOrderInput(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) vfail('body', 'Request body must be a JSON object.');
  const itemDescription = reqStr(body.itemDescription, 'itemDescription', 3, 200);
  const orderTotal = reqNum(body.orderTotal, 'orderTotal', 1e6);
  const weightKg = reqNum(body.weightKg, 'weightKg', 30);
  let noOfBox = body.noOfBox === undefined ? 1 : body.noOfBox;
  if (!/^\d+$/.test(String(noOfBox)) || Number(noOfBox) < 1 || Number(noOfBox) > 100) vfail('noOfBox', 'noOfBox must be an integer between 1 and 100.');
  noOfBox = Number(noOfBox);
  const shipmentType = body.shipmentType === undefined ? 'normal' : body.shipmentType;
  if (!['normal', 'cold', 'quick'].includes(shipmentType)) vfail('shipmentType', "shipmentType must be 'normal', 'cold' or 'quick'.");
  const sender = await resolveParty(body.sender, 'sender', { addressRequired: false });
  const recipient = await resolveParty(body.recipient, 'recipient', { addressRequired: true });
  return {
    senderName: sender.name, senderPhone: sender.phone, senderCityId: sender.cityId, senderDistrictId: sender.districtId,
    senderCity: sender.city, senderDistrict: sender.district, senderAddress: sender.address,
    recipientName: recipient.name, recipientPhone: recipient.phone,
    cityId: recipient.cityId, districtId: recipient.districtId, city: recipient.city, district: recipient.district, address: recipient.address,
    itemDescription, orderTotal, weightKg, noOfBox, shipmentType, payment: 'Prepaid',
  };
}

// ---------- views ----------
function partnerQuote(q) {
  return q ? {
    partnerId: q.partnerId, id: q.id,
    name: String(q.name || 'شركة الشحن').replace(/torod|طرود/ig, 'شركة الشحن'),
    priceSar: q.priceSar, regularPriceSar: q.regularPriceSar ?? null,
    weightPricing: q.weightPricing ?? null, days: q.days ?? null,
    deliveryTime: q.deliveryTime ?? '', available: q.available !== false,
    service: carrierService.serviceDetails(q),
  } : null;
}
const STAGES = {
  order_creating: 'creating', order_creation_unknown: 'creating', order_creation_failed: 'creation_failed',
  created: 'awaiting_carrier_selection', payment_creating: 'awaiting_payment', awaiting_payment: 'awaiting_payment',
  payment_failed: 'payment_failed', payment_expired: 'payment_expired', paid: 'processing', shipping: 'processing',
  shipped: 'shipped',
};
function partnerOrderView(row) {
  const details = JSON.parse(row.details);
  const info = life.details(row);
  const result = row.result ? JSON.parse(row.result) : null;
  const selected = row.selected_quote ? partnerQuote(JSON.parse(row.selected_quote)) : null;
  return {
    id: row.id, orderNumber: details.orderNumber || row.id,
    state: row.state, stage: STAGES[row.state] || 'review',
    payment: { state: info.paymentState, invoiceId: row.payment_id || null },
    shipping: { state: info.shippingState, trackingId: result?.trackingId || info.trackingId || null, status: result?.status || null },
    sender: details.sender,
    recipient: { name: details.recipientName, phone: details.recipientPhone, city: details.city, district: details.district, address: details.address },
    itemDescription: details.itemDescription, orderTotal: details.orderTotal,
    weightKg: details.weightKg, noOfBox: details.noOfBox, shipmentType: details.shipmentType || 'normal',
    selectedCarrier: selected,
    priceSar: result?.priceSar ?? selected?.priceSar ?? null,
    labelUrl: result ? `/api/partner/v1/orders/${encodeURIComponent(row.id)}/label` : null,
    createdAt: row.created_at,
  };
}
function ownedRow(req) {
  const row = db.prepare('SELECT * FROM customer_orders WHERE id=?').get(String(req.params.id || ''));
  if (!row || row.owner_hash !== ownerHashFor(req.partner)) throw new PartnerError(404, 'NOT_FOUND', 'Order not found.');
  return row;
}

// ---------- routes ----------
function mount(app) {
  const limit = require('./limits');
  app.use('/api/partner/v1', authenticate, limit(300, 60_000, 6000, (req) => 'partner-' + (req.partner?.id || 'anon')));

  app.get('/api/partner/v1/cities', wrap(async (req, res) => {
    const cities = await torod.getCities();
    res.json({ ok: true, data: cities.map((c) => ({ id: Number(c.id), name: c.name, nameEn: c.name_en || null })) });
  }));

  app.get('/api/partner/v1/districts', wrap(async (req, res) => {
    const cityId = Number(req.query.cityId);
    if (!Number.isInteger(cityId) || cityId <= 0) vfail('cityId', 'Query parameter cityId (from GET /api/partner/v1/cities) is required.');
    const districts = await torod.getDistricts(cityId);
    res.json({ ok: true, data: districts.map((d) => ({ id: Number(d.id), name: d.name, nameEn: d.name_en || null })) });
  }));

  app.get('/api/partner/v1/address/lookup', wrap(async (req, res) => {
    const code = String(req.query.code || '');
    if (!code) vfail('code', 'Query parameter code is required, e.g. ?code=RRRD2929.');
    try {
      res.json({ ok: true, ...(await torod.lookupShortAddress(code)) });
    } catch (e) { mapLookupError(e, 'code'); }
  }));

  app.post('/api/partner/v1/orders', wrap(async (req, res) => {
    const input = await buildOrderInput(req.body || {});
    let key = req.get('Idempotency-Key') || '';
    if (key && !/^[a-zA-Z0-9_-]{16,80}$/.test(key)) vfail('Idempotency-Key', 'Idempotency-Key header must be 16-80 characters: letters, digits, dash or underscore.');
    if (!key) key = crypto.randomBytes(24).toString('hex');
    const result = await checkout.createOrderFor(input, ownerHashFor(req.partner), key, {
      creator: { role: 'broker', accountId: 'partner:' + req.partner.id, phone: null },
    });
    const row = life.rowFor(result.orderId);
    res.status(result.reused ? 200 : 201).json({ ok: true, reused: !!result.reused, order: partnerOrderView(row) });
  }));

  app.get('/api/partner/v1/orders', wrap(async (req, res) => {
    const page = Math.max(1, Math.min(100000, Math.floor(Number(req.query.page) || 1)));
    const ownerHash = ownerHashFor(req.partner);
    const rows = db.prepare('SELECT * FROM customer_orders WHERE owner_hash=? ORDER BY created_at DESC, rowid DESC LIMIT 50 OFFSET ?').all(ownerHash, (page - 1) * 50);
    const total = db.prepare('SELECT count(*) n FROM customer_orders WHERE owner_hash=?').get(ownerHash).n;
    res.json({ ok: true, page, total, orders: rows.map(partnerOrderView) });
  }));

  app.get('/api/partner/v1/orders/:id', wrap(async (req, res) => {
    res.json({ ok: true, order: partnerOrderView(ownedRow(req)) });
  }));

  // Mirrors the internal POST /api/couriers route step for step, using
  // the same primitives: Admin-enabled carriers only, Admin sale
  // prices via applyPricing, cheapest first, quotes stored on the
  // order for 15 minutes so payment can bind to the chosen quote.
  app.post('/api/partner/v1/orders/:id/carriers', wrap(async (req, res) => {
    const row = ownedRow(req);
    if (row.state !== 'created' && !row.selected_quote) throw new PartnerError(409, 'ORDER_NOT_READY', 'The order is not ready for carrier selection. Check its status first.');
    if (row.state !== 'created') {
      const stored = row.selected_quote ? [JSON.parse(row.selected_quote)] : JSON.parse(row.quotes || '[]');
      const approved = carrierPolicy.onlyAllowedCouriers(stored);
      if (!approved.length) throw new PartnerError(409, 'CARRIER_UNAVAILABLE', 'The carrier of this order is no longer available for new orders.');
      return res.json({ ok: true, couriers: approved.map(partnerQuote) });
    }
    const restriction = db.prepare('SELECT allowed FROM order_courier_rules WHERE order_id=?').get(row.id);
    const allowed = restriction ? JSON.parse(restriction.allowed) : [];
    const type = life.shipmentType(row);
    const list = carrierPolicy.onlyAllowedCouriers(
      pricing.applyPricing(await torod.courierPartners(life.meta(row).provider_order_id, row.warehouse, type), { weightKg: Number(JSON.parse(row.details).weightKg) })
    ).filter((q) => !allowed.length || allowed.includes(String(q.partnerId)));
    if (!list.length) throw new PartnerError(422, 'NO_CARRIERS', carrierPolicy.NO_ALLOWED_COURIERS_ERROR);
    const result = db.prepare("UPDATE customer_orders SET quotes=?,quote_expires=? WHERE id=? AND state='created'").run(JSON.stringify(list), Date.now() + 15 * 60_000, row.id);
    if (!result.changes) throw new PartnerError(409, 'CONFLICT', 'The order state changed. Fetch the order status and retry.');
    const capacity = await wallet.available(row.id);
    res.json({ ok: true, couriers: list.map((q) => partnerQuote({ ...q, available: wallet.cents(q.basePriceSar) <= capacity })) });
  }));

  app.post('/api/partner/v1/orders/:id/payment', wrap(async (req, res) => {
    const row = ownedRow(req);
    const courierPartnerId = req.body?.courierPartnerId;
    if (courierPartnerId === undefined || courierPartnerId === null || courierPartnerId === '') vfail('courierPartnerId', 'courierPartnerId is required: the partnerId of a carrier returned by the carriers endpoint.');
    const result = await life.startPayment(row.id, courierPartnerId, {}, 'partner');
    if (result.alreadyShipped) return res.json({ ok: true, alreadyShipped: true, order: partnerOrderView(life.rowFor(row.id)) });
    if (result.alreadyPaid) return res.json({ ok: true, alreadyPaid: true, order: partnerOrderView(life.rowFor(row.id)) });
    res.json({
      ok: true,
      payment: { invoiceId: result.invoiceId || result.id, url: result.url, status: result.status, amountFormat: result.amountFormat, canRetry: !!result.canRetry },
      order: partnerOrderView(life.rowFor(row.id)),
    });
  }));

  app.post('/api/partner/v1/orders/:id/sync', wrap(async (req, res) => {
    const row = ownedRow(req);
    await life.sync(row.id, 'partner', { fulfill: true });
    res.json({ ok: true, order: partnerOrderView(life.rowFor(row.id)) });
  }));

  app.get('/api/partner/v1/orders/:id/label', wrap(async (req, res) => {
    const row = ownedRow(req);
    const result = row.result ? JSON.parse(row.result) : null;
    if (!result?.awsLabel) throw new PartnerError(404, 'LABEL_NOT_READY', 'The waybill has not been issued yet. It is issued automatically once payment is confirmed.');
    let pdf;
    try { pdf = await require('./label').download(result.awsLabel); }
    catch { throw new PartnerError(502, 'PROVIDER_ERROR', 'The waybill file could not be downloaded right now. Retry later.'); }
    res.set({ 'Content-Type': 'application/pdf', 'Content-Disposition': 'inline; filename=waybill.pdf', 'Cache-Control': 'private, no-store', 'Content-Security-Policy': "sandbox; default-src 'none'" });
    res.send(pdf);
  }));

  // ----- partner management (existing admin session required) -----
  app.get('/api/admin/partners', admin.requireSession, wrap(async (req, res) => {
    res.json({ ok: true, partners: db.prepare('SELECT * FROM partners ORDER BY id').all().map(partnerView) });
  }));
  app.post('/api/admin/partners', admin.requireSession, wrap(async (req, res) => {
    const name = req.body?.name;
    if (typeof name !== 'string' || name.trim().length < 2 || name.trim().length > 120) vfail('name', 'name is required (2-120 characters).');
    const { partner, apiKey } = createPartner(name.trim());
    res.status(201).json({ ok: true, partner: partnerView(partner), apiKey, note: 'The API key is shown once. Store it in the partner secret store.' });
  }));
  app.post('/api/admin/partners/:id/enable', admin.requireSession, wrap(async (req, res) => {
    const r = db.prepare('UPDATE partners SET enabled=1 WHERE id=?').run(Number(req.params.id));
    if (!r.changes) throw new PartnerError(404, 'NOT_FOUND', 'Partner not found.');
    res.json({ ok: true, partner: partnerView(db.prepare('SELECT * FROM partners WHERE id=?').get(Number(req.params.id))) });
  }));
  app.post('/api/admin/partners/:id/disable', admin.requireSession, wrap(async (req, res) => {
    const r = db.prepare('UPDATE partners SET enabled=0 WHERE id=?').run(Number(req.params.id));
    if (!r.changes) throw new PartnerError(404, 'NOT_FOUND', 'Partner not found.');
    res.json({ ok: true, partner: partnerView(db.prepare('SELECT * FROM partners WHERE id=?').get(Number(req.params.id))) });
  }));
  app.post('/api/admin/partners/:id/rotate', admin.requireSession, wrap(async (req, res) => {
    const apiKey = rotatePartnerKey(Number(req.params.id));
    if (!apiKey) throw new PartnerError(404, 'NOT_FOUND', 'Partner not found.');
    res.json({ ok: true, apiKey, note: 'The previous key stops working immediately. The new key is shown once.' });
  }));
}

module.exports = { mount, createPartner, rotatePartnerKey, ownerHashFor, partnerView, PartnerError };
