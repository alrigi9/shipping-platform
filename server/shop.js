'use strict';
const crypto=require('node:crypto'),path=require('node:path'),fs=require('node:fs');
const {db,setSetting}=require('./db'),data=require('./shop-data'),{fail}=data;
const accounting=require('./shop-accounting'),operations=require('./shop-operations'),holds=require('./shop-holds');
const torod=require('./torod'),accounts=require('./accounts'),life=require('./lifecycle'),checkout=require('./checkout'),gw=require('./gateways');
const origin=()=>(process.env.PUBLIC_ORIGIN||'https://shipchat.app').replace(/\/$/,'')+'/shope';
const callbackUrl=id=>origin()+'/?order='+encodeURIComponent(id);
const infoKeys=['legalName','registrationNumber','supportEmail','productContents','usageInstructions','returnPolicy','terms','privacyPolicy'];
const publicInfo=s=>Object.fromEntries(infoKeys.map(k=>[k,s[k]||'']));
const products=()=>db.prepare('SELECT * FROM shop_products ORDER BY rowid').all();
const integer=(v,min,max,label)=>{const n=Number(v);if(!Number.isSafeInteger(n)||n<min||n>max)fail(label+' غير صحيح.');return n;};
const text=(v,max=120)=>String(v||'').trim().slice(0,max);
const defaultTrackingUrl='https://torod.co/ar/order/tracking/BceCBBya';
function trackingUrl(value){const url=String(value||defaultTrackingUrl).trim();if(!/^https:\/\/torod\.co\/ar\/order\/tracking\/[A-Za-z0-9]+$/.test(url))fail('أدخل رابط تتبع طرود الصحيح.');return url;}
function publicProduct(p){return {id:p.id,name:p.name,description:p.description,image:p.image,price:p.price,compareAt:p.compare_at||0,availability:holds.availability(p),active:!!p.active};}
function adminProduct(p){return {...publicProduct(p),stock:p.stock,weight:p.weight,version:p.version};}
function ready(){const s=data.settings();return !!(s.enabled&&s.warehouse&&s.sender&&products().some(p=>p.active&&p.weight>0));}
function cart(items,account){
 const held=account?holds.active(account.account_id):null,credit=held&&!held.order_id&&held.expires_at>Date.now()?JSON.parse(held.items):[];
 if(!Array.isArray(items)||!items.length||items.length>20)fail('اختر المنتجات والكميات.');
 const seen=new Set();let subtotal=0,grams=0;
 const lines=items.map(i=>{const p=db.prepare('SELECT * FROM shop_products WHERE id=?').get(String(i.id));const quantity=integer(i.quantity,1,100,'الكمية');if(!p||!p.active||p.weight<=0||seen.has(p.id))fail('أحد المنتجات غير متاح.');if(p.stock+(credit.find(i=>i.id===p.id)?.quantity||0)<quantity)fail('الكمية المطلوبة غير متاحة حاليًا؛ عدّل الكمية وحاول مجددًا.',409);seen.add(p.id);subtotal+=p.price*quantity;grams+=p.weight*quantity;return {id:p.id,name:p.name,quantity,price:p.price,weight:p.weight};}).sort((a,b)=>a.id.localeCompare(b.id));
 if(grams>30000)fail('وزن الطلب يتجاوز 30 كغ؛ قلّل الكمية.');
 return {lines,subtotal,weightKg:Math.max(.1,grams/1000)};
}
async function rate(c,cityId){
 const s=data.settings();if(!ready())fail('المتجر غير متاح للطلب حاليًا.',503);
 const city=(await torod.getCities()).find(c=>Number(c.id)===Number(cityId));if(!city)fail('اختر مدينة داخل السعودية.');
 const raw=await torod.quoteWithoutOrder({warehouse:s.warehouse,cityId:Number(city.id),weight:c.weightKg,orderTotal:c.subtotal/100,boxes:1});
 const q=require('./pricing').applyPricing(raw,{weightKg:c.weightKg}).find(q=>String(q.partnerId)==='1');
 if(!q||!Number.isFinite(q.priceSar)||q.priceSar<=0)fail('سمسا غير متاحة لهذا الطلب والمدينة حاليًا. لم يُخصم أي مبلغ.',422);
 return {q,shipping:Math.round(q.priceSar*100),city};
}
function fingerprint(body){return crypto.createHash('sha256').update(JSON.stringify({items:body.items,address:body.address})).digest('hex');}
async function create(account,body,key){
 if(!/^[a-zA-Z0-9_-]{16,80}$/.test(key||''))fail('حدّث الصفحة وأعد المحاولة.');
 const existing=db.prepare('SELECT s.* FROM checkout_meta m JOIN shop_orders s ON s.order_id=m.order_id WHERE m.owner_hash=? AND m.request_key=?').get(account.owner_hash,key);
 const hash=fingerprint(body);
 if(existing){if(existing.request_fingerprint!==hash)fail('هذه المحاولة مرتبطة بطلب آخر.',409);return view(existing.order_id);}
 const initialHold=holds.active(account.account_id);if(initialHold&&initialHold.expires_at<=Date.now())fail('انتهت مهلة الحجز؛ تحقق من التوفر والمتابعة.',409);
 const c=cart(body.items,account),address=await accounts.validateAddress({...body.address,phone:account.phone}),r=await rate(c,address.cityId),s=data.settings();
 const shipping=s.shippingIncluded?0:r.shipping,total=c.subtotal+shipping;if(total!==Number(body.expectedTotal))fail('تغيّر السعر. راجع الإجمالي الجديد قبل الدفع.',409);
 if(initialHold&&(initialHold.expires_at<=Date.now()||holds.active(account.account_id)?.id!==initialHold.id||holds.active(account.account_id)?.items!==initialHold.items))fail('انتهت مهلة الحجز؛ تحقق من التوفر والمتابعة.',409);
 const held=holds.reserve(account,body.items,cart);
 // Sender and warehouse are exclusively supplied by the store's server settings.
 const input={...accounts.senderBody(s.sender),recipientName:address.name,recipientPhone:address.phone,cityId:address.cityId,districtId:address.districtId,city:address.city,district:address.district,address:address.address,itemDescription:c.lines.map(i=>i.name+' × '+i.quantity).join('، ').slice(0,200),weightKg:c.weightKg,orderTotal:c.subtotal/100,noOfBox:1,shipmentType:'normal',payment:'Prepaid'};
 const result=await checkout.createOrderFor(input,account.owner_hash,key,{orderChannel:'shop',creator:{role:'recipient',accountId:account.account_id,phone:account.phone},allowedCouriers:['1'],onReserved:id=>{
  const expires=holds.attach(held,id,account.account_id,c.lines);
  for(const i of c.lines){const p=db.prepare('SELECT price,weight,active FROM shop_products WHERE id=?').get(i.id);if(!p?.active||p.price!==i.price||p.weight!==i.weight)fail('تغيّر المنتج؛ حدّث السعر قبل الدفع.',409);}
  db.prepare('INSERT INTO shop_orders(order_id,account_id,request_fingerprint,items,subtotal,shipping,shipping_quote,total,release_after) VALUES(?,?,?,?,?,?,?,?,?)').run(id,account.account_id,hash,JSON.stringify(c.lines),c.subtotal,shipping,r.shipping,total,expires);
  accounting.capture(id,c.lines,r.q);
  db.prepare('UPDATE customer_orders SET warehouse=?,quotes=?,quote_expires=? WHERE id=?').run(s.warehouse,JSON.stringify([r.q]),Date.now()+15*60000,id);
 }});
 return view(result.orderId);
}
function canEditAddress(id){const s=data.order(id),o=life.rowFor(id),m=life.meta(o);return !!(s&&s.inventory_state==='reserved'&&s.release_after>Date.now()&&!o.result&&!o.payment_id&&!m.cancel_requested&&['created','awaiting_payment','payment_failed','payment_expired'].includes(o.state)&&!db.prepare('SELECT 1 FROM invoice_attempts WHERE order_id=?').get(id));}
async function updateAddress(account,id,body){
 owned(account,id);
 return life.locked(id,async()=>{
  if(!canEditAddress(id))fail('لا يمكن تعديل العنوان بعد بدء الدفع أو انتهاء الحجز. حدّث حالة الطلب أو تواصل مع الدعم.',409);
  const s=data.order(id),o=life.rowFor(id),previous=JSON.parse(o.details),pending=db.prepare('SELECT payload FROM shop_address_updates WHERE order_id=?').get(id);
  const address=await accounts.validateAddress({...body.address,phone:account.phone});
  if(Number(body.expectedTotal)!==s.total)fail('حدّث الطلب وراجع إجماليه قبل التعديل.',409);
  // Persist the exact target before the provider write; retries can only repeat it.
  const target={recipientName:address.name,cityId:address.cityId,districtId:address.districtId,city:address.city,district:address.district,address:address.address};
  if(pending&&JSON.stringify(JSON.parse(pending.payload).target)!==JSON.stringify(target))fail('هناك تحديث عنوان غير محسوم. أعد حفظ العنوان المعروض أولًا.',409);
  const c={lines:JSON.parse(s.items),subtotal:s.subtotal,weightKg:previous.weightKg};
  const r=pending?JSON.parse(pending.payload).rate:await rate(c,address.cityId);
  // Preserve original commercial terms, even if admin changes store settings later.
  if(s.shipping!==0&&r.shipping!==s.shipping)fail('تغيّر سعر الشحن لهذه المدينة؛ لا يمكن تعديل إجمالي الطلب الحالي. تواصل مع الدعم.',409);
  if(!canEditAddress(id))fail('انتهت مهلة الحجز أثناء التعديل. حدّث حالة الطلب.',409);
  const next={...previous,...target};
  db.prepare('INSERT OR IGNORE INTO shop_address_updates(order_id,payload) VALUES(?,?)').run(id,JSON.stringify({target,rate:r}));
  try{if(life.meta(o).provider_order_id)await torod.updateOrder(life.meta(o).provider_order_id,next);}catch(e){life.event(id,'shop_address_update_pending','customer',{message:'لم يتأكد تحديث عنوان التوصيل لدى المزود'});throw e;}
  db.transaction(()=>{
   db.prepare('UPDATE customer_orders SET details=?,quotes=?,selected_quote=NULL,quote_expires=? WHERE id=?').run(JSON.stringify(next),JSON.stringify([r.q]),Date.now()+15*60000,id);
   db.prepare('UPDATE shop_orders SET shipping_quote=? WHERE order_id=?').run(r.shipping,id);
   const snapshot=db.prepare('SELECT details FROM shop_cost_snapshots WHERE order_id=?').get(id);if(snapshot){const cost=JSON.parse(snapshot.details);cost.shippingQuoted=Math.round(r.q.basePriceSar*100);db.prepare('UPDATE shop_cost_snapshots SET details=? WHERE order_id=?').run(JSON.stringify(cost),id);}
   db.prepare('DELETE FROM shop_address_updates WHERE order_id=?').run(id);life.event(id,'shop_address_updated','customer');
  }).immediate();
  return view(id);
 });
}
function owned(account,id){const s=data.order(String(id));if(!s||s.account_id!==account.account_id)fail('الطلب غير موجود في حسابك.',404);return s;}
function view(id,admin=false){const s=data.order(id),o=life.rowFor(id),m=life.meta(o),result=JSON.parse(o.result||'null'),address=JSON.parse(o.details);
 const status=result?'shipped':['refund_requested','refund_processing','refund_unknown','partially_refunded','refunded','payment_review'].includes(o.state)?o.state:m.payment_state==='paid'?'paid':s.inventory_state==='released'?'cancelled':o.state;
 const pendingAddress=db.prepare('SELECT payload FROM shop_address_updates WHERE order_id=?').get(id),deliveryQuote=JSON.parse(o.selected_quote||'null')||JSON.parse(o.quotes||'[]')[0];
 return {id,status,canEditAddress:canEditAddress(id),addressUpdatePending:!!pendingAddress,pendingAddress:pendingAddress?JSON.parse(pendingAddress.payload).target:null,days:deliveryQuote?.days,deliveryTime:deliveryQuote?.deliveryTime,reservationExpiresAt:s.release_after,serverNow:Date.now(),items:JSON.parse(s.items),subtotal:s.subtotal,shipping:s.shipping,total:s.total,taxBreakdown:accounting.customerTotals(id),inventory:s.inventory_state,createdAt:s.created_at,paymentStatus:m.payment_state,trackingId:result?.trackingId||'',trackingStatusAr:result?.statusAr||'',trackingStatus:result?.status||'',address:{name:address.recipientName,cityId:address.cityId,districtId:address.districtId,city:address.city,district:address.district,address:address.address},...(admin?{operation:operations.description(id),accounting:accounting.calculate(id),shippingQuote:s.shipping_quote,shippingCost:Math.round(Number(JSON.parse(o.selected_quote||o.quotes||'[]')?.basePriceSar??JSON.parse(o.quotes||'[]')[0]?.basePriceSar??0)*100),phone:address.recipientPhone,approved:!!s.approved,releaseAfter:s.release_after,lifecycle:life.details(o,{admin:true})}:{})};
}
// Release stock only after every known payment attempt is confirmed terminal.
// An unavailable provider, ambiguous request or consumed intent keeps its reservation.
async function releaseExpired(id,force=false){
 return life.locked(id,async()=>{
  const s=data.order(id);if(!s||s.inventory_state!=='reserved'||(!force&&s.release_after>Date.now()))return false;
  const o=life.rowFor(id);if(o.result||['shipping','shipping_unknown','order_review'].includes(o.state))return false;
  if(o.payment_id){const summary=await life.refreshPayments(o,'shop');if(summary.canShip||!['failed','expired','canceled','voided'].includes(summary.state))return false;}
  const attempts=db.prepare('SELECT * FROM invoice_attempts WHERE order_id=?').all(id);
  for(const a of attempts){
   if(a.invoice_id)continue;
   if(a.status==='rejected')continue;
   if(!a.intent_id)return false;
   let remote=await gw.getMoyasarIntent(a.intent_id);
   if(remote.id!==a.intent_id||remote.amount!==s.total||remote.currency!=='SAR')return false;
   if(remote.status==='created'&&Number.isFinite(Date.parse(remote.expires_at))&&Date.parse(remote.expires_at)<Date.now()-60000)continue;
   if(['created','initiated'].includes(remote.status)){await gw.cancelMoyasarIntent(a.intent_id);remote=await gw.getMoyasarIntent(a.intent_id);}
   if(!['canceled','cancelled','expired'].includes(remote.status))return false;
  }
  db.prepare('UPDATE checkout_meta SET cancel_requested=1 WHERE order_id=?').run(id);life.state(id,'cancelled','shop');require('./wallet').release(id);return data.release(id);
 });
}
async function reconcileAccount(account){holds.expireDrafts();const pending=db.prepare("SELECT order_id FROM shop_orders WHERE account_id=? AND inventory_state='reserved' AND release_after<=? LIMIT 5").all(account.account_id,Date.now());for(const r of pending){try{await releaseExpired(r.order_id);}catch{/* Ambiguous payment retains its units. */}}return holds.active(account.account_id)||db.prepare("SELECT order_id AS id,order_id,items,release_after AS expires_at FROM shop_orders WHERE account_id=? AND inventory_state='reserved' ORDER BY created_at DESC LIMIT 1").get(account.account_id);}
async function tick(){holds.expireDrafts();const rows=db.prepare("SELECT s.order_id FROM shop_orders s LEFT JOIN shop_expiry_checks c ON c.order_id=s.order_id WHERE s.inventory_state='reserved' AND s.release_after<=? AND COALESCE(c.next_check,0)<=? ORDER BY COALESCE(c.next_check,0),s.release_after LIMIT 20").all(Date.now(),Date.now());for(const r of rows){try{await releaseExpired(r.order_id);}catch{/* Keep stock until payment is resolved. */}finally{db.prepare('INSERT INTO shop_expiry_checks VALUES(?,?) ON CONFLICT(order_id) DO UPDATE SET next_check=excluded.next_check').run(r.order_id,Date.now()+60000);}}}
function taxBreakdown(subtotal,shipping){return data.settings().taxIncluded?require('../public/shop/pricing').breakdown(subtotal,shipping,accounting.settings().vatRateBps):null;}
function mount(app,asyncH){
 app.use('/api/shop',require('./limits')(3000,60000,12000));
 app.get('/api/shop/catalog',(req,res)=>{holds.expireDrafts();const s=data.settings();res.json({ok:true,enabled:ready(),title:s.title,description:s.description,supportPhone:s.supportPhone,applePay:!!s.applePay,shippingIncluded:!!s.shippingIncluded,taxIncluded:!!s.taxIncluded,vatRateBps:s.taxIncluded?accounting.settings().vatRateBps:null,information:publicInfo(s),carrier:'SMSA',products:products().filter(p=>p.active).map(publicProduct)});});
 app.use('/api/shop',(req,res,next)=>{try{req.shopAccount=accounts.current(req);next();}catch(e){next(e);}});
 // Verified buyers have independent limits even behind a shared mobile/NAT address.
 app.use('/api/shop',require('./limits')(60,60000,6000,req=>req.shopAccount.account_id));
 app.get('/api/shop/hold',asyncH(async(req,res)=>res.json({ok:true,hold:holds.view(await reconcileAccount(req.shopAccount)),serverNow:Date.now()})));
 app.post('/api/shop/hold',asyncH(async(req,res)=>{if(!ready())fail('المتجر غير متاح للطلب حاليًا.',503);await reconcileAccount(req.shopAccount);const h=holds.reserve(req.shopAccount,req.body?.items,cart);res.json({ok:true,hold:holds.view(h),serverNow:Date.now()});}));
 app.post('/api/shop/quote',asyncH(async(req,res)=>{const c=cart(req.body?.items,req.shopAccount),r=await rate(c,req.body?.cityId);res.json({ok:true,subtotal:c.subtotal,shipping:data.settings().shippingIncluded?0:r.shipping,total:c.subtotal+(data.settings().shippingIncluded?0:r.shipping),taxBreakdown:taxBreakdown(c.subtotal,data.settings().shippingIncluded?0:r.shipping),days:r.q.days,deliveryTime:r.q.deliveryTime});}));
 app.post('/api/shop/orders',asyncH(async(req,res)=>res.json({ok:true,order:await create(req.shopAccount,req.body||{},req.get('Idempotency-Key'))})));
 app.get('/api/shop/orders',(req,res)=>res.json({ok:true,orders:db.prepare('SELECT order_id FROM shop_orders WHERE account_id=? ORDER BY created_at DESC LIMIT 50').all(req.shopAccount.account_id).map(r=>view(r.order_id))}));
 app.get('/api/shop/orders/:id',(req,res)=>{owned(req.shopAccount,req.params.id);res.json({ok:true,order:view(req.params.id)});});
 app.post('/api/shop/orders/:id/sync',asyncH(async(req,res)=>{owned(req.shopAccount,req.params.id);await life.sync(req.params.id,'shop');res.json({ok:true,order:view(req.params.id)});}));
 app.post('/api/shop/orders/:id/address',asyncH(async(req,res)=>res.json({ok:true,order:await updateAddress(req.shopAccount,req.params.id,req.body||{})})));
 app.post('/api/shop/orders/:id/intent',asyncH(async(req,res)=>{owned(req.shopAccount,req.params.id);res.json({ok:true,...await life.startIntentPayment(req.params.id,'1',{renew:req.body?.renew===true,previousPaymentId:req.body?.previousPaymentId},'shop')});}));
 app.post('/api/shop/orders/:id/attach',asyncH(async(req,res)=>{owned(req.shopAccount,req.params.id);await life.attachPayment(req.params.id,req.body?.paymentId,'shop');res.json({ok:true,order:view(req.params.id)});}));
}
function adminRoutes(app,asyncH){
 accounting.routes(app);
 app.get('/api/admin/shop',(req,res)=>res.json({ok:true,settings:data.settings(),inventory:holds.metrics(),products:products().map(adminProduct)}));
 app.get('/api/admin/shop/pickups',asyncH(async(req,res)=>res.json({ok:true,pickups:await torod.pickupLocations()})));
 app.post('/api/admin/shop/settings',asyncH(async(req,res)=>{
  const b=req.body||{},s={enabled:b.enabled===true,title:text(b.title,80),description:text(b.description,250),supportPhone:text(b.supportPhone,20),applePay:b.applePay===true,shippingIncluded:b.shippingIncluded===true,taxIncluded:b.taxIncluded===true};for(const k of infoKeys)s[k]=text(b[k]??data.settings()[k],['legalName','registrationNumber','supportEmail'].includes(k)?200:5000);if(!s.title)fail('أدخل اسم المتجر.');s.trackingUrl=trackingUrl(b.trackingUrl??data.settings().trackingUrl);s.holdMinutes=integer(b.holdMinutes??data.settings().holdMinutes,1,30,'مدة الحجز بالدقائق');
  if(b.warehouse){if((b.warehouse!==data.settings().warehouse||!data.settings().sender)&&!(await torod.pickupLocations()).some(p=>p.warehouse===b.warehouse))fail('اختر مستودعًا مسجلًا.');s.sender=await accounts.validateAddress(b.sender||{});s.warehouse=b.warehouse;}
  if(s.enabled&&(!s.warehouse||!products().some(p=>p.active&&p.weight>0&&(p.stock>0||data.settings().enabled))))fail('أكمل المستودع ومنتجًا متاحًا للبيع قبل فتح المتجر.');
  setSetting('shop_settings',JSON.stringify(s));res.json({ok:true,settings:s});
 }));
 app.post('/api/admin/shop/products',(req,res)=>{
  const b=req.body||{},id=b.id?String(b.id):crypto.randomUUID(),old=db.prepare('SELECT * FROM shop_products WHERE id=?').get(id);
  if(b.id&&!old)fail('المنتج غير موجود.',404);if(old&&Number(b.version)!==old.version)fail('تغيّر المخزون أو المنتج؛ حدّث البيانات قبل الحفظ.',409);
  if(!old&&products().length>=20)fail('الحد الحالي 20 منتجًا.');
  const name=text(b.name),description=text(b.description,600),image=String(b.image||'');
  if(!name)fail('أدخل اسم المنتج.');if(image&&image!=='/shop/bundle.jpg'&&!/^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/=]{1,700000}$/.test(image))fail('ارفع صورة PNG أو JPEG أو WebP صغيرة.');
  const price=integer(b.price,100,1000000,'السعر بالهللة'),weight=integer(b.weight,0,30000,'الوزن بالغرام'),stock=integer(b.stock,0,100000,'المخزون');const compareAt=integer(b.compareAt??old?.compare_at??0,0,1000000,'السعر السابق');if(compareAt&&compareAt<=price)fail('السعر السابق يجب أن يكون أعلى من سعر البيع، أو اتركه فارغًا.');if(b.active&&weight===0&&stock>0)fail('حدد الوزن قبل تفعيل المنتج.');
  if(old)db.prepare('UPDATE shop_products SET name=?,description=?,image=?,price=?,compare_at=?,weight=?,stock=?,active=?,version=version+1 WHERE id=?').run(name,description,image,price,compareAt,weight,stock,b.active?1:0,id);
  else db.prepare('INSERT INTO shop_products(id,name,description,image,price,compare_at,weight,stock,active) VALUES(?,?,?,?,?,?,?,?,?)').run(id,name,description,image,price,compareAt,weight,stock,b.active?1:0);
  res.json({ok:true,productId:id,products:products().map(adminProduct),inventory:holds.metrics()});
 });
 app.get('/api/admin/shop/alerts',(req,res)=>res.json({ok:true,...require('./shop-alerts').report(req.query.since)}));
 app.post('/api/admin/shop/alerts/settings',(req,res)=>res.json({ok:true,settings:require('./shop-alerts').save(req.body||{})}));
 app.get('/api/admin/shop/orders',(req,res)=>{const r=operations.list(req.query);res.json({ok:true,page:r.page,pageSize:r.pageSize,summary:r.summary,total:r.total,boxes:r.boxes,orders:r.ids.map(id=>view(id,true))});});
 app.post('/api/admin/shop/orders/bulk',asyncH(async(req,res)=>res.json({ok:true,results:await operations.bulk(req.body||{},req.adminActor||'admin')})));
 app.post('/api/admin/shop/orders/labels',asyncH(async(req,res)=>{const {pdf,versions}=await operations.print(req.body?.ids,req.adminActor||'admin',{withVersions:true});res.set({'X-Shop-Print-Versions':JSON.stringify(versions),'Content-Type':'application/pdf','Content-Disposition':'attachment; filename=shipchat-waybills.pdf','Cache-Control':'private, no-store','Content-Security-Policy':"sandbox; default-src 'none'"}).send(pdf);}));
 app.post('/api/admin/shop/orders/:id/prepare',asyncH(async(req,res)=>{await operations.issue(req.params.id,req.body?.version);res.json({ok:true,order:view(req.params.id,true)});}));
 app.post('/api/admin/shop/orders/:id/release',asyncH(async(req,res)=>res.json({ok:true,released:await releaseExpired(req.params.id,true)})));
}
function send(req,res){res.set('Cache-Control','no-store').sendFile(path.join(__dirname,'../public/shop/index.html'));}
function sendTracking(req,res){const url=trackingUrl(data.settings().trackingUrl);res.set('Cache-Control','no-store').type('html').send(fs.readFileSync(path.join(__dirname,'../public/shop/tracking.html'),'utf8').replaceAll(defaultTrackingUrl,url));}
module.exports={mount,adminRoutes,send,sendTracking,create,view,rate,cart,releaseExpired,tick,callbackUrl,updateAddress};
