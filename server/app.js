'use strict';
/**
 * Express app: public API + Admin API + static frontend.
 * Flow: create order (Torod) -> courier list (sorted cheapest first,
 * margin applied) -> pay (Moyasar invoice / Tap charge, Prepaid only)
 * -> ship (Torod, ONLY after the gateway confirms payment) -> waybill
 * with tracking_id + aws_label + tracking_url.
 * Prepaid only — there is no Cash on Delivery (COD) in this platform.
 * Target audience: individuals (أفراد).
 */
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const { db, getAllSettings } = require('./db');
const torod = require('./torod');
const gw = require('./gateways');
const admin = require('./admin');

const app = express();
app.use(express.json({ limit: '1mb' }));
app.use(express.urlencoded({ extended: true }));

// ---------- helpers ----------
const asyncH = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
function errMsg(e) { return (e && e.message) || 'حدث خطأ غير متوقع.'; }
function to966(phone) {
  const p = String(phone || '').replace(/[\s-]/g, '');
  if (p.startsWith('966')) return p;
  if (p.startsWith('0')) return '966' + p.slice(1);
  return p;
}
function isValidSaudiMobile(phone) {
  return /^05\d{8}$/.test(String(phone || '').replace(/[\s-]/g, ''));
}
function isValidShortAddress(s) {
  return !s || /^[A-Za-z]{4}\d{4}$/.test(String(s));
}

// Price math: courier base rate + platform margin only.
// Prepaid only — no COD fee is ever added (neither Torod's cod_fee
// nor the legacy admin cod_fee_sar setting, which is kept in the DB
// harmlessly but never read here).
function applyPricing(couriers) {
  const s = getAllSettings();
  const marginType = s.margin_type || 'percent';
  const marginValue = Number(s.margin_value || 0);
  const disabled = new Set(JSON.parse(s.disabled_couriers || '[]'));
  const out = couriers
    .filter((c) => !disabled.has(c.name))
    .map((c) => {
      const base = c.rate;
      const margin = marginType === 'percent' ? (base * marginValue) / 100 : marginValue;
      const final = Math.round((base + margin) * 100) / 100;
      const { codFee, ...rest } = c;
      return { ...rest, basePriceSar: base, priceSar: final };
    });
  const sort = s.default_sort || 'cheapest';
  if (sort === 'fastest') out.sort((a, b) => (a.days ?? 99) - (b.days ?? 99) || a.priceSar - b.priceSar);
  else out.sort((a, b) => a.priceSar - b.priceSar);
  return out;
}

// ---------- public API ----------
app.get('/api/health', (req, res) => res.json({ ok: true, mode: gw.APP_MODE, torodBase: torod.BASE, revision: process.env.APP_REVISION || 'development' }));

app.get('/api/cities', asyncH(async (req, res) => {
  const cities = await torod.getCities(Number(req.query.region_id || 1));
  res.json({ ok: true, data: cities });
}));

app.get('/api/districts', asyncH(async (req, res) => {
  const districts = await torod.getDistricts(Number(req.query.city_id || 3));
  res.json({ ok: true, data: districts });
}));

// National Address short-code lookup (Option A — auto-fill).
// Returns { cityId, cityName, districtId, districtName, address, zipCode }
// or 404 with "العنوان الوطني غلط، تأكد من الرمز" when the code is wrong
// or Torod returns no address data. Torod keys must be configured first.
app.get('/api/address/lookup', asyncH(async (req, res) => {
  const code = String(req.query.shortAddress || '').trim().toUpperCase();
  if (!/^[A-Z]{4}\d{4}$/.test(code)) {
    return res.status(400).json({ ok: false, error: 'العنوان الوطني غلط، تأكد من الرمز' });
  }
  const found = await torod.lookupAddressByShortCode(code);
  if (!found) {
    return res.status(404).json({ ok: false, error: 'العنوان الوطني غلط، تأكد من الرمز' });
  }
  res.json({ ok: true, ...found });
}));

