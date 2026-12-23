'use strict';
/**
 * Express app: public API + Admin API + static frontend.
 * Flow: create order (Torod) -> courier list (sorted cheapest first,
 * margin applied) -> pay (Moyasar invoice, Prepaid only)
 * -> ship (Torod, ONLY after the gateway confirms payment) -> waybill
 * with tracking_id + aws_label + tracking_url.
 * Prepaid only — there is no Cash on Delivery (COD) in this platform.
 * Target audience: individuals (أفراد).
 */
const path = require('path');
const express = require('express');
const { db, getAllSettings, getSetting, setSetting } = require('./db');
const torod = require('./torod');
const gw = require('./gateways');
const admin = require('./admin');
const life = require('./lifecycle');
const statusGroups = require('../public/order-statuses');

const app = express();
app.set('trust proxy', 1);
app.disable('x-powered-by');
app.use(require('./security').headers);
app.use(require('./public-compression'));
app.use(require('./shop-monitor').middleware);
app.use('/api',require('./security').origin);
app.use('/api', (req, res, next) => {
  res.set('Cache-Control', 'no-store');
  res.set('X-Content-Type-Options', 'nosniff');
  if (['POST', 'PUT', 'PATCH'].includes(req.method) && !req.is('application/json')) return res.status(415).json({ ok: false, error: 'JSON required' });
  next();
});
const limit = require('./limits');
app.use(['/api/admin/login', '/api/admin/setup'], limit(10, 15 * 60_000, 60));
app.use(['/api/orders', '/api/couriers', '/api/invoices', '/api/payments', '/api/charges', '/api/ship', '/api/address', '/api/quote'], limit(60, 60_000, 600));
app.use(['/api/cities','/api/districts'],limit(120,60_000,2000));
app.use('/api/analytics',express.json({limit:'32kb'}));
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
const pricing = require('./pricing');
const { applyPricing } = pricing;

// ---------- public API ----------
app.get('/api/experience/content',(req,res)=>res.json({ok:true,offer:require('./experience').offer()}));
app.get('/api/health', (req, res) => {
  const ready = require('./readiness').liveReady();
  res.json({ ok: true, ready, mode: gw.APP_MODE, revision: process.env.APP_REVISION || 'development' });
});

// Large catalogs can outlast the reverse proxy timeout on a cold cache.
// Return a loading response while the shared provider/cache work continues.
async function sendCatalog(res, pending) {
  let timer;
  try {
    const data = await Promise.race([pending, new Promise(resolve => {
      timer = setTimeout(() => resolve(null), 8000);
    })]);
    if (data === null) return res.status(202).json({ ok: true, loading: true });
    return res.json({ ok: true, data });
  } finally { clearTimeout(timer); }
}
app.get('/api/cities', asyncH(async (req, res) => {
  await sendCatalog(res, torod.getCities(req.query.region_id ? Number(req.query.region_id) : undefined));
}));

app.get('/api/districts', asyncH(async (req, res) => {
  await sendCatalog(res, torod.getDistricts(Number(req.query.city_id)));
}));

// Optional National Address short-code lookup: Torod resolves the 8-char
// code to the full registered address; manual entry stays as-is when the
// code is empty or cannot be resolved. Rate-limited with the other
// /api/address routes (see the limit() call above).
app.get('/api/address/lookup', asyncH(async (req, res) => {
  res.json({ ok: true, ...(await torod.lookupShortAddress(req.query.code)) });
}));

