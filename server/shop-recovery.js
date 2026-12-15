'use strict';
const {db}=require('./db'),cost=require('./shop-accounting');
db.exec(`CREATE TABLE IF NOT EXISTS shop_inventory_batches(id TEXT PRIMARY KEY,product_id TEXT NOT NULL REFERENCES shop_products(id),kind TEXT NOT NULL CHECK(kind IN ('opening','purchase')),quantity INTEGER NOT NULL CHECK(quantity>0),unit_cost4 INTEGER NOT NULL CHECK(unit_cost4>=0),total INTEGER NOT NULL CHECK(total>=0),note TEXT NOT NULL,actor TEXT NOT NULL,created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE UNIQUE INDEX IF NOT EXISTS shop_inventory_opening ON shop_inventory_batches(product_id) WHERE kind='opening';`);
const fail=(message,status=400)=>{throw Object.assign(new Error(message),{status});};
function integer(v,max){if(!Number.isSafeInteger(v)||v<0||v>max)fail('أدخل كمية وتكلفة صحيحتين غير سالبتين.');return v;}
function addBatch(body,actor='admin'){
 return db.transaction(()=>{
  const id=String(body.id||''),productId=String(body.productId||''),kind=body.kind,quantity=integer(body.quantity,100000),unitCost4=integer(body.unitCost4,1000000000),note=String(body.note||'').trim();
  if(!/^[a-zA-Z0-9_-]{16,80}$/.test(id)||!['opening','purchase'].includes(kind)||quantity<1||note.length<3||note.length>500)fail('حدد الدفعة ونوعها وسبب تسجيلها.');
  const existing=db.prepare('SELECT * FROM shop_inventory_batches WHERE id=?').get(id);
  if(existing){if(existing.product_id!==productId||existing.kind!==kind||existing.quantity!==quantity||existing.unit_cost4!==unitCost4||existing.note!==note)fail('معرّف الدفعة مستخدم ببيانات مختلفة.',409);return existing;}
  const product=db.prepare('SELECT * FROM shop_products WHERE id=?').get(productId);if(!product)fail('المنتج غير موجود.',404);
  const opening=db.prepare("SELECT 1 FROM shop_inventory_batches WHERE product_id=? AND kind='opening'").get(productId);
  if(kind==='opening'&&opening)fail('سُجل الرصيد الافتتاحي لهذا المنتج مسبقًا؛ استخدم دفعة شراء جديدة.',409);
  if(kind==='purchase'){
   if(!opening)fail('سجّل تكلفة المخزون الافتتاحي أولًا.');
   if(body.productVersion!==product.version)fail('تغيّر المخزون؛ حدّث الصفحة قبل إضافة الدفعة.',409);
   if(product.stock+quantity>100000)fail('الكمية تتجاوز حد المخزون.');
   db.prepare('UPDATE shop_products SET stock=stock+?,version=version+1 WHERE id=?').run(quantity,productId);
  }
  const total=cost.round(BigInt(quantity)*BigInt(unitCost4),100);
  db.prepare('INSERT INTO shop_inventory_batches(id,product_id,kind,quantity,unit_cost4,total,note,actor) VALUES(?,?,?,?,?,?,?,?)').run(id,productId,kind,quantity,unitCost4,total,note,actor);
  db.prepare('INSERT INTO shop_cost_history(scope,target,actor,details) VALUES(?,?,?,?)').run('inventory',productId,actor,JSON.stringify({id,kind,quantity,unitCost4,total,note}));
  return db.prepare('SELECT * FROM shop_inventory_batches WHERE id=?').get(id);
 }).immediate();
}
function report(){
 const batches=db.prepare('SELECT b.*,p.name FROM shop_inventory_batches b JOIN shop_products p ON p.id=b.product_id ORDER BY b.created_at DESC,b.id DESC').all();
 const tracked=new Set(batches.map(b=>b.product_id)),target=batches.reduce((n,b)=>n+b.total,0);if(!Number.isSafeInteger(target))fail('إجمالي تكلفة المخزون أكبر من الحد المدعوم.');
 let recovered=0,paidOrders=0,soldBundles=0,refunds=0,reviewOrders=0,estimatedOrders=0;
 if(batches.length){const ids=db.prepare('SELECT order_id FROM shop_orders ORDER BY order_id LIMIT 10001').all();if(ids.length>10000)fail('تقرير استرداد المخزون يتطلب أرشفة الفترة السابقة قبل تجاوز 10000 طلب.');
 for(const {order_id:id}of ids){const o=cost.calculate(id);if(!o.paid)continue;
  if(!o.breakdown.every(i=>tracked.has(i.id))||o.excessCollected||o.warnings.some(w=>/غير مطابقة/.test(w))){reviewOrders++;continue;}
  const count=db.prepare("SELECT COUNT(*) n FROM payment_transactions WHERE order_id=? AND status IN ('paid','captured','refunded') AND currency='SAR'").get(id).n;
  const actual=o.reconciliation.actual||{},shipping=actual.shippingCost??o.budget?.shippingCost,fee=actual.paymentFee??o.budget?.paymentFee;
  if(count!==1||shipping==null||fee==null||(o.reconciliation.version>0&&o.reconciliation.signature!==o.signature)){reviewOrders++;continue;}
  recovered+=o.netSales-shipping-fee;paidOrders++;soldBundles+=o.bundles;refunds+=o.refunds;if(actual.shippingCost==null||actual.paymentFee==null)estimatedOrders++;
 }}
 if(!Number.isSafeInteger(recovered))fail('المبلغ يتجاوز الحد المدعوم.');
 const products=db.prepare('SELECT id,name,stock,version FROM shop_products').all().map(p=>{const c=cost.product(p.id).components,unitCost4=c.length&&c.every(c=>c.unitCost4!=null)?c.reduce((n,c)=>n+c.unitCost4*c.units,0):null;return {...p,unitCost4,initialized:tracked.has(p.id)};});
 return {ok:true,target,recovered,remaining:Math.max(0,target-recovered),surplus:Math.max(0,recovered-target),progressBps:target>0?Math.max(0,Math.min(10000,cost.round(BigInt(recovered)*10000n,target))):0,initialized:batches.length>0,reached:target>0&&recovered>=target&&reviewOrders===0,paidOrders,soldBundles,refunds,reviewOrders,estimatedOrders,products,batches};
}
function routes(app){app.get('/api/admin/shop/accounting/recovery',(req,res)=>res.json(report()));app.post('/api/admin/shop/accounting/recovery/batches',(req,res)=>res.json({ok:true,batch:addBatch(req.body||{},req.adminActor||'admin')}));}
module.exports={addBatch,report,routes};