// Create a Torod order (no payment / shipping yet).
app.post('/api/orders', asyncH(async (req, res) => {
  const b = req.body || {};
  if (!b.recipientName || b.recipientName.length < 2) throw new Error('اسم المستلم مطلوب.');
  if (!isValidSaudiMobile(b.recipientPhone)) throw new Error('رقم الجوال غير صحيح — يجب أن يبدأ بـ 05 ويكون 10 أرقام.');
  if (!isValidShortAddress(b.shortAddress)) throw new Error('العنوان الوطني المختصر غير صحيح — يجب أن يكون 4 أحرف و 4 أرقام (مثال: RBJA4250).');
  if (!b.cityId || !b.districtId) throw new Error('اختر المدينة والحي.');
  if (!b.address || b.address.length < 5) throw new Error('العنوان غير كامل.');
  if (!b.itemDescription || b.itemDescription.length < 3) throw new Error('وصف الشحنة مطلوب.');
  if (!(Number(b.orderTotal) > 0)) throw new Error('قيمة الطلب يجب أن تكون أكبر من صفر.');
  if (!(Number(b.weightKg) > 0 && Number(b.weightKg) <= 30)) throw new Error('الوزن يجب أن يكون بين 0 و 30 كغ.');
  if (b.payment !== 'Prepaid') throw new Error('الدفع مسبق فقط — لا يوجد دفع عند الاستلام (COD) ولا دفع بنكي.');
  const result = await torod.createOrder({
    recipientName: b.recipientName,
    recipientPhone: to966(b.recipientPhone),
    email: b.email || 'customer@example.com',
    itemDescription: b.itemDescription,
    orderTotal: Number(b.orderTotal),
    payment: b.payment,
    weightKg: Number(b.weightKg),
    noOfBox: Number(b.noOfBox || 1),
    address: b.address,
    cityId: Number(b.cityId),
    districtId: Number(b.districtId),
  });
  res.json({ ok: true, orderId: result.orderId, status: result.status });
}));

// Courier list for an order, sorted cheapest first (final price).
app.post('/api/couriers', asyncH(async (req, res) => {
  const b = req.body || {};
  if (!b.orderId) throw new Error('رقم الطلب مطلوب.');
  const list = await torod.courierPartners(b.orderId, b.warehouse || torod.WAREHOUSE_DEFAULT, b.type || 'normal');
  if (!list.length) throw new Error('ردّ طرود على قائمة شركات الشحن ما فيه شركات متاحة للعرض لهذا الطلب.');
  res.json({ ok: true, couriers: applyPricing(list) });
}));

// Moyasar: create a test invoice, returns hosted payment URL.
app.post('/api/invoices/moyasar', asyncH(async (req, res) => {
  const b = req.body || {};
  if (!(Number(b.amountSar) > 0)) throw new Error('المبلغ غير صحيح.');
  const inv = await gw.createMoyasarInvoice({ orderId: b.orderId, amountSar: Number(b.amountSar), description: b.description });
  res.json({ ok: true, ...inv });
}));

app.get('/api/invoices/moyasar/:id', asyncH(async (req, res) => {
  const inv = await gw.getMoyasarInvoice(req.params.id);
  res.json({ ok: true, ...inv, paid: inv.status === 'paid' });
}));

// Tap: create a charge, returns hosted payment URL.
app.post('/api/charges/tap', asyncH(async (req, res) => {
  const b = req.body || {};
  if (!(Number(b.amountSar) > 0)) throw new Error('المبلغ غير صحيح.');
  const charge = await gw.createTapCharge({
    orderId: b.orderId,
    amountSar: Number(b.amountSar),
    customer: { firstName: b.recipientName, email: b.email, phone: b.recipientPhone },
    returnUrl: b.returnUrl,
  });
  res.json({ ok: true, ...charge });
}));