// Public price check (no order): departure city -> destination city +
// weight. Uses Torod "Carrier Partners List 2" (rates without an order)
// through the account's existing pickup address in the departure city,
// then the same Admin pricing as the order flow (enabled carriers only,
// sale prices, cheapest first). order_total/boxes are fixed here — the
// calculator asks for weight only; value and box count belong to the
// real order, not to this rate check.
app.get('/api/quote', asyncH(async (req, res) => {
  const fromId = Number(req.query.from), toId = Number(req.query.to);
  const weight = req.query.weight === undefined ? 1 : Number(req.query.weight);
  if (!Number.isInteger(fromId) || fromId <= 0 || !Number.isInteger(toId) || toId <= 0) throw new Error('اختر مدينتي الانطلاق والوصول من القائمة.');
  if (!Number.isFinite(weight) || weight < 0.1 || weight > 30) throw new Error('أدخل وزنًا بين 0.1 و 30 كغ.');
  const quoteCache = require('./quote-cache');
  try {
    const from = await torod.warehouseForCity(fromId);
    if (!from) {
      const e = new Error('لا يوجد عنوان استلام مسجل في مدينة الانطلاق بعد. أكمل النموذج بالأسفل وسيظهر لك السعر الدقيق لمسارك.');
      e.status = 404; throw e;
    }
    const cities = await torod.getCities();
    const to = cities.find(c => Number(c.id) === toId || Number(c.cities_id) === toId);
    if (!to) throw new Error('اختر مدينة وصول من القائمة.');
    const rates = await torod.quoteWithoutOrder({ warehouse: from.warehouse, cityId: toId, weight, orderTotal: 100, boxes: 1 });
    const carriers = applyPricing(rates,{weightKg:weight}).map(({ feePolicy, ...c }) => ({...c,service:require('./carrier-service').serviceDetails(c)}));
    const body = { ok: true, from: from.city, to: { id: Number(to.id), name: to.name }, weight, carriers, notice: carriers.length ? undefined : require('./carrier-policy').NO_ALLOWED_COURIERS_ERROR, quotedAt: new Date().toISOString() };
    quoteCache.set(fromId, toId, weight, body);
    res.json(body);
  } catch (e) {
    // Deterministic client errors keep their own message: a missing pickup
    // (404) or a bad city (400) cannot be fixed by an old quote. Any other
    // failure is a provider failure — serve the last good quote for this
    // exact route when one exists, marked stale with its original time;
    // only error when the route never quoted successfully.
    if (e.status === 400 || e.status === 404) throw e;
    const cached = quoteCache.get(fromId, toId, weight);
    if (cached) return res.json({ ...cached, stale: true });
    throw e;
  }
}));

require('./customer-auth').mount(app,asyncH);
require('./accounts').mount(app,asyncH);
require('./shop').mount(app,asyncH);
require('./shop-monitor').routes(app);
require('./checkout').mount(app, asyncH, applyPricing);
require('./partner-api').mount(app);
require('./chat-service').publicRoutes(app);
require('./telegram-channel').publicRoutes(app);
require('./instagram-journeys').publicRoutes(app);
require('./shop-telegram').publicRoutes(app);
require('./telegram-workspace').publicRoutes(app);
require('./recipient-links').mount(app,asyncH);
require('./operations').publicRoutes(app,asyncH);
app.use('/api/webhooks',limit(120,60_000,600));
require('./lifecycle-routes').publicRoutes(app,asyncH);

// ---------- Admin API ----------
app.get('/api/admin/status', (req, res) => res.json({ ok: true, hasPassword: admin.hasPassword(), authenticated:admin.authenticated(req),mfaEnabled:require('./admin-factor').enabled(), mode: gw.APP_MODE }));

// Initial setup requires the private server setup token and closes after the account exists.
app.post('/api/admin/setup', asyncH(async (req, res) => {
  if (admin.hasPassword()) {
    return res.status(409).json({ ok: false, error: 'تم إعداد حساب الأدمن مسبقاً — سجل دخولك لتغيير كلمة المرور من داخل الأدمن.' });
  }
  await admin.setupPassword(req.body?.password,res,req.body?.setupToken);
  res.json({ ok: true });
}));

app.post('/api/admin/login', asyncH(async (req, res) => {
  const result = await admin.login(req.body?.password,res,req.body?.otp);
  res.json({ ok: true,...result });
}));

app.post('/api/admin/logout', (req, res) => {
  admin.logout(req,res);
  res.json({ ok: true });
});

