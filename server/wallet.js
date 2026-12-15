'use strict';
// Local capacity holds are not debits or holds at the provider. Provider reads
// authorize every new commitment; no cached balance authorizes payment/shipping.
const crypto=require('node:crypto');
const {db}=require('./db'),torod=require('./torod');
const context=new (require('node:async_hooks').AsyncLocalStorage)();
const MINIMUM=3000;
function blocked(message='خدمة الشحن غير متاحة مؤقتًا. حاول لاحقًا أو تواصل مع الدعم.') {
  const e=new Error(message);e.status=409;e.walletBlocked=true;e.definitiveRejection=true;return e;
}
function cents(value,{balance=false}={}) {
  if(!['number','string'].includes(typeof value)||!String(value).trim()||!Number.isFinite(Number(value)))throw blocked('تعذر التحقق من توفر خدمة الشحن الآن. حاول لاحقًا.');
  const n=balance?Math.floor(Number(value)*100+1e-8):Math.ceil(Number(value)*100-1e-8);
  if(!Number.isSafeInteger(n)||Math.abs(n)>1e12||(!balance&&n<0))throw blocked();return n;
}
let queue=Promise.resolve(),queued=0;
async function locked(fn) {
  if(context.getStore()){assertLock();return fn();}
  if(queued>=300)throw blocked('الخدمة تعالج طلبات أخرى الآن؛ أعد المحاولة بعد قليل.');
  const previous=queue,started=Date.now();let done;queue=new Promise(resolve=>{done=resolve;});queued++;
  await previous;
  try{if(Date.now()-started>60000)throw blocked('الخدمة مشغولة؛ أعد المحاولة بعد قليل.');return await providerLocked(fn);}finally{queued--;done();}
}
async function providerLocked(fn) {
  if(context.getStore()){assertLock();return fn();}
  const token=crypto.randomUUID(),deadline=Date.now()+5000;
  while(true){
    const now=Date.now(),r=db.prepare("INSERT INTO wallet_lock(id,token,expires) VALUES(1,?,?) ON CONFLICT(id) DO UPDATE SET token=excluded.token,expires=excluded.expires WHERE wallet_lock.expires<?").run(token,now+120000,now);
    if(r.changes)break;if(now>=deadline)throw blocked('الخدمة تعالج طلبات أخرى الآن؛ أعد المحاولة بعد قليل.');await new Promise(resolve=>setTimeout(resolve,100));
  }
  const timer=setInterval(()=>{try{db.prepare('UPDATE wallet_lock SET expires=? WHERE id=1 AND token=?').run(Date.now()+120000,token);}catch{}},20000);timer.unref();
  try{return await context.run(token,fn);}finally{clearInterval(timer);db.prepare('DELETE FROM wallet_lock WHERE id=1 AND token=?').run(token);}
}
function assertLock(){if(!db.prepare('SELECT 1 FROM wallet_lock WHERE id=1 AND token=? AND expires>?').get(context.getStore()||'',Date.now()))throw blocked('انتهت مهلة التحقق؛ أعد المحاولة.');}
function legacyHolds(){
  // Include pre-release unpaid/paid commitments without altering old orders.
  const rows=db.prepare(`SELECT o.id,o.selected_quote,o.state FROM customer_orders o LEFT JOIN wallet_holds h ON h.order_id=o.id WHERE h.order_id IS NULL AND o.selected_quote IS NOT NULL AND o.result IS NULL AND o.state NOT IN ('created','cancelled','payment_expired','refunded','partially_refunded','order_creating','order_creation_failed','order_creation_unknown')`).all();
  for(const row of rows){const amount=cents(JSON.parse(row.selected_quote).basePriceSar);db.prepare('INSERT OR IGNORE INTO wallet_holds(order_id,amount_cents,state) VALUES(?,?,?)').run(row.id,amount,['shipping','shipping_unknown'].includes(row.state)?'issuing':'held');}
}
async function read() {
  let data;
  try{data=await torod.getWalletBalance();}catch{throw blocked('تعذر التحقق من توفر خدمة الشحن الآن. حاول لاحقًا.');}
  assertLock();const balance=cents(data?.wallet_balance,{balance:true});
  // A stale provider balance must not immediately re-fund an issued shipment.
  db.prepare("DELETE FROM wallet_holds WHERE state='debit_pending' AND release_below_cents IS NOT NULL AND release_below_cents>=?").run(balance);
  legacyHolds();
  const holds=db.prepare('SELECT * FROM wallet_holds').all();
  return {balance,holds,checkedAt:new Date().toISOString()};
}
const reserved=(snapshot,exclude)=>snapshot.holds.filter(h=>h.order_id!==exclude).reduce((sum,h)=>sum+h.amount_cents,0);
function view(snapshot){
  const held=reserved(snapshot),pending=snapshot.holds.filter(h=>h.state==='debit_pending').reduce((sum,h)=>sum+h.amount_cents,0);
  const issued=db.prepare("SELECT sum(json_extract(f.details,'$.costSar')) cost, sum(CASE WHEN json_extract(f.details,'$.costSar') IS NULL THEN 1 ELSE 0 END) missing FROM (SELECT DISTINCT order_id FROM shipments) s LEFT JOIN shipment_financials f ON f.order_id=s.order_id").get();
  return {issuedCostSar:issued.cost??(issued.missing?null:0),issuedCostMissing:Number(issued.missing||0),balanceSar:snapshot.balance/100,reservedSar:held/100,pendingDebitSar:pending/100,availableSar:Math.max(0,snapshot.balance-held)/100,minimumSar:MINIMUM/100,newOrdersAllowed:snapshot.balance-held>=MINIMUM,heldOrders:snapshot.holds.length,checkedAt:snapshot.checkedAt};
}
async function status(){return locked(async()=>view(await read()));}
// Share overlapping preflight checks only. Every actual reserve/issue still reads fresh under the lock.
let preflight=null;
async function assertNewOrder(){if(preflight)return preflight;const pending=locked(async()=>{const s=await read();if(s.balance-reserved(s)<MINIMUM)throw blocked();return view(s);});preflight=pending;try{return await pending;}finally{if(preflight===pending)preflight=null;}}
async function available(orderId){return locked(async()=>{const s=await read();return Math.max(0,s.balance-reserved(s,orderId));});}
async function reserve(orderId,cost){return locked(async()=>{
  const amount=cents(cost),s=await read(),existing=s.holds.find(h=>h.order_id===orderId);
  if(existing&&existing.state!=='held')throw blocked('الطلب يحتاج مراجعة حالته قبل دفع جديد.');
  if(s.balance-reserved(s,orderId)<amount)throw blocked('شركة الشحن المختارة غير متاحة مؤقتًا. اختر شركة أخرى أو حاول لاحقًا.');
  assertLock();db.prepare("INSERT INTO wallet_holds(order_id,amount_cents,state) VALUES(?,?,'held') ON CONFLICT(order_id) DO UPDATE SET amount_cents=excluded.amount_cents,updated_at=datetime('now')").run(orderId,amount);
});}
function release(orderId){db.prepare("DELETE FROM wallet_holds WHERE order_id=? AND state='held'").run(orderId);}
function markShipped(orderId){db.prepare("UPDATE wallet_holds SET state='debit_pending',updated_at=datetime('now') WHERE order_id=? AND state='issuing'").run(orderId);}
async function issue(orderId,cost,fn){return locked(async()=>{
  const amount=cents(cost),s=await read(),existing=s.holds.find(h=>h.order_id===orderId);
  if(existing&&existing.state!=='held')throw blocked('نتيجة الإصدار السابق تحتاج مراجعة؛ لا تكرر الطلب.');
  if(s.balance-reserved(s,orderId)<amount)throw blocked();
  const pendingDebits=s.holds.filter(h=>h.order_id!==orderId&&['issuing','debit_pending'].includes(h.state)).reduce((sum,h)=>sum+h.amount_cents,0);
  assertLock();db.prepare("INSERT INTO wallet_holds(order_id,amount_cents,state,release_below_cents) VALUES(?,?,'issuing',?) ON CONFLICT(order_id) DO UPDATE SET amount_cents=excluded.amount_cents,state='issuing',release_below_cents=excluded.release_below_cents,updated_at=datetime('now')").run(orderId,amount,s.balance-pendingDebits-amount);
  let result;
  try{assertLock();result=await fn();markShipped(orderId);}catch(e){if(e.definitiveRejection)db.prepare("UPDATE wallet_holds SET state='held',release_below_cents=NULL WHERE order_id=? AND state='issuing'").run(orderId);throw e;}
  // Failure to confirm the deduction keeps capacity held; it cannot undo success.
  try{await read();}catch{}return result;
});}
module.exports={status,assertNewOrder,available,reserve,release,issue,markShipped,cents};
