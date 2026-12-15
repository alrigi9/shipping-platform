'use strict';
const {test,after}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),crypto=require('node:crypto');
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'shop-recovery-'));process.env.DB_PATH=path.join(dir,'db');process.env.APP_MODE='test';process.env.SECRETS_KEY_FILE=path.join(dir,'key');process.env.SECRETS_ENCRYPTION='enabled';fs.writeFileSync(process.env.SECRETS_KEY_FILE,crypto.randomBytes(32));
const data=require('../server/shop-data'),{db}=require('../server/db'),cost=require('../server/shop-accounting'),recovery=require('../server/shop-recovery');after(()=>{db.close();fs.rmSync(dir,{recursive:true});});
let seq=0;
function setup(){const id='bundle-'+(++seq);db.prepare('INSERT INTO shop_products(id,name,price,weight,stock,active) VALUES(?,?,9900,1000,250,1)').run(id,'باكج');cost.saveProduct(id,{version:0,components:[{name:'حبة',units:3,unitCost4:110000}],packaging4:null});cost.saveSettings({...cost.settings(),vatRateBps:1500,budget:{shippingHalalas:2050,firstFeeHalalas:350,additionalFeeHalalas:250}});return id;}
function batch(productId,quantity=200,unitCost4=330000,kind='opening'){return {id:crypto.randomUUID(),productId,quantity,unitCost4,kind,note:'اختبار دفعة مخزون',productVersion:db.prepare('SELECT version FROM shop_products WHERE id=?').get(productId).version};}
function order(productId,quantity,paid=true){const id='order-'+(++seq),items=[{id:productId,name:'باكج',quantity,price:9900,weight:1000}];db.prepare('INSERT INTO customer_orders(id,owner_hash,details,warehouse,quotes) VALUES(?,?,?,?,?)').run(id,'owner','{}','store','[]');db.prepare('INSERT INTO shop_orders(order_id,account_id,request_fingerprint,items,subtotal,shipping,shipping_quote,total,release_after) VALUES(?,?,?,?,?,?,?,?,?)').run(id,'owner','hash',JSON.stringify(items),9900*quantity,0,2050,9900*quantity,Date.now()+600000);cost.capture(id,items,{basePriceSar:20.5});if(paid)db.prepare("INSERT INTO payment_transactions(id,invoice_id,order_id,status,amount,currency,refunded,fee,network) VALUES(?,?,?,'paid',?,'SAR',0,300,'mada')").run('p-'+id,'i-'+id,id,9900*quantity);return id;}
test('opening valuation is financial only; purchases add stock and target once with historical costs',()=>{
 const product=setup(),b=batch(product);recovery.addBatch(b,'owner');assert.equal(recovery.report().target,660000);assert.equal(db.prepare('SELECT stock FROM shop_products WHERE id=?').get(product).stock,250);recovery.addBatch(b);assert.equal(recovery.report().target,660000);
 const p=batch(product,100,360000,'purchase');recovery.addBatch(p);assert.equal(recovery.report().target,1020000);assert.equal(db.prepare('SELECT stock FROM shop_products WHERE id=?').get(product).stock,350);recovery.addBatch(p);assert.equal(recovery.report().target,1020000);assert.equal(db.prepare('SELECT stock FROM shop_products WHERE id=?').get(product).stock,350);
 assert.throws(()=>recovery.addBatch({...p,quantity:101}),e=>e.status===409);assert.throws(()=>recovery.addBatch(batch(product)),e=>e.status===409);
 const stale=batch(product,2,330000,'purchase');db.prepare('UPDATE shop_products SET stock=stock-1,version=version+1 WHERE id=?').run(product);assert.throws(()=>recovery.addBatch(stale),e=>e.status===409);assert.equal(recovery.report().target,1020000);
 cost.saveProduct(product,{version:cost.product(product).version,components:[{name:'حبة',units:3,unitCost4:150000}],packaging4:null});assert.equal(recovery.report().target,1020000);
 assert.equal(db.prepare("SELECT COUNT(*) n FROM shop_cost_history WHERE scope='inventory' AND target=?").get(product).n,2);
});
test('orders with 1, 2 and 3 bundles recover 75, 171.50 and 268; reservations never recover cash',()=>{
 const product=setup();recovery.addBatch(batch(product));const start=recovery.report().recovered;
 for(const [q,increment]of [[1,7500],[2,17150],[3,26800]]){const before=recovery.report().recovered;order(product,q);assert.equal(recovery.report().recovered-before,increment);}
 order(product,10,false);assert.equal(recovery.report().recovered-start,51450);
 const held=order(product,2,false),target=recovery.report().target;data.release(held);assert.equal(recovery.report().target,target);assert.equal(recovery.report().recovered-start,51450);
});
test('refunds reduce recovery, retained costs can make contribution negative, reconciled shipping/fees override estimates',()=>{
 const product=setup();recovery.addBatch(batch(product));const initial=recovery.report().recovered,id=order(product,2);assert.equal(recovery.report().recovered-initial,17150);
 db.prepare('UPDATE payment_transactions SET refunded=9900 WHERE order_id=?').run(id);assert.equal(recovery.report().recovered-initial,7250);
 db.prepare("UPDATE payment_transactions SET refunded=amount,status='refunded' WHERE order_id=?").run(id);assert.equal(recovery.report().recovered-initial,-2650);
 const v=cost.calculate(id);cost.reconcile(id,{version:0,signature:v.signature,actual:{shippingCost:0,paymentFee:500,inputVat:0},note:'كشف فعلي لطلب مسترد'});assert.equal(recovery.report().recovered-initial,-500);
 db.prepare('UPDATE payment_transactions SET fee=301 WHERE order_id=?').run(id);assert.equal(recovery.report().recovered,initial);assert.ok(recovery.report().reviewOrders>0);
});
test('untracked products and duplicate paid transactions require review; receipt validation rolls back stock',()=>{
 const p=setup(),target=recovery.report().target;order(p,1);assert.equal(recovery.report().target,target);const before=recovery.report().reviewOrders;assert.ok(before>0);
 assert.throws(()=>recovery.addBatch(batch(p,10,330000,'purchase')),/الافتتاحي/);assert.equal(db.prepare('SELECT stock FROM shop_products WHERE id=?').get(p).stock,250);
 for(const quantity of [0,-1,1.5,null])assert.throws(()=>recovery.addBatch({...batch(p),quantity}));
 for(const unitCost4 of [-1,1.5,null])assert.throws(()=>recovery.addBatch({...batch(p),unitCost4}));
 recovery.addBatch(batch(p));const id=order(p,1),beforeDuplicate=recovery.report().recovered;
 db.prepare("INSERT INTO payment_transactions(id,invoice_id,order_id,status,amount,currency,refunded,fee,network) VALUES(?,?,?,'paid',9900,'SAR',0,300,'mada')").run('duplicate','duplicate-invoice',id);assert.equal(recovery.report().recovered,beforeDuplicate-7500);assert.equal(recovery.report().reached,false);
 const fractional=batch(p,3,330049,'purchase');recovery.addBatch(fractional);assert.equal(db.prepare('SELECT total FROM shop_inventory_batches WHERE id=?').get(fractional.id).total,9901);
});
test('goal completion and progress respond to new inventory; a negative recovery increases remaining amount',()=>{
 db.prepare("UPDATE payment_transactions SET status='pending'").run();const p=setup();recovery.addBatch(batch(p));const target=recovery.report().target;
 const q=Math.ceil((target+2100)/9650),id=order(p,q);let r=recovery.report();assert.equal(r.reviewOrders,0);assert.equal(r.reached,true);assert.equal(r.progressBps,10000);assert.equal(r.remaining,0);
 recovery.addBatch(batch(p,1000,330000,'purchase'));r=recovery.report();assert.equal(r.reached,false);assert.ok(r.remaining>0);assert.ok(r.progressBps<10000);
 db.prepare("UPDATE payment_transactions SET status='refunded',refunded=amount WHERE order_id=?").run(id);r=recovery.report();assert.ok(r.recovered<0);assert.equal(r.progressBps,0);assert.equal(r.remaining,r.target-r.recovered);
});
