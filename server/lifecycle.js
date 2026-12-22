'use strict';
const shopData=require('./shop-data');
const crypto=require('node:crypto');
const lockContext=new (require('node:async_hooks').AsyncLocalStorage)();
const {db,getSetting,setSetting}=require('./db');
const gw=require('./gateways'),torod=require('./torod'),pricing=require('./pricing'),wallet=require('./wallet');
const secrets=require('./secrets');
db.exec('CREATE TABLE IF NOT EXISTS shipping_status_polls (order_id TEXT PRIMARY KEY, last_polled_ms INTEGER NOT NULL)');
const fail=(message,status=409)=>{const e=new Error(message);e.status=status;throw e;};
const clean=value=>require('./security').redact(value).replace(/https?:\/\/\S+|torod|طرود/ig,'مزود الخدمة').slice(0,500);
const number=row=>JSON.parse(row.details).orderNumber||row.id;
// Shipment service type stored on the order ('normal' default). Torod
// decides which carriers exist for a type on a route — the platform never
// invents cold/quick carriers; it only forwards this type to Torod.
const SHIPMENT_TYPES=['normal','cold','quick'];
function shipmentType(row){const t=JSON.parse(row.details||'{}').shipmentType;return SHIPMENT_TYPES.includes(t)?t:'normal';}
function financialFor(orderId){const d=db.prepare('SELECT details FROM shipment_financials WHERE order_id=?').get(orderId)?.details;if(!d)return undefined;try{return JSON.parse(d);}catch{return undefined;}}
const rowFor=id=>db.prepare('SELECT * FROM customer_orders WHERE id=?').get(id);
function meta(row){
  db.prepare('INSERT OR IGNORE INTO checkout_meta(order_id,owner_hash,provider_order_id,payment_state,shipping_state) VALUES(?,?,?,?,?)').run(row.id,row.owner_hash,row.id,row.state==='shipped'?'paid':'unpaid',row.state==='shipped'?'issued':'not_created');
  return db.prepare('SELECT * FROM checkout_meta WHERE order_id=?').get(row.id);
}
// A successful payment read does not resolve a shipping/refund failure.
const issueStates=new Set(['shipping_failed','shipping_unknown','shipping_price_changed','refund_unknown','refund_processing','cancellation_pending']);
function lastIssue(row,m=db.prepare('SELECT last_error FROM checkout_meta WHERE order_id=?').get(row.id)||{}){
  if(m.last_error)return m.last_error;
  if(!issueStates.has(row.state))return null;
  const types=row.state.startsWith('shipping')?['shipping_error','shipping_quote_error']:row.state.startsWith('refund')?['refund_error']:['cancellation_error'];
  const event=db.prepare(`SELECT details FROM order_events WHERE order_id=? AND type IN (${types.map(()=>'?').join(',')}) ORDER BY id DESC LIMIT 1`).get(row.id,...types);
  return event?clean(JSON.parse(event.details).message)||null:null;
}
function event(id,type,actor,details={}){db.prepare('INSERT INTO order_events(order_id,type,actor,details) VALUES(?,?,?,?)').run(id,type,actor,JSON.stringify(details));
  const title=({paid:'تم تأكيد دفع طلبك.',shipped:'صدرت البوليصة وأصبحت جاهزة للطباعة.',shipping_failed:'تم الدفع ونراجع إصدار الشحنة. لا تدفع مرة أخرى.',shipping_unknown:'طلبك قيد مراجعة إصدار الشحنة.',refunded:'اكتمل استرداد مبلغ الطلب.',shipment_status:'تحدثت حالة شحنتك.'})[type];
  if(title){const account=db.prepare('SELECT a.id FROM customer_accounts a JOIN customer_orders o ON o.owner_hash=a.owner_hash WHERE o.id=?').get(id);if(account)db.prepare('INSERT OR IGNORE INTO customer_notifications(account_id,event_key,order_id,title,created_at) VALUES(?,?,?,?,?)').run(account.id,id+':'+type+':'+String(details.status||''),id,title,Date.now());}
}
function state(id,next,actor,details={}){
  const row=rowFor(id);if(row.state!==next){db.prepare('UPDATE customer_orders SET state=? WHERE id=?').run(next,id);event(id,next,actor,details);}
}
function error(id,phase,e,actor){
  const message=clean(e.message);db.prepare('UPDATE checkout_meta SET last_error=? WHERE order_id=?').run(message,id);
  if(phase==='sync_error'){
    const recent=db.prepare("SELECT details FROM order_events WHERE order_id=? AND type=? AND created_at>datetime('now','-10 minutes') ORDER BY id DESC LIMIT 1").get(id,phase);
    if(recent&&JSON.parse(recent.details).message===message)return;
  }
  event(id,phase,actor,{message});
}
async function locked(id,fn){
  const token=crypto.randomUUID(),now=Date.now();
  const ok=db.prepare('INSERT INTO order_locks(order_id,token,expires) VALUES(?,?,?) ON CONFLICT(order_id) DO UPDATE SET token=excluded.token,expires=excluded.expires WHERE order_locks.expires<?').run(id,token,now+10*60_000,now);
  if(!ok.changes)fail('الطلب قيد المعالجة؛ انتظر قليلًا ثم حدّث حالته.');
  const heartbeat=setInterval(()=>{try{db.prepare('UPDATE order_locks SET expires=? WHERE order_id=? AND token=?').run(Date.now()+10*60_000,id,token);}catch{}},30_000);heartbeat.unref();
  try{return await lockContext.run({id,token},fn);}finally{clearInterval(heartbeat);db.prepare('DELETE FROM order_locks WHERE order_id=? AND token=?').run(id,token);}
}
function assertLock(id){const context=lockContext.getStore();if(!context||context.id!==id||!db.prepare('SELECT 1 FROM order_locks WHERE order_id=? AND token=? AND expires>?').get(id,context.token,Date.now()))fail('انتهى قفل المعالجة؛ حدّث الحالة قبل إعادة المحاولة.');}
const invoiceSafe=p=>({id:p.id,url:p.url,status:p.status,amountFormat:p.amountFormat});
function bootstrapInvoice(row){
  if(!row.payment_id)return;
  // An intent-linked payment already has its own attempt row; never
  // invent a legacy invoice attempt for it (its id is a payment id,
  // and reading it as an invoice would fail every later sync).
  if(db.prepare('SELECT 1 FROM invoice_attempts WHERE order_id=? AND invoice_id=?').get(row.id,row.payment_id))return;
  const amount=shopData.amount(row);
  if(!Number.isSafeInteger(amount))return;
  const saved=JSON.parse(row.payment_response||'{}');
  db.prepare("INSERT OR IGNORE INTO invoice_attempts(attempt_id,order_id,invoice_id,status,amount,url) VALUES(?,?,?,'unknown',?,?)").run('legacy-'+row.payment_id,row.id,row.payment_id,amount,saved.url||'');
}
function saveInvoice(row,invoice,attemptId,actor){
  const id=String(invoice.id||'');
  const expected=shopData.amount(row);
  if(!id||invoice.currency!=='SAR'||invoice.amount!==expected)fail('بيانات فاتورة الدفع لا تطابق الطلب.');
  const previous=db.prepare('SELECT order_id FROM invoice_attempts WHERE invoice_id=?').get(id);
  if(previous&&previous.order_id!==row.id)fail('الفاتورة مرتبطة بطلب آخر.');
  db.prepare('UPDATE invoice_attempts SET invoice_id=?,status=?,url=?,expired_at=?,updated_at=datetime(\'now\') WHERE attempt_id=? AND order_id=?').run(id,String(invoice.status||'unknown'),invoice.url||'',invoice.expired_at||null,attemptId,row.id);
  const response=invoiceSafe({id,status:invoice.status,url:invoice.url,amountFormat:invoice.amount_format});
  db.prepare("UPDATE customer_orders SET payment_id=?,gateway='moyasar',payment_response=? WHERE id=?").run(id,JSON.stringify(response),row.id);
  db.prepare("INSERT INTO payments(id,gateway,order_id,amount_sar,status) VALUES(?,'moyasar',?,?,?) ON CONFLICT(id) DO UPDATE SET status=excluded.status,updated_at=datetime('now')").run(id,row.id,expected/100,String(invoice.status||'unknown'));
  db.prepare("UPDATE checkout_meta SET payment_state='pending',last_error=NULL WHERE order_id=?").run(row.id);
  event(row.id,'invoice_created',actor,{invoiceId:id,attemptId});
}
function saveIntent(row, intent, attemptId, actor) {
  const id = String(intent.id || '');
  const expected = shopData.amount(row);
  if (!id || !/^pi_secret_/.test(intent.clientSecret || '')) fail('بيانات جلسة الدفع لا تطابق الطلب.');
  const previous = db.prepare('SELECT order_id FROM invoice_attempts WHERE intent_id=?').get(id);
  if (previous && previous.order_id !== row.id) fail('جلسة الدفع مرتبطة بطلب آخر.');
  // The client_secret is a single-use fulfillment credential: sealed at
  // rest, unsealed only when handing it back to the paying browser.
  const sealed = secrets.seal(intent.clientSecret, 'invoice_attempts.client_secret');
  db.prepare("UPDATE invoice_attempts SET intent_id=?,status='initiated',expired_at=?,client_secret=?,updated_at=datetime('now') WHERE attempt_id=? AND order_id=?").run(id, intent.expiresAt || null, sealed, attemptId, row.id);
  db.prepare("UPDATE checkout_meta SET payment_state='pending',last_error=NULL WHERE order_id=?").run(row.id);
  event(row.id, 'payment_intent_created', actor, { intentId: id, attemptId });
  return { intentId: id, clientSecret: intent.clientSecret, publishableKey: gw.moyasarConfig().publishableKey, amountHalalas: expected, currency: 'SAR', orderId: row.id };
}
function recordInvoice(row,p,actor){
  const raw=p.raw||p,id=String(raw.id||'');
  const attempt=db.prepare('SELECT * FROM invoice_attempts WHERE invoice_id=? AND order_id=?').get(id,row.id);
  if(!attempt||raw.currency!=='SAR'||!Number.isSafeInteger(raw.amount)||raw.amount!==attempt.amount)fail('تعذر مطابقة فاتورة الدفع؛ لا تكرر الدفع.');
  const status=String(raw.status||'unknown').toLowerCase();
  db.prepare("UPDATE invoice_attempts SET status=?,url=?,expired_at=?,updated_at=datetime('now') WHERE invoice_id=?").run(status,raw.url||attempt.url,raw.expired_at||null,id);
  if(status!==attempt.status)event(row.id,'invoice_status',actor,{invoiceId:id,status});
  if(!Array.isArray(raw.payments))return {raw,status,missingTransactions:status==='paid'};
  for(const pmt of raw.payments){
    if(typeof pmt.id!=='string'||!pmt.id||!Number.isSafeInteger(pmt.amount)||pmt.amount<0||pmt.currency!=='SAR'||(pmt.invoice_id&&pmt.invoice_id!==id))fail('بيانات عملية الدفع غير مطابقة؛ يلزم مراجعة.');
    const existing=db.prepare('SELECT * FROM payment_transactions WHERE id=?').get(pmt.id);
    if(existing&&(existing.order_id!==row.id||existing.invoice_id!==id))fail('عملية الدفع مرتبطة بطلب آخر.');
    if(pmt.status==='captured'&&pmt.captured!==pmt.amount)fail('التحصيل جزئي أو غير مؤكد؛ لا يمكن إصدار الشحنة.');
    const refunded=Number(pmt.refunded||0);if(!Number.isSafeInteger(refunded)||refunded<0||refunded>pmt.amount)fail('مبلغ الاسترداد غير صالح.');
    const paymentStatus=String(pmt.status||'unknown').toLowerCase(), network=String(pmt.source?.company||'unknown').toLowerCase().replace(/^master$/,'mastercard');
    db.prepare(`INSERT INTO payment_transactions(id,invoice_id,order_id,status,amount,currency,refunded,fee,network,reference_number,message,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET status=excluded.status,refunded=excluded.refunded,fee=excluded.fee,network=excluded.network,reference_number=excluded.reference_number,message=excluded.message,updated_at=excluded.updated_at`).run(pmt.id,id,row.id,paymentStatus,pmt.amount,'SAR',refunded,Number.isInteger(pmt.fee)?pmt.fee:null,network,String(pmt.source?.reference_number||'').slice(0,80),clean(pmt.source?.message),pmt.created_at||null,pmt.updated_at||new Date().toISOString());
    if(!existing||existing.status!==paymentStatus||existing.refunded!==refunded)event(row.id,'payment_status',actor,{invoiceId:id,paymentId:pmt.id,status:paymentStatus,amountSar:pmt.amount/100,refundedSar:refunded/100});
  }
  return {raw,status,missingTransactions:status==='paid'&&!raw.payments.length};
}
function paymentSummary(row,current){
  const payments=db.prepare('SELECT * FROM payment_transactions WHERE order_id=? ORDER BY created_at,id').all(row.id);
  const settled=payments.filter(p=>['paid','captured','refunded'].includes(p.status));
  const pending=payments.some(p=>['initiated','authorized','verified','unknown'].includes(p.status));
  const expected=shopData.amount(row);
  if(settled.length>1)return {state:'duplicate_paid',canShip:false,payments};
  const paid=settled[0];
  if(paid){
    if(paid.amount!==expected||paid.currency!=='SAR')return {state:'mismatch',canShip:false,payments};
    if(paid.refunded>0||paid.status==='refunded')return {state:paid.refunded>=paid.amount||paid.status==='refunded'?'refunded':'partially_refunded',canShip:false,payments};
    if(shopData.order(row.id)&&paid.network!=='mada')return {state:'review',canShip:false,payments};
    if(current.missingTransactions||!['paid'].includes(current.status)||paid.invoice_id!==row.payment_id)return {state:'review',canShip:false,payments};
    return {state:'paid',canShip:true,payments,paid};
  }
  if(current.missingTransactions||current.status==='paid')return {state:'review',canShip:false,payments};
  if(payments.some(p=>p.status==='authorized'))return {state:'authorized',canShip:false,payments};
  if(pending||current.status==='on_hold')return {state:'pending',canShip:false,payments};
  if(['expired','canceled','voided'].includes(current.status))return {state:current.status,canShip:false,payments,renewable:true};
  if(current.status==='failed'||payments.some(p=>p.invoice_id===row.payment_id&&p.status==='failed'))return {state:'failed',canShip:false,payments,canPay:current.status==='initiated',renewable:current.status==='failed',needsCancel:current.status==='failed'};
  if(current.status==='initiated')return {state:'pending',canShip:false,payments,canPay:true};
  return {state:'review',canShip:false,payments};
}
// Shape a Moyasar payment as an invoice so recordInvoice /
// paymentSummary / completeShipment work unchanged: the payment id plays
// the invoice id, and the payment itself is its single transaction.
function paymentToInvoice(p) {
  const status = String(p.status || 'unknown').toLowerCase();
  const payment = {
    id: String(p.id), invoice_id: String(p.id), status,
    amount: p.amount, currency: p.currency,
    refunded: Number(p.refunded || 0),
    fee: Number.isInteger(p.fee) ? p.fee : null,
    captured: Number.isInteger(p.captured) ? p.captured : (status === 'captured' ? p.amount : 0),
    source: p.source || {}, created_at: p.created_at || null, updated_at: p.updated_at || null,
  };
  return { id: String(p.id), status, currency: p.currency, amount: p.amount, url: '', expired_at: null, payments: [payment] };
}
// An unlinked intent may have been consumed even if the browser lost the response.
// Never reuse or replace it based on local expiry alone: verify with the provider.
async function inspectUnlinkedIntents(row,actor){
  const attempts=db.prepare("SELECT * FROM invoice_attempts WHERE order_id=? AND kind='intent' AND intent_id IS NOT NULL AND invoice_id IS NULL ORDER BY created_at").all(row.id);
  for(const attempt of attempts){
    const remote=await gw.getMoyasarIntent(attempt.intent_id);
    if(remote.id!==attempt.intent_id||remote.amount!==attempt.amount||remote.currency!==attempt.currency||remote.metadata?.order_id!==row.id||remote.metadata?.attempt_id!==attempt.attempt_id)fail('تعذر مطابقة جلسة الدفع لدى ميسّر. لا تعاود الدفع قبل مراجعة الطلب.');
    if(remote.status==='fulfilled'){
      const message='جلسة الدفع السابقة مستخدمة لدى ميسّر، لكن نتيجتها لم تُربط بالطلب. الطلب قيد المراجعة؛ لا تدفع مرة أخرى حتى تتضح النتيجة.';
      db.prepare("UPDATE invoice_attempts SET status='unknown',updated_at=datetime('now') WHERE attempt_id=?").run(attempt.attempt_id);
      db.prepare("UPDATE checkout_meta SET payment_state='review',last_error=? WHERE order_id=?").run(message,row.id);
      state(row.id,'payment_review',actor,{reason:message});fail(message);
    }
    if(!['created','canceled'].includes(remote.status)||!Number.isFinite(Date.parse(remote.expires_at)))fail('تعذر تحديد حالة جلسة الدفع لدى ميسّر. حدّث حالة الطلب قبل المحاولة.');
    const status=remote.status==='canceled'?'cancelled':Date.parse(remote.expires_at)<=Date.now()+60000?'expired':'initiated';
    db.prepare("UPDATE invoice_attempts SET status=?,expired_at=?,updated_at=datetime('now') WHERE attempt_id=?").run(status,remote.expires_at,attempt.attempt_id);
  }
}
async function refreshPayments(row,actor){
  row=rowFor(row.id);
  bootstrapInvoice(row);
  // No linked payment yet (e.g. a fresh intent awaiting fulfillment):
  // there is nothing to reconcile — old attempts are history.
  if(!row.payment_id)return {state:'unpaid',canShip:false,payments:[]};
  const attempts=db.prepare('SELECT * FROM invoice_attempts WHERE order_id=? AND invoice_id IS NOT NULL ORDER BY created_at,attempt_id').all(row.id);
  if(!attempts.length)return {state:'unpaid',canShip:false,payments:[]};
  let current,currentAttempt;
  for(const attempt of attempts){
    let result;
    if(attempt.kind==='intent'){
      const p=await gw.getPayment(attempt.invoice_id);
      if(String(p.id)!==attempt.invoice_id)fail('رقم الدفعة لا يطابق الطلب.');
      result=recordInvoice(row,paymentToInvoice(p),actor);
    }else{
      const p=await gw.getMoyasarInvoice(attempt.invoice_id);
      if(String(p.id)!==attempt.invoice_id)fail('رقم الفاتورة لا يطابق الطلب.');
      result=recordInvoice(row,p,actor);
    }
    if(attempt.invoice_id===row.payment_id){current=result;currentAttempt=attempt;}
  }
  if(!current)fail('الفاتورة الحالية غير موجودة.');
  const summary=paymentSummary(row,current),m=meta(row);
  // An intent payment has nothing to cancel: a failed/expired payment
  // means the intent is already consumed, so never ask to close it.
  if(currentAttempt?.kind==='intent')summary.needsCancel=false;
  if(m.payment_state!==summary.state)event(row.id,'payment_summary',actor,{status:summary.state});
  db.prepare('UPDATE checkout_meta SET payment_state=?,last_sync=?,last_error=? WHERE order_id=?').run(summary.state,new Date().toISOString(),issueStates.has(row.state)?lastIssue(row,m):null,row.id);
  // Once a shipment exists, later payment changes do not erase fulfillment.
  if(row.result){
    if(['refunded','partially_refunded','duplicate_paid','review','mismatch'].includes(summary.state))eventIfChanged(row.id,'post_shipment_payment',summary.state,actor);
  }else if(!['shipping','shipping_unknown','refund_processing','refund_unknown'].includes(row.state)){
    if(m.cancel_requested)state(row.id,['refunded','partially_refunded'].includes(summary.state)?summary.state:summary.canShip?'refund_requested':summary.renewable?'cancelled':'cancellation_pending',actor);
    else if(summary.canShip){if(m.shipping_state!=='unexpected'&&!['shipping_failed','shipping_price_changed'].includes(row.state))state(row.id,'paid',actor);}
    else if(['review','mismatch','duplicate_paid','authorized'].includes(summary.state))state(row.id,'payment_review',actor);
    else if(['refunded','partially_refunded'].includes(summary.state))state(row.id,summary.state,actor);
    else if(summary.state==='expired')state(row.id,'payment_expired',actor);
    else if(summary.state==='failed')state(row.id,'payment_failed',actor);
    else if(!['cancelled','payment_creating'].includes(row.state))state(row.id,'awaiting_payment',actor);
  }
  if(!row.result&&!['shipping','shipping_unknown'].includes(row.state)&&((summary.renewable&&!summary.needsCancel)||summary.state==='refunded'))wallet.release(row.id);
  if(summary.canShip){shopData.commitPaid(row.id);await ensurePaidShopOrder(row.id,actor);}
  return {...summary,current};
}
// Called only after a fresh provider payment check, while holding the order lock.
async function ensurePaidShopOrder(id,actor){
 const row=rowFor(id),m=meta(row);
 if(!shopData.order(id)||m.provider_order_id||m.payment_state!=='paid'||m.cancel_requested||row.result)return;
 if(!['deferred','order_creating','order_unknown','order_failed'].includes(m.shipping_state))return;
 if(m.shipping_state==='order_failed'&&actor!=='admin')return;
 assertLock(id);
 const ambiguous=['order_creating','order_unknown'].includes(m.shipping_state);
 try{
  let result;
  if(ambiguous){
   const found=await torod.findOrder(null,torod.numericReference(number(row)));
   if(!found?.order_id)throw Error('لم يتأكد إنشاء طلب الشحن المدفوع بعد؛ نراجع المرجع دون تكرار الإنشاء.');
   result={orderId:String(found.order_id),raw:{data:found}};
  }else{
   db.prepare("UPDATE checkout_meta SET shipping_state='order_creating' WHERE order_id=?").run(id);
   event(id,'paid_shop_order_creating',actor);
   assertLock(id);result=await torod.createOrder(JSON.parse(row.details),number(row));
  }
  assertLock(id);if(!result?.orderId)throw Error('لم يتأكد رقم الطلب لدى مزود الشحن.');
  db.prepare("UPDATE checkout_meta SET provider_order_id=?,shipping_state='not_created',last_error=NULL WHERE order_id=?").run(String(result.orderId),id);
  db.prepare('UPDATE order_numbers SET provider_order_id=? WHERE sequence=?').run(String(result.orderId),Number(torod.numericReference(number(row))));
  if(result.raw?.data?.tracking_id){db.prepare("UPDATE checkout_meta SET shipping_state='unexpected' WHERE order_id=?").run(id);state(id,'order_review',actor,{message:'أصدر المزود شحنة قبل موافقة تجهيز المتجر؛ راجعها قبل إعادة الإصدار.'});}
  else{state(id,'paid',actor);event(id,'paid_shop_order_created',actor,{providerOrderId:String(result.orderId),recovered:ambiguous});}
 }catch(e){
  assertLock(id);db.prepare('UPDATE checkout_meta SET shipping_state=? WHERE order_id=?').run(!ambiguous&&e.definitiveRejection?'order_failed':'order_unknown',id);
  state(id,'shipping_failed',actor);if(m.last_error!==clean(e.message))error(id,'paid_shop_order_creation_error',e,actor);
  // Payment remains confirmed and inventory sold; do not invite another payment.
 }
}
function eventIfChanged(id,type,value,actor){const previous=db.prepare('SELECT details FROM order_events WHERE order_id=? AND type=? ORDER BY id DESC LIMIT 1').get(id,type);if(!previous||JSON.parse(previous.details).status!==value)event(id,type,actor,{status:value});}
async function prepareOrder(id,actor){
  let row=rowFor(id),m=meta(row);const details=JSON.parse(row.details);
  if(!['order_creating','order_creation_failed'].includes(row.state))return row;
  if(m.cancel_requested)fail('طلب الإلغاء يمنع إعادة التجهيز.');
  state(id,'order_creating',actor);
  try{
    await wallet.assertNewOrder();
    if(!row.warehouse){const warehouse=await require('./accounts').pickupFor(row);db.prepare('UPDATE customer_orders SET warehouse=? WHERE id=?').run(warehouse,id);}
    assertLock(id);const result=await torod.createOrder(details,details.orderNumber);
    db.prepare('UPDATE checkout_meta SET provider_order_id=?,last_error=NULL WHERE order_id=?').run(result.orderId,id);
    if(result.raw?.data?.tracking_id){db.prepare("UPDATE checkout_meta SET shipping_state='unexpected' WHERE order_id=?").run(id);state(id,'order_review',actor,{message:'إصدار قبل الدفع لدى المزود؛ راجع قواعد الإصدار التلقائي.'});}
    else state(id,'created',actor,{providerOrderId:result.orderId});return rowFor(id);
  }catch(e){state(id,e.definitiveRejection?'order_creation_failed':'order_creation_unknown',actor);error(id,'order_creation_error',e,actor);return rowFor(id);}
}
async function recoverOrder(row,actor,{shared=false,trackingId=null}={}){
  // Torod stores the shared numeric sequence for both sh... and shop...;
  // recovery must use that reference rather than either display prefix.
  const m=meta(row),found=await torod.findOrder(m.provider_order_id,torod.numericReference(number(row)),{shared,trackingId});
  if(!found)return null;
  if(!found.order_id)fail('رد متابعة الطلب غير مكتمل.');
  if(!m.provider_order_id){db.prepare('UPDATE checkout_meta SET provider_order_id=? WHERE order_id=?').run(String(found.order_id),row.id);db.prepare('UPDATE order_numbers SET provider_order_id=? WHERE sequence=?').run(String(found.order_id),Number(torod.numericReference(number(row))));}
  if(found.tracking_id&&!row.payment_id&&!row.result){state(row.id,'order_review',actor,{message:'إصدار لدى المزود قبل تأكيد الدفع؛ راجع قواعد الإصدار التلقائي.'});db.prepare("UPDATE checkout_meta SET shipping_state='unexpected' WHERE order_id=?").run(row.id);}
  else if(['order_creating','order_creation_unknown'].includes(row.state))state(row.id,'created',actor,{recovered:true});
  return found;
}
async function startPayment(id,partnerId,{renew=false,previousInvoiceId}={},actor='customer'){
  if(shopData.order(id))fail('استخدم الدفع المضمّن الخاص بالمتجر.');
  return locked(id,async()=>{
    let row=rowFor(id);const m=meta(row);
    if(m.cancel_requested||['cancelled','refund_processing','refund_unknown','refunded','partially_refunded'].includes(row.state))fail('هذا الطلب ملغى أو قيد الاسترداد؛ أنشئ طلبًا جديدًا.');
    if(row.result)return {alreadyShipped:true};
    if(!row.payment_id)await inspectUnlinkedIntents(row,actor);
    if(row.payment_id){
      if(String(JSON.parse(row.selected_quote).partnerId)!==String(partnerId))fail('للطلب دفع مرتبط بشركة الشحن المختارة.');
      const summary=await refreshPayments(row,actor);row=rowFor(id);
      if(summary.canShip)return {alreadyPaid:true,invoiceId:row.payment_id};
      if(summary.canPay)await wallet.reserve(id,JSON.parse(row.selected_quote).basePriceSar);
      if(!renew){return {id:row.payment_id,invoiceId:row.payment_id,status:summary.state,url:summary.canPay?summary.current.raw.url:'',canRetry:!!summary.canPay,canRenew:!!summary.renewable,requiresReview:!summary.canPay&&!summary.renewable,message:paymentMessage(summary.state)};}
      if(row.payment_id!==previousInvoiceId)return {id:row.payment_id,invoiceId:row.payment_id,status:summary.state,url:summary.canPay?summary.current.raw.url:'',canRetry:!!summary.canPay};
      if(!summary.renewable)fail('لا يمكن إنشاء فاتورة أخرى قبل حسم الدفع السابق.');
      if(summary.needsCancel){assertLock(id);await gw.cancelInvoice(row.payment_id);const sealed=await refreshPayments(rowFor(id),actor);if(sealed.canShip)return {alreadyPaid:true,invoiceId:row.payment_id};if(!sealed.renewable||sealed.needsCancel)fail('لم يُؤكد إغلاق الفاتورة السابقة؛ لا يمكن إنشاء دفعة جديدة.');row=rowFor(id);}
      if(db.prepare('SELECT count(*) n FROM invoice_attempts WHERE order_id=?').get(id).n>=10)fail('بلغت محاولات الدفع حدها؛ تواصل مع الدعم.');
      // Terminal invoice re-read above; no successful, pending or authorized transaction exists.
    }else if(!['created'].includes(row.state))fail('حالة الطلب لا تسمح بإنشاء دفع جديد؛ حدّث حالته.');
    let q=row.selected_quote?JSON.parse(row.selected_quote):null;
    if(!q){if(row.quote_expires<Date.now())fail('انتهى عرض السعر؛ حدّث شركات الشحن.');q=JSON.parse(row.quotes).find(q=>String(q.partnerId)===String(partnerId));}
    if(!q||!Number.isFinite(q.priceSar)||q.priceSar<=0)fail('اختر شركة شحن من العرض الحالي.');
    if(!require('./carrier-policy').isAllowedCarrier(q))fail('اختر شركة من الشركات المعتمدة بعد تحديث عروض الشحن.');
    const courierRule=db.prepare('SELECT allowed FROM order_courier_rules WHERE order_id=?').get(id),allowed=courierRule?JSON.parse(courierRule.allowed):[];
    if(allowed.length&&!allowed.includes(String(q.partnerId)))fail('شركة الشحن غير مسموحة لهذا الطلب.');
    gw.assertConfigured('moyasar');
    const currentRates=await torod.courierPartners(meta(row).provider_order_id,row.warehouse,shipmentType(row));
    const currentRate=currentRates.find(rate=>String(rate.partnerId)===String(q.partnerId));
    if(!currentRate||!Number.isFinite(currentRate.rate)||currentRate.rate<0||currentRate.rate>q.basePriceSar)fail('تغير عرض شركة الشحن؛ حدّث شركات الشحن قبل الدفع.');
    if(require('./carrier-service').termsChanged(q,currentRate))fail('تغيرت شروط تسليم الشحنة؛ حدّث شركات الشحن واقرأ التنبيهات قبل الدفع.');
    await wallet.reserve(id,q.basePriceSar);
    const attemptId=crypto.randomUUID(),previous=row.payment_id;
    db.transaction(()=>{db.prepare("INSERT INTO invoice_attempts(attempt_id,order_id,status,amount) VALUES(?,?,'creating',?)").run(attemptId,id,shopData.amount(row,q));db.prepare("UPDATE customer_orders SET state='payment_creating',selected_quote=?,gateway='moyasar',payment_id=NULL,payment_response=NULL WHERE id=?").run(JSON.stringify(q),id);event(id,'payment_creating',actor,{attemptId,previousInvoiceId:previous});})();
    row=rowFor(id);
    try{
      assertLock(id);const p=await gw.createMoyasarInvoice({orderId:id,amountSar:shopData.amount(row,q)/100,description:'Shipment '+number(row),attemptId});
      saveInvoice(row,p.raw,attemptId,actor);state(id,'awaiting_payment',actor);return {...invoiceSafe(p),invoiceId:p.id,canRetry:true};
    }catch(e){
      const rejected=e.creationRejected===true;
      db.prepare('UPDATE invoice_attempts SET status=? WHERE attempt_id=?').run(rejected?'rejected':'unknown',attemptId);
      if(rejected){db.prepare('UPDATE customer_orders SET payment_id=?,payment_response=? WHERE id=?').run(previous,previous?JSON.stringify({id:previous}):null,id);state(id,previous?'payment_expired':'created',actor);wallet.release(id);}
      error(id,'payment_creation_error',e,actor);throw e;
    }
  });
}
// Link a Moyasar payment (created by fulfilling an intent in the
// embedded form) to this order. Verified server-side by fetching the
// payment with the secret key; the browser's report is never trusted.
function savePayment(row, payment, attemptId, actor) {
  const id = String(payment.id || '');
  const expected = shopData.amount(row);
  if (!id || payment.currency !== 'SAR' || payment.amount !== expected) fail('بيانات عملية الدفع لا تطابق الطلب.');
  if (payment.metadata && typeof payment.metadata === 'object') {
    if (payment.metadata.order_id && String(payment.metadata.order_id) !== row.id) fail('عملية الدفع مرتبطة بطلب آخر.');
    if (payment.metadata.attempt_id && String(payment.metadata.attempt_id) !== attemptId) fail('عملية الدفع لا تطابق محاولة الدفع الحالية.');
  }
  const status = String(payment.status || 'unknown').toLowerCase();
  if (!['initiated', 'paid', 'authorized', 'failed', 'captured', 'verified'].includes(status)) fail('حالة عملية الدفع غير صالحة للربط.');
  const previous = db.prepare('SELECT order_id FROM invoice_attempts WHERE invoice_id=?').get(id);
  if (previous && previous.order_id !== row.id) fail('عملية الدفع مرتبطة بطلب آخر.');
  db.prepare("UPDATE invoice_attempts SET invoice_id=?,status=?,updated_at=datetime('now') WHERE attempt_id=? AND order_id=?").run(id, status, attemptId, row.id);
  db.prepare("UPDATE customer_orders SET payment_id=?,gateway='moyasar',payment_response=? WHERE id=?").run(id, JSON.stringify({ id, status }), row.id);
  db.prepare("INSERT INTO payments(id,gateway,order_id,amount_sar,status) VALUES(?,'moyasar',?,?,?) ON CONFLICT(id) DO UPDATE SET status=excluded.status,updated_at=datetime('now')").run(id, row.id, expected / 100, status);
  db.prepare("UPDATE checkout_meta SET payment_state='pending',last_error=NULL WHERE order_id=?").run(row.id);
  event(row.id, 'payment_attached', actor, { paymentId: id, attemptId, status });
}
async function attachPayment(id, paymentId, actor = 'customer') {
  return locked(id, async () => {
    const row = rowFor(id);
    if (typeof paymentId !== 'string' || !/^[\w-]{8,80}$/.test(paymentId)) fail('رقم الدفعة غير صالح.', 400);
    const attempt = db.prepare("SELECT * FROM invoice_attempts WHERE order_id=? AND kind='intent' AND invoice_id IS NULL ORDER BY created_at DESC LIMIT 1").get(id);
    if (!attempt) {
      // Idempotent re-attach of the same payment.
      if (db.prepare("SELECT 1 FROM invoice_attempts WHERE order_id=? AND kind='intent' AND invoice_id=?").get(id, paymentId)) return rowFor(id);
      fail('لا توجد محاولة دفع مضمّنة بانتظار الربط لهذا الطلب.', 409);
    }
    const p = await gw.getPayment(paymentId);
    savePayment(row, p, attempt.attempt_id, actor);
    await refreshPayments(rowFor(id), actor);
    return rowFor(id);
  });
}
// Embedded-form payment: create (or reuse) a Payment Intent instead of
// a hosted invoice. Mirrors startPayment step by step — same guards,
// quote re-check, wallet hold and 10-attempt cap — but the customer pays
// inside the site through Moyasar.js.
async function startIntentPayment(id, partnerId, { renew = false, previousPaymentId } = {}, actor = 'customer') {
  return locked(id, async () => {
    let row = rowFor(id); const m = meta(row);
    if (m.cancel_requested || ['cancelled', 'refund_processing', 'refund_unknown', 'refunded', 'partially_refunded'].includes(row.state)) fail('هذا الطلب ملغى أو قيد الاسترداد؛ أنشئ طلبًا جديدًا.');
    if (row.result) return { alreadyShipped: true };
    if(!row.payment_id)await inspectUnlinkedIntents(row,actor);
    if (row.payment_id) {
      if (String(JSON.parse(row.selected_quote).partnerId) !== String(partnerId)) fail('للطلب دفع مرتبط بشركة الشحن المختارة.');
      const summary = await refreshPayments(row, actor); row = rowFor(id);
      if (summary.canShip) return { alreadyPaid: true, paymentId: row.payment_id };
      if (summary.canPay) await wallet.reserve(id, JSON.parse(row.selected_quote).basePriceSar);
      if (!renew) {
        const currentAttempt = db.prepare('SELECT * FROM invoice_attempts WHERE invoice_id=? AND order_id=?').get(row.payment_id, id);
        // A payable legacy invoice keeps its own hosted link; the
        // embedded form cannot resume it.
        if (currentAttempt?.kind === 'invoice') return { resumeInvoice: true, invoiceId: row.payment_id, status: summary.state, url: summary.current.raw.url || '', canRetry: true, message: paymentMessage(summary.state) };
        return { pendingPayment: true, paymentId: row.payment_id, status: summary.state, message: paymentMessage(summary.state) };
      }
      if (row.payment_id !== previousPaymentId) return { paymentId: row.payment_id, status: summary.state, canRetry: !!summary.canPay, canRenew: !!summary.renewable, requiresReview: !summary.canPay && !summary.renewable, message: paymentMessage(summary.state) };
      if (!summary.renewable) fail('لا يمكن إنشاء دفعة أخرى قبل حسم الدفع السابق.');
      if (summary.needsCancel) {
        assertLock(id); await gw.cancelInvoice(row.payment_id);
        const sealed = await refreshPayments(rowFor(id), actor);
        if (sealed.canShip) return { alreadyPaid: true, paymentId: row.payment_id };
        if (!sealed.renewable || sealed.needsCancel) fail('لم يُؤكد إغلاق الفاتورة السابقة؛ لا يمكن إنشاء دفعة جديدة.');
        row = rowFor(id);
      }
      if (db.prepare('SELECT count(*) n FROM invoice_attempts WHERE order_id=?').get(id).n >= 10) fail('بلغت محاولات الدفع حدها؛ تواصل مع الدعم.');
      // Terminal payment re-read above; no successful, pending or authorized transaction exists.
    } else if (!['created', 'awaiting_payment', 'payment_failed', 'payment_expired'].includes(row.state)) fail('حالة الطلب لا تسمح بإنشاء دفع جديد؛ حدّث حالته.');
    let q = row.selected_quote ? JSON.parse(row.selected_quote) : null;
    if (!q) { if (row.quote_expires < Date.now()) fail('انتهى عرض السعر؛ حدّث شركات الشحن.'); q = JSON.parse(row.quotes).find(q => String(q.partnerId) === String(partnerId)); }
    if (!q || !Number.isFinite(q.priceSar) || q.priceSar <= 0) fail('اختر شركة شحن من العرض الحالي.');
    shopData.assertPayable(row,q);
    if (!require('./carrier-policy').isAllowedCarrier(q)) fail('اختر شركة من الشركات المعتمدة بعد تحديث عروض الشحن.');
    const courierRule = db.prepare('SELECT allowed FROM order_courier_rules WHERE order_id=?').get(id), allowed = courierRule ? JSON.parse(courierRule.allowed) : [];
    if (allowed.length && !allowed.includes(String(q.partnerId))) fail('شركة الشحن غير مسموحة لهذا الطلب.');
    gw.assertConfigured('moyasar');
    const shippingDetails=JSON.parse(row.details);
    const currentRates = shopData.order(id)&&!meta(row).provider_order_id
      ? await torod.quoteWithoutOrder({warehouse:row.warehouse,cityId:shippingDetails.cityId,weight:shippingDetails.weightKg,orderTotal:shippingDetails.orderTotal,boxes:shippingDetails.noOfBox||1})
      : await torod.courierPartners(meta(row).provider_order_id, row.warehouse, shipmentType(row));
    const currentRate = currentRates.find(rate => String(rate.partnerId) === String(q.partnerId));
    if (!currentRate || !Number.isFinite(currentRate.rate) || currentRate.rate < 0 || currentRate.rate > q.basePriceSar) fail('تغير عرض شركة الشحن؛ حدّث شركات الشحن قبل الدفع.');
    if(require('./carrier-service').termsChanged(q,currentRate))fail('تغيرت شروط تسليم الشحنة؛ حدّث شركات الشحن واقرأ التنبيهات قبل الدفع.');
    await wallet.reserve(id, q.basePriceSar);
    // Reuse an unused, unexpired intent for this order instead of
    // creating another one (the client_secret is stored sealed).
    const reusable = db.prepare("SELECT * FROM invoice_attempts WHERE order_id=? AND kind='intent' AND invoice_id IS NULL AND status='initiated' AND client_secret IS NOT NULL AND expired_at IS NOT NULL AND datetime(expired_at)>datetime('now','+1 minute') ORDER BY created_at DESC LIMIT 1").get(id);
    if (reusable) {
      const clientSecret = secrets.open(reusable.client_secret, 'invoice_attempts.client_secret');
      if (/^pi_secret_/.test(clientSecret || '')) return { intentId: reusable.intent_id, clientSecret, publishableKey: gw.moyasarConfig().publishableKey, amountHalalas: reusable.amount, currency: 'SAR', orderId: id, reused: true };
    }
    const attemptId = crypto.randomUUID(), previous = row.payment_id;
    db.transaction(() => { db.prepare("INSERT INTO invoice_attempts(attempt_id,order_id,kind,status,amount) VALUES(?,?,'intent','creating',?)").run(attemptId, id, shopData.amount(row,q)); db.prepare("UPDATE customer_orders SET state='payment_creating',selected_quote=?,gateway='moyasar',payment_id=NULL,payment_response=NULL WHERE id=?").run(JSON.stringify(q), id); event(id, 'payment_creating', actor, { attemptId, previousPaymentId: previous }); })();
    row = rowFor(id);
    try {
      assertLock(id);
      const shopOrder=shopData.order(id),context=shopOrder?require('./shop-payment-context').build(row,shopOrder):{description:'Shipment '+number(row)};
      const intent = await gw.createMoyasarIntent({ orderId: id, amountSar: shopData.amount(row,q)/100, ...context, attemptId, callbackUrl:shopOrder?require('./shop').callbackUrl(id):undefined });
      const saved = saveIntent(row, intent, attemptId, actor);
      state(id, 'awaiting_payment', actor);
      return saved;
    } catch (e) {
      const rejected = e.creationRejected === true;
      db.prepare('UPDATE invoice_attempts SET status=? WHERE attempt_id=?').run(rejected ? 'rejected' : 'unknown', attemptId);
      // Unlike invoices there is no provider-side lookup that can recover
      // an intent whose creation reply was lost, so an ambiguous failure
      // releases the order back to a retryable state instead of leaving
      // it stuck in payment_creating. A duplicate intent at the provider
      // (if one was created) is single-use and expires within an hour.
      db.prepare('UPDATE customer_orders SET payment_id=?,payment_response=? WHERE id=?').run(previous, previous ? JSON.stringify({ id: previous }) : null, id);
      state(id, previous ? 'payment_expired' : 'created', actor); wallet.release(id);
      error(id, 'payment_creation_error', e, actor); throw e;
    }
  });
}
function paymentMessage(status){return ({failed:'فشلت محاولة الدفع ولم تُصدر شحنة. يمكنك إعادة المحاولة على الفاتورة نفسها إن كانت متاحة.',expired:'انتهت فاتورة الدفع. يمكنك إنشاء محاولة جديدة لنفس الطلب.',pending:'الدفع لم يتأكد بعد. لا تنشئ طلبًا أو دفعة أخرى.',authorized:'المبلغ محجوز ولم يُحصّل بعد؛ الطلب قيد المراجعة.',paid:'تم الدفع. يمكنك متابعة إصدار الشحنة بدون دفع جديد.',refunded:'تم استرداد المبلغ. الطلب غير قابل للشحن.',partially_refunded:'تم استرداد جزء من المبلغ؛ يلزم مراجعة الطلب.',duplicate_paid:'وصلت أكثر من عملية ناجحة؛ يلزم مراجعة المبالغ الزائدة.',canceled:'الفاتورة ملغاة.',voided:'عملية الدفع ملغاة.'})[status]||'تعذر حسم حالة الدفع؛ حدّث الحالة أو تواصل مع الإدارة قبل دفع جديد.';}
function completeShipment(row,shipped,p,actor){
  if(!shipped.trackingId)fail('رقم التتبع غير متوفر؛ يحتاج إصدار الشحنة مراجعة.');
  const q=JSON.parse(row.selected_quote),d=JSON.parse(row.details);
  const actualCost=meta(row).review_cost;
  if(actualCost!=null)q.basePriceSar=actualCost;
  const settled=db.prepare("SELECT id FROM payment_transactions WHERE order_id=? AND invoice_id=? AND status IN ('paid','captured') AND refunded=0").all(row.id,row.payment_id);
  if(settled.length!==1)fail('عملية التحصيل غير محسومة.');
  const result={invoiceId:row.payment_id,paymentTransactionId:settled[0].id,shipmentId:shipped.shipmentId||null,trackingId:shipped.trackingId,awsLabel:shipped.awsLabel||'',trackingUrl:'',status:shipped.status||'Ready For Pickup',priceSar:q.priceSar};
  db.transaction(()=>{
    if(db.prepare('SELECT 1 FROM shipments WHERE order_id=?').get(row.id))return;
    const insert=db.prepare(`INSERT INTO shipments(order_id,tracking_id,courier_name,courier_partner_id,recipient_name,recipient_phone,email,city,district,address,item_description,order_total,payment,weight_kg,price_sar,status,aws_label,tracking_url) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(row.id,result.trackingId,q.name,q.partnerId,d.recipientName,d.recipientPhone,d.email,d.city,d.district,d.address,d.itemDescription,d.orderTotal,'Prepaid',d.weightKg,q.priceSar,result.status,result.awsLabel,'');
    result.localShipmentId=Number(insert.lastInsertRowid);
    pricing.saveFinancials(row.id,pricing.financials(q,p));
    db.prepare("UPDATE customer_orders SET state='shipped',result=? WHERE id=?").run(JSON.stringify(result),row.id);
    db.prepare("UPDATE checkout_meta SET shipping_state='issued',last_error=NULL WHERE order_id=?").run(row.id);
    wallet.markShipped(row.id);
    event(row.id,'shipped',actor,{shipmentId:result.shipmentId,localShipmentId:result.localShipmentId,trackingId:result.trackingId,invoiceId:row.payment_id});
  })();return result;
}
async function issueShipment(row,summary,actor,{acceptCost=false,expectedCost}={}){
  if(row.result)return JSON.parse(row.result);
  if(!summary.canShip)fail(paymentMessage(summary.state));
  if(!shopData.mayShip(row.id))fail('طلب المتجر بانتظار التجهيز من الإدارة.');
  const m=meta(row);if(m.shipping_state==='unexpected')fail('يوجد إصدار لدى المزود يحتاج مراجعة قبل إصدار آخر.');if(m.cancel_requested)fail('طلب الإلغاء/الاسترداد يمنع إصدار الشحنة.');
  if(!['paid','shipping_failed','shipping_price_changed'].includes(row.state))fail('الشحنة قيد المعالجة أو تحتاج مراجعة.');
  if(!m.provider_order_id||!row.warehouse)fail('بيانات طلب الشحن غير مكتملة.');
  const selected=JSON.parse(row.selected_quote);
  let rates;
  try{rates=await torod.courierPartners(m.provider_order_id,row.warehouse,shipmentType(row));}catch(e){state(row.id,'shipping_failed',actor);db.prepare("UPDATE checkout_meta SET shipping_state='failed' WHERE order_id=?").run(row.id);error(row.id,'shipping_quote_error',e,actor);throw e;}
  const current=rates.find(r=>String(r.partnerId)===String(selected.partnerId));
  if(!current||!Number.isFinite(current.rate)||current.rate<0){state(row.id,'shipping_failed',actor);db.prepare("UPDATE checkout_meta SET shipping_state='failed',last_error='شركة الشحن لم تعد متاحة؛ حدّث الحالة أو اطلب استردادًا.' WHERE order_id=?").run(row.id);fail('شركة الشحن لم تعد متاحة لهذا المسار.');}
  db.prepare('UPDATE checkout_meta SET review_cost=? WHERE order_id=?').run(current.rate,row.id);
  if(current.rate>selected.basePriceSar&&(!acceptCost||Number(expectedCost)!==current.rate)){
    state(row.id,'shipping_price_changed',actor,{previousCost:selected.basePriceSar,newCost:current.rate});db.prepare("UPDATE checkout_meta SET shipping_state='price_changed',last_error=? WHERE order_id=?").run('ارتفعت تكلفة الشحن إلى '+current.rate+' ريال؛ تحتاج موافقة الإدارة أو استرداد المبلغ.',row.id);fail('تم الدفع، لكن تكلفة الشحن تغيرت. ستراجع الإدارة الإصدار دون طلب دفع جديد.');
  }
  if(current.rate!==selected.basePriceSar)event(row.id,'shipping_cost_confirmed',actor,{previousCost:selected.basePriceSar,actualCost:current.rate});
  try{
    return await wallet.issue(row.id,current.rate,async()=>{
      state(row.id,'shipping',actor);db.prepare("UPDATE checkout_meta SET shipping_state='issuing' WHERE order_id=?").run(row.id);
      assertLock(row.id);const shipped=await torod.shipOrder(m.provider_order_id,row.warehouse,JSON.parse(row.selected_quote).partnerId,shipmentType(row));
      return completeShipment(row,shipped,{raw:summary.current.raw},actor);
    });
  }catch(e){
    if(e.walletBlocked){
      e.message='تم الدفع وطلبك محفوظ. الإصدار متوقف مؤقتًا وتراجعه الإدارة؛ لا تدفع مرة أخرى.';
      state(row.id,'shipping_failed',actor);db.prepare("UPDATE checkout_meta SET shipping_state='funding_wait' WHERE order_id=?").run(row.id);
    }else{
      state(row.id,e.definitiveRejection?'shipping_failed':'shipping_unknown',actor);
      db.prepare('UPDATE checkout_meta SET shipping_state=? WHERE order_id=?').run(e.definitiveRejection?'failed':'unknown',row.id);
    }
    error(row.id,'shipping_error',e,actor);throw e;
  }
}
async function syncInternal(id,actor,{fulfill=false,sharedTracking=false}={}){
  let row=rowFor(id);meta(row);
  if(['order_creating','order_creation_unknown'].includes(row.state)){await recoverOrder(row,actor);row=rowFor(id);}
  if(row.state==='payment_creating'){
    // Only invoices can be recovered from the provider side; an intent
    // whose creation reply was lost has no recoverable identifier.
    const attempt=db.prepare("SELECT * FROM invoice_attempts WHERE order_id=? AND kind='invoice' AND invoice_id IS NULL AND status IN ('creating','unknown') ORDER BY created_at DESC LIMIT 1").get(id);
    if(attempt){const invoice=await gw.findInvoice(id,attempt.attempt_id);if(invoice){saveInvoice(row,invoice,attempt.attempt_id,actor);state(id,'awaiting_payment',actor);row=rowFor(id);}}
  }
  if(!row.payment_id&&!row.result)await inspectUnlinkedIntents(row,actor);
  let summary;
  if(row.payment_id){summary=await refreshPayments(row,actor);row=rowFor(id);}
  if(['shipping','shipping_unknown'].includes(row.state)){
    const found=await recoverOrder(row,actor);
    if(found?.tracking_id&&summary?.canShip)completeShipment(row,{shipmentId:found.shipment_id,trackingId:String(found.tracking_id),awsLabel:found.aws_label,status:found.status},{raw:summary.current.raw},actor);
  }else if(row.result){
    const lastPoll=db.prepare('SELECT last_polled_ms FROM shipping_status_polls WHERE order_id=?').get(id)?.last_polled_ms||0;
    const found=actor==='worker'&&Date.now()-lastPoll<300000?null:await recoverOrder(row,actor,{shared:actor==='worker'||sharedTracking,trackingId:JSON.parse(row.result).awsLabel?JSON.parse(row.result).trackingId:null});
    if(found?.tracking_id&&String(found.tracking_id)!==JSON.parse(row.result).trackingId)fail('رقم تتبع المزود لا يطابق البوليصة المحفوظة.');
    if(found?.status||found?.aws_label){const result=JSON.parse(row.result),nextStatus=found.status?clean(found.status):result.status,nextLabel=found.aws_label||result.awsLabel,nextStatusAr=found.statusArabic?clean(found.statusArabic):'';if(result.status!==nextStatus||result.awsLabel!==nextLabel||(nextStatusAr&&result.statusAr!==nextStatusAr)){const statusChanged=result.status!==nextStatus||!!nextStatusAr&&result.statusAr!==nextStatusAr;result.status=nextStatus;if(nextStatusAr)result.statusAr=nextStatusAr;else if(statusChanged)delete result.statusAr;result.awsLabel=nextLabel;db.prepare('UPDATE customer_orders SET result=? WHERE id=?').run(JSON.stringify(result),id);db.prepare('UPDATE shipments SET status=?,aws_label=? WHERE order_id=?').run(result.status,result.awsLabel,id);event(id,statusChanged?'shipment_status':'shipment_label_updated',actor,{status:result.status});}}
    if(found)db.prepare('INSERT INTO shipping_status_polls VALUES(?,?) ON CONFLICT(order_id) DO UPDATE SET last_polled_ms=excluded.last_polled_ms').run(id,Date.now());
  }else if(fulfill&&shopData.mayShip(id)&&(row.state==='paid'||(row.state==='shipping_failed'&&meta(row).shipping_state==='funding_wait'))&&summary?.canShip&&!meta(row).cancel_requested)await issueShipment(row,summary,actor);
  if(meta(rowFor(id)).cancel_requested&&rowFor(id).state==='created'&&!rowFor(id).payment_id)state(id,'cancelled',actor);
  reconcileRefunds(id,actor);
  db.prepare('UPDATE checkout_meta SET last_sync=? WHERE order_id=?').run(new Date().toISOString(),id);
  return rowFor(id);
}
async function sync(id,actor='customer',options={}){return locked(id,async()=>{try{return await syncInternal(id,actor,options);}catch(e){meta(rowFor(id));error(id,'sync_error',e,actor);db.prepare('UPDATE checkout_meta SET last_sync=? WHERE order_id=?').run(new Date().toISOString(),id);throw e;}});}
async function ship(id,actor='customer',options={}){
  return locked(id,async()=>{let row=rowFor(id);if(row.result)return JSON.parse(row.result);const summary=await refreshPayments(row,actor);row=rowFor(id);return issueShipment(row,summary,actor,options);});
}
async function cancel(id,actor='customer'){
  return locked(id,async()=>{
    let row=rowFor(id);const m=meta(row);
    if(row.result||['shipping','shipping_unknown'].includes(row.state)){db.prepare('UPDATE checkout_meta SET cancel_requested=1 WHERE order_id=?').run(id);event(id,'shipment_cancellation_requested',actor);return {review:true,message:'سُجل طلب إلغاء الشحنة. يلزم تأكيد الناقل قبل اعتبارها ملغاة أو استرداد رسومها.'};}
    if(row.state==='cancelled')return {cancelled:true};
    db.prepare('UPDATE checkout_meta SET cancel_requested=1 WHERE order_id=?').run(id);eventIfChanged(id,'cancellation_requested','requested',actor);
    if(['payment_creating','order_creating','order_creation_unknown'].includes(row.state))return {review:true,message:'سُجل طلب الإلغاء. نتيجة العملية السابقة غير مؤكدة؛ سيتم التحقق قبل حسم الإلغاء أو الاسترداد.'};
    state(id,'cancellation_pending',actor);
    if(row.payment_id){
      let summary=await refreshPayments(row,actor);row=rowFor(id);
      if(summary.canShip||['duplicate_paid','partially_refunded','refunded'].includes(summary.state)){
        db.prepare('UPDATE checkout_meta SET cancel_requested=1 WHERE order_id=?').run(id);state(id,summary.state==='refunded'?'refunded':'refund_requested',actor);return {review:true,message:'سُجل طلب الاسترداد. لن تُصدر شحنة جديدة لهذا الطلب.'};
      }
      if(['authorized','pending','review','mismatch'].includes(summary.state)&&!summary.canPay)return {review:true,message:'سُجل طلب الإلغاء، والدفع ما زال قيد المعالجة أو المراجعة. لن تُصدر شحنة جديدة.'};
      if(!summary.renewable||summary.needsCancel){try{assertLock(id);await gw.cancelInvoice(row.payment_id);summary=await refreshPayments(rowFor(id),actor);if(!summary.renewable)fail('لم يُؤكد إلغاء الفاتورة؛ حدّث الحالة.');}catch(e){error(id,'cancellation_error',e,actor);throw e;}}
    }
    db.prepare('UPDATE checkout_meta SET cancel_requested=1 WHERE order_id=?').run(id);await cancelLiveIntent(id);state(id,'cancelled',actor);wallet.release(id);return {cancelled:true};
  });
}
// Cancel a live unused intent so it cannot be fulfilled afterwards.
// Best-effort: the intent expires on its own within an hour anyway.
async function cancelLiveIntent(id){const live=db.prepare("SELECT intent_id FROM invoice_attempts WHERE order_id=? AND kind='intent' AND invoice_id IS NULL AND intent_id IS NOT NULL ORDER BY created_at DESC LIMIT 1").get(id);if(!live)return;try{await gw.cancelMoyasarIntent(live.intent_id);}catch{}}
function reconcileRefunds(id,actor){
  for(const r of db.prepare("SELECT * FROM refund_requests WHERE order_id=? AND status IN ('processing','unknown')").all(id)){
    const p=db.prepare('SELECT refunded FROM payment_transactions WHERE id=? AND order_id=?').get(r.payment_id,id);
    if(p&&p.refunded>=r.prior_refunded+r.amount){db.prepare("UPDATE refund_requests SET status='completed',updated_at=datetime('now') WHERE id=?").run(r.id);event(id,'refund_completed',actor,{requestId:r.id,paymentId:r.payment_id,amountSar:r.amount/100});}
  }
  const row=rowFor(id),m=meta(row);
  if(!row.result&&['refunded','partially_refunded'].includes(m.payment_state))state(id,m.payment_state,actor);
}
async function refund(id,body,actor='admin'){
  return locked(id,async()=>{
    let row=rowFor(id);meta(row);await refreshPayments(row,actor);row=rowFor(id);
    if(['shipping','shipping_unknown','payment_creating'].includes(row.state))fail('أكمل مراجعة العملية المعلقة قبل الاسترداد.');
    if(typeof body.requestId!=='string'||!/^[a-zA-Z0-9-]{16,80}$/.test(body.requestId))fail('معرف طلب الاسترداد غير صالح.',400);
    const previous=db.prepare('SELECT * FROM refund_requests WHERE id=?').get(body.requestId);
    if(previous){if(previous.order_id!==id||previous.payment_id!==body.paymentId||previous.amount!==Math.round(Number(body.amountSar)*100))fail('معرف الاسترداد مستخدم.');return previous;}
    if(db.prepare("SELECT 1 FROM refund_requests WHERE order_id=? AND status IN ('processing','unknown')").get(id))fail('يوجد استرداد قيد المعالجة؛ حدّث الحالة قبل محاولة جديدة.');
    const p=db.prepare('SELECT * FROM payment_transactions WHERE id=? AND order_id=?').get(body.paymentId,id);
    const amount=Math.round(Number(body.amountSar)*100);
    if(!p||!['paid','captured'].includes(p.status)||!Number.isSafeInteger(amount)||amount<=0||amount>p.amount-p.refunded)fail('مبلغ الاسترداد أو عملية الدفع غير صالحين.',400);
    if(typeof body.reason!=='string'||body.reason.trim().length<3)fail('سبب الاسترداد مطلوب.',400);
    db.transaction(()=>{db.prepare("INSERT INTO refund_requests(id,order_id,payment_id,amount,prior_refunded,status,reason) VALUES(?,?,?,?,?,'processing',?)").run(body.requestId,id,p.id,amount,p.refunded,body.reason.slice(0,300));db.prepare('UPDATE checkout_meta SET cancel_requested=1 WHERE order_id=?').run(id);if(!row.result)state(id,'refund_processing',actor);event(id,'refund_requested',actor,{requestId:body.requestId,paymentId:p.id,amountSar:amount/100,reason:body.reason.slice(0,300)});})();
    let accepted=false;
    try{assertLock(id);await gw.refundPayment(p.id,amount);accepted=true;await refreshPayments(rowFor(id),actor);reconcileRefunds(id,actor);}catch(e){const rejected=!accepted&&e.creationRejected===true;db.prepare("UPDATE refund_requests SET status=?,updated_at=datetime('now') WHERE id=?").run(rejected?'rejected':'unknown',body.requestId);if(!row.result)state(id,rejected?'refund_requested':'refund_unknown',actor);error(id,'refund_error',e,actor);throw e;}
    return db.prepare('SELECT * FROM refund_requests WHERE id=?').get(body.requestId);
  });
}
function details(row,{admin=false}={}){
  const m=meta(row);bootstrapInvoice(row);
  const invoices=db.prepare('SELECT attempt_id,invoice_id,intent_id,kind,status,amount,currency,url,expired_at,created_at,updated_at FROM invoice_attempts WHERE order_id=? ORDER BY created_at,attempt_id').all(row.id);
  const transactions=db.prepare('SELECT * FROM payment_transactions WHERE order_id=? ORDER BY created_at,id').all(row.id).map(({order_id,...p})=>p);
  const history=db.prepare('SELECT id,type,actor,details,created_at FROM order_events WHERE order_id=? ORDER BY id DESC LIMIT 100').all(row.id).map(e=>({...e,details:JSON.parse(e.details)}));
  const refunds=db.prepare('SELECT id,payment_id,amount,status,reason,created_at FROM refund_requests WHERE order_id=? ORDER BY created_at').all(row.id);
  const current=invoices.find(i=>i.invoice_id===row.payment_id);
  const result=row.result?JSON.parse(row.result):null;
  const paymentsBlocked=['paid','authorized','duplicate_paid','review','mismatch','refunded','partially_refunded'].includes(m.payment_state)||m.cancel_requested||!!result;
  const active=transactions.some(p=>['initiated','authorized','verified'].includes(p.status));
  return {proposedCost:admin?m.review_cost:undefined,paymentState:m.payment_state,shippingState:m.shipping_state,lastError:!admin&&row.state==='shipping_price_changed'?'تم الدفع وتغير عرض الشحن؛ الإدارة تراجع الإصدار دون طلب دفع جديد.':lastIssue(row,m),lastSync:m.last_sync,lastShippingSync:db.prepare('SELECT last_polled_ms FROM shipping_status_polls WHERE order_id=?').get(row.id)?.last_polled_ms||null,cancelRequested:!!m.cancel_requested,invoiceId:row.payment_id,transactions:transactions.map(({fee,...p})=>admin?{...p,fee}:p),invoices:invoices.map(i=>({...i,url:!paymentsBlocked&&!active&&i.invoice_id===row.payment_id&&i.status==='initiated'?i.url:''})),events:history.map(e=>admin?e:{...e,details:Object.fromEntries(Object.entries(e.details).filter(([k])=>['status','invoiceId','paymentId','amountSar','refundedSar','trackingId','localShipmentId','shipmentId','message'].includes(k)))}),refunds,providerOrderId:admin?m.provider_order_id:undefined,shipmentId:result?.shipmentId||null,localShipmentId:result?.localShipmentId||null,trackingId:result?.trackingId||null,trackingStatusAr:result?.statusAr||'',trackingStatus:result?.status||null,actions:{canPay:!paymentsBlocked&&!active&&current?.status==='initiated',canRenew:!paymentsBlocked&&!active&&['expired','canceled','voided','failed'].includes(current?.status),canShip:!m.cancel_requested&&!result&&m.payment_state==='paid'&&['paid','shipping_failed'].includes(row.state),canRetryCreation:row.state==='order_creation_failed'&&!m.cancel_requested,canCancel:!['cancelled','refunded'].includes(row.state)},financial:admin?financialFor(row.id):undefined};
}
async function attachInvoice(id,invoiceId,actor='admin'){
  return locked(id,async()=>{const row=rowFor(id);if(row.state!=='payment_creating'||row.payment_id)fail('لا توجد محاولة غامضة قابلة للربط.');const attempt=db.prepare("SELECT * FROM invoice_attempts WHERE order_id=? AND kind='invoice' AND status IN ('creating','unknown') ORDER BY created_at DESC LIMIT 1").get(id);const p=await gw.getMoyasarInvoice(invoiceId);if(!attempt||p.raw?.metadata?.order_id!==id||p.raw?.metadata?.attempt_id!==attempt.attempt_id)fail('الفاتورة لا تحمل مرجع هذه المحاولة.');saveInvoice(row,p.raw,attempt.attempt_id,actor);state(id,'awaiting_payment',actor);await refreshPayments(rowFor(id),actor);return rowFor(id);});
}
async function tick(){
  require('./operations');
  const started=Date.now();db.prepare("INSERT INTO worker_runs(name,started_at,last_error) VALUES('reconcile',?,NULL) ON CONFLICT(name) DO UPDATE SET started_at=excluded.started_at,last_error=NULL").run(started);
  try{
    const t=torod.getConfig();if(!t.clientId||!t.clientSecret||!gw.moyasarConfig().secretKey)return;
    const rows=db.prepare(`SELECT o.id FROM customer_orders o LEFT JOIN checkout_meta m ON m.order_id=o.id LEFT JOIN sync_schedule j ON j.order_id=o.id WHERE o.state NOT IN ('created','order_creation_failed') AND (o.payment_id IS NOT NULL OR o.state IN ('order_creating','order_creation_unknown','payment_creating','shipping','shipping_unknown')) AND o.created_at>datetime('now','-30 days') AND (m.last_sync IS NULL OR datetime(m.last_sync)<datetime('now','-1 minute')) AND COALESCE(j.next_at,0)<=? ORDER BY COALESCE(m.last_sync,'') LIMIT 10`).all(Date.now());
    for(const row of rows){try{await sync(row.id,'worker',{fulfill:true});db.prepare('DELETE FROM sync_schedule WHERE order_id=?').run(row.id);}catch(e){const failures=Math.min(12,(db.prepare('SELECT failures FROM sync_schedule WHERE order_id=?').get(row.id)?.failures||0)+1);db.prepare('INSERT INTO sync_schedule VALUES(?,?,?) ON CONFLICT(order_id) DO UPDATE SET failures=excluded.failures,next_at=excluded.next_at').run(row.id,failures,Date.now()+(e.provider==='torod'&&e.status===429?60000:Math.min(6*3600000,60000*2**failures)));db.prepare("UPDATE worker_runs SET last_error=? WHERE name='reconcile'").run(clean(e.message));}}
  }catch(e){db.prepare("UPDATE worker_runs SET last_error=? WHERE name='reconcile'").run(clean(e.message));}
  finally{db.prepare("UPDATE worker_runs SET finished_at=? WHERE name='reconcile'").run(Date.now());}
}
let running=false;
function startWorker(){const timer=setInterval(async()=>{if(running)return;running=true;try{await tick();}finally{running=false;}},60_000);timer.unref();return timer;}
module.exports={meta,lastIssue,event,state,error,locked,prepareOrder,recoverOrder,startPayment,startIntentPayment,attachPayment,sync,ship,cancel,refund,details,attachInvoice,refreshPayments,rowFor,number,shipmentType,paymentMessage,startWorker,tick,clean};
