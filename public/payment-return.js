'use strict';
// Apply a dismissed announcement before the body is parsed, avoiding a flash.
try{if(sessionStorage.getItem('shipPromoDismissed'))document.documentElement.classList.add('promo-dismissed');}catch{}
// Runs in <head> so the new-shipment form never flashes on a payment return.
window.paymentReturnActive=!!new URLSearchParams(location.search).get('order')&&!location.hash.startsWith('#/admin');
if(window.paymentReturnActive)document.documentElement.classList.add('payment-return');
function finishPaymentReturn(order){
  if(!window.paymentReturnActive)return;
  window.paymentReturnActive=false;
  document.documentElement.classList.remove('payment-return');
  hide(document.getElementById('paymentReturn'));
  history.replaceState(null,'',location.pathname+'#/orders?order='+encodeURIComponent(order.id));
  showView('shipments',{load:false,navigate:false});
  const box=document.getElementById('shipmentsList'),notice=document.createElement('p');
  notice.className='ok';notice.setAttribute('role','status');
  notice.textContent=order.result?'تم تأكيد الدفع وإصدار الشحنة.':'تم تأكيد الدفع. يمكنك متابعة إصدار البوليصة من تفاصيل طلبك؛ لا تحتاج إلى دفع جديد.';
  const card=orderCard(order);card.open=true;box.replaceChildren(notice,card);
}
document.addEventListener('DOMContentLoaded',()=>{
  if(!window.paymentReturnActive)return;
  const id=new URLSearchParams(location.search).get('order'),panel=document.getElementById('paymentReturn'),title=document.getElementById('paymentReturnTitle'),message=document.getElementById('paymentReturnMessage'),actions=document.getElementById('paymentReturnActions');
  let running=false;
  function display(heading,text,busy=false){title.textContent=heading;message.textContent=text;panel.setAttribute('aria-busy',String(busy));actions.replaceChildren();}
  function button(label,fn){const b=document.createElement('button');b.type='button';b.className='primary';b.textContent=label;b.addEventListener('click',async()=>{b.disabled=true;try{await fn();}catch{message.textContent='تعذر الاتصال للتحقق من الدفع. لا تدفع مرة أخرى قبل تحديث الحالة.';}finally{b.disabled=false;}});actions.appendChild(b);}
  async function request(path,options={}){
    const controller=new AbortController(),timeout=setTimeout(()=>controller.abort(),20000);
    try{return await api(path,{...options,signal:controller.signal});}finally{clearTimeout(timeout);}
  }
  async function check(){
    if(running||!window.paymentReturnActive)return;
    running=true;display('جاري تأكيد الدفع','نتحقق من نتيجة الدفع ونجهّز طلبك. لا تدفع مرة أخرى ولا تنشئ طلبًا جديدًا.',true);
    try{
      // Moyasar appends ?id=<paymentId> to the callback URL. If the
      // browser never ran on_completed (e.g. the tab was closed mid-3DS),
      // link the payment here before syncing.
      const returnedPaymentId=new URLSearchParams(location.search).get('id');
      if(returnedPaymentId){
        try{await request('/api/payments/moyasar/'+encodeURIComponent(id)+'/attach',{method:'POST',body:JSON.stringify({paymentId:returnedPaymentId})});}catch{/* sync below reports the real state */}
      }
      for(let attempt=0;attempt<3;attempt++){
        const path='/api/orders/'+encodeURIComponent(id);
        let order;
        try{order=await request(path+'/sync',{method:'POST',body:'{}'});}catch(error){
          // Issuance can fail after the server has already confirmed payment.
          // A stored paid result is safe to show; never offer retry from stale unpaid data.
          const saved=await request(path);
          if(saved.lifecycle?.paymentState==='paid'){finishPaymentReturn(saved);return;}
          throw error;
        }
        if(!window.paymentReturnActive)return;
        const info=order.lifecycle||{},paid=info.paymentState==='paid';
        if(paid){finishPaymentReturn(order);return;}
        const failed=['failed','expired','canceled','voided'].includes(info.paymentState)||order.state==='payment_expired';
        if(failed&&(info.actions?.canPay||info.actions?.canRenew)){
          display('لم يكتمل الدفع','يمكنك إعادة الدفع لنفس الطلب '+order.orderNumber+'؛ لن ننشئ طلب شحن جديدًا.');
          button('العودة للدفع',()=>customerPay(order,!info.actions.canPay,true));
          button('تحديث حالة الدفع',check);return;
        }
        if(['review','mismatch','authorized','duplicate_paid','refunded','partially_refunded'].includes(info.paymentState)||info.cancelRequested){
          display('الدفع يحتاج متابعة','طلبك '+order.orderNumber+' محفوظ. تواصل معنا لمراجعة حالته قبل إجراء أي دفع جديد.');button('تحديث حالة الدفع',check);return;
        }
        if(attempt<2)await new Promise(resolve=>setTimeout(resolve,5000));
      }
      display('بانتظار تأكيد الدفع','لم تصل نتيجة نهائية بعد. لا تعِد الدفع؛ اضغط تحديث الحالة للتحقق مرة أخرى.');
    }catch{
      if(!window.paymentReturnActive)return;
      display('تعذر تأكيد الدفع الآن','قد يتأخر الرد أو ينقطع الاتصال. هذا لا يعني فشل الدفع؛ لا تدفع مرة أخرى قبل التحقق.');
    }finally{running=false;}
    if(window.paymentReturnActive)button('تحديث حالة الدفع',check);
  }
  check();
});
