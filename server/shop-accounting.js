'use strict';
// All stored monetary inputs are integers. Purchase unit costs retain four
// decimals; rounding to halalas occurs only after multiplying the full line.
const {db,getSetting,setSetting}=require('./db');
const {range}=require('./customer-ranking');
const fail=(message,status=400)=>{throw Object.assign(new Error(message),{status});};
db.exec(`
CREATE TABLE IF NOT EXISTS shop_product_costs(product_id TEXT PRIMARY KEY REFERENCES shop_products(id),details TEXT NOT NULL,version INTEGER NOT NULL DEFAULT 1);
CREATE TABLE IF NOT EXISTS shop_cost_snapshots(order_id TEXT PRIMARY KEY REFERENCES shop_orders(order_id),details TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS shop_cost_reconciliations(order_id TEXT PRIMARY KEY REFERENCES shop_orders(order_id),details TEXT NOT NULL,version INTEGER NOT NULL DEFAULT 1,updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS shop_cost_history(id INTEGER PRIMARY KEY,scope TEXT NOT NULL,target TEXT NOT NULL,actor TEXT NOT NULL,details TEXT NOT NULL,created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE INDEX IF NOT EXISTS shop_cost_history_target ON shop_cost_history(scope,target,id);
`);
const parse=(v,fallback=null)=>{try{return JSON.parse(v)||fallback;}catch{return fallback;}};
function integer(v,max=1000000000){if(typeof v!=='number'||!Number.isSafeInteger(v)||v<0||v>max)fail('القيم المالية يجب أن تكون أعدادًا صحيحة غير سالبة.');return v;}
const nullable=(v,max)=>v==null||v===''?null:integer(v,max);
function round(n,d){n=BigInt(n);d=BigInt(d);const sign=n<0n?-1n:1n;n=n<0n?-n:n;const value=Number(sign*((n+d/2n)/d));if(!Number.isSafeInteger(value))fail('القيمة تتجاوز دقة الحساب المسموحة.');return value;}
function add(a,b){const n=Number(BigInt(a)+BigInt(b));if(!Number.isSafeInteger(n))fail('إجمالي التقرير كبير جدًا؛ اختر فترة أقصر.');return n;}
function sar(v){if(v==null||v==='')return null;const s=String(v);if(!/^\d+(\.\d{1,4})?$/.test(s))return null;const [a,b='']=s.split('.');const n=BigInt(a)*10000n+BigInt(b.padEnd(4,'0'));return round(n,100);}
function history(scope,target,actor,details){db.prepare('INSERT INTO shop_cost_history(scope,target,actor,details) VALUES(?,?,?,?)').run(scope,target,actor,JSON.stringify(details));}
function settings(){return {budget:null,version:0,vatRateBps:null,orderPackaging4:null,otherPerOrder4:null,feeTaxBps:null,feeTaxIncluded:true,fees:{mada:null,visa:null,mastercard:null},...parse(getSetting('shop_accounting'),{})};}
function saveSettings(body,actor='admin'){
 return db.transaction(()=>{
  const old=settings();if(body.version!==old.version)fail('تغيرت إعدادات التكاليف؛ حدّث الصفحة.',409);
  const fees={};for(const n of ['mada','visa','mastercard']){const f=body.fees?.[n];fees[n]=f==null?null:{percentBps:integer(f.percentBps,10000),fixedHalalas:integer(f.fixedHalalas,100000)};}
  const inputBudget=body.budget===undefined?old.budget:body.budget;
  const budget=inputBudget==null?null:{shippingHalalas:integer(inputBudget.shippingHalalas,10000000),firstFeeHalalas:integer(inputBudget.firstFeeHalalas,100000),additionalFeeHalalas:integer(inputBudget.additionalFeeHalalas,100000)};
  const s={budget,version:old.version+1,vatRateBps:nullable(body.vatRateBps,10000),orderPackaging4:nullable(body.orderPackaging4),otherPerOrder4:nullable(body.otherPerOrder4),feeTaxIncluded:body.feeTaxIncluded===true,feeTaxBps:nullable(body.feeTaxBps,10000),fees};
  if(!s.feeTaxIncluded&&Object.values(fees).some(Boolean)&&s.feeTaxBps==null)fail('حدد ضريبة رسوم البوابة أو اختر أن الرسوم شاملة الضريبة.');
  setSetting('shop_accounting',JSON.stringify(s));history('settings','shop',actor,s);return s;
 }).immediate();
}
function product(id){const r=db.prepare('SELECT * FROM shop_product_costs WHERE product_id=?').get(id);return r?{...parse(r.details),version:r.version}:{version:0,components:id==='three-flavour-bundle'?['نعناع','خوخ','بطيخ'].map(name=>({name,units:1,unitCost4:null})):[],packaging4:null};}
function saveProduct(id,body,actor='admin'){
 return db.transaction(()=>{
  if(!db.prepare('SELECT 1 FROM shop_products WHERE id=?').get(id))fail('المنتج غير موجود.',404);
  const old=product(id);if(body.version!==old.version)fail('تغيرت تكلفة المنتج؛ حدّث الصفحة.',409);
  if(!Array.isArray(body.components)||body.components.length<1||body.components.length>30)fail('أدخل مكونات الباكج، بحد أقصى 30 مكونًا.');
  const components=body.components.map(c=>{const name=String(c.name||'').trim();if(!name||name.length>100)fail('أدخل اسم المكون.');const units=integer(c.units,1000);if(units<1)fail('عدد القطع في الباكج أكبر من صفر.');return {name,units,unitCost4:nullable(c.unitCost4)};});
  const result={components,packaging4:nullable(body.packaging4)};
  db.prepare('INSERT INTO shop_product_costs(product_id,details,version) VALUES(?,?,?) ON CONFLICT(product_id) DO UPDATE SET details=excluded.details,version=excluded.version').run(id,JSON.stringify(result),old.version+1);
  history('product',id,actor,{...result,version:old.version+1});return product(id);
 }).immediate();
}
function capture(orderId,lines,quote){
 const s=settings();const details={schema:1,settings:s,pricing:{taxIncluded:require('./shop-data').settings().taxIncluded,vatRateBps:s.vatRateBps},shippingQuoted:sar(quote.basePriceSar),lines:lines.map(i=>({...i,cost:product(i.id)}))};
 db.prepare('INSERT INTO shop_cost_snapshots(order_id,details) VALUES(?,?)').run(orderId,JSON.stringify(details));
}
// Planning model only: never changes provider fees, invoices or reconciliations.
function budgetEstimate(s,lines,total){
 if(!s.budget||!lines.length)return null;
 let bundles=0,productCost=0;
 for(const line of lines){
  const q=integer(line.quantity,1000000);if(!q||!line.cost?.components?.length)return null;bundles=add(bundles,q);
  for(const c of line.cost.components){if(c.unitCost4==null)return null;productCost=add(productCost,round(BigInt(c.unitCost4)*BigInt(c.units)*BigInt(q),100));}
 }
 const shippingCost=s.budget.shippingHalalas,paymentFee=add(s.budget.firstFeeHalalas,round(BigInt(bundles-1)*BigInt(s.budget.additionalFeeHalalas),1));
 const totalCosts=add(add(productCost,shippingCost),paymentFee),profitBeforeVat=integer(total)-totalCosts;
 return {bundles,productCost,shippingCost,paymentFee,totalCosts,profitBeforeVat};
}
function budgetPreviews(){const s=settings();return db.prepare('SELECT id,name,price FROM shop_products WHERE active=1').all().map(p=>({id:p.id,name:p.name,examples:[1,2,3].map(quantity=>budgetEstimate(s,[{quantity,cost:product(p.id)}],p.price*quantity))}));}
function customerTotals(id){const o=db.prepare('SELECT subtotal,shipping FROM shop_orders WHERE order_id=?').get(id),snapshot=parse(db.prepare('SELECT details FROM shop_cost_snapshots WHERE order_id=?').get(id)?.details);return o&&snapshot?.pricing?.taxIncluded===true?require('../public/shop/pricing').breakdown(o.subtotal,o.shipping,snapshot.pricing.vatRateBps):null;}
function reconciliation(id){const r=db.prepare('SELECT * FROM shop_cost_reconciliations WHERE order_id=?').get(id);return r?{...parse(r.details),version:r.version,updatedAt:r.updated_at}:{version:0};}
function sources(id){
 const order=db.prepare('SELECT s.*,o.result,o.selected_quote,o.quotes FROM shop_orders s JOIN customer_orders o ON o.id=s.order_id WHERE s.order_id=?').get(id);if(!order)fail('طلب المتجر غير موجود.',404);
 const payments=db.prepare('SELECT id,status,amount,currency,refunded,fee,network FROM payment_transactions WHERE order_id=? ORDER BY id').all(id);
 const financial=parse(db.prepare('SELECT details FROM shipment_financials WHERE order_id=?').get(id)?.details);
 const signature=require('node:crypto').createHash('sha256').update(JSON.stringify({payments,result:order.result,financial})).digest('hex');
 return {order,payments,financial,signature};
}
const actualKeys=['productCost','packagingCost','otherCost','shippingCost','paymentFee','inputVat','outputVat'];
function reconcile(id,body,actor='admin'){
 return db.transaction(()=>{
  const src=sources(id),old=reconciliation(id);if(body.version!==old.version||body.signature!==src.signature)fail('تغير الدفع أو التكاليف؛ حدّث الطلب قبل التسوية.',409);
  const note=String(body.note||'').trim();if(note.length<5||note.length>500)fail('أدخل مرجع الفاتورة أو سبب التسوية (5–500 حرف).');
  const actual={};for(const k of actualKeys)actual[k]=nullable(body.actual?.[k]);
  if(actual.inputVat!=null&&actualKeys.slice(0,5).every(k=>actual[k]!=null)&&actual.inputVat>actualKeys.slice(0,5).reduce((n,k)=>n+actual[k],0))fail('ضريبة المدخلات لا تتجاوز التكاليف.');
  const result={actual,note,signature:src.signature};
  db.prepare('INSERT INTO shop_cost_reconciliations(order_id,details,version) VALUES(?,?,?) ON CONFLICT(order_id) DO UPDATE SET details=excluded.details,version=excluded.version,updated_at=CURRENT_TIMESTAMP').run(id,JSON.stringify(result),old.version+1);
  const calculated=calculate(id);if(calculated.totalCosts!=null&&calculated.inputVat>calculated.totalCosts)fail('ضريبة المدخلات لا تتجاوز التكاليف.');if(!calculated.paid&&calculated.nonSaleRecordedCosts<0)fail('ضريبة المدخلات لا تتجاوز المصاريف الفعلية المسجلة للطلب غير المدفوع.');if(calculated.paid&&calculated.outputVat!=null&&calculated.outputVat>calculated.netSales)fail('ضريبة المبيعات لا تتجاوز صافي المبيعات.');
  history('order',id,actor,{...result,version:old.version+1});return calculated;
 }).immediate();
}
function calculate(id){
 const {order:o,payments,financial,signature}=sources(id),snapshot=parse(db.prepare('SELECT details FROM shop_cost_snapshots WHERE order_id=?').get(id)?.details),saved=reconciliation(id),actual=saved.actual||{},warnings=[],missing=[];
 const s=snapshot?.settings||{},lines=snapshot?.lines||JSON.parse(o.items).map(i=>({...i,cost:null}));
 let goodsHalalas=0,packagingHalalas=0,goodsKnown=true,packagingKnown=true,unitsKnown=true,unitCount=0;
 const breakdown=lines.map(i=>{
  const c=i.cost;const components=(c?.components||[]).map(p=>{unitCount+=p.units*i.quantity;if(p.unitCost4==null)goodsKnown=false;else goodsHalalas+=round(BigInt(p.unitCost4)*BigInt(p.units)*BigInt(i.quantity),100);return {...p,totalUnits:p.units*i.quantity,totalCost:p.unitCost4==null?null:round(BigInt(p.unitCost4)*BigInt(p.units)*BigInt(i.quantity),100)};});
  if(!components.length){goodsKnown=false;unitsKnown=false;}if(c?.packaging4==null)packagingKnown=false;else packagingHalalas+=round(BigInt(c.packaging4)*BigInt(i.quantity),100);
  return {id:i.id,name:i.name,quantity:i.quantity,components,packagingCost:c?.packaging4==null?null:round(BigInt(c.packaging4)*BigInt(i.quantity),100)};
 });
 if(s.orderPackaging4==null)packagingKnown=false;else packagingHalalas+=round(s.orderPackaging4,100);
 let productCost=goodsKnown?goodsHalalas:null,packagingCost=packagingKnown?packagingHalalas:null,otherCost=s.otherPerOrder4==null?null:round(s.otherPerOrder4,100);
 const settled=payments.filter(p=>['paid','captured','refunded'].includes(p.status)&&p.currency==='SAR');
 const paid=settled.length>0,grossCollected=settled.reduce((v,p)=>v+p.amount,0),refunds=settled.reduce((v,p)=>v+p.refunded,0),netCollected=grossCollected-refunds;
 const netSales=Math.min(o.total,netCollected),excessCollected=Math.max(0,netCollected-o.total);
 if(excessCollected>0)warnings.push('تحصيل زائد يحتاج مراجعة؛ مستبعد من إيراد البيع.');
 if(payments.some(p=>['paid','captured','refunded'].includes(p.status)&&(p.currency!=='SAR'||p.amount!==o.total)))warnings.push('عملية دفع غير مطابقة لمبلغ الطلب أو العملة.');
 const costFromShipping=sar(financial?.costSar),quoted=snapshot?.shippingQuoted??sar(parse(o.selected_quote)?.basePriceSar??parse(o.quotes,[])[0]?.basePriceSar);
 let shippingCost=costFromShipping??quoted,paymentFee=0,feeSource='provider_estimate';
 for(const p of payments){
  if(!['paid','captured','refunded'].includes(p.status)&&!(Number.isSafeInteger(p.fee)&&p.fee>0))continue;
  if(p.currency!=='SAR'){paymentFee=null;break;}
  if(Number.isSafeInteger(p.fee)&&p.fee>=0){paymentFee+=p.fee;continue;}
  const rule=s.fees?.[p.network];if(!rule){paymentFee=null;break;}
  let numerator=BigInt(p.amount)*BigInt(rule.percentBps)+BigInt(rule.fixedHalalas)*10000n,denominator=10000n;
  if(!s.feeTaxIncluded){if(s.feeTaxBps==null){paymentFee=null;break;}numerator*=BigInt(10000+s.feeTaxBps);denominator*=10000n;}
  paymentFee+=round(numerator,denominator);feeSource='configured_estimate';
 }
 if(!paid&&paymentFee===0)paymentFee=null;
 let outputVat=s.vatRateBps==null?null:round(BigInt(netSales)*BigInt(s.vatRateBps),10000+s.vatRateBps);
 const originalOutputVat=s.vatRateBps==null?null:round(BigInt(Math.min(o.total,grossCollected))*BigInt(s.vatRateBps),10000+s.vatRateBps);
 // Gross cost basis. Input VAT is credited only when explicitly reconciled.
 const inputVat=actual.inputVat??0;
 productCost=actual.productCost??productCost;packagingCost=actual.packagingCost??packagingCost;otherCost=actual.otherCost??otherCost;shippingCost=actual.shippingCost??shippingCost;paymentFee=actual.paymentFee??paymentFee;outputVat=actual.outputVat??outputVat;
 const values={productCost,packagingCost,otherCost,shippingCost,paymentFee,outputVat};
 const names={productCost:'تكلفة مكونات المنتجات',packagingCost:'تكلفة التغليف',otherCost:'تكاليف الطلب الأخرى',shippingCost:'تكلفة الشحن',paymentFee:'رسوم بوابة الدفع',outputVat:'إعداد ضريبة المبيعات'};
 for(const[k,v]of Object.entries(values))if(v==null)missing.push(names[k]);
 const costValues=[productCost,packagingCost,otherCost,shippingCost,paymentFee];const totalCosts=costValues.some(v=>v==null)?null:costValues.reduce((a,b)=>a+b,0);
 if(totalCosts!=null&&inputVat>totalCosts)warnings.push('ضريبة المدخلات تتجاوز التكاليف المسجلة.');
 if(outputVat!=null&&outputVat>netSales)warnings.push('ضريبة المبيعات تتجاوز إيراد البيع.');
 const reconciliationStale=saved.version>0&&saved.signature!==signature;
 if(reconciliationStale)warnings.push('تغير الدفع أو الشحن بعد آخر تسوية؛ أعد مراجعة التكاليف.');
 if(refunds>0&&(!saved.version||reconciliationStale))warnings.push('يوجد استرداد؛ راجع تكلفة المنتجات المرتجعة والتغليف والشحن والرسوم.');
 if(!snapshot&&['productCost','packagingCost','otherCost','outputVat'].some(k=>actual[k]==null))warnings.push('طلب قديم دون لقطة تكاليف؛ أدخل التكاليف الفعلية لهذا الطلب.');
 const netRevenue=outputVat==null?null:netSales-outputVat;
 const profit=paid&&missing.length===0&&warnings.length===0?netRevenue-totalCosts+inputVat:null;
 const confirmed=profit!=null&&actual.shippingCost!=null&&actual.paymentFee!=null&&actual.inputVat!=null&&saved.signature===signature;
 const nonSaleRecordedCosts=paid?0:['productCost','packagingCost','otherCost','shippingCost'].reduce((n,k)=>n+(actual[k]??0),0)+(paymentFee??0)-inputVat;
 const budget=budgetEstimate(s,lines,o.total),budgetEligible=!!budget&&paid&&refunds===0&&excessCollected===0&&netSales===o.total&&settled.length===1&&!warnings.length;
 return {budget,budgetEligible,nonSaleRecordedCosts,orderId:id,createdAt:o.created_at,paid,bundles:lines.reduce((n,i)=>n+i.quantity,0),unitCount:unitsKnown?unitCount:null,breakdown,orderTotal:o.total,grossCollected,refunds,netCollected,netSales,excessCollected,...values,inputVat,netRevenue,totalCosts,profit,marginBps:profit==null||netRevenue<=0?null:round(BigInt(profit)*10000n,netRevenue),originalOutputVat,vatRateBps:s.vatRateBps??null,shippingSource:actual.shippingCost!=null?'reconciled':costFromShipping!=null?'provider_at_issue':'quote',feeSource:actual.paymentFee!=null?'reconciled':paymentFee==null?'unknown':feeSource,status:!paid?'unpaid':missing.length?'incomplete':warnings.length?'review':confirmed?'confirmed':'estimated',missing,warnings,signature,reconciliation:saved};
}
function report(query={}, {allRows=false}={}){
 const page=query.page==null?1:integer(Number(query.page),100000);if(page<1)fail('رقم الصفحة غير صالح.');const pageSize=20;
 const filter=range(query),ids=db.prepare('SELECT order_id FROM shop_orders WHERE created_at>=? AND created_at<? ORDER BY created_at DESC,order_id DESC LIMIT 10001').all(filter.start,filter.end);if(ids.length>10000)fail('اختر فترة أقصر؛ الحد 10000 طلب.');
 const orderScope=require('./shop-order-scope').scope(query.orderScope);
 const rows=ids.map(r=>calculate(r.order_id)).filter(r=>orderScope==='all'||r.paid===(orderScope==='paid'));
 const totals={budgetProfit:0,budgetOrders:0,nonSaleRecordedCosts:0,orders:rows.length,paidOrders:0,unpaidOrders:0,bundles:0,units:0,unitsUnknown:0,grossCollected:0,refunds:0,netSales:0,excessCollected:0,confirmedProfit:0,estimatedProfit:0,confirmedOrders:0,estimatedOrders:0,incompleteOrders:0,reviewOrders:0};
 for(const r of rows){if(!r.paid){totals.unpaidOrders++;totals.nonSaleRecordedCosts=add(totals.nonSaleRecordedCosts,r.nonSaleRecordedCosts);continue;}totals.paidOrders++;if(r.budgetEligible){totals.budgetProfit=add(totals.budgetProfit,r.budget.profitBeforeVat);totals.budgetOrders++;}totals.bundles+=r.bundles;if(r.unitCount==null)totals.unitsUnknown++;else totals.units+=r.unitCount;for(const k of ['grossCollected','refunds','netSales','excessCollected'])totals[k]=add(totals[k],r[k]);totals[r.status+'Orders']++;if(r.status==='confirmed')totals.confirmedProfit=add(totals.confirmedProfit,r.profit);if(r.status==='estimated')totals.estimatedProfit=add(totals.estimatedProfit,r.profit);}
 const costTotals={};for(const key of ['productCost','packagingCost','otherCost','shippingCost','paymentFee','outputVat','inputVat','netRevenue','totalCosts']){const paidRows=rows.filter(r=>r.paid);costTotals[key]={amount:paidRows.reduce((n,r)=>add(n,r[key]??0),0),missing:paidRows.filter(r=>r[key]==null).length};}
 return {ok:true,filter,timezone:'Asia/Riyadh',basis:'order_created_at_current_refunds',totals,costTotals,total:rows.length,page,pageSize,rows:allRows?rows:rows.slice((page-1)*pageSize,page*pageSize)};
}
function csv(query){const r=report(query,{allRows:true}),cell=v=>'"'+String(v??'').replace(/^[=+@\-]/,"'$&").replace(/"/g,'""')+'"',money=v=>v==null?'':(v/100).toFixed(2);const titles=['الطلب','تاريخ الإنشاء UTC','حالة الحساب','عدد الباكجات','عدد القطع','المحصّل','المسترد','صافي المبيعات شامل الضريبة','ضريبة المبيعات','صافي الإيراد','المنتجات','التغليف','الشحن','رسوم الدفع','أخرى','ضريبة المدخلات','الربح','التكلفة التقديرية المعتمدة','الربح التقديري قبل تسوية الضريبة','نواقص وملاحظات'];return '\uFEFF'+[titles,...r.rows.map(o=>[o.orderId,o.createdAt,o.status,o.bundles,o.unitCount,...['grossCollected','refunds','netSales','outputVat','netRevenue','productCost','packagingCost','shippingCost','paymentFee','otherCost','inputVat','profit'].map(k=>money(o[k])),money(o.budget?.totalCosts),money(o.budgetEligible?o.budget.profitBeforeVat:null),[...o.missing,...o.warnings].join('؛ ')])].map(row=>row.map(cell).join(',')).join('\r\n');}
function routes(app){
 require('./shop-recovery').routes(app);
 app.get('/api/admin/shop/accounting',(req,res)=>res.json({ok:true,settings:settings(),budgetPreviews:budgetPreviews(),products:db.prepare('SELECT id,name FROM shop_products').all().map(p=>({...p,cost:product(p.id)}))}));
 app.post('/api/admin/shop/accounting/settings',(req,res)=>res.json({ok:true,settings:saveSettings(req.body,req.adminActor||'admin')}));
 app.post('/api/admin/shop/accounting/products/:id',(req,res)=>res.json({ok:true,cost:saveProduct(req.params.id,req.body,req.adminActor||'admin')}));
 app.get('/api/admin/shop/accounting/report',(req,res)=>res.json(report(req.query)));
 app.get('/api/admin/shop/accounting/export',(req,res)=>res.set('Content-Type','text/csv; charset=utf-8').set('Content-Disposition','attachment; filename="shop-accounting.csv"').send(csv(req.query)));
 app.get('/api/admin/shop/accounting/orders/:id',(req,res)=>res.json({ok:true,accounting:calculate(req.params.id),history:db.prepare("SELECT actor,details,created_at FROM shop_cost_history WHERE scope='order' AND target=? ORDER BY id DESC LIMIT 30").all(req.params.id).map(r=>({...r,details:parse(r.details)}))}));
 app.post('/api/admin/shop/accounting/orders/:id',(req,res)=>res.json({ok:true,accounting:reconcile(req.params.id,req.body,req.adminActor||'admin')}));
}
module.exports={budgetEstimate,budgetPreviews,customerTotals,settings,saveSettings,product,saveProduct,capture,calculate,reconcile,report,csv,routes,round,sar};