app.use('/api/admin', admin.requireSession);
app.use('/api/admin',(req,res,next)=>{
  const target=req.path.split('?')[0].slice(0,200);
  if(!['GET','HEAD'].includes(req.method))res.on('finish',()=>{try{db.prepare('INSERT INTO admin_audit(actor,action,target,status) VALUES(?,?,?,?)').run(req.adminActor||'admin',req.method,target,res.statusCode);}catch{console.error('[audit] Could not record admin action');}});
  next();
});
app.get('/api/admin/audit',(req,res)=>res.json({ok:true,events:db.prepare('SELECT * FROM admin_audit ORDER BY id DESC LIMIT 100').all()}));
require('./authentica-routes')(app,asyncH);
require('./operations').adminRoutes(app,asyncH);
require('./shop').adminRoutes(app,asyncH);
require('./shop-monitor').adminRoutes(app);
require('./chat-service').adminRoutes(app);
require('./analytics').adminRoutes(app);
require('./experience').adminRoutes(app);
require('./telegram-channel').adminRoutes(app);
require('./instagram-journeys').adminRoutes(app);
require('./shop-telegram').adminRoutes(app);
require('./lifecycle-routes').adminRoutes(app,asyncH);
app.get('/api/admin/security',(req,res)=>res.json({ok:true,mfaEnabled:require('./admin-factor').enabled(),mustChangePassword:!!db.prepare('SELECT must_change_password FROM admin_auth WHERE id=1').get()?.must_change_password}));
app.post('/api/admin/security/enroll',limit(5,15*60_000,20),asyncH(async(req,res)=>{
  if(!await admin.verifyPassword(req.body?.password))return res.status(401).json({ok:false,error:'كلمة المرور غير صحيحة.'});
  if(require('./admin-factor').enabled())return res.status(409).json({ok:false,error:'التحقق الإضافي مفعّل بالفعل.'});
  res.json({ok:true,...require('./admin-factor').begin()});
}));
app.post('/api/admin/security/activate',limit(5,15*60_000,20),(req,res,next)=>{
  try{const recoveryCodes=require('./admin-factor').activate(req.body?.otp);admin.createSession(res);res.json({ok:true,recoveryCodes});}catch(e){next(e);}
});


app.post('/api/admin/change-password', asyncH(async (req, res) => {
  await admin.changePassword(req.body?.currentPassword, req.body?.newPassword);
  res.json({ ok: true });
}));

app.get('/api/admin/catalog',(req,res)=>res.json({ok:true,...torod.catalogStatus()}));
app.post('/api/admin/catalog/refresh',limit(10,3600000,30),(req,res)=>res.status(202).json({ok:true,...torod.refreshCatalogs()}));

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

app.get('/api/admin/settings', (req, res) => res.json({ ok: true, ...admin.getSettingsView() }));
app.post('/api/admin/settings', (req, res) => res.json({ ok: true, ...admin.saveSettingsView(req.body || {}) }));

