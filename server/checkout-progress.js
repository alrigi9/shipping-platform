'use strict';
const {db}=require('./db');
// Operational checkout milestones only. Never accept text, form values, URLs or payment credentials.
const labels={quotes_ready:'جُلبت عروض الشحن',quotes_viewed:'ظهرت خيارات الشركات',courier_selected:'اختار شركة شحن',payment_clicked:'ضغط زر الدفع',card_ready:'ظهر نموذج البطاقة',checkout_error:'تعذر إكمال خطوة في الواجهة',resumed:'استكمل الطلب'};
function record(id,step,details={},actor='customer'){
  const type='checkout_'+step,encoded=JSON.stringify(details);
  const recent=db.prepare("SELECT type,details,created_at FROM order_events WHERE order_id=? AND type LIKE 'checkout_%' ORDER BY id DESC LIMIT 1").get(id);
  if(recent?.type===type&&recent.details===encoded&&Date.now()-Date.parse(recent.created_at.replace(' ','T')+'Z')<30000)return;
  db.prepare('INSERT INTO order_events(order_id,type,actor,details) VALUES(?,?,?,?)').run(id,type,actor,encoded);
}
function clientEvent(row,body){
  const reject=()=>{const e=new Error('خطوة متابعة غير صحيحة.');e.status=400;throw e;};
  if(!body||typeof body.step!=='string'||Object.keys(body).some(k=>!['step','courierId','method','phase','reason','providerStatus'].includes(k))||!Object.hasOwn(labels,body.step)||body.step==='quotes_ready')reject();
  if(!['created','awaiting_payment','payment_failed','payment_expired','payment_creating','payment_review'].includes(row.state)){const e=new Error('انتهت خطوة الدفع لهذا الطلب.');e.status=409;throw e;}
  if(body.step!=='checkout_error'&&(body.reason!==undefined||body.providerStatus!==undefined))reject();
  const details={};
  if(['courier_selected','payment_clicked','card_ready'].includes(body.step)){
    const list=JSON.parse(row.quotes||'[]'),selected=JSON.parse(row.selected_quote||'null');
    const q=[...list,...(selected?[selected]:[])].find(q=>String(q.partnerId)===String(body.courierId));
    if(!q)reject();
    details.courierId=String(q.partnerId);details.carrier=String(q.name||'شركة الشحن').slice(0,100);
  }
  if(['payment_clicked','card_ready'].includes(body.step)){
    if(!['card','applepay'].includes(body.method))reject();details.method=body.method;
  }
  if(body.step==='checkout_error'){
    if(!['quotes','payment','resume'].includes(body.phase))reject();details.phase=body.phase;
    if(body.reason!==undefined){
      if(body.phase!=='payment'||!['applepay_merchant_network','applepay_fulfill_network','applepay_merchant_response','applepay_fulfill_response','applepay_intent_unavailable','applepay_merchant_rejected','applepay_fulfill_rejected'].includes(body.reason))reject();
      details.reason=body.reason;
    }
    if(body.providerStatus!==undefined){
      if(!details.reason||!Number.isInteger(body.providerStatus)||body.providerStatus<100||body.providerStatus>599)reject();
      details.providerStatus=body.providerStatus;
    }
  }
  record(row.id,body.step,details);
}
function summary(row){
  const last=db.prepare("SELECT type,details,created_at FROM order_events WHERE order_id=? AND type LIKE 'checkout_%' ORDER BY id DESC LIMIT 1").get(row.id);
  const choice=db.prepare("SELECT details FROM order_events WHERE order_id=? AND type='checkout_courier_selected' ORDER BY id DESC LIMIT 1").get(row.id);
  const clicked=db.prepare("SELECT created_at FROM order_events WHERE order_id=? AND type='checkout_payment_clicked' ORDER BY id DESC LIMIT 1").get(row.id);
  const attempts=db.prepare('SELECT count(*) n FROM invoice_attempts WHERE order_id=?').get(row.id).n;
  const quotes=JSON.parse(row.quotes||'[]');
  return {label:last?labels[last.type.slice(9)]||'متابعة الطلب':quotes.length?'جُلبت عروض الشحن — التفاعل السابق غير مسجّل':'أُنشئ الطلب',at:last?.created_at||null,source:last?.actor==='customer'?'browser':last?'server':'legacy',carrier:choice?JSON.parse(choice.details).carrier:null,paymentClickedAt:clicked?.created_at||null,paymentAttempts:attempts,quoteCount:quotes.length};
}
module.exports={record,clientEvent,summary};