app.get('/api/charges/tap/:id', asyncH(async (req, res) => {
  const charge = await gw.getTapCharge(req.params.id);
  res.json({ ok: true, ...charge, paid: charge.status === 'CAPTURED' });
}));

// Ship: a confirmed payment is ALWAYS required before shipping
// (Moyasar invoice status 'paid', or Tap charge status 'CAPTURED').
// Prepaid only — there is no COD / immediate shipping path.
app.post('/api/ship', asyncH(async (req, res) => {
  const b = req.body || {};
  if (!b.orderId || !b.courierPartnerId) throw new Error('رقم الطلب وشركة الشحن مطلوبان.');
  if (b.gateway === 'tap') {
    if (!b.paymentId) throw new Error('رقم دفعة Tap مطلوب قبل الشحن.');
    const c = await gw.getTapCharge(b.paymentId);
    if (c.status !== 'CAPTURED') throw new Error('الدفع عبر Tap لم يتم تأكيده بعد — لا يمكن الشحن قبل تأكيد الدفع.');
  } else {
    if (!b.paymentId) throw new Error('رقم فاتورة ميسر مطلوب قبل الشحن.');
    const inv = await gw.getMoyasarInvoice(b.paymentId);
    if (inv.status !== 'paid') throw new Error('الدفع عبر ميسر لم يتم تأكيده بعد — لا يمكن الشحن قبل تأكيد الدفع.');
  }
  const shipped = await torod.shipOrder(b.orderId, b.warehouse || torod.WAREHOUSE_DEFAULT, Number(b.courierPartnerId), b.type || 'normal');
  if (!shipped.trackingId) throw new Error('طرود لم يرجع رقم تتبع للشحنة.');
  const info = db.prepare(
    `INSERT INTO shipments (order_id, tracking_id, courier_name, courier_partner_id, recipient_name, recipient_phone, email, city, district, address, item_description, order_total, payment, weight_kg, price_sar, status, aws_label, tracking_url)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    String(b.orderId), shipped.trackingId, b.courierName || '', Number(b.courierPartnerId),
    b.recipientName || '', b.recipientPhone || '', b.email || '', b.city || '', b.district || '',
    b.address || '', b.itemDescription || '', Number(b.orderTotal || 0), 'Prepaid',
    Number(b.weightKg || 0), Number(b.quotedPriceSar || 0), shipped.status,
    shipped.awsLabel, shipped.trackingUrl
  );
  res.json({ ok: true, id: info.lastInsertRowid, trackingId: shipped.trackingId, awsLabel: shipped.awsLabel, trackingUrl: shipped.trackingUrl, status: shipped.status, priceSar: Number(b.quotedPriceSar || 0) });
}));

// Issued waybills (public list — test shipments only; no keys here).
app.get('/api/shipments', (req, res) => {
  const rows = db.prepare('SELECT * FROM shipments ORDER BY id DESC LIMIT 100').all();
  res.json({ ok: true, shipments: rows });
});

// ---------- Admin API ----------
app.get('/api/admin/status', (req, res) => res.json({ ok: true, hasPassword: admin.hasPassword(), mode: gw.APP_MODE }));

app.post('/api/admin/setup', asyncH(async (req, res) => {
  const expected = process.env.ADMIN_SETUP_TOKEN || '';
  const supplied = req.get('x-setup-token') || '';
  if (!expected || Buffer.byteLength(supplied) !== Buffer.byteLength(expected) ||
      !crypto.timingSafeEqual(Buffer.from(supplied), Buffer.from(expected))) {
    return res.status(403).json({ ok: false, error: 'إنشاء حساب الأدمن يتطلب رابط الإعداد الخاص بالمالك.' });
  }
  if (admin.hasPassword()) {
    return res.status(409).json({ ok: false, error: 'تم إعداد حساب الأدمن مسبقاً — سجل دخولك.' });
  }
  const token = admin.setupPassword(req.body?.password);
  res.json({ ok: true, token });
}));

app.post('/api/admin/login', asyncH(async (req, res) => {
  const token = admin.login(req.body?.password);
  res.json({ ok: true, token });
}));

app.post('/api/admin/logout', (req, res) => {
  admin.logout(req.headers['x-admin-token']);
  res.json({ ok: true });
});

app.use('/api/admin', admin.requireSession);

app.post('/api/admin/change-password', asyncH(async (req, res) => {
  admin.changePassword(req.body?.currentPassword, req.body?.newPassword);
  res.json({ ok: true });
}));

app.get('/api/admin/torod', (req, res) => res.json({ ok: true, ...admin.torodView() }));
app.post('/api/admin/torod', asyncH(async (req, res) => {
  const r = await admin.saveTorodKeys(req.body?.clientId, req.body?.clientSecret, { verify: req.body?.verify !== false });
  res.json({ ok: true, ...r, ...admin.torodView() });
}));
app.post('/api/admin/torod/unverified', asyncH(async (req, res) => {
  const r = await admin.saveTorodKeys(req.body?.clientId, req.body?.clientSecret, { verify: false });
  res.json({ ok: true, ...r, ...admin.torodView() });
}));
app.delete('/api/admin/torod', (req, res) => { admin.clearTorodKeys(); res.json({ ok: true }); });

app.get('/api/admin/moyasar', (req, res) => res.json({ ok: true, ...admin.moyasarView() }));
app.post('/api/admin/moyasar', asyncH(async (req, res) => {
  const r = await admin.saveMoyasarKeys(req.body?.publishableKey, req.body?.secretKey, { verify: req.body?.verify !== false });
  res.json({ ok: true, ...r, ...admin.moyasarView() });
}));
app.post('/api/admin/moyasar/unverified', asyncH(async (req, res) => {
  const r = await admin.saveMoyasarKeys(req.body?.publishableKey, req.body?.secretKey, { verify: false });
  res.json({ ok: true, ...r, ...admin.moyasarView() });
}));
app.delete('/api/admin/moyasar', (req, res) => { admin.clearMoyasarKeys(); res.json({ ok: true }); });

app.get('/api/admin/tap', (req, res) => res.json({ ok: true, ...admin.tapView() }));
app.post('/api/admin/tap', asyncH(async (req, res) => {
  const r = await admin.saveTapKeys(req.body?.secretKey, { verify: req.body?.verify !== false });
  res.json({ ok: true, ...r, ...admin.tapView() });
}));
app.post('/api/admin/tap/unverified', asyncH(async (req, res) => {
  const r = await admin.saveTapKeys(req.body?.secretKey, { verify: false });
  res.json({ ok: true, ...r, ...admin.tapView() });
}));
app.delete('/api/admin/tap', (req, res) => { admin.clearTapKeys(); res.json({ ok: true }); });

app.get('/api/admin/settings', (req, res) => res.json({ ok: true, ...admin.getSettingsView() }));
app.post('/api/admin/settings', (req, res) => res.json({ ok: true, ...admin.saveSettingsView(req.body || {}) }));

app.get('/api/admin/wallet', asyncH(async (req, res) => {
  const balance = await torod.getWalletBalance();
  res.json({ ok: true, balance });
}));

app.get('/api/admin/overview', asyncH(async (req, res) => {
  const overview = await torod.getOverview();
  res.json({ ok: true, ...overview });
}));

// ---------- static frontend (public site — NO admin link anywhere here) ----------
app.use(express.static(path.join(__dirname, '..', 'public')));
app.get('*', (req, res) => res.sendFile(path.join(__dirname, '..', 'public', 'index.html')));

// ---------- error handler ----------
app.use((err, req, res, next) => {
  // eslint-disable-next-line no-console
  console.error('[error]', err.message);
  res.status(err.status && err.status >= 400 ? err.status : 400).json({ ok: false, error: errMsg(err) });
});

module.exports = app;