app.get('/api/admin/label-branding',(req,res)=>res.json({ok:true,confirmed:getSetting('label_branding_confirmed')==='true'}));
app.post('/api/admin/label-branding',(req,res)=>{setSetting('label_branding_confirmed',req.body?.confirmed===true?'true':'false');res.json({ok:true});});
app.get('/api/admin/shipments/:id/label',asyncH(async(req,res)=>{
  const row=db.prepare('SELECT aws_label FROM shipments WHERE order_id=?').get(req.params.id);
  if(!row?.aws_label)return res.status(404).json({ok:false,error:'البوليصة غير متاحة.'});
  const pdf=await require('./label').download(row.aws_label);
  res.set({'Content-Type':'application/pdf','Content-Disposition':'attachment; filename=waybill.pdf','Content-Security-Policy':"sandbox; default-src 'none'"});res.send(pdf);
}));
app.get('/api/admin/fees', (req,res) => res.json({ok:true,fees:pricing.fees()}));
app.post('/api/admin/fees', (req,res,next) => {try{res.json({ok:true,fees:pricing.saveFees(req.body||{})});}catch(e){next(e)}});
app.get('/api/admin/couriers', asyncH(async(req,res)=>res.json({ok:true,...await require('./carrier-policy').adminCatalog(req.query.refresh==='1')})));
app.get('/api/admin/pickups', asyncH(async(req,res)=>res.json({ok:true,pickups:await torod.pickupLocations()})));
app.post('/api/admin/couriers/:id/pricing',(req,res,next)=>{try{res.json({ok:true,rule:pricing.saveRule(req.params.id,req.body||{})});}catch(e){next(e)}});
app.post('/api/admin/rates',asyncH(async(req,res)=>{
  const b=req.body||{};
  if(typeof b.warehouse!=='string'||!b.warehouse||b.warehouse.length>100) throw new Error('اختر عنوان الاستلام.');
  for(const [key,max] of [['cityId',1000000],['weight',30],['orderTotal',1000000],['boxes',100]]) if(!Number.isFinite(Number(b[key]))||Number(b[key])<=0||Number(b[key])>max) throw new Error('أكمل بيانات استعلام الأسعار.');
  if(!Number.isInteger(Number(b.cityId))||!Number.isInteger(Number(b.boxes))) throw new Error('المدينة وعدد الصناديق غير صالحين.');
  const rates=await torod.quoteWithoutOrder({warehouse:b.warehouse,cityId:Number(b.cityId),weight:Number(b.weight),orderTotal:Number(b.orderTotal),boxes:Number(b.boxes)});
  res.json({ok:true,weightKg:Number(b.weight),rates:rates.map(rate=>({...rate,priced:pricing.applyPricing([rate],{weightKg:Number(b.weight)})[0]||null})),quotedAt:new Date().toISOString()});
}));
app.get('/api/admin/shipments',(req,res)=>{
  const page=Math.max(1,Math.min(100000,Math.floor(Number(req.query.page)||1)));
  const search=String(req.query.search||'').slice(0,80);
  const term='%'+search+'%';
  const where="NOT EXISTS(SELECT 1 FROM shop_orders so WHERE so.order_id=s.order_id) AND (s.order_id LIKE ? OR s.tracking_id LIKE ? OR s.recipient_name LIKE ? OR s.courier_name LIKE ? OR json_extract(o.details,'$.orderNumber') LIKE ?)";
  const args=[term,term,term,term,term];
  const rows=db.prepare(`SELECT s.*,f.details financial,o.details customer,o.state order_state FROM shipments s LEFT JOIN shipment_financials f ON f.order_id=s.order_id LEFT JOIN customer_orders o ON o.id=s.order_id WHERE ${where} ORDER BY s.id DESC LIMIT 50 OFFSET ?`).all(...args,(page-1)*50);
  const total=db.prepare(`SELECT count(*) n FROM shipments s LEFT JOIN customer_orders o ON o.id=s.order_id WHERE ${where}`).get(...args).n;
  const refundJoin="LEFT JOIN payment_transactions pt ON pt.id=json_extract(o.result,'$.paymentTransactionId')";
  const totals=db.prepare(`SELECT count(*) count, sum(s.price_sar) sales, sum(COALESCE(pt.refunded,0))/100.0 refunds, sum(s.price_sar-COALESCE(pt.refunded,0)/100.0) net_sales, sum(json_extract(f.details,'$.costSar')) costs, sum(json_extract(f.details,'$.feeSar')) fees, sum(json_extract(f.details,'$.profitSar')-COALESCE(pt.refunded,0)/100.0) profits, sum(CASE WHEN json_extract(f.details,'$.profitSar') IS NULL THEN 1 ELSE 0 END) unknown FROM shipments s LEFT JOIN shipment_financials f ON f.order_id=s.order_id LEFT JOIN customer_orders o ON o.id=s.order_id ${refundJoin} WHERE NOT EXISTS(SELECT 1 FROM shop_orders so WHERE so.order_id=s.order_id)`).get();
  res.json({ok:true,page,total,totals,shipments:rows.map(({financial,customer,...s})=>{
    const order=db.prepare('SELECT result FROM customer_orders WHERE id=?').get(s.order_id);
    const result=order?.result?JSON.parse(order.result):null;
    const transaction=result?.paymentTransactionId?db.prepare('SELECT refunded FROM payment_transactions WHERE id=?').get(result.paymentTransactionId):null;
    const refundSar=(transaction?.refunded||0)/100, f=financial?JSON.parse(financial):null;
    return {...s,order_number:(customer?JSON.parse(customer).orderNumber:null)||s.order_id,refund_sar:refundSar,net_sale_sar:s.price_sar-refundSar,financial:f?{...f,profitSar:f.profitSar==null?null:Math.round((f.profitSar-refundSar)*100)/100}:null,sender:customer?JSON.parse(customer).sender:null};
  })});
});
app.get('/api/admin/orders/review',(req,res)=>{
  const rows=db.prepare(`SELECT o.id,json_extract(o.details,'$.orderNumber') order_number,o.state,o.gateway,o.payment_id,o.created_at,COALESCE(m.payment_state,p.status,'unpaid') payment_status FROM customer_orders o LEFT JOIN payments p ON p.id=o.payment_id LEFT JOIN checkout_meta m ON m.order_id=o.id WHERE o.state IN ('payment_creating','shipping','order_creation_failed','order_creation_unknown','order_review','payment_review','shipping_failed','shipping_unknown','shipping_price_changed','refund_requested','refund_processing','refund_unknown','cancellation_pending') OR (o.state='awaiting_payment' AND p.status IN ('failed','declined','expired','canceled','cancelled','refunded','voided','abandoned','timedout')) ORDER BY o.created_at DESC LIMIT 100`).all();
  res.json({ok:true,orders:rows.map(row=>({...row,status_label:statusGroups.find(g=>g.states.includes(row.state))?.label||'يحتاج متابعة',stage:row.state.startsWith('order_')?'تجهيز الطلب قبل الدفع':row.state.startsWith('shipping')||row.state==='shipping'?'إصدار الشحنة':'متابعة الدفع والاسترداد',last_error:life.lastIssue(row)}))});
});

