'use strict';
(async function () {
  const $=id=>document.getElementById(id), tg=window.Telegram?.WebApp;
  const id=location.pathname.split('/').pop(), storageKey='shipchat-checkout:'+id;
  let token, data, mounted=false, submitting=false, checking=false, stopped=false, timer;
  const setStatus=(text,type='')=>{$('status').textContent=text;$('status').className=type;};
  function hidePayment() { $('payment').hidden=true;$('external').hidden=true;$('fallback-note').hidden=true;$('moyasar-form').replaceChildren();mounted=false; }
  function fatal(message) {stopped=true;clearInterval(timer);hidePayment();$('check').hidden=true;setStatus(message,'error');}
  function back() {if(tg?.initData)tg.close();else location.href='https://t.me/Shipchat1bot';}
  $('back').addEventListener('click',back);
  try {tg?.ready();tg?.expand();} catch { /* Plain browser also works. */ }
  try {
    const supplied=new URLSearchParams(location.hash.slice(1)).get('checkout');
    if (supplied && /^[a-f0-9]{64}$/.test(supplied)) sessionStorage.setItem(storageKey,supplied);
    token=sessionStorage.getItem(storageKey);
    // Keep the capability out of navigation, referrers and payment callbacks.
    history.replaceState(null,'',location.pathname+location.search);
  } catch {fatal('تعذر تهيئة نافذة الدفع. افتح زر الدفع مجددًا من البوت.');return;}
  if (!/^[a-f0-9]{32}$/.test(id) || !/^[a-f0-9]{64}$/.test(token || '')) {fatal('افتح صفحة الدفع من أحدث زر في محادثة البوت.');return;}
  async function request(check=false) {
    const response=await fetch('/api/telegram-checkout/'+id+(check?'/check':''),{
      method:check?'POST':'GET',credentials:'omit',cache:'no-store',
      headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},
      ...(check?{body:'{}'}:{}),signal:AbortSignal.timeout(20_000),
    });
    const result=await response.json();
    if (!response.ok) {
      if ([401,404,409,410].includes(response.status)) fatal(result.error || 'افتح أحدث زر دفع من البوت.');
      throw new Error(result.error || 'تعذر تحديث حالة الدفع. حاول مجددًا.');
    }
    return result;
  }
  function external() {
    if (!data?.fallbackUrl || !data.canPay || submitting) return;
    // This URL is provider-validated on the server; it pays the same invoice.
    if(tg?.initData && tg.openLink)tg.openLink(location.origin+location.pathname+'#checkout='+token);else window.open(data.fallbackUrl,'_blank','noopener,noreferrer');
  }
  $('external').addEventListener('click',external);
  function render(result) {
    data=result;$('summary').hidden=false;
    $('amount').textContent=(result.amount/100).toFixed(2);
    $('carrier').textContent=result.carrier;$('order').textContent=result.orderNumber;
    $('delivery').textContent=result.delivery;$('delivery').hidden=!result.delivery;
    $('notice').textContent=result.notices.join(' ');$('notice').hidden=!result.notices.length;
    $('check').hidden=false;
    if(result.paid){hidePayment();setStatus(result.shipped?'تم الدفع وإصدار البوليصة. ارجع للمحادثة لاستلامها.':'تم تأكيد الدفع. نتابع إصدار البوليصة؛ لا تدفع مرة أخرى.','success');return;}
    if(!result.canPay){hidePayment();setStatus(['expired','canceled','voided'].includes(result.status)?'الفاتورة غير متاحة للدفع. ارجع للبوت لتحديث الطلب.':'الدفع قيد المعالجة أو المراجعة. حدّث الحالة قبل أي محاولة أخرى.');return;}
    $('external').hidden=!result.fallbackUrl;$('fallback-note').hidden=!result.fallbackUrl;
    if(submitting)return;
    setStatus('اختر طريقة الدفع لإكمال شحنتك.');
    if(mounted)return;
    if(!window.Moyasar?.init){setStatus('تعذر تحميل نموذج الدفع. يمكنك فتح الدفع في المتصفح.','error');return;}
    const invoiceId=result.invoiceId, amount=result.amount;
    mounted=true;$('payment').hidden=false;
    let applePay=false;
    try{applePay=!!window.ApplePaySession?.canMakePayments();}catch{}
    try {
      window.Moyasar.init({
        element:'#moyasar-form',amount,currency:'SAR',invoice_id:invoiceId,
        publishable_api_key:result.publishableKey,description:'ShipChat '+result.orderNumber,
        callback_url:result.callbackUrl,language:'ar',fixed_width:false,
        methods:applePay?['applepay','creditcard']:['creditcard'],supported_networks:['mada','visa','mastercard','amex'],
        credit_card:{save_card:false},apple_pay:{country:'SA',label:'ShipChat',validate_merchant_url:'https://api.moyasar.com/v1/applepay/initiate'},
        on_initiating:async()=>{
          if(submitting || stopped)return false;
          submitting=true;$('external').disabled=true;
          try {
            const current=await request(true);
            if(!current.canPay || current.invoiceId!==invoiceId || current.amount!==amount){submitting=false;render(current);return false;}
            setStatus('جاري إكمال الدفع عبر ميسّر…');return true;
          } catch(e){submitting=false;if(!stopped)setStatus(e.message,'error');return false;}
          finally{if(!submitting)$('external').disabled=false;}
        },
        on_failure:async()=>{submitting=false;$('external').disabled=false;setStatus('لم تكتمل المحاولة. تحقق من بيانات البطاقة أو حدّث حالة الدفع.','error');},
      });
    } catch {hidePayment();$('external').hidden=!result.fallbackUrl;setStatus('تعذر عرض نموذج الدفع. افتح الدفع في المتصفح.','error');}
  }
  async function check(provider=false) {
    if(checking || stopped || (submitting && !provider))return;
    checking=true;$('check').disabled=true;
    try{const result=await request(provider);if(!stopped)render(result);}catch(e){if(!stopped){$('check').hidden=false;setStatus(e.message || 'تعذر الاتصال. حاول مجددًا.','error');}}
    finally{checking=false;$('check').disabled=false;}
  }
  $('check').addEventListener('click',()=>check(true));
  await check(true);
  if(!stopped)timer=setInterval(()=>{if(!document.hidden)check(false);},5000);
  window.addEventListener('pageshow',event=>{if(event.persisted){submitting=false;check(true);}});
})();
