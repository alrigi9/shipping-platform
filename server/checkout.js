'use strict';
const crypto = require('crypto');
const { db, getSetting, reserveOrderNumber, reserveShopOrderNumber } = require('./db');
const torod = require('./torod');
const gw = require('./gateways');
const pricing = require('./pricing');
const life = require('./lifecycle');
const wallet = require('./wallet');
const {SHIPPING_EMAIL} = require('./contact');
const COOKIE = process.env.NODE_ENV === 'production' ? '__Host-shipping' : 'shipping';
const fail = (message, status = 400) => { const e = new Error(message); e.status = status; throw e; };

const {onlyAllowedCouriers,NO_ALLOWED_COURIERS_ERROR}=require('./carrier-policy');
function guestOwner(req, res, create = false) {
  let token = (req.headers.cookie || '').split(';').map(s => s.trim()).find(s => s.startsWith(COOKIE + '='))?.slice(COOKIE.length + 1);
  if (!/^[a-f0-9]{64}$/.test(token || '')) {
    if (!create) return null;
    token = crypto.randomBytes(32).toString('hex');
    res.cookie(COOKIE, token, { httpOnly: true, secure: process.env.NODE_ENV === 'production', sameSite: 'strict', path: '/', maxAge: 90 * 86400_000 });
  }
  return crypto.createHash('sha256').update(token).digest('hex');
}
function owner(req,res,create=false){return require('./customer-auth').session(req)?.owner_hash||guestOwner(req,res,create);}
function ownerHashes(req,res){return [owner(req,res)||'',guestOwner(req,res)||''];}
function owned(req, res, id) {
  const row = db.prepare('SELECT * FROM customer_orders WHERE id=?').get(String(id||''));
  if(row&&!ownerHashes(req,res).includes(row.owner_hash)&&!db.prepare('SELECT 1 FROM order_recipients WHERE order_id=? AND owner_hash IN (?,?)').get(row.id,...ownerHashes(req,res)))fail('الطلب غير موجود أو لا يخص جلستك.',404);
  if (!row) fail('الطلب غير موجود أو لا يخص جلستك.', 404);
  return row;
}
function text(v, label, min = 2, max = 200) {
  if (typeof v !== 'string' || v.trim().length < min || v.length > max) fail(label + ' غير مكتمل.');
  return v.trim();
}
function mobile(v, label) {
  const value = text(v, label, 9, 13);
  if (!/^(?:0|\+?966)?5[0-9]{8}$/.test(value)) fail(label + ' يجب أن يكون 9 أرقام تبدأ بـ5 بعد مفتاح السعودية +966.');
  return '0' + value.replace(/^(?:0|\+?966)/, '');
}
function positive(v, label, max = 1e6) {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0 || n > max) fail(label + ' غير صحيح.');
  return n;
}
// Shipment service type, chosen by the customer. Torod picks the service
// type when listing courier partners and when shipping (type=normal/cold/
// quick/pudo); order creation itself has no service-type field, so this is
// stored on the order and threaded to courierPartners/shipOrder only.
const SHIPMENT_TYPES = ['normal', 'cold', 'quick'];
function shipmentType(value) {
  if (value === undefined || value === null || value === '') return 'normal';
  if (!SHIPMENT_TYPES.includes(value)) fail('اختر نوع الشحنة: عادي أو مبرد أو سريع.');
  return value;
}
function address(b, prefix, label) {
  return {
    name: text(b[prefix + 'Name'], 'اسم ' + label),
    phone: mobile(b[prefix + 'Phone'], 'جوال ' + label),
    email: SHIPPING_EMAIL,
    cityId: positive(b[prefix + 'CityId'], 'مدينة ' + label),
    districtId: positive(b[prefix + 'DistrictId'], 'حي ' + label),
    city: text(b[prefix + 'City'], 'مدينة ' + label),
    district: text(b[prefix + 'District'], 'حي ' + label),
    address: text(b[prefix + 'Address'], 'عنوان ' + label, 5, 500),
  };
}
function validate(b) {
  if (b.payment !== undefined && b.payment !== 'Prepaid') fail('الدفع مسبق فقط — لا يوجد دفع عند الاستلام (COD).');
  const sender = address(b, 'sender', 'المرسل');
  const recipient = address({ ...b, recipientCityId: b.cityId, recipientDistrictId: b.districtId, recipientCity: b.city, recipientDistrict: b.district, recipientAddress: b.address }, 'recipient', 'المستلم');
  for (const a of [sender, recipient]) {
    if (!Number.isInteger(a.cityId) || !Number.isInteger(a.districtId)) fail('اختر المدينة والحي من القائمة.');
  }
  const boxValue=b.noOfBox===undefined?1:b.noOfBox;
  if(!['number','string'].includes(typeof boxValue)||!/^\d+$/.test(String(boxValue)))fail('عدد الصناديق يجب أن يكون عددًا صحيحًا بدون فواصل أو كسور.');
  const noOfBox = positive(boxValue, 'عدد الصناديق', 100);
  if (!Number.isInteger(noOfBox)) fail('عدد الصناديق يجب أن يكون عددًا صحيحًا.');
  return { ...b, payment: 'Prepaid', senderEmail: SHIPPING_EMAIL, sender, recipientName: recipient.name, recipientPhone: recipient.phone, email: recipient.email, city: recipient.city, district: recipient.district, address: recipient.address, cityId: recipient.cityId, districtId: recipient.districtId, itemDescription: text(b.itemDescription, 'وصف الشحنة', 3), orderTotal: positive(b.orderTotal, 'قيمة الشحنة'), weightKg: positive(b.weightKg, 'الوزن', 30), noOfBox, shipmentType: shipmentType(b.shipmentType) };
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
function publicResult(row,result){
  if(!result)return null;
  return {orderNumber:orderNumber(row),trackingId:result.trackingId,status:result.status,priceSar:result.priceSar,awsLabel:result.awsLabel?`/api/orders/${encodeURIComponent(row.id)}/label`:'',trackingUrl:'',labelPending:false};
}
function publicQuote(q) { return q ? { partnerId:q.partnerId,id:q.id,name:String(q.name || 'شركة الشحن').replace(/torod|طرود/ig,'شركة الشحن'),priceSar:q.priceSar,regularPriceSar:q.regularPriceSar,weightPricing:q.weightPricing,days:q.days,deliveryTime:q.deliveryTime,available:q.available!==false,service:require('./carrier-service').serviceDetails(q) } : null; }
function customerView(row){
  const info=life.details(row),{paymentState,shippingState,lastSync,cancelRequested,invoiceId,trackingId,trackingStatus}=info;
  const lastError=info.lastError?(paymentState==='paid'?'تم الدفع. نراجع إصدار أو تحديث الشحنة؛ لا تدفع مرة أخرى.':'تعذر إكمال الطلب. حدّث الحالة أو تواصل مع الدعم.'):null;
  return {id:row.id,shop:require('./shop-data').order(row.id)?{total:require('./shop-data').order(row.id).total}:undefined,orderNumber:orderNumber(row),state:row.state,order:JSON.parse(row.details),selected:publicQuote(JSON.parse(row.selected_quote||'null')),gateway:row.gateway,paymentId:row.payment_id,lifecycle:{paymentState,shippingState,lastSync,cancelRequested,invoiceId,trackingId,trackingStatus,lastError,actions:{...info.actions,canCancel:false}},result:publicResult(row,JSON.parse(row.result||'null'))};
}
async function createOrderFor(input,ownerHash,key,options={}) {
  if(gw.APP_MODE==='live'&&!require('./readiness').liveReady())fail('الخدمة غير متاحة حاليًا؛ يجري استكمال ربط الشحن والدفع. حاول لاحقًا.',503);
  const details=validate(input);
  details.creator=options.creator||null; // Identity comes from the authenticated server session only.
    if(!/^[a-zA-Z0-9_-]{16,80}$/.test(key))fail('حدّث الصفحة ثم أعد إرسال الطلب؛ معرف المحاولة مطلوب.');
    // Ignore untrusted metadata when deciding whether this is the same request.
    const canonical={sender:details.sender,recipientName:details.recipientName,recipientPhone:details.recipientPhone,email:details.email,cityId:details.cityId,districtId:details.districtId,address:details.address,itemDescription:details.itemDescription,orderTotal:details.orderTotal,weightKg:details.weightKg,noOfBox:details.noOfBox,shipmentType:details.shipmentType,payment:'Prepaid'};
    const hash=crypto.createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
    const existing=db.prepare('SELECT * FROM checkout_meta WHERE owner_hash=? AND request_key=?').get(ownerHash,key);
    if(existing){if(existing.body_hash!==hash)fail('هذه المحاولة مرتبطة ببيانات أخرى؛ ابدأ طلبًا جديدًا.',409);const row=life.rowFor(existing.order_id);return {ok:true,orderId:row.id,orderNumber:life.number(row),state:row.state,reused:true};}
    await wallet.assertNewOrder();
    const cities=await torod.getCities();
    for(const party of [details.sender,{cityId:details.cityId,districtId:details.districtId}]){
      const city=cities.find(c=>Number(c.id)===party.cityId);if(!city)fail('اختر مدينة صحيحة.');
      const district=(await torod.getDistricts(party.cityId)).find(d=>Number(d.id)===party.districtId);if(!district)fail('الحي لا يتبع المدينة المحددة.');
      if(party===details.sender){party.city=city.name;party.district=district.name;}else{details.city=city.name;details.district=district.name;}
    }
    const reserved=db.transaction(()=>{
      const again=db.prepare('SELECT * FROM checkout_meta WHERE owner_hash=? AND request_key=?').get(ownerHash,key);
      if(again){if(again.body_hash!==hash)fail('معرف المحاولة مستخدم لطلب مختلف.',409);return {id:again.order_id,reused:true};}
      const id=options.orderChannel==='shop'?reserveShopOrderNumber():reserveOrderNumber();details.orderNumber=id;
      db.prepare("INSERT INTO customer_orders(id,owner_hash,details,warehouse,state) VALUES(?,?,?,'','order_creating')").run(id,ownerHash,JSON.stringify(details));
      db.prepare('INSERT INTO checkout_meta(order_id,owner_hash,request_key,body_hash) VALUES(?,?,?,?)').run(id,ownerHash,key,hash);
      if(options.allowedCouriers)db.prepare('INSERT INTO order_courier_rules(order_id,allowed) VALUES(?,?)').run(id,JSON.stringify(options.allowedCouriers));
      if(options.onReserved)options.onReserved(id);
      if(options.orderChannel==='shop'){db.prepare("UPDATE customer_orders SET state='created' WHERE id=?").run(id);db.prepare("UPDATE checkout_meta SET shipping_state='deferred' WHERE order_id=?").run(id);life.event(id,'shop_order_saved','customer');}else life.event(id,'order_creating','customer');return {id,reused:false};
    }).immediate();
    if(!reserved.reused&&options.orderChannel!=='shop')await life.locked(reserved.id,()=>life.prepareOrder(reserved.id,'customer'));
    const row=life.rowFor(reserved.id);
    return {ok:true,orderId:row.id,orderNumber:life.number(row),state:row.state,reused:reserved.reused};
}
function responseView(req,res,row){const result=customerView(row);if(!ownerHashes(req,res).includes(row.owner_hash)){const d=result.order;result.order={recipientName:d.recipientName,recipientPhone:d.recipientPhone,city:d.city,district:d.district,address:d.address,itemDescription:d.itemDescription,orderTotal:d.orderTotal,weightKg:d.weightKg,noOfBox:d.noOfBox,payment:'Prepaid'};if(result.result){result.result.awsLabel='';result.result.labelPending=false;}result.recipientOnly=true;}return result;}
function responseResult(req,res,row){return responseView(req,res,row).result;}
function mount(app, asyncH, applyPricing) {
  require('./telegram-checkout').mount(app,asyncH,{owned,ownerHashes});
  require('./waybill-links').mount(app,asyncH,{owned,ownerHashes});
  app.get('/api/session',(req,res)=>{owner(req,res,true);res.json({ok:true});});
  app.get('/api/orders', (req, res) => {
    const page=Math.max(1,Math.min(100000,Math.floor(Number(req.query.page)||1))),hashes=ownerHashes(req,res);
    const search=String(req.query.search||'').slice(0,100),status=String(req.query.status||''),params=[...hashes,...hashes];
    let where="(owner_hash IN (?,?) OR id IN (SELECT order_id FROM order_recipients WHERE owner_hash IN (?,?)))";
    if(search){where+=" AND (instr(lower(id),lower(?))>0 OR instr(lower(COALESCE(json_extract(details,'$.recipientName'),'')),lower(?))>0 OR instr(COALESCE(json_extract(result,'$.trackingId'),''),?)>0)";params.push(search,search,search);}
    const filters={payment:"state IN ('created','awaiting_payment','payment_failed','payment_expired')",issued:"state='shipped'",delivered:"lower(json_extract(result,'$.status')) IN ('delivered','تم التسليم')",review:"state IN ('order_creation_failed','order_creation_unknown','payment_review','shipping_failed','shipping_unknown','shipping_price_changed','refund_unknown')"};
    if(status){if(!filters[status])fail('اختر حالة من القائمة.');where+=' AND ('+filters[status]+')';}
    const rows=db.prepare('SELECT * FROM customer_orders WHERE '+where+' ORDER BY created_at DESC,rowid DESC LIMIT 50 OFFSET ?').all(...params,(page-1)*50);
    const total=db.prepare('SELECT count(*) n FROM customer_orders WHERE '+where).get(...params).n;
    res.json({ok:true,page,total,orders:rows.map(row=>responseView(req,res,row))});
  });
  app.get('/api/orders/:id/label', asyncH(async (req, res) => {
    const row = owned(req, res, req.params.id);
    if(!ownerHashes(req,res).includes(row.owner_hash))fail('البوليصة متاحة لصاحب الطلب من حسابه.',403);
    if (!row.result) fail('البوليصة غير متاحة.',404);
    const pdf = await require('./label').download(JSON.parse(row.result).awsLabel);
    res.set({'Content-Type':'application/pdf','Content-Disposition':'inline; filename=waybill.pdf','Cache-Control':'private, no-store','Content-Security-Policy':"sandbox; default-src 'none'"});res.send(pdf);
  }));
  app.get('/api/orders/:id', (req, res) => res.json({ ok: true, ...responseView(req,res,owned(req, res, req.params.id)) }));
  app.post('/api/orders/:id/progress',(req,res)=>{const row=owned(req,res,req.params.id);require('./checkout-progress').clientEvent(row,req.body);res.json({ok:true});});
  app.post('/api/orders', asyncH(async (req,res)=>{
    const role=req.body?.creatorRole||'sender';if(!['sender','recipient','broker'].includes(role))fail('اختر صفتك في الشحنة.');
    const account=require('./customer-auth').session(req);if(role==='broker'&&!account)fail('تحقق من جوال حساب الوسيط أولًا.',401);
    const input=require('./accounts').resolveSender(req,req.body||{}),details=validate(input);require('./customer-auth').assertSender(req,details.sender.phone);
    res.json(await createOrderFor(details,owner(req,res,true),req.get('Idempotency-Key')||'',{creator:account?{role,accountId:account.account_id,phone:account.phone}:null,allowedCouriers:account?require('./accounts').profile(account).allowedCouriers:[]}));
  }));
  app.post('/api/orders/:id/retry-creation',asyncH(async(req,res)=>{
    const row=owned(req,res,req.params.id);if(row.state!=='order_creation_failed')fail('لا يمكن تكرار إنشاء طلب غير محسوم.',409);
    await life.locked(row.id,()=>life.prepareOrder(row.id,'customer'));res.json({ok:true,...responseView(req,res,life.rowFor(row.id))});
  }));
  app.post('/api/orders/:id/sync',asyncH(async(req,res)=>{
    const row=owned(req,res,req.params.id);await life.sync(row.id,'customer',{fulfill:true});res.json({ok:true,...responseView(req,res,life.rowFor(row.id))});
  }));
  app.post('/api/orders/:id/cancel',(req,res)=>{owned(req,res,req.params.id);res.status(403).json({ok:false,error:'إلغاء الشحنة والاسترداد يتمان عن طريق إدارة المنصة.'});});
  app.post('/api/couriers', asyncH(async (req, res) => {
    const row = owned(req, res, req.body?.orderId);
    req.checkoutProgress={id:row.id,phase:'quotes'};
    if (row.state !== 'created' && !row.selected_quote) fail('الطلب غير جاهز لعرض شركات الشحن؛ حدّث حالته.',409);
    if (row.state !== 'created') {
      const stored = row.selected_quote ? [JSON.parse(row.selected_quote)] : JSON.parse(row.quotes || '[]');
      const approved = onlyAllowedCouriers(stored);
      if (!approved.length) fail('شركة هذا الطلب لم تعد متاحة للطلبات الجديدة. تابع حالة الطلب الحالي وتواصل مع الدعم قبل دفع أي مبلغ آخر.');
      return res.json({ ok: true, couriers: approved.map(publicQuote) });
    }
    const restriction=db.prepare('SELECT allowed FROM order_courier_rules WHERE order_id=?').get(row.id);
    const allowed=restriction?JSON.parse(restriction.allowed):[];
    const type=life.shipmentType(row);
    const list = onlyAllowedCouriers(applyPricing(await torod.courierPartners(life.meta(row).provider_order_id, row.warehouse, type),{weightKg:Number(JSON.parse(row.details).weightKg)})).filter(q=>!allowed.length||allowed.includes(String(q.partnerId)));
    if (!list.length) fail(type==='cold'?'لا توجد شركة مبردة تخدم هذا المسار حاليًا. جرّب النوع العادي أو تواصل مع الدعم.':type==='quick'?'لا توجد شركة توصيل سريع تخدم هذا المسار حاليًا. جرّب النوع العادي أو تواصل مع الدعم.':NO_ALLOWED_COURIERS_ERROR);

    const result = db.prepare("UPDATE customer_orders SET quotes=?,quote_expires=? WHERE id=? AND state='created'").run(JSON.stringify(list), Date.now() + 15 * 60_000, row.id);
    if (!result.changes) fail('تغيّرت حالة الطلب، حدّث الصفحة.', 409);
    require('./checkout-progress').record(row.id,'quotes_ready',{count:list.length},'system');
    const capacity=await wallet.available(row.id);
    res.json({ ok: true, couriers: list.map(q=>publicQuote({...q,available:wallet.cents(q.basePriceSar)<=capacity})) });
  }));
  app.post('/api/invoices/moyasar',asyncH(async(req,res)=>{
    const row=owned(req,res,req.body?.orderId);
    req.checkoutProgress={id:row.id,phase:'payment'};
    const result=await life.startPayment(row.id,req.body?.courierPartnerId,{renew:req.body?.renew===true,previousInvoiceId:req.body?.previousInvoiceId});
    res.json({ok:true,...result,...(result.alreadyShipped?{result:responseResult(req,res,life.rowFor(row.id))}:{})});
  }));
  // Embedded in-site payment (Moyasar.js + Payment Intents): no hosted
  // checkout redirect. The publishable key is public by design; the
  // secret key never leaves the server.
  app.get('/api/payments/moyasar/config',(req,res)=>{const key=gw.moyasarConfig().publishableKey;if(!key)fail('بوابة الدفع غير جاهزة؛ حاول لاحقًا.',503);res.json({ok:true,publishableKey:key});});
  app.post('/api/payments/moyasar/intent',asyncH(async(req,res)=>{
    const row=owned(req,res,req.body?.orderId);
    req.checkoutProgress={id:row.id,phase:'payment'};
    const result=await life.startIntentPayment(row.id,req.body?.courierPartnerId,{renew:req.body?.renew===true,previousPaymentId:req.body?.previousPaymentId});
    res.json({ok:true,...result,...(result.alreadyShipped?{result:responseResult(req,res,life.rowFor(row.id))}:{})});
  }));
  app.post('/api/payments/moyasar/:orderId/attach',asyncH(async(req,res)=>{
    const row=owned(req,res,req.params.orderId);
    await life.attachPayment(row.id,req.body?.paymentId);
    res.json({ok:true,...responseView(req,res,life.rowFor(row.id))});
  }));
  app.get('/api/invoices/moyasar/:id',asyncH(async(req,res)=>{
    const row=db.prepare('SELECT o.* FROM customer_orders o LEFT JOIN invoice_attempts i ON i.order_id=o.id WHERE (o.payment_id=? OR i.invoice_id=?) AND (o.owner_hash IN (?,?) OR o.id IN (SELECT order_id FROM order_recipients WHERE owner_hash IN (?,?)))').get(req.params.id,req.params.id,...ownerHashes(req,res),...ownerHashes(req,res));
    if(!row)fail('الدفع غير موجود أو لا يخص جلستك.',404);
    await life.sync(row.id,'customer');res.json({ok:true,id:req.params.id,...responseView(req,res,life.rowFor(row.id))});
  }));
  app.post('/api/ship',asyncH(async(req,res)=>{
    const row=owned(req,res,req.body?.orderId);
    if(!row.result && (req.body?.paymentId!==row.payment_id||req.body?.gateway!=='moyasar'||String(req.body?.courierPartnerId)!==String(JSON.parse(row.selected_quote||'{}').partnerId)))fail('بيانات الدفع أو شركة الشحن لا تطابق الطلب.');
    const result=await life.ship(row.id);res.json({ok:true,...responseResult(req,res,life.rowFor(row.id))});
  }));
  app.get('/api/shipments', (req, res) => {
    const rows = db.prepare(`SELECT s.*,json_extract(o.details,'$.orderNumber') order_number FROM shipments s JOIN customer_orders o ON o.id=s.order_id WHERE o.owner_hash IN (?,?) ORDER BY s.id DESC LIMIT 100`).all(...ownerHashes(req,res));
    res.json({ ok: true, shipments: rows.map(s => ({ id:s.id,order_id:s.order_id,order_number:s.order_number||s.order_id,tracking_id:s.tracking_id,courier_name:String(s.courier_name||'').replace(/torod|طرود/ig,'شركة الشحن'),recipient_name:s.recipient_name,recipient_phone:s.recipient_phone,price_sar:s.price_sar,payment:s.payment,status:s.status,aws_label:s.aws_label?`/api/orders/${encodeURIComponent(s.order_id)}/label`:'',tracking_url:'' })) });
  });
}
module.exports = { owner,ownerHashes,createOrderFor, mount, validate, paymentMatches, customerView, publicResult };