app.get('/api/admin/wallet', asyncH(async (req, res) => {
  const wallet = await require('./wallet').status();
  res.json({ ok: true, wallet, balance: wallet.balanceSar, mode: gw.APP_MODE });
}));

app.get('/api/admin/overview', asyncH(async (req, res) => {
  const overview = await torod.getOverview();
  res.json({ ok: true, ...overview });
}));

// Append optional analytics limit buckets after the existing application routes.
require('./analytics').publicRoutes(app);

// ---------- static frontend (public site — NO admin link anywhere here) ----------
// Apple Pay domain verification: the association file comes from the
// Moyasar dashboard (never invented) and lives at
// public/.well-known/apple-developer-merchantid-domain-association.
// express.static ignores dotfiles, so it needs this explicit route;
// until the file is provided the route answers 404.
const fs = require('fs');
app.get('/.well-known/apple-developer-merchantid-domain-association', (req, res) => {
  const file = path.join(__dirname, '..', 'public', '.well-known', 'apple-developer-merchantid-domain-association');
  if (!fs.existsSync(file)) return res.status(404).send('Not found');
  res.type('text/plain').sendFile(file);
});
// Friendly entry point; the existing admin route still enforces authentication.
app.get('/admin', (req, res) => res.redirect(302, '/#/admin'));
app.get('/favicon.ico', (req, res) => res.redirect(302, '/favicon.svg'));
app.get(['/shope','/shope/'],require('./shop').send);
app.get(['/shope/tracking','/shope/tracking/'],require('./shop').sendTracking);
app.get(['/', '/index.html'], require('./public-page').send);
app.use(express.static(path.join(__dirname, '..', 'public'),{setHeaders:(res,file)=>{if(/\.(html|js|css)$/.test(file))res.set('Cache-Control','no-cache, max-age=0, must-revalidate');}}));
app.use('/api', (req,res)=>res.status(404).json({ok:false,error:'المسار غير موجود.'}));
app.get('*', require('./public-page').send);

// ---------- error handler ----------
app.use((err, req, res, next) => {
  if(req.checkoutProgress){try{require('./checkout-progress').record(req.checkoutProgress.id,'checkout_error',{phase:req.checkoutProgress.phase},'system');}catch{ /* Preserve the original API error. */ }}
  // eslint-disable-next-line no-console
  console.error('[error]',require('./security').redact(err.message));
  const message = !req.path.startsWith('/api/admin') && /torod|طرود|https?:\/\//i.test(errMsg(err)) ? 'تعذر إكمال الطلب لدى مزود الشحن. حاول لاحقًا أو تواصل مع إدارة المنصة.' : require('./security').redact(errMsg(err));
  res.status(err.status && err.status >= 400 && err.status < 600 ? err.status : 400).json({ ok: false, error: message });
});

module.exports = app;
