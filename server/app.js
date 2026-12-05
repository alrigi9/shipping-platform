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
app.set('trust proxy', 1);
app.disable('x-powered-by');
app.use('/api', (req, res, next) => {
  res.set('Cache-Control', 'no-store');
  res.set('X-Content-Type-Options', 'nosniff');
  if (['POST', 'PUT', 'PATCH'].includes(req.method) && !req.is('application/json')) return res.status(415).json({ ok: false, error: 'JSON required' });
  next();
});
const limit = require('./limits');
app.use(['/api/admin/login', '/api/admin/setup'], limit(10, 15 * 60_000, 60));
app.use(['/api/orders', '/api/couriers', '/api/invoices', '/api/charges', '/api/ship', '/api/address'], limit(60, 60_000, 600));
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
app.get('/api/health', (req, res) => {
  const t = torod.getConfig();
  const paymentKeys = [gw.moyasarConfig().secretKey, gw.tapConfig().secretKey];
  const ready = gw.APP_MODE === 'live' && !!t.clientId && !!t.clientSecret && paymentKeys.some(key => key.startsWith('sk_live_'));
  res.json({ ok: true, ready, mode: gw.APP_MODE, torodBase: torod.BASE, revision: process.env.APP_REVISION || 'development' });
});

app.get('/api/cities', asyncH(async (req, res) => {
  const cities = await torod.getCities(req.query.region_id ? Number(req.query.region_id) : undefined);
  res.json({ ok: true, data: cities });
}));

app.get('/api/districts', asyncH(async (req, res) => {
  const districts = await torod.getDistricts(Number(req.query.city_id));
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

require('./checkout').mount(app, asyncH, applyPricing);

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
  const token = await admin.setupPassword(req.body?.password);
  res.json({ ok: true, token });
}));

app.post('/api/admin/login', asyncH(async (req, res) => {
  const token = await admin.login(req.body?.password);
  res.json({ ok: true, token });
}));

app.post('/api/admin/logout', (req, res) => {
  admin.logout(req.headers['x-admin-token']);
  res.json({ ok: true });
});

app.use('/api/admin', admin.requireSession);

app.post('/api/admin/change-password', asyncH(async (req, res) => {
  await admin.changePassword(req.body?.currentPassword, req.body?.newPassword);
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
