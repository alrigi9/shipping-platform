'use strict';
const crypto=require('node:crypto'),path=require('node:path'),fs=require('node:fs');
const {db,setSetting}=require('./db'),data=require('./shop-data'),{fail}=data;
const accounting=require('./shop-accounting');
const torod=require('./torod'),accounts=require('./accounts'),life=require('./lifecycle'),checkout=require('./checkout'),gw=require('./gateways');
const origin=()=>(process.env.PUBLIC_ORIGIN||'https://shipchat.app').replace(/\/$/,'')+'/shope';
const callbackUrl=id=>origin()+'/?order='+encodeURIComponent(id);
const products=()=>db.prepare('SELECT * FROM shop_products ORDER BY rowid').all();
const integer=(v,min,max,label)=>{const n=Number(v);if(!Number.isSafeInteger(n)||n<min||n>max)fail(label+' غير صحيح.');return n;};
const text=(v,max=120)=>String(v||'').trim().slice(0,max);
const defaultTrackingUrl='https://torod.co/ar/order/tracking/BceCBBya';
function trackingUrl(value){const url=String(value||defaultTrackingUrl).trim();if(!/^https:\/\/torod\.co\/ar\/order\/tracking\/[A-Za-z0-9]+$/.test(url))fail('أدخل رابط تتبع طرود الصحيح.');return url;}
function publicProduct(p){return {id:p.id,name:p.name,description:p.description,image:p.image,price:p.price,stock:p.stock,active:!!p.active,weight:p.weight,version:p.version};}
function ready(){const s=data.settings();return !!(s.enabled&&s.warehouse&&s.sender&&products().some(p=>p.active&&p.weight>0&&p.stock>0));}
function cart(items){
 if(!Array.isArray(items)||!items.length||items.length>20)fail('اختر المنتجات والكميات.');
 const seen=new Set();let subtotal=0,grams=0;
 const lines=items.map(i=>{const p=db.prepare('SELECT * FROM shop_products WHERE id=?').get(String(i.id));const quantity=integer(i.quantity,1,100,'الكمية');if(!p||!p.active||p.weight<=0||seen.has(p.id))fail('أحد المنتجات غير متاح.');if(p.stock<quantity)fail('الكمية المتاحة من '+p.name+' هي '+p.stock+'.',409);seen.add(p.id);subtotal+=p.price*quantity;grams+=p.weight*quantity;return {id:p.id,name:p.name,quantity,price:p.price,weight:p.weight};}).sort((a,b)=>a.id.localeCompare(b.id));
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
 const c=cart(body.items),address=await accounts.validateAddress({...body.address,phone:account.phone}),r=await rate(c,address.cityId),s=data.settings();
 const shipping=s.shippingIncluded?0:r.shipping,total=c.subtotal+shipping;if(total!==Number(body.expectedTotal))fail('تغيّر السعر. راجع الإجمالي الجديد قبل الدفع.',409);
 // Sender and warehouse are exclusively supplied by the store's server settings.
 const input={...accounts.senderBody(s.sender),recipientName:address.name,recipientPhone:address.phone,cityId:address.cityId,districtId:address.districtId,city:address.city,district:address.district,address:address.address,itemDescription:c.lines.map(i=>i.name+' × '+i.quantity).join('، ').slice(0,200),weightKg:c.weightKg,orderTotal:c.subtotal/100,noOfBox:1,shipmentType:'normal',payment:'Prepaid'};
 const result=await checkout.createOrderFor(input,account.owner_hash,key,{creator:{role:'recipient',accountId:account.account_id,phone:account.phone},allowedCouriers:['1'],onReserved:id=>{
  for(const i of c.lines){const changed=db.prepare('UPDATE shop_products SET stock=stock-?,version=version+1 WHERE id=? AND active=1 AND stock>=? AND price=? AND weight=?').run(i.quantity,i.id,i.quantity,i.price,i.weight);if(!changed.changes)fail('تغير مخزون المنتجات أو سعرها؛ حدّث الصفحة.',409);}
  db.prepare('INSERT INTO shop_orders(order_id,account_id,request_fingerprint,items,subtotal,shipping,shipping_quote,total,release_after) VALUES(?,?,?,?,?,?,?,?,?)').run(id,account.account_id,hash,JSON.stringify(c.lines),c.subtotal,shipping,r.shipping,total,Date.now()+30*60000);
  accounting.capture(id,c.lines,r.q);
  db.prepare('UPDATE customer_orders SET warehouse=?,quotes=?,quote_expires=? WHERE id=?').run(s.warehouse,JSON.stringify([r.q]),Date.now()+15*60000,id);
 }});
 return view(result.orderId);
}
function owned(account,id){const s=data.order(String(id));if(!s||s.account_id!==account.account_id)fail('الطلب غير موجود في حسابك.',404);return s;}
function view(id,admin=false){const s=data.order(id),o=life.rowFor(id),m=life.meta(o),result=JSON.parse(o.result||'null'),address=JSON.parse(o.details);
 const status=result?'shipped':['refund_requested','refund_processing','refund_unknown','partially_refunded','refunded','payment_review'].includes(o.state)?o.state:m.payment_state==='paid'?'paid':s.inventory_state==='released'?'cancelled':o.state;
 return {id,status,items:JSON.parse(s.items),subtotal:s.subtotal,shipping:s.shipping,total:s.total,inventory:s.inventory_state,createdAt:s.created_at,paymentStatus:m.payment_state,trackingId:result?.trackingId||'',trackingStatus:result?.status||'',address:{name:address.recipientName,city:address.city,district:address.district,address:address.address},...(admin?{accounting:accounting.calculate(id),shippingQuote:s.shipping_quote,shippingCost:Math.round(Number(JSON.parse(o.selected_quote||o.quotes||'[]')?.basePriceSar??JSON.parse(o.quotes||'[]')[0]?.basePriceSar??0)*100),phone:address.recipientPhone,approved:!!s.approved,releaseAfter:s.release_after,lifecycle:life.details(o,{admin:true})}:{})};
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
async function tick(){const rows=db.prepare("SELECT order_id FROM shop_orders WHERE inventory_state='reserved' AND release_after<=? LIMIT 10").all(Date.now());for(const r of rows){try{await releaseExpired(r.order_id);}catch{/* Keep stock reserved until provider confirmation. */}}}
function mount(app,asyncH){
 app.use('/api/shop',require('./limits')(60,60000,600));
 app.get('/api/shop/catalog',(req,res)=>{const s=data.settings();res.json({ok:true,enabled:ready(),title:s.title,description:s.description,supportPhone:s.supportPhone,applePay:!!s.applePay,shippingIncluded:!!s.shippingIncluded,taxIncluded:!!s.taxIncluded,carrier:'SMSA',products:products().filter(p=>p.active).map(publicProduct)});});
 app.use('/api/shop',(req,res,next)=>{try{req.shopAccount=accounts.current(req);next();}catch(e){next(e);}});
 app.post('/api/shop/quote',asyncH(async(req,res)=>{const c=cart(req.body?.items),r=await rate(c,req.body?.cityId);res.json({ok:true,subtotal:c.subtotal,shipping:data.settings().shippingIncluded?0:r.shipping,total:c.subtotal+(data.settings().shippingIncluded?0:r.shipping),days:r.q.days,deliveryTime:r.q.deliveryTime});}));
 app.post('/api/shop/orders',asyncH(async(req,res)=>res.json({ok:true,order:await create(req.shopAccount,req.body||{},req.get('Idempotency-Key'))})));
 app.get('/api/shop/orders',(req,res)=>res.json({ok:true,orders:db.prepare('SELECT order_id FROM shop_orders WHERE account_id=? ORDER BY created_at DESC LIMIT 50').all(req.shopAccount.account_id).map(r=>view(r.order_id))}));
 app.get('/api/shop/orders/:id',(req,res)=>{owned(req.shopAccount,req.params.id);res.json({ok:true,order:view(req.params.id)});});
 app.post('/api/shop/orders/:id/sync',asyncH(async(req,res)=>{owned(req.shopAccount,req.params.id);await life.sync(req.params.id,'shop');res.json({ok:true,order:view(req.params.id)});}));
 app.post('/api/shop/orders/:id/intent',asyncH(async(req,res)=>{owned(req.shopAccount,req.params.id);res.json({ok:true,...await life.startIntentPayment(req.params.id,'1',{renew:req.body?.renew===true,previousPaymentId:req.body?.previousPaymentId},'shop')});}));
 app.post('/api/shop/orders/:id/attach',asyncH(async(req,res)=>{owned(req.shopAccount,req.params.id);await life.attachPayment(req.params.id,req.body?.paymentId,'shop');res.json({ok:true,order:view(req.params.id)});}));
}
function adminRoutes(app,asyncH){
 accounting.routes(app);
 app.get('/api/admin/shop',(req,res)=>res.json({ok:true,settings:data.settings(),products:products().map(publicProduct)}));
 app.get('/api/admin/shop/pickups',asyncH(async(req,res)=>res.json({ok:true,pickups:await torod.pickupLocations()})));
 app.post('/api/admin/shop/settings',asyncH(async(req,res)=>{
  const b=req.body||{},s={enabled:b.enabled===true,title:text(b.title,80),description:text(b.description,250),supportPhone:text(b.supportPhone,20),applePay:b.applePay===true,shippingIncluded:b.shippingIncluded===true,taxIncluded:b.taxIncluded===true};if(!s.title)fail('أدخل اسم المتجر.');s.trackingUrl=trackingUrl(b.trackingUrl??data.settings().trackingUrl);
  if(b.warehouse){if((b.warehouse!==data.settings().warehouse||!data.settings().sender)&&!(await torod.pickupLocations()).some(p=>p.warehouse===b.warehouse))fail('اختر مستودعًا مسجلًا.');s.sender=await accounts.validateAddress(b.sender||{});s.warehouse=b.warehouse;}
  if(s.enabled&&(!s.warehouse||!products().some(p=>p.active&&p.stock>0&&p.weight>0)))fail('أكمل المستودع ومنتجًا متاحًا للبيع قبل فتح المتجر.');
  setSetting('shop_settings',JSON.stringify(s));res.json({ok:true,settings:s});
 }));
 app.post('/api/admin/shop/products',(req,res)=>{
  const b=req.body||{},id=b.id?String(b.id):crypto.randomUUID(),old=db.prepare('SELECT * FROM shop_products WHERE id=?').get(id);
  if(b.id&&!old)fail('المنتج غير موجود.',404);if(old&&Number(b.version)!==old.version)fail('تغيّر المخزون أو المنتج؛ حدّث البيانات قبل الحفظ.',409);
  if(!old&&products().length>=20)fail('الحد الحالي 20 منتجًا.');
  const name=text(b.name),description=text(b.description,600),image=String(b.image||'');
  if(!name)fail('أدخل اسم المنتج.');if(image&&image!=='/shop/bundle.jpg'&&!/^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/=]{1,700000}$/.test(image))fail('ارفع صورة PNG أو JPEG أو WebP صغيرة.');
  const price=integer(b.price,100,1000000,'السعر بالهللة'),weight=integer(b.weight,0,30000,'الوزن بالغرام'),stock=integer(b.stock,0,100000,'المخزون');if(b.active&&weight===0&&stock>0)fail('حدد الوزن قبل تفعيل المنتج.');
  if(old)db.prepare('UPDATE shop_products SET name=?,description=?,image=?,price=?,weight=?,stock=?,active=?,version=version+1 WHERE id=?').run(name,description,image,price,weight,stock,b.active?1:0,id);
  else db.prepare('INSERT INTO shop_products(id,name,description,image,price,weight,stock,active) VALUES(?,?,?,?,?,?,?,?)').run(id,name,description,image,price,weight,stock,b.active?1:0);
  res.json({ok:true,products:products().map(publicProduct)});
 });
 app.get('/api/admin/shop/orders',(req,res)=>{const page=integer(req.query.page||1,1,100000,'الصفحة'),q='%'+text(req.query.search,100)+'%';const where="FROM shop_orders s JOIN customer_orders o ON o.id=s.order_id WHERE s.order_id LIKE ? OR json_extract(o.details,'$.recipientPhone') LIKE ? OR json_extract(o.details,'$.recipientName') LIKE ?";const args=[q,q,q];res.json({ok:true,page,total:db.prepare('SELECT count(*) n '+where).get(...args).n,orders:db.prepare('SELECT s.order_id '+where+' ORDER BY s.created_at DESC,s.order_id DESC LIMIT 20 OFFSET ?').all(...args,(page-1)*20).map(r=>view(r.order_id,true))});});
 app.post('/api/admin/shop/orders/:id/prepare',asyncH(async(req,res)=>{if(!data.order(req.params.id))fail('الطلب غير موجود.',404);await life.sync(req.params.id,'admin');if(life.meta(life.rowFor(req.params.id)).payment_state!=='paid')fail('انتظر تأكيد الدفع أولًا.');db.prepare('UPDATE shop_orders SET approved=1 WHERE order_id=?').run(req.params.id);await life.ship(req.params.id,'admin');res.json({ok:true,order:view(req.params.id,true)});}));
 app.post('/api/admin/shop/orders/:id/release',asyncH(async(req,res)=>res.json({ok:true,released:await releaseExpired(req.params.id,true)})));
}
function send(req,res){res.set('Cache-Control','no-store').sendFile(path.join(__dirname,'../public/shop/index.html'));}
function sendTracking(req,res){const url=trackingUrl(data.settings().trackingUrl);res.set('Cache-Control','no-store').type('html').send(fs.readFileSync(path.join(__dirname,'../public/shop/tracking.html'),'utf8').replaceAll(defaultTrackingUrl,url));}
module.exports={mount,adminRoutes,send,sendTracking,create,view,rate,cart,releaseExpired,tick,callbackUrl};
