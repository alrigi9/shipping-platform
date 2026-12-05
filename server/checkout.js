'use strict';
const crypto = require('crypto');
const { db, getSetting } = require('./db');
const torod = require('./torod');
const gw = require('./gateways');
const pricing = require('./pricing');
const COOKIE = process.env.NODE_ENV === 'production' ? '__Host-shipping' : 'shipping';
const fail = (message, status = 400) => { const e = new Error(message); e.status = status; throw e; };
function owner(req, res, create = false) {
  let token = (req.headers.cookie || '').split(';').map(s => s.trim()).find(s => s.startsWith(COOKIE + '='))?.slice(COOKIE.length + 1);
  if (!/^[a-f0-9]{64}$/.test(token || '')) {
    if (!create) return null;
    token = crypto.randomBytes(32).toString('hex');
    res.cookie(COOKIE, token, { httpOnly: true, secure: process.env.NODE_ENV === 'production', sameSite: 'strict', path: '/', maxAge: 30 * 86400_000 });
  }
  return crypto.createHash('sha256').update(token).digest('hex');
}
function owned(req, res, id) {
  const row = db.prepare('SELECT * FROM customer_orders WHERE id = ? AND owner_hash = ?').get(String(id || ''), owner(req, res) || '');
  if (!row) fail('الطلب غير موجود أو لا يخص جلستك.', 404);
  return row;
}
function text(v, label, min = 2, max = 200) {
  if (typeof v !== 'string' || v.trim().length < min || v.length > max) fail(label + ' غير مكتمل.');
  return v.trim();
}
function mobile(v, label) {
  const value = text(v, label, 10, 10);
  if (!/^05\d{8}$/.test(value)) fail(label + ' يجب أن يبدأ بـ 05 ويكون 10 أرقام.');
  return value;
}
function positive(v, label, max = 1e6) {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0 || n > max) fail(label + ' غير صحيح.');
  return n;
}
function address(b, prefix, label) {
  return {
    name: text(b[prefix + 'Name'], 'اسم ' + label),
    phone: mobile(b[prefix + 'Phone'], 'جوال ' + label),
    email: text(b[prefix + 'Email'], 'بريد ' + label, 3, 254),
    cityId: positive(b[prefix + 'CityId'], 'مدينة ' + label),
    districtId: positive(b[prefix + 'DistrictId'], 'حي ' + label),
    city: text(b[prefix + 'City'], 'مدينة ' + label),
    district: text(b[prefix + 'District'], 'حي ' + label),
    address: text(b[prefix + 'Address'], 'عنوان ' + label, 5, 500),
  };
}
function validate(b) {
  if (b.payment !== 'Prepaid') fail('الدفع مسبق فقط — لا يوجد دفع عند الاستلام (COD).');
  const sender = address(b, 'sender', 'المرسل');
  const recipient = address({ ...b, recipientEmail: b.email, recipientCityId: b.cityId, recipientDistrictId: b.districtId, recipientCity: b.city, recipientDistrict: b.district, recipientAddress: b.address }, 'recipient', 'المستلم');
  for (const a of [sender, recipient]) {
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(a.email)) fail('البريد الإلكتروني غير صحيح.');
    if (!Number.isInteger(a.cityId) || !Number.isInteger(a.districtId)) fail('اختر المدينة والحي من القائمة.');
  }
  const noOfBox = positive(b.noOfBox || 1, 'عدد الصناديق', 100);
  if (!Number.isInteger(noOfBox)) fail('عدد الصناديق يجب أن يكون عددًا صحيحًا.');
  return { ...b, sender, recipientName: recipient.name, recipientPhone: recipient.phone, email: recipient.email, city: recipient.city, district: recipient.district, address: recipient.address, cityId: recipient.cityId, districtId: recipient.districtId, itemDescription: text(b.itemDescription, 'وصف الشحنة', 3), orderTotal: positive(b.orderTotal, 'قيمة الشحنة'), weightKg: positive(b.weightKg, 'الوزن', 30), noOfBox };
}
function quote(row, partnerId) {
  if (row.quote_expires < Date.now()) fail('انتهت صلاحية عرض السعر؛ حدّث شركات الشحن.');
  const q = JSON.parse(row.quotes).find(q => String(q.partnerId) === String(partnerId));
  if (!q || !Number.isFinite(q.priceSar) || q.priceSar <= 0) fail('اختر شركة شحن من الأسعار الحالية.');
  return q;
}
function paymentMatches(row, p) {
  const amount = Math.round(Number(p.raw?.amount) * 1);
  return String(p.id) === row.payment_id && p.raw?.currency === 'SAR' && amount === Math.round(JSON.parse(row.selected_quote).priceSar * 100) && p.status === 'paid';
}
const readPayment = row => gw.getMoyasarInvoice(row.payment_id);
const REVIEW_STATUSES = new Set(['failed', 'declined', 'cancelled', 'canceled', 'expired', 'voided', 'refunded', 'abandoned', 'timedout', 'unknown']);
function needsReview(status) { return REVIEW_STATUSES.has(String(status || '').toLowerCase()); }
function orderNumber(row) { return JSON.parse(row.details).orderNumber || row.id; }
function paymentResponse(payment, orderId) {
  return { ...payment, requiresReview: needsReview(payment.status), message: needsReview(payment.status) ? `الدفع يحتاج مراجعة. احتفظ برقم الطلب ${orderId} وتواصل مع إدارة المنصة قبل دفع مبلغ جديد.` : undefined };
}
function publicResult(row, result) {
  return result ? { orderNumber: orderNumber(row), trackingId: result.trackingId, status: result.status, priceSar: result.priceSar, awsLabel: result.awsLabel ? `/api/orders/${encodeURIComponent(row.id)}/label` : '', trackingUrl: '' } : null;
}
function publicQuote(q) { return q ? { partnerId:q.partnerId,id:q.id,name:String(q.name || 'شركة الشحن').replace(/torod|طرود/ig,'شركة الشحن'),priceSar:q.priceSar,days:q.days,deliveryTime:q.deliveryTime } : null; }
function customerView(row) {
  return { id: row.id, orderNumber: orderNumber(row), state: row.state, order: JSON.parse(row.details), selected: publicQuote(JSON.parse(row.selected_quote || 'null')), gateway: row.gateway, paymentId: row.payment_id, payment: JSON.parse(row.payment_response || 'null'), result: publicResult(row, JSON.parse(row.result || 'null')) };
}
function mount(app, asyncH, applyPricing) {
  app.get('/api/orders', (req, res) => {
    const rows = db.prepare("SELECT * FROM customer_orders WHERE owner_hash=? AND state!='shipped' ORDER BY created_at DESC LIMIT 20").all(owner(req, res) || '');
    res.json({ ok: true, orders: rows.map(customerView) });
  });
  app.get('/api/orders/:id/label', asyncH(async (req, res) => {
    const row = owned(req, res, req.params.id);
    if (row.state !== 'shipped') fail('البوليصة غير متاحة.',404);
    if(getSetting('label_branding_confirmed')!=='true') fail('ملف البوليصة قيد مراجعة الإدارة؛ احتفظ برقم التتبع وتواصل مع الدعم.',409);
    const pdf = await require('./label').download(JSON.parse(row.result).awsLabel);
    res.set({'Content-Type':'application/pdf','Content-Disposition':'inline; filename=waybill.pdf','Cache-Control':'private, no-store','Content-Security-Policy':"sandbox; default-src 'none'"});res.send(pdf);
  }));
  app.get('/api/orders/:id', (req, res) => res.json({ ok: true, ...customerView(owned(req, res, req.params.id)) }));
  app.post('/api/orders', asyncH(async (req, res) => {
    const details = validate(req.body || {});
    const cities = await torod.getCities();
    for (const party of [details.sender, { cityId: details.cityId, districtId: details.districtId }]) {
      const city = cities.find(c => Number(c.id) === party.cityId);
      if (!city) fail('المدينة المحددة غير موجودة في قائمة مزود الشحن.');
      const districts = await torod.getDistricts(party.cityId);
      const district = districts.find(d => Number(d.id) === party.districtId);
      if (!district) fail('الحي لا يتبع المدينة المحددة.');
      if (party === details.sender) { party.city = city.name; party.district = district.name; }
      else { details.city = city.name; details.district = district.name; }
    }
    const ownerHash = owner(req, res, true);
    const warehouse = await torod.createPickupAddress(details.sender);
    const result = await torod.createOrder(details);
    if (!result.orderId || result.orderId === 'undefined') fail('لم يرجع مزود الشحن رقم طلب صالحًا.', 502);
    details.orderNumber = result.orderNumber;
    db.prepare('INSERT INTO customer_orders(id,owner_hash,details,warehouse) VALUES(?,?,?,?)').run(result.orderId, ownerHash, JSON.stringify(details), warehouse);
    res.json({ ok: true, orderId: result.orderId, orderNumber: result.orderNumber, status: result.status });
  }));
  app.post('/api/couriers', asyncH(async (req, res) => {
    const row = owned(req, res, req.body?.orderId);
    if (row.state !== 'created') return res.json({ ok: true, couriers: row.selected_quote ? [publicQuote(JSON.parse(row.selected_quote))] : JSON.parse(row.quotes).map(publicQuote) });
    const list = applyPricing(await torod.courierPartners(row.id, row.warehouse));
    if (!list.length) fail('لا توجد شركات شحن متاحة لهذا العنوان.');
    const result = db.prepare("UPDATE customer_orders SET quotes=?,quote_expires=? WHERE id=? AND state='created'").run(JSON.stringify(list), Date.now() + 15 * 60_000, row.id);
    if (!result.changes) fail('تغيّرت حالة الطلب، حدّث الصفحة.', 409);
    res.json({ ok: true, couriers: list.map(publicQuote) });
  }));
  for (const gateway of ['moyasar']) {
    const route = '/api/invoices/moyasar';
    app.post(route, asyncH(async (req, res) => {
      const row = owned(req, res, req.body?.orderId);
      if (row.payment_response) {
        if (row.gateway !== gateway || String(req.body?.courierPartnerId) !== String(JSON.parse(row.selected_quote).partnerId)) fail('للطلب رابط دفع قائم لشركة الشحن المختارة؛ أكمل الدفع باستخدامه.', 409);
        const current = await readPayment(row);
        return res.json({ ok: true, ...paymentResponse({ ...JSON.parse(row.payment_response), status: current.status }, orderNumber(row)) });
      }
      if (row.state !== 'created') fail('طلب الدفع قيد المعالجة؛ لا تكرر العملية.', 409);
      const q = quote(row, req.body?.courierPartnerId);
      gw.assertConfigured(gateway);
      const lock = db.prepare("UPDATE customer_orders SET state='payment_creating',selected_quote=?,gateway=? WHERE id=? AND state='created'").run(JSON.stringify(q), gateway, row.id);
      if (!lock.changes) fail('طلب الدفع قيد المعالجة.', 409);
      const d = JSON.parse(row.details);
      // An ambiguous provider failure intentionally leaves payment_creating locked.
      // Reconcile with the provider before retrying; never create a duplicate charge.
      let p;
      try {
        p = await gw.createMoyasarInvoice({ orderId: row.id, amountSar: q.priceSar, description: `Shipment ${row.id}` });
      } catch (e) {
        if (e.creationRejected === true) db.prepare("UPDATE customer_orders SET state='created',selected_quote=NULL,gateway=NULL WHERE id=? AND state='payment_creating' AND payment_id IS NULL").run(row.id);
        throw e;
      }
      db.prepare("UPDATE customer_orders SET state='awaiting_payment',payment_id=?,payment_response=? WHERE id=?").run(p.id, JSON.stringify(p), row.id);
      res.json({ ok: true, ...paymentResponse(p, orderNumber(row)) });
    }));
    app.get(route + '/:id', asyncH(async (req, res) => {
      const row = db.prepare('SELECT * FROM customer_orders WHERE payment_id=? AND gateway=? AND owner_hash=?').get(req.params.id, gateway, owner(req, res) || '');
      if (!row) fail('الدفع غير موجود أو لا يخص جلستك.', 404);
      const p = await readPayment(row);
      res.json({ ok: true, id: p.id, status: p.status, paid: paymentMatches(row, p) });
    }));
  }
  app.post('/api/ship', asyncH(async (req, res) => {
    let row = owned(req, res, req.body?.orderId);
    if (row.state === 'shipped') return res.json({ ok: true, ...publicResult(row, JSON.parse(row.result)) });
    if (req.body?.paymentId !== row.payment_id || req.body?.gateway !== row.gateway || String(req.body?.courierPartnerId) !== String(JSON.parse(row.selected_quote || '{}').partnerId)) fail('بيانات الدفع أو شركة الشحن لا تطابق الطلب.');
    if (row.state !== 'awaiting_payment') fail('الشحنة قيد المعالجة أو تحتاج مراجعة؛ لا تكرر الدفع.', 409);
    const p = await readPayment(row);
    if (needsReview(p.status)) fail(paymentResponse(p, orderNumber(row)).message, 409);
    if (!paymentMatches(row, p)) fail('لم يُؤكد دفع المبلغ الكامل لهذه الشحنة بالريال السعودي.');
    const lock = db.prepare("UPDATE customer_orders SET state='shipping' WHERE id=? AND state='awaiting_payment'").run(row.id);
    if (!lock.changes) fail('الشحنة قيد المعالجة.', 409);
    // Keep shipping locked on timeout/ambiguous failure to prevent a second waybill.
    const q = JSON.parse(row.selected_quote);
    const shipped = await torod.shipOrder(row.id, row.warehouse, q.partnerId);
    if (!shipped.trackingId) fail('لم يؤكد المزود رقم التتبع؛ يحتاج الطلب مراجعة قبل أي محاولة أخرى.', 502);
    const d = JSON.parse(row.details);
    const result = { trackingId: shipped.trackingId, awsLabel: shipped.awsLabel, trackingUrl: shipped.trackingUrl, status: shipped.status, priceSar: q.priceSar };
    const financials = pricing.financials(q, p);
    db.transaction(() => {
      db.prepare(`INSERT INTO shipments(order_id,tracking_id,courier_name,courier_partner_id,recipient_name,recipient_phone,email,city,district,address,item_description,order_total,payment,weight_kg,price_sar,status,aws_label,tracking_url) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(row.id, shipped.trackingId, q.name, q.partnerId, d.recipientName, d.recipientPhone, d.email, d.city, d.district, d.address, d.itemDescription, d.orderTotal, 'Prepaid', d.weightKg, q.priceSar, shipped.status, shipped.awsLabel, shipped.trackingUrl);
      pricing.saveFinancials(row.id, financials);
      db.prepare("UPDATE customer_orders SET state='shipped',result=? WHERE id=?").run(JSON.stringify(result), row.id);
    })();
    res.json({ ok: true, ...publicResult(row, result) });
  }));
  app.get('/api/shipments', (req, res) => {
    const rows = db.prepare(`SELECT s.*,json_extract(o.details,'$.orderNumber') order_number FROM shipments s JOIN customer_orders o ON o.id=s.order_id WHERE o.owner_hash=? ORDER BY s.id DESC LIMIT 100`).all(owner(req, res) || '');
    res.json({ ok: true, shipments: rows.map(s => ({ id:s.id,order_id:s.order_id,order_number:s.order_number||s.order_id,tracking_id:s.tracking_id,courier_name:String(s.courier_name||'').replace(/torod|طرود/ig,'شركة الشحن'),recipient_name:s.recipient_name,recipient_phone:s.recipient_phone,price_sar:s.price_sar,payment:s.payment,status:s.status,aws_label:s.aws_label?`/api/orders/${encodeURIComponent(s.order_id)}/label`:'',tracking_url:'' })) });
  });
}
module.exports = { mount, validate, paymentMatches };
