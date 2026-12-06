'use strict';
/* Shipment form -> courier -> payment. Guided chat is optional. */
function safeHtml(strings, ...values) {
  const escape = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' }[c]));
  return strings.reduce((out, part, i) => out + part + (i < values.length ? escape(values[i]) : ''), '');
}
function safeUrl(value) {
  if (typeof value !== 'string' || !value.trim()) return '';
  try {
    const u = new URL(value, location.origin);
    if (u.username || u.password) return '';
    if (u.origin === location.origin && /^\/api\/orders\/[^/]+\/label$/.test(u.pathname)) return u.href;
    return u.protocol === 'https:' && !/torod/i.test(u.hostname) ? u.href : '';
  } catch { return ''; }
}
const $ = (s) => document.querySelector(s);
const show = (el) => el.classList.remove('hidden');
const hide = (el) => el.classList.add('hidden');
function showError(el, msg) { el.textContent = msg; show(el); }
function hideError(el) { hide(el); el.textContent = ''; }

async function api(path, opts = {}) {
  const catalog = (!opts.method || opts.method === 'GET') && /^\/api\/(cities|districts)(?:\?|$)/.test(path);
  for (let attempt = 0; attempt < 60; attempt++) {
    const res = await fetch(path, {
      ...opts,
      headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok || json.ok === false) throw new Error(json.error || `خطأ HTTP ${res.status}`);
    if (!catalog || res.status !== 202 || !json.loading) return json;
    await new Promise(resolve => setTimeout(resolve, 1000));
  }
  throw new Error('استغرق تحميل القائمة وقتًا طويلًا. أعد المحاولة.');
}

// ---------- customer navigation ----------
const customerRoutes={form:'#/new',shipments:'#/orders',account:'#/account',team:'#/team',receive:'#/receive',checkout:'#/checkout'};
const chatPanel=document.getElementById('view-chat'),chatLauncher=document.getElementById('chatLauncher');
function fitChatPanel(){
  const viewport=window.visualViewport;
  chatPanel.style.setProperty('--chat-viewport-height',(viewport?.height||window.innerHeight)+'px');
  chatPanel.style.setProperty('--chat-keyboard-offset',Math.max(0,window.innerHeight-(viewport?.height||window.innerHeight)-(viewport?.offsetTop||0))+'px');
}
function openChat(){
  if(document.body.classList.contains('admin-mode'))return;
  fitChatPanel();show(chatPanel);document.body.classList.add('chat-mode');chatLauncher.setAttribute('aria-expanded','true');
  document.body.classList.toggle('chat-expanded',chatPanel.classList.contains('is-expanded'));
  document.getElementById('chatClose').focus({preventScroll:true});
}
function closeChat(restoreFocus=true){
  const wasOpen=!chatPanel.classList.contains('hidden');
  hide(chatPanel);document.body.classList.remove('chat-mode','chat-expanded');chatLauncher.setAttribute('aria-expanded','false');
  if(location.hash==='#/chat')history.replaceState(null,'',location.pathname+location.search+'#/');
  if(wasOpen&&restoreFocus)chatLauncher.focus({preventScroll:true});
}
document.getElementById('chatExpand').addEventListener('click',()=>{
  const expanded=chatPanel.classList.toggle('is-expanded');
  const button=document.getElementById('chatExpand');
  const label=expanded?'تصغير المحادثة':'تكبير المحادثة لملء الشاشة';
  button.setAttribute('aria-pressed',String(expanded));
  button.setAttribute('aria-label',label);button.title=label;
  chatPanel.setAttribute('aria-modal',String(expanded));
  document.body.classList.toggle('chat-expanded',expanded);
  fitChatPanel();
});
document.addEventListener('keydown',e=>{
  if(e.key!=='Tab'||!document.body.classList.contains('chat-expanded')||!chatPanel.contains(document.activeElement))return;
  const controls=[...chatPanel.querySelectorAll('button,a[href],input,select,textarea,[tabindex="0"]')].filter(el=>!el.disabled&&el.getClientRects().length);
  const first=controls[0],last=controls.at(-1);
  if(e.shiftKey&&document.activeElement===first){e.preventDefault();last?.focus();}
  else if(!e.shiftKey&&document.activeElement===last){e.preventDefault();first?.focus();}
});
document.getElementById('chatClose').addEventListener('click',()=>closeChat());
document.addEventListener('keydown',e=>{if(e.key==='Escape'&&!chatPanel.classList.contains('hidden')){e.preventDefault();closeChat();}});
document.addEventListener('pointerdown',e=>{if(!chatPanel.classList.contains('hidden')&&!chatPanel.contains(e.target)&&!chatLauncher.contains(e.target))closeChat(false);});
window.addEventListener('resize',fitChatPanel);
window.visualViewport?.addEventListener('resize',fitChatPanel);
window.visualViewport?.addEventListener('scroll',fitChatPanel);
function showView(name,{navigate=true,load=true}={}) {
  if(name==='chat')return openChat();
  closeChat(false);
  if(!customerRoutes[name])name='form';
  for(const [id,view] of [['customerLogin','account'],['customerOrdersLink','shipments']]){const link=document.getElementById(id);if(name===view)link.setAttribute('aria-current','page');else link.removeAttribute('aria-current');}
  for(const v of Object.keys(customerRoutes))document.getElementById('view-'+v).classList.toggle('hidden',v!==name);
  if(navigate&&location.hash!==customerRoutes[name])history.pushState(null,'',location.pathname+location.search+customerRoutes[name]);
  if(name==='account')document.querySelectorAll('.account-nav a').forEach((link,index)=>{if(index===0)link.setAttribute('aria-current','location');else link.removeAttribute('aria-current');});
  if (name !== 'form') hide(document.getElementById('flowCard'));
  if (name === 'shipments' && load) loadShipments();
  if(name==='account'&&load)window.loadAccountPage?.();
  if(name==='team'&&load)window.loadTeamPage?.();
  if(name==='checkout'&&load)window.loadCheckoutPage?.();
  if(name==='receive'&&load)window.loadReceivePage?.();
  if (name === 'form' && document.getElementById('citySelect').options.length <= 1) loadFormCities();
  window.scrollTo(0,0);
}
document.getElementById('chatLauncher').addEventListener('click',()=>showView('chat'));
document.querySelectorAll('[data-form]').forEach(b=>b.addEventListener('click',()=>showView('form')));

// ---------- shared order state ----------
function requestKey(){return typeof crypto.randomUUID==='function'?crypto.randomUUID():Array.from(crypto.getRandomValues(new Uint8Array(16)),b=>b.toString(16).padStart(2,'0')).join('');}
const sessionReady=api('/api/session').catch(()=>null);
const state = {
  requestId: null,
  requestHash: null,
  order: null,      // collected shipment data
  orderId: null,    // Torod order id
  couriers: [],
  selected: null,   // chosen courier
  paymentId: null,  // Moyasar payment id (intent flow) or invoice id (legacy invoice flow)
  paymentKind: null, // 'intent' | 'invoice' — which flow created paymentId
  renew: null,       // {renew:true, previousPaymentId} for a fresh attempt after a dead one
  gateway: 'moyasar',
};
let paymentStartPending = false;
let paymentSubmitting = false;
let activeCardForm = null;
try { Object.assign(state, JSON.parse(sessionStorage.getItem('shippingFlow') || '{}')); } catch {}
function saveFlow() { sessionStorage.setItem('shippingFlow', JSON.stringify(state)); }

// Disable courier/payment buttons left in the chat history. They stay
// visible, but after a shipment ends (or a new one starts) they must not
// be tappable — otherwise an old button could pay/ship with a stale
// courier choice. Chips ("أبغى شحنة جديدة") live in #chatChips, outside
// #chatBox, so they stay enabled.
function disableStaleChatButtons() {
  document.querySelectorAll('#chatBox button').forEach((b) => { b.disabled = true; });
}
function clearFormPayment() {
  document.querySelectorAll('#paySection a').forEach(link=>link.remove());
  clearCardPayment();
  hideError(document.getElementById('flowError'));
  const notice=document.getElementById('flowOk');notice.replaceChildren();hide(notice);
  hide(document.getElementById('shipBtn'));
}

// Clear every trace of the previous shipment's courier/payment choice, so
// a new shipment can never reuse it. The idempotency key (requestId /
// requestHash) is deliberately NOT cleared here: a network retry of the
// same submission must reuse the same key so the server returns the same
// order instead of creating a duplicate.
function resetSelection() {
  state.order = null; state.orderId = null; state.orderNumber = null;
  state.couriers = []; state.selected = null; state.paymentId = null;
  state.paymentKind = null; state.renew = null;
  state.gateway = 'moyasar';
  sessionStorage.removeItem('shippingFlow');
  disableStaleChatButtons();
  hide(document.getElementById('flowCard'));
  hide(document.getElementById('paySection'));
  clearFormPayment();
}

function resetFlow() {
  resetSelection();
  state.requestId = null; state.requestHash = null;
  hide(document.getElementById('flowError')); hide(document.getElementById('flowOk'));
}

// ---------- Apple Pay availability ----------
// Availability of the native Apple Pay sheet on this device/browser.
function applePayAvailable() {
  try {
    return !!(window.ApplePaySession && window.ApplePaySession.canMakePayments && window.ApplePaySession.canMakePayments());
  } catch { return false; }
}

// ---------- step 1: create order ----------
// inChat=true renders couriers/payment/waybill inside the chat;
// inChat=false uses the shared flowCard (form flow).
async function createOrderAndShowCouriers(order, errorEl, inChat) {
  // Fresh shipment: never carry the previous courier/payment into a new
  // order — the customer must always pick from the fresh courier list.
  resetSelection();
  hideError(errorEl);
  try {
    await sessionReady;
    if(window.ensureCustomerVerification&&!await window.ensureCustomerVerification(order.senderPhone))return;
    const fingerprint=JSON.stringify(order);
    if(!state.requestId||state.requestHash!==fingerprint){state.requestId=requestKey();state.requestHash=fingerprint;saveFlow();}
    const res = await api('/api/orders', { method: 'POST', headers:{'Idempotency-Key':state.requestId}, body: JSON.stringify(order) });
    state.order = order;
    state.orderId = res.orderId; state.orderNumber = res.orderNumber; saveFlow();
    if(res.state&&res.state!=='created'){showView('shipments');throw new Error('حُفظ طلبك '+res.orderNumber+'. راجع حالته في الصفحة المعروضة قبل إعادة المحاولة.');}
    const list = await api('/api/couriers', { method: 'POST', body: JSON.stringify({ orderId: res.orderId, payment: order.payment }) });
    state.couriers = list.couriers;
    if (!state.couriers.length) throw new Error('لا توجد شركات شحن متاحة لهذا الطلب حالياً — جرّب مرة ثانية.');
    if (inChat) chatShowCouriers();
    else { renderCouriers(); show(document.getElementById('flowCard')); document.getElementById('flowCard').scrollIntoView({ behavior: 'smooth' }); }
  } catch (e) {
    showError(errorEl, e.message);
    if (inChat) chatMsg('صار خطأ: ' + e.message, 'bot');
  }
}

// ---------- step 2a: courier list (form flow, flowCard) ----------
// Keep the provider's unit/range, but show a single Arabic delivery estimate.
function deliveryEstimate(courier) {
  const raw=String(courier.deliveryTime||'').replace(/[٠-٩۰-۹]/g,c=>String(c.charCodeAt(0)-(c>='۰'?1776:1632))).trim();
  if(/^(same day|نفس اليوم)$/i.test(raw))return 'نفس اليوم';
  const match=raw.match(/(\d+(?:\.\d+)?)(?:\s*(?:[-–—]|to|إلى|الى)\s*(\d+(?:\.\d+)?))?\s*(business\s*days?|working\s*days?|days?|hours?|hrs?|أيام(?:\s*عمل)?|ايام(?:\s*عمل)?|يوم(?:\s*عمل)?|ساعات|ساعة)/i);
  const fallback=!raw&&courier.days!=null&&courier.days!==''?Number(courier.days):null;
  const first=match?Number(match[1]):fallback,last=match&&match[2]?Number(match[2]):first;
  if(first==null||!Number.isFinite(first)||first<=0||last<first)return 'مدة التوصيل غير محددة';
  const hours=match&&/hours?|hrs?|ساعة|ساعات/i.test(match[3]);
  const unit=n=>hours?(n>=3&&n<=10?'ساعات':'ساعة'):(n>=3&&n<=10?'أيام عمل':'يوم عمل');
  if(last!==first)return `من ${first} إلى ${last} ${unit(last)}`;
  if(first===1)return hours?'ساعة واحدة':'يوم عمل واحد';
  if(first===2)return hours?'ساعتان':'يومان عمل';
  return `${first} ${unit(first)}`;
}

function renderCouriers() {
  clearFormPayment();
  const box = document.getElementById('courierList');
  box.innerHTML = '';
  state.couriers.forEach((c) => {
    const div = document.createElement('div');
    div.className = 'courier';
    div.innerHTML = safeHtml`<div><strong>${c.name}</strong><br><span class="small">${deliveryEstimate(c)}</span></div><div class="price">${c.priceSar} ريال</div>`;
    div.setAttribute('aria-disabled',String(c.available===false));
    if(c.available===false){const note=document.createElement('span');note.className='courier-unavailable';note.textContent='غير متاحة مؤقتًا؛ اختر شركة أخرى.';div.append(note);}
    div.addEventListener('click', () => {
      if(c.available===false||paymentStartPending||paymentSubmitting)return;
      clearCardPayment();
      state.selected = c;
      document.querySelectorAll('.courier').forEach((x) => x.classList.remove('selected'));
      div.classList.add('selected');
      show(document.getElementById('paySection'));
      document.getElementById('shipBtn').classList.add('hidden');
      applyApplePayState(document.getElementById('flowApayBtn'), document.getElementById('flowApayNote'));
    });
    box.appendChild(div);
  });
  hide(document.getElementById('paySection'));
}

// ---------- step 2b: courier list INSIDE the chat ----------
function chatShowCouriers() {
  chatMsg('تمام، هذه شركات الشحن المتاحة — مرتبة من الأرخص للأغلى. اضغط على الشركة اللي تبيها:', 'bot');
  const bubble = chatBubble();
  const wrap = document.createElement('div');
  state.couriers.forEach((c) => {
    const b = document.createElement('button');
    b.className = 'courier-btn';b.disabled=c.available===false;
    b.innerHTML = safeHtml`<strong>${c.name}</strong><span class="price">${c.priceSar} ريال</span><br><span class="small">${deliveryEstimate(c)}</span>`;
    if(c.available===false){const note=document.createElement('span');note.className='courier-unavailable';note.textContent='غير متاحة مؤقتًا';b.append(note);}
    b.addEventListener('click', () => {
      if(paymentStartPending||paymentSubmitting)return;
      clearCardPayment();
      state.selected = c;
      wrap.querySelectorAll('.courier-btn').forEach((x) => x.classList.remove('selected'));
      b.classList.add('selected');
      chatMsg(`اخترت شركة ${c.name} — ${c.priceSar} ريال.`, 'user');
      chatShowPayment();
    });
    wrap.appendChild(b);
  });
  bubble.appendChild(wrap);
}

function applyApplePayState(btn, noteEl) {
  if (!btn) return;
  const ok = applePayAvailable();
  btn.disabled = !ok;
  if (noteEl) noteEl.classList.toggle('hidden', ok);
}

// ---------- step 3: payment INSIDE the chat ----------
// Buttons are built with createElement/textContent — never innerHTML — so
// no user-supplied string can reach the DOM as markup here.
function chatShowPayment() {
  chatMsg('الآن الدفع — الدفع مسبق فقط. اختر طريقة الدفع:', 'bot');
  const bubble = chatBubble();
  const apayOk = applePayAvailable();
  const payBtn = (cls, label, disabled) => {
    const b = document.createElement('button');
    b.className = cls; b.textContent = label; b.disabled = !!disabled;
    bubble.appendChild(b);
    return b;
  };
  const note = (text) => {
    const d = document.createElement('div');
    d.className = 'pay-note'; d.textContent = text;
    bubble.appendChild(d);
  };
  const appleBtn = payBtn('apay-btn', ' Pay — ادفع عبر Apple Pay', !apayOk);
  if (!apayOk) note('Apple Pay غير متوفر على هذا الجهاز/المتصفح — استخدم البطاقة بالأسفل.');
  const cardBtn = payBtn('pay-card-btn', 'ادفع بالبطاقة — مدى / فيزا / ماستركارد', false);
  note('الدفع يتم هنا داخل الموقع عبر ميسر — بيانات بطاقتك لا تصل إلى خوادمنا. Apple Pay يفتح نافذة الدفع مباشرة على أجهزة آبل المدعومة. بعد تأكيد الدفع تُصدر البوليصة فورًا.');
  const verifyBtn = payBtn('primary hidden', 'تحقق من الدفع والشحن وإصدار البوليصة', false);
  appleBtn.addEventListener('click', async () => {
    await startPayment('moyasar', 'chat', verifyBtn, true);
  });
  cardBtn.addEventListener('click', async () => {
    await startPayment('moyasar', 'chat', verifyBtn, false);
  });
  verifyBtn.addEventListener('click', () => verifyAndShip('chat'));
}

// ---------- embedded Moyasar payment form (in-site, no hosted redirect) ----------
// Moyasar.js is self-hosted (public/moyasar/) and loaded lazily, only
// when a payment starts. Card fields live in our page and post straight
// from the browser to api.moyasar.com — card data never touches our
// server (PCI scope is SAQ A-EP, not SAQ-A).
let moyasarFormLoading = null;
function loadMoyasarForm() {
  if (window.Moyasar) return Promise.resolve();
  if (moyasarFormLoading) return moyasarFormLoading;
  moyasarFormLoading = new Promise((resolve, reject) => {
    const link = document.createElement('link');
    link.rel = 'stylesheet'; link.href = '/moyasar/moyasar.css';
    document.head.appendChild(link);
    const script = document.createElement('script');
    script.src = '/moyasar/moyasar.umd.min.js';
    script.onload = () => (window.Moyasar ? resolve() : reject(new Error('تعذر تحميل نموذج الدفع.')));
    script.onerror = () => reject(new Error('تعذر تحميل نموذج الدفع. تحقق من الاتصال وحاول مرة أخرى.'));
    document.head.appendChild(script);
  });
  moyasarFormLoading.catch(() => { moyasarFormLoading = null; });
  return moyasarFormLoading;
}

function clearCardPayment() {
  if (activeCardForm) activeCardForm.host.remove();
  activeCardForm = null;
  document.querySelectorAll('.mysr-host').forEach(el => el.remove());
}

// Both methods use the same server-approved intent and settlement checks.
function paymentCallbacks(orderId, selected, context, verifyBtn, container) {
  const isCurrent = () => state.orderId === orderId && state.selected === selected;
  const approvedIntent = r => {
    if (!isCurrent()) return false;
    if (r.amountHalalas !== Math.round(selected.priceSar * 100) || r.currency !== 'SAR') {
      throw new Error('تغير مبلغ الدفع؛ حدّث شركات الشحن قبل الدفع.');
    }
    state.renew = null; saveFlow();
    return { payment_intent: { id: r.intentId, client_secret: r.clientSecret } };
  };
  const showVerify = () => { if (context === 'chat') show(verifyBtn); else show(document.getElementById('shipBtn')); };
  const failPayment = (message) => {
    showError(context === 'chat' ? document.getElementById('chatError') : document.getElementById('flowError'), message);
    if (context === 'chat') chatMsg('تعذر إتمام الدفع: ' + message, 'bot');
  };
  return {
    on_initiating: async () => {
      // A stale form (an older bubble) must never pay for a newer order.
      if (state.orderId !== orderId || state.selected !== selected) return false;
      const body = { orderId, courierPartnerId: selected.partnerId };
      if (state.renew) { body.renew = true; body.previousPaymentId = state.renew.previousPaymentId; }
      let r;
      try {
        r = await api('/api/payments/moyasar/intent', { method: 'POST', body: JSON.stringify(body) });
      } catch (e) { failPayment(e.message); return false; }
      if (!isCurrent()) return false;
      if (r.alreadyShipped) { if (context === 'chat') chatWaybill(r.result); else { showOk('البوليصة صدرت مسبقًا.'); appendWaybillLinks(document.getElementById('flowOk'), r.result); } return false; }
      if (r.alreadyPaid) { state.paymentId = r.paymentId; state.paymentKind = 'intent'; state.gateway = 'moyasar'; saveFlow(); await verifyAndShip(context); return false; }
      if (r.resumeInvoice) {
        // A payable legacy invoice keeps its own hosted link; the
        // embedded form cannot resume it.
        const link = document.createElement('a');
        link.href = safeUrl(r.url); link.target = '_blank'; link.rel = 'noopener noreferrer';
        link.textContent = 'أكمل الدفع على الفاتورة الحالية';
        container.appendChild(link);
        failPayment('لديك فاتورة دفع سابقة ما زالت صالحة — أكملها من الرابط أعلاه ثم اضغط "تحقق من الدفع والشحن".');
        showVerify();
        return false;
      }
      if (r.pendingPayment) { failPayment(r.message); showVerify(); return false; }
      if (r.canRenew) {
        // The previous attempt is dead; retry once with a fresh intent.
        try {
          const retry = await api('/api/payments/moyasar/intent', { method: 'POST', body: JSON.stringify({ orderId, courierPartnerId: selected.partnerId, renew: true, previousPaymentId: state.paymentId }) });
          if (retry.intentId && retry.clientSecret) return approvedIntent(retry);
        } catch (e) { /* fall through to the message below */ }
        failPayment(r.message || 'انتهت محاولة الدفع؛ أنشئ محاولة جديدة من صفحة طلباتي.');
        return false;
      }
      if (!r.intentId || !r.clientSecret) { failPayment(r.message || 'تعذر إنشاء جلسة الدفع.'); return false; }
      return approvedIntent(r);
    },
    on_completed: async (payment) => {
      // Always attach the result to its original order, even if the UI moved.
      try {
        await api('/api/payments/moyasar/' + encodeURIComponent(orderId) + '/attach', { method: 'POST', body: JSON.stringify({ paymentId: payment.id }) });
      } catch (e) {
        // The payment exists at Moyasar; keep its id so the verify
        // button (and the ?id= return fallback) can attach it.
        if (!isCurrent()) return;
        state.paymentId = payment.id; state.paymentKind = 'intent'; state.gateway = 'moyasar'; saveFlow();
        failPayment('تم إنشاء الدفعة لكن تعذر ربطها فورًا — اضغط "تحقق من الدفع والشحن" بالأسفل.');
        showVerify();
        return;
      }
      if (!isCurrent()) return;
      state.paymentId = payment.id; state.paymentKind = 'intent'; state.gateway = 'moyasar'; saveFlow();
      if (payment.status === 'paid') { await verifyAndShip(context); showVerify(); return; }
      // initiated: the form redirects to the bank's 3DS page itself;
      // the verify button stays as a fallback after the return.
      showVerify();
    },
  };
}

// Card rendering is a singleton; repeating the outer button reuses it.
async function renderEmbeddedPayment(container, context, verifyBtn) {
  const orderId = state.orderId, selected = state.selected;
  const config = await api('/api/payments/moyasar/config');
  if (state.orderId !== orderId || state.selected !== selected) return;
  clearCardPayment();
  const host = document.createElement('div');
  host.className = 'mysr-host';
  const formEl = document.createElement('div');
  formEl.id = 'mysr-card-form';
  formEl.className = 'mysr-form';
  host.appendChild(formEl);
  container.appendChild(host);
  activeCardForm = { host, orderId, selected, context };
  const callbacks = paymentCallbacks(orderId, selected, context, verifyBtn, container);
  try {
    window.Moyasar.init({
      element: '#' + formEl.id,
      amount: Math.round(selected.priceSar * 100), currency: 'SAR',
      description: `Shipment ${orderId} via ${selected.name}`,
      publishable_api_key: config.publishableKey,
      callback_url: location.origin + '/?order=' + encodeURIComponent(orderId),
      methods: ['creditcard'], supported_networks: ['mada', 'visa', 'mastercard', 'amex'],
      language: 'ar', use_payment_intent: true,
      on_initiating: async () => {
        if (paymentStartPending || paymentSubmitting || !host.isConnected) return false;
        paymentSubmitting = true;
        try {
          const approved = await callbacks.on_initiating();
          if (!approved || !host.isConnected) { paymentSubmitting = false; return false; }
          return approved;
        } catch (error) {
          paymentSubmitting = false;
          showError(document.getElementById(context === 'chat' ? 'chatError' : 'flowError'), error.message);
          return false;
        }
      },
      on_completed: async payment => {
        try { await callbacks.on_completed(payment); }
        finally { paymentSubmitting = false; }
      },
      on_failure: async () => { paymentSubmitting = false; },
    });
  } catch (error) { clearCardPayment(); throw error; }
}

// Native Apple Pay starts synchronously, before loading config or an intent.
async function startPayment(gateway, context, verifyBtn, viaApplePay) {
  if(paymentStartPending||paymentSubmitting)return;
  const err = context === 'chat' ? document.getElementById('chatError') : document.getElementById('flowError');
  hideError(err);
  if(!state.orderId||!state.selected){showError(err,'اختر شركة الشحن أولًا.');return;}
  const orderId=state.orderId,selected=state.selected;
  if (!viaApplePay && activeCardForm?.host.isConnected && activeCardForm.orderId === orderId && activeCardForm.selected === selected && activeCardForm.context === context) {
    activeCardForm.host.scrollIntoView({ block: 'center', behavior: 'smooth' });
    activeCardForm.host.querySelector('input')?.focus({ preventScroll: true });
    return;
  }
  paymentStartPending=true;
  const controls=[...document.querySelectorAll('.apay-btn,.pay-card-btn,.courier-btn')].map(button=>({button,disabled:button.disabled}));
  const couriers=[...document.querySelectorAll('.courier')].map(element=>({element,disabled:element.getAttribute('aria-disabled')}));
  controls.forEach(({button})=>{button.disabled=true;button.setAttribute('aria-busy','true');});
  couriers.forEach(({element})=>element.setAttribute('aria-disabled','true'));
  try {
    if (viaApplePay) {
      if (!applePayAvailable()) throw new Error('Apple Pay غير متوفر على هذا الجهاز — استخدم البطاقة.');
      clearCardPayment();
      const container = context === 'chat' ? verifyBtn.parentElement : document.getElementById('paySection');
      const callbacks = paymentCallbacks(orderId, selected, context, verifyBtn, container);
      await openApplePay({
        amount: Math.round(selected.priceSar * 100),
        loadConfig: () => api('/api/payments/moyasar/config'),
        prepare: callbacks.on_initiating, completed: callbacks.on_completed,
        isCurrent: () => state.orderId === orderId && state.selected === selected,
      });
    } else {
      await loadMoyasarForm();
      if(state.orderId!==orderId || state.selected!==selected)return;
      const container = context === 'chat' ? verifyBtn.parentElement : document.getElementById('paySection');
      await renderEmbeddedPayment(container, context, verifyBtn);
      if (state.orderId !== orderId || state.selected !== selected) return;
      if (context !== 'chat') showOk('أكمل الدفع بالبطاقة في النموذج بالأسفل.');
    }
  } catch (e) {
    if(state.orderId===orderId){
      showError(err, e.message);
      if (context === 'chat') chatMsg('صار خطأ في الدفع: ' + e.message, 'bot');
    }
  } finally {
    paymentStartPending=false;
    controls.forEach(({button,disabled})=>{
      if(!button.isConnected)return;
      button.removeAttribute('aria-busy');
      button.disabled=disabled||(state.orderId!==orderId&&!!button.closest('#chatBox'));
    });
    couriers.forEach(({element,disabled})=>{if(element.isConnected)element.setAttribute('aria-disabled',disabled);});
  }
}

// Form-flow payment buttons (same shared logic as the chat).
document.getElementById('flowApayBtn').addEventListener('click', async () => {
  await startPayment('moyasar', 'form', null, true);
});
document.getElementById('flowCardBtn').addEventListener('click', async () => {
  await startPayment('moyasar', 'form', null, false);
});

function showOk(msg) {
  const el = document.getElementById('flowOk');
  el.textContent = msg; show(el);
}

// ---------- step 4: verify payment, ship & waybill ----------
async function verifyAndShip(context) {
  const err = context === 'chat' ? document.getElementById('chatError') : document.getElementById('flowError');
  hideError(err);
  try {
    // Intent flow: make sure the payment is linked before shipping.
    // Attach is idempotent, and a best-effort attach is enough here —
    // /api/ship re-validates the payment and fails cleanly if the link
    // is still missing, so the user can simply press verify again.
    if (state.paymentKind === 'intent' && state.paymentId) {
      try {
        await api('/api/payments/moyasar/' + encodeURIComponent(state.orderId) + '/attach', { method: 'POST', body: JSON.stringify({ paymentId: state.paymentId }) });
      } catch (e) { /* ship below reports the real state */ }
    }
    const o = state.order;
    const r = await api('/api/ship', { method: 'POST', body: JSON.stringify({
      orderId: state.orderId, courierPartnerId: state.selected.partnerId, courierName: state.selected.name,
      quotedPriceSar: state.selected.priceSar, payment: o.payment, gateway: state.gateway,
      paymentId: state.paymentId, recipientName: o.recipientName, recipientPhone: o.recipientPhone,
      city: o.city, district: o.district, address: o.address,
      itemDescription: o.itemDescription, orderTotal: o.orderTotal, weightKg: o.weightKg,
    }) });
    if (context === 'chat') {
      chatWaybill(r);
    } else {
      showOk(`تم إصدار البوليصة بنجاح!\nرقم الطلب: ${r.orderNumber || state.orderNumber || state.orderId}\nرقم التتبع: ${r.trackingId}\nشركة الشحن: ${state.selected.name}\nالسعر: ${r.priceSar} ريال\nالحالة: ${r.status}`);
      const ok = document.getElementById('flowOk');
      appendWaybillLinks(ok, r);
    }
    disableStaleChatButtons();
    sessionStorage.removeItem('shippingFlow');
    loadShipments();
  } catch (e) {
    showError(err, e.message);
    if (context === 'chat') chatMsg('تعذر إصدار البوليصة: ' + e.message, 'bot');
  }
}

function appendWaybillLinks(container, r) {
  if(r.labelPending){const note=document.createElement('p');note.className='hint';note.textContent='البوليصة قيد التجهيز للإتاحة. احتفظ برقم طلبك وتواصل مع الدعم للحصول عليها.';container.appendChild(note);}
  if (safeUrl(r.awsLabel)) {
    const a = document.createElement('a');
    a.href = safeUrl(r.awsLabel); a.target = '_blank'; a.rel = 'noopener noreferrer'; a.textContent = 'طباعة البوليصة'; a.className = 'waybill-print';
    container.appendChild(a);
    const hint=document.createElement('p');hint.className='hint';hint.textContent='يفتح ملف PDF للطباعة أو الحفظ.';container.appendChild(hint);
  }
  if (safeUrl(r.trackingUrl)) {
    const a2 = document.createElement('a');
    a2.href = safeUrl(r.trackingUrl); a2.target = '_blank'; a2.rel = 'noopener noreferrer'; a2.textContent = 'تتبع الشحنة';
    a2.style.display = 'block'; a2.style.marginTop = '4px';
    container.appendChild(a2);
  }
}

// Waybill INSIDE the chat, with a "عرض البوليصة" button.
function chatWaybill(r) {
  chatMsg('تم الدفع بنجاح، وصدرت بوليصتك!', 'bot');
  const bubble = chatBubble();
  const card = document.createElement('div');
  card.className = 'waybill-card';
  card.innerHTML = safeHtml`
    <strong>البوليصة جاهزة</strong><br>
    رقم الطلب: ${r.orderNumber || state.orderNumber || state.orderId}<br>
    رقم التتبع: <strong>${r.trackingId}</strong><br>
    شركة الشحن: ${state.selected.name}<br>
    السعر: ${r.priceSar} ريال<br>
    الحالة: ${r.status || ''}`;
  appendWaybillLinks(card,r);
  bubble.appendChild(card);
  renderChips([{ label: 'أبغى شحنة جديدة', primary: true, onClick: () => startNewShipment() }]);
}

document.getElementById('shipBtn').addEventListener('click', () => verifyAndShip('form'));

// ---------- WhatsApp-style structured chat (the default view) ----------
// Both parties provide a city, district and full street address.
const BASE_CHAT_STEPS = [
  { key: 'senderName', q: 'نبدأ بالمرسل: وش اسمه الكامل؟', validate: v => v.trim().length >= 2 || 'اكتب اسم المرسل كامل.' },
  { key: 'senderPhone', q: 'وش جوال المرسل؟ اكتب 9 أرقام تبدأ بـ5، ومفتاح السعودية ثابت +966.', validate: v => /^5\d{8}$/.test(v.trim()) || 'اكتب 9 أرقام تبدأ بـ5.' },
  { key: 'senderCity', q: 'من أي مدينة تُستلم الشحنة؟', validate: v => v.trim().length >= 2 || 'اكتب مدينة المرسل.' },
  { key: 'senderDistrict', q: 'وش حي المرسل؟', validate: v => v.trim().length >= 2 || 'اكتب حي المرسل.' },
  { key: 'senderAddress', q: 'اكتب عنوان استلام الشحنة: الشارع ورقم المبنى والتفاصيل.', validate: v => v.trim().length >= 5 || 'أكمل عنوان استلام الشحنة.' },
  { key: 'recipientName', q: 'وش اسم المستلم؟', validate: (v) => v.trim().length >= 2 || 'الاسم قصير — اكتب الاسم كامل.' },
  { key: 'recipientPhone', q: 'وش جوال المستلم؟ اكتب 9 أرقام تبدأ بـ5، ومفتاح السعودية ثابت +966.', validate: v => /^5\d{8}$/.test(v.trim()) || 'اكتب 9 أرقام تبدأ بـ5.' },
  { key: 'city', q: 'وش مدينة المستلم؟', validate: v => v.trim().length >= 2 || 'اكتب مدينة المستلم.' },
  { key: 'district', q: 'وش حي المستلم؟', validate: v => v.trim().length >= 2 || 'اكتب حي المستلم.' },
  { key: 'address', q: 'اكتب عنوان التوصيل: الشارع ورقم المبنى والتفاصيل.', validate: v => v.trim().length >= 5 || 'أكمل عنوان التوصيل.' },
  { key: 'itemDescription', q: 'وش وصف الشحنة؟ (مثال: ملابس)', validate: (v) => v.trim().length >= 3 || 'اكتب وصف الشحنة.' },
  { key: 'orderTotal', q: 'كم قيمة الطلب بالريال؟', validate: (v) => Number(v) > 0 || 'القيمة يجب أن تكون أكبر من صفر.' },
  { key: 'weightKg', q: 'كم وزن الشحنة بالكيلو؟ (أقصى 30 كغ)', validate: (v) => Number(v) > 0 && Number(v) <= 30 || 'الوزن يجب أن يكون بين 0 و 30 كغ.' },
  // Service type: the customer picks; Torod decides which carriers exist
  // for that type on the route — a type with no carrier from Torod simply
  // shows no couriers for it. Never a free-text answer: chips only.
  { key: 'shipmentType', q: 'وش نوع الشحنة؟', choices: [['normal', 'عادي'], ['cold', 'مبرد'], ['quick', 'سريع']], validate: (v) => ['normal', 'cold', 'quick'].includes(v) || 'اختر نوع الشحنة من الخيارات.' },
];
const SHIPMENT_TYPE_LABELS = { normal: 'عادي', cold: 'مبرد', quick: 'سريع' };
let chatSteps = [...BASE_CHAT_STEPS];
const chatAnswers = {};
let chatStep = 0;
let chatStarted = false;
let chatLocation = null;
let chatLocationSearchTimer;
let chatSubmitting = false;
const chatBox = document.getElementById('chatBox');

function chatMsg(text, who) {
  const d = document.createElement('div');
  d.className = 'msg ' + who;
  d.textContent = text;
  chatBox.appendChild(d);
  chatBox.scrollTop = chatBox.scrollHeight;
  return d;
}
function chatBubble() {
  // Deliberately no innerHTML here: bubbles are empty shells; callers add
  // elements with textContent, so user-supplied data can never run as HTML.
  const d = document.createElement('div');
  d.className = 'msg bot';
  chatBox.appendChild(d);
  chatBox.scrollTop = chatBox.scrollHeight;
  return d;
}
function renderChips(items) {
  const row = document.getElementById('chatChips');
  row.innerHTML = '';
  items.forEach((item) => {
    const b = document.createElement('button');
    b.className = 'chip' + (item.primary ? ' primary-chip' : '');
    b.textContent = item.label;
    b.addEventListener('click', () => { row.innerHTML = ''; item.onClick(); });
    row.appendChild(b);
  });
}
function chatAsk() {
  clearChatLocation();
  if (chatStep < chatSteps.length) {
    const step=chatSteps[chatStep];
    chatMsg(step.q, 'bot');
    const input=document.getElementById('chatInput'),phone=/Phone$/.test(step.key);
    if (step.choices) {
      input.disabled=true;input.placeholder='اختر نوع الشحنة من الخيارات بالأسفل';
      document.getElementById('chatPhonePrefix').classList.add('hidden');
      renderChips(step.choices.map(([value,label])=>({label,onClick:()=>{chatMsg(label,'user');chatAnswer(value);}})));
      return;
    }
    input.disabled=false;
    document.getElementById('chatChips').replaceChildren();
    input.inputMode=phone?'numeric':'text';input.maxLength=phone?9:500;input.placeholder=phone?'5xxxxxxxx':'اكتب رسالتك…';input.dir=phone?'ltr':'auto';
    document.getElementById('chatPhonePrefix').classList.toggle('hidden',!phone);
    if(['itemDescription','orderTotal','weightKg'].includes(step.key))input.value=document.querySelector('#webForm [name="'+step.key+'"]').defaultValue;
    if (CHAT_LOCATION_FIELDS[step.key]) loadChatLocations(step.key);
  }
}
// Resolve each location while asking for it, using only provider catalog IDs.
const CHAT_LOCATION_FIELDS = {
  senderCity: { id: 'senderCityId', district: 'senderDistrict', districtId: 'senderDistrictId' },
  senderDistrict: { id: 'senderDistrictId', city: 'senderCity', cityId: 'senderCityId' },
  city: { id: 'cityId', district: 'district', districtId: 'districtId' },
  district: { id: 'districtId', city: 'city', cityId: 'cityId' },
};
function clearChatLocation() {
  clearTimeout(chatLocationSearchTimer);
  chatLocation?.panel.remove();
  chatLocation = null;
}
function chatLocationName(item) { return String(item.name_ar || item.name || item.title || item.name_en || ''); }
function chatLocationText(value, district) {
  const normalized = normalizeCityName(value).replace(/\s+/g, ' ');
  return district ? normalized.replace(/^حي\s+/, '') : normalized;
}
function chatLocationNames(item, district) {
  return [item.name, item.name_ar, item.name_en, item.title].filter(Boolean).map(v => chatLocationText(v, district));
}
function chatLocationActions(location) {
  const field = CHAT_LOCATION_FIELDS[location.key];
  return [
    ...(location.items.length ? [{ label: 'عرض كل الخيارات', onClick: () => renderChatLocations(location, '', 0) }] : []),
    ...(field.city ? [{ label: 'تغيير المدينة', onClick: () => {
      if (chatLocation !== location || chatSubmitting) return;
      delete chatAnswers[location.key]; delete chatAnswers[field.id];
      delete chatAnswers[field.city]; delete chatAnswers[field.cityId];
      chatStep = chatSteps.findIndex(step => step.key === field.city);
      chatAsk();
    } }] : []),
    ...(!location.items.length ? [{ label: 'إعادة تحميل القائمة', onClick: () => loadChatLocations(location.key, location.query) }] : []),
  ];
}
function renderChatLocations(location, query = '', page = 0) {
  if (chatLocation !== location || location.loading) return;
  clearTimeout(chatLocationSearchTimer);
  const district = !!CHAT_LOCATION_FIELDS[location.key].city;
  const term = chatLocationText(query, district);
  const matches = location.items.filter(item => !term || chatLocationNames(item, district).some(name => name.includes(term)));
  location.query = query;
  chatBox.appendChild(location.panel);
  location.panel.replaceChildren();
  const note = document.createElement('p');
  note.className = 'chat-location-note';
  note.textContent = !location.items.length ? 'لا توجد خيارات متاحة حاليًا. أعد تحميل القائمة أو غيّر المدينة.'
    : !matches.length ? `ما لقيت ${district ? 'حيًّا' : 'مدينة'} مطابقًا لـ «${query}». جرّب جزءًا من الاسم، أو اختر من كل الخيارات بالأسفل.`
    : `اختر ${district ? 'الحي' : 'المدينة'} من القائمة، أو اكتب جزءًا من الاسم للبحث.`;
  location.panel.appendChild(note);
  const list = document.createElement('div');
  list.className = 'chat-location-options';
  const start = page * 6;
  matches.slice(start, start + 6).forEach(item => {
    const button = document.createElement('button');
    button.type = 'button'; button.className = 'chip';
    button.textContent = chatLocationName(item);
    button.addEventListener('click', () => chooseChatLocation(location, item));
    list.appendChild(button);
  });
  location.panel.appendChild(list);
  const navigation = document.createElement('div');
  navigation.className = 'chat-location-options';
  for (const [label, next] of [['السابق', page - 1], ['المزيد', page + 1]]) {
    if (next < 0 || next * 6 >= matches.length) continue;
    const button = document.createElement('button');button.type = 'button';button.className = 'chip';button.textContent = label;
    button.addEventListener('click', () => renderChatLocations(location, query, next));navigation.appendChild(button);
  }
  if (matches.length > 6) {
    const count = document.createElement('span');count.className = 'small';count.textContent = `${start + 1}–${Math.min(start + 6, matches.length)} من ${matches.length}`;navigation.appendChild(count);
  }
  location.panel.appendChild(navigation);
  renderChips(chatLocationActions(location));
  chatBox.scrollTop = chatBox.scrollHeight;
}
async function loadChatLocations(key, query = '') {
  if (chatSteps[chatStep]?.key !== key) return;
  clearChatLocation();
  const field = CHAT_LOCATION_FIELDS[key];
  if (field.city && !chatAnswers[field.cityId]) {
    chatStep = chatSteps.findIndex(step => step.key === field.city);chatAsk();return;
  }
  const panel = chatBubble();panel.classList.add('chat-location-picker');
  const location = { key, panel, items: [], loading: true, query };
  chatLocation = location;
  panel.textContent = field.city ? `جاري تحميل أحياء ${chatAnswers[field.city]}…` : 'جاري تحميل المدن…';
  const input = document.getElementById('chatInput');input.disabled = true;input.value = '';
  input.placeholder = field.city ? 'اكتب اسم الحي أو جزءًا منه…' : 'اكتب اسم المدينة أو جزءًا منه…';
  renderChips(chatLocationActions(location).filter(item => item.label === 'تغيير المدينة'));
  try {
    const result = await api(field.city ? '/api/districts?city_id=' + encodeURIComponent(chatAnswers[field.cityId]) : '/api/cities');
    if (chatLocation !== location) return;
    location.items = (result.data || []).filter(item => Number.isSafeInteger(Number(item.id)) && Number(item.id) > 0 && chatLocationName(item));
    location.loading = false;input.disabled = false;
    renderChatLocations(location, query);
  } catch {
    if (chatLocation !== location) return;
    location.loading = false;input.disabled = false;
    panel.textContent = 'تعذر تحميل القائمة الآن. بياناتك ما زالت موجودة؛ اضغط إعادة المحاولة أو اكتب الاسم للبحث مجددًا.';
    location.failed = true;
    renderChips([{ label: 'إعادة المحاولة', primary: true, onClick: () => loadChatLocations(key, query) }, ...chatLocationActions(location).filter(item => item.label === 'تغيير المدينة')]);
  }
}
function chooseChatLocation(location, item, echo = true) {
  if (chatLocation !== location || location.loading || chatSubmitting || chatSteps[chatStep]?.key !== location.key) return;
  const field = CHAT_LOCATION_FIELDS[location.key];
  chatAnswers[field.id] = Number(item.id);
  if (field.district) { delete chatAnswers[field.district]; delete chatAnswers[field.districtId]; }
  const name = chatLocationName(item);
  document.getElementById('chatInput').value = '';
  if (echo) chatMsg(name, 'user');
  clearChatLocation();
  chatAnswer(name, true);
}
function searchChatLocation(query) {
  const location = chatLocation;
  if (!location || location.loading) return;
  if (location.failed) { loadChatLocations(location.key, query); return; }
  const district = !!CHAT_LOCATION_FIELDS[location.key].city;
  const exact = location.items.filter(item => chatLocationNames(item, district).includes(chatLocationText(query, district)));
  if (exact.length === 1) chooseChatLocation(location, exact[0], false);
  else renderChatLocations(location, query);
}
function startChatFlow() {
  if (chatStarted) return;
  chatStarted = true;
  // New shipment: drop any courier/payment left from a previous one.
  resetFlow();
  chatStep = 0;
  chatMsg('تمام! بسألك كم سؤال عن الشحنة، وبعدها تختار شركة الشحن وتدفع، وتوصلك البوليصة هنا في المحادثة.', 'bot');
  chatAsk();
}
function startNewShipment() {
  if (chatSubmitting) return;
  clearChatLocation();
  document.getElementById('chatInput').disabled = false;
  document.getElementById('chatInput').placeholder = 'اكتب رسالتك…';
  Object.keys(chatAnswers).forEach((k) => delete chatAnswers[k]);
  chatSteps = [...BASE_CHAT_STEPS];
  chatStarted = false;
  resetFlow();
  hide(document.getElementById('chatSummaryCard'));
  chatMsg('أبغى شحنة جديدة؟ اضغط الزر بالأسفل.', 'bot');
  renderChips([{ label: 'أبغى شحنة', primary: true, onClick: () => startChatFlow() }]);
}
async function chatAnswer(val, locationChosen = false) {
  if (chatSubmitting) return;
  const step = chatSteps[chatStep];
  if (!step) return;
  if (CHAT_LOCATION_FIELDS[step.key] && !locationChosen) { searchChatLocation(val); return; }
  const valid = step.validate(val);
  if (valid !== true) { chatMsg(valid, 'bot'); return; }
  let v = val;
  if (/Phone$/.test(step.key)) v = '966'+v;
  chatAnswers[step.key] = v;
  chatStep += 1;
  // A choice step's chips must not linger after the answer is accepted.
  document.getElementById('chatChips').replaceChildren();
  if (chatStep < chatSteps.length) { chatAsk(); return; }
  await submitChatShipment();
}
async function submitChatShipment() {
  if (chatSubmitting) return;
  for (const [key, field] of Object.entries(CHAT_LOCATION_FIELDS)) {
    if (!chatAnswers[field.id]) { chatStep = chatSteps.findIndex(step => step.key === key);chatAsk();return; }
  }
  chatSubmitting = true;
  const input = document.getElementById('chatInput');input.disabled = true;input.placeholder = 'جاري تجهيز الشحنة…';
  renderChips([]);
  try {
    const order = {
      senderName: chatAnswers.senderName, senderPhone: chatAnswers.senderPhone,
      senderCity: chatAnswers.senderCity, senderDistrict: chatAnswers.senderDistrict,
      senderCityId: chatAnswers.senderCityId, senderDistrictId: chatAnswers.senderDistrictId, senderAddress: chatAnswers.senderAddress,
      recipientName: chatAnswers.recipientName,
      recipientPhone: chatAnswers.recipientPhone,
      city: chatAnswers.city,
      cityId: Number(chatAnswers.cityId),
      district: chatAnswers.district,
      districtId: Number(chatAnswers.districtId),
      address: chatAnswers.address,
      itemDescription: chatAnswers.itemDescription,
      orderTotal: Number(chatAnswers.orderTotal),
      weightKg: Number(chatAnswers.weightKg),
      shipmentType: chatAnswers.shipmentType || 'normal',
      noOfBox: 1,
      payment: 'Prepaid',
    };
    chatMsg('تمام، كل البيانات كاملة. جاري إنشاء الطلب وعرض شركات الشحن...', 'bot');
    await createOrderAndShowCouriers(order, document.getElementById('chatError'), true);
    if (!state.orderId || !state.couriers.length) {
      chatMsg('تقدر تعيد المحاولة هنا؛ بيانات الشحنة ما زالت موجودة.', 'bot');
      renderChips([{ label: 'متابعة إنشاء الشحنة', primary: true, onClick: submitChatShipment }]);
      return;
    }
    const card = document.getElementById('chatSummaryCard');
    card.innerHTML = safeHtml`<h3>ملخص الشحنة</h3>
      <p>المرسل: ${order.senderName} — ${order.senderPhone}</p>
      <p>الاستلام: ${order.senderCity} — ${order.senderDistrict} — ${order.senderAddress}</p>
      <p>المستلم: ${order.recipientName} — ${order.recipientPhone}</p>
      <p>${order.city} — ${order.district} — ${order.address}</p>
      <p>الوصف: ${order.itemDescription} — القيمة: ${order.orderTotal} ريال — الوزن: ${order.weightKg} كغ</p>
      <p>نوع الشحنة: ${SHIPMENT_TYPE_LABELS[order.shipmentType] || 'عادي'}</p>
      <p>الدفع: مسبق</p>`;
    chatBox.appendChild(card);show(card);chatBox.scrollTop=chatBox.scrollHeight;
    input.placeholder = 'اختر شركة الشحن من الخيارات في المحادثة';
  } finally { chatSubmitting = false; }
}
async function chatSend() {
  const input = document.getElementById('chatInput');
  if (input.disabled || chatSubmitting) return;
  const val = input.value.trim();
  if (!val) return;
  input.value = '';
  chatMsg(val, 'user');
  if (!chatStarted) {
    // Any first message starts the shipment flow ("أبغى شحنة" or anything).
    startChatFlow();
    return;
  }
  await chatAnswer(val);
}
document.getElementById('chatInput').addEventListener('input', event => {
  clearTimeout(chatLocationSearchTimer);
  const location = chatLocation, query = event.target.value;
  if (!location || location.loading || location.failed) return;
  chatLocationSearchTimer = setTimeout(() => renderChatLocations(location, query), 150);
});
document.getElementById('chatSend').addEventListener('click', chatSend);
document.getElementById('chatInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') chatSend(); });

// Greeting + "أبغى شحنة" starter chip (chat is the landing page).
chatMsg('أهلاً بك! أقدر أساعدك تصدر بوليصة شحنة: تجاوب على أسئلتي، تختار شركة الشحن، تدفع، وتوصلك البوليصة هنا في المحادثة.', 'bot');
renderChips([{ label: 'أبغى شحنة', primary: true, onClick: () => { chatMsg('أبغى شحنة', 'user'); startChatFlow(); } }]);

// Saudi phone input: editable national number, fixed country prefix.
function nationalMobile(value) {
  let digits=String(value).replace(/[٠-٩۰-۹]/g,c=>String(c.charCodeAt(0)-(c>='۰'?1776:1632))).replace(/[^0-9]/g,'');
  if(digits.startsWith('00966'))digits=digits.slice(5);
  else if(digits.startsWith('966'))digits=digits.slice(3);
  else if(digits.startsWith('0'))digits=digits.slice(1);
  return digits.startsWith('5')?digits.slice(0,9):'';
}
function wireMobile(input,active=()=>true) {
  input.addEventListener('input',()=>{if(active())input.value=nationalMobile(input.value);});
  input.addEventListener('paste',event=>{if(!active())return;event.preventDefault();input.value=nationalMobile(event.clipboardData.getData('text'));input.dispatchEvent(new Event('input',{bubbles:true}));});
}
['senderPhone','recipientPhone'].forEach(id=>wireMobile(document.getElementById(id)));
const boxCountInput=document.getElementById('noOfBox');
boxCountInput.addEventListener('input',()=>{
  boxCountInput.value=shippingFormat.digits(boxCountInput.value);
  const valid=/^[0-9]+$/.test(boxCountInput.value)&&Number(boxCountInput.value)>=1&&Number(boxCountInput.value)<=100;
  const message=valid?'':'أدخل عدد صناديق صحيحًا من 1 إلى 100، بدون فواصل أو كسور.';
  boxCountInput.setCustomValidity(message);
  boxCountInput.setAttribute('aria-invalid',String(!valid));
  const error=document.getElementById('boxCountError');error.textContent=message;error.classList.toggle('hidden',valid);
});

wireMobile(document.getElementById('chatInput'),()=>chatStarted&&/Phone$/.test(chatSteps[chatStep]?.key||''));

const citySearches=[];
function normalizeCityName(value){return String(value).normalize('NFKD').replace(/[\u064B-\u065F\u0670\u0640]/g,'').replace(/[أإآ]/g,'ا').replace(/ى/g,'ي').replace(/ة/g,'ه').toLowerCase().trim();}
function setupCitySearch(selectId,inputId,listId,labels) {
  const select=document.getElementById(selectId),input=document.getElementById(inputId),list=document.getElementById(listId);
  let options=[],active=-1;
  const close=()=>{hide(list);input.setAttribute('aria-expanded','false');input.removeAttribute('aria-activedescendant');active=-1;};
  const mark=()=>{[...list.querySelectorAll('[role=option]')].forEach((item,index)=>{item.setAttribute('aria-selected',String(index===active));if(index===active){input.setAttribute('aria-activedescendant',item.id);item.scrollIntoView({block:'nearest'});}});};
  const choose=item=>{select.value=String(item.id);input.value=item.name;input.setCustomValidity('');close();select.dispatchEvent(new Event('change',{bubbles:true}));};
  function render(){
    if(input.disabled)return;
    const query=normalizeCityName(input.value),matches=options.filter(item=>normalizeCityName(item.name+' '+(item.name_en||'')).includes(query)).slice(0,30);
    list.replaceChildren();active=-1;input.removeAttribute('aria-activedescendant');
    for(const [index,item] of matches.entries()){const button=document.createElement('button');button.type='button';button.id=listId+'-'+index;button.setAttribute('role','option');button.setAttribute('aria-selected','false');button.tabIndex=-1;button.textContent=item.name;button.addEventListener('pointerdown',e=>e.preventDefault());button.addEventListener('click',()=>choose(item));list.append(button);}
    if(!matches.length){const empty=document.createElement('div');empty.className='hint';empty.textContent=labels.empty;list.append(empty);}
    show(list);input.setAttribute('aria-expanded','true');
  }
  input.addEventListener('focus',render);
  input.addEventListener('input',()=>{select.value='';input.setCustomValidity(labels.pick);select.dispatchEvent(new Event('change',{bubbles:true}));render();});
  input.addEventListener('keydown',event=>{const items=[...list.querySelectorAll('[role=option]')];if(event.key==='Escape'){close();return;}if(event.key==='ArrowDown'||event.key==='ArrowUp'){event.preventDefault();if(list.classList.contains('hidden'))render();const count=list.querySelectorAll('[role=option]').length;active=count?(active<0?(event.key==='ArrowDown'?0:count-1):(active+(event.key==='ArrowDown'?1:-1)+count)%count):-1;mark();}else if(event.key==='Enter'&&!list.classList.contains('hidden')){event.preventDefault();if(items.length===1&&active<0)active=0;if(active>=0)items[active]?.click();}});
  input.addEventListener('blur',()=>setTimeout(close,150));
  document.addEventListener('pointerdown',e=>{if(!input.parentElement.contains(e.target))close();});
  return {input,set(items){options=items;input.disabled=false;input.placeholder=labels.search;input.setCustomValidity(select.value?'':labels.pick);},loading(){input.disabled=true;input.placeholder=labels.loading;close();},failed(){input.disabled=true;input.placeholder=labels.failed;close();},waiting(){input.disabled=true;input.value='';select.value='';input.placeholder=labels.waiting;close();}};
}
const cityLabels={search:'اكتب اسم المدينة للبحث',pick:'اختر المدينة من نتائج البحث.',loading:'جاري تحميل المدن…',failed:'تعذر تحميل المدن',empty:'لا توجد مدينة مطابقة. جرّب اسمًا آخر.',waiting:'جاري تحميل المدن…'};
const districtLabels={search:'اكتب اسم الحي للبحث',pick:'اختر الحي من نتائج البحث.',loading:'جاري تحميل الأحياء…',failed:'تعذر تحميل الأحياء',empty:'لا يوجد حي مطابق. جرّب اسمًا آخر.',waiting:'اختر المدينة أولًا'};
citySearches.push(setupCitySearch('senderCitySelect','senderCitySearch','senderCityResults',cityLabels));
citySearches.push(setupCitySearch('citySelect','citySearch','cityResults',cityLabels));
// Districts are searchable by typing, exactly like cities: type the district name, pick from the matches.
const districtSearches={senderDistrictSelect:setupCitySearch('senderDistrictSelect','senderDistrictSearch','senderDistrictResults',districtLabels),districtSelect:setupCitySearch('districtSelect','districtSearch','districtResults',districtLabels)};

// ---------- address catalogs for manual entry ----------
function fillOptions(sel, items, placeholder) {
  sel.replaceChildren(new Option(placeholder, ''));
  for (const item of items) sel.add(new Option(item.name || item.name_ar || item.name_en || item.title || String(item.id), String(item.id)));
}
let formCitiesRequest=null;
async function loadFormCities() {
  if(formCitiesRequest)return formCitiesRequest;
  formCitiesRequest=(async()=>{
    const selects=['citySelect','senderCitySelect'].map(id=>document.getElementById(id));
    const statuses=document.querySelectorAll('[data-city-status]'),retries=document.querySelectorAll('[data-city-retry]');
    for(const sel of selects){sel.disabled=true;fillOptions(sel,[],'جاري تحميل المدن…');}citySearches.forEach(c=>c.loading());
    statuses.forEach(el=>el.textContent='جاري تحميل المدن…');retries.forEach(hide);
    try {
      const r=await api('/api/cities');
      if(!Array.isArray(r.data)||!r.data.length)throw new Error('لا توجد مدن متاحة حاليًا.');
      for(const sel of selects){fillOptions(sel,r.data,'اختر المدينة');sel.disabled=false;}
      citySearches.forEach(c=>c.set(r.data));statuses.forEach(el=>el.textContent='');
    } catch(e) {
      for(const sel of selects)fillOptions(sel,[],'تعذر تحميل المدن');citySearches.forEach(c=>c.failed());
      statuses.forEach(el=>el.textContent='تعذر تحميل المدن. أعد المحاولة.');retries.forEach(show);
    } finally {formCitiesRequest=null;}
  })();
  return formCitiesRequest;
}
async function loadFormDistricts(cityId, target='districtSelect') {
  const sel=document.getElementById(target),status=document.querySelector('[data-district-status="'+target+'"]'),retry=document.querySelector('[data-district-retry="'+target+'"]'),control=districtSearches[target];
  sel.dataset.cityId=String(cityId);sel.disabled=true;hide(retry);status.textContent='';
  fillOptions(sel,[],cityId?'جاري تحميل الأحياء…':'اختر المدينة أولًا');
  if(!cityId){control.waiting();return;}
  control.loading();
  try {
    const r=await api('/api/districts?city_id='+cityId);
    if(sel.dataset.cityId!==String(cityId))return;
    if(!Array.isArray(r.data)||!r.data.length){fillOptions(sel,[],'لا توجد أحياء متاحة');control.failed();status.textContent='لا توجد أحياء متاحة لهذه المدينة حاليًا.';show(retry);return;}
    fillOptions(sel,r.data,'اختر الحي');sel.disabled=false;control.set(r.data);
  } catch(e) {
    if(sel.dataset.cityId!==String(cityId))return;
    fillOptions(sel,[],'تعذر تحميل الأحياء');control.failed();status.textContent='تعذر تحميل الأحياء. أعد المحاولة.';show(retry);
  }
}
document.querySelectorAll('[data-city-retry]').forEach(button=>button.addEventListener('click',loadFormCities));
document.querySelectorAll('[data-district-retry]').forEach(button=>button.addEventListener('click',()=>loadFormDistricts(Number(document.getElementById(button.dataset.districtRetry==='senderDistrictSelect'?'senderCitySelect':'citySelect').value),button.dataset.districtRetry)));
document.getElementById('citySelect').addEventListener('change', e => loadFormDistricts(Number(e.target.value)));
document.getElementById('senderCitySelect').addEventListener('change', e => loadFormDistricts(Number(e.target.value), 'senderDistrictSelect'));
// Fetch address catalogs only when a shipment form is requested, not on admin load.


// ---------- web form (secondary option) ----------
document.getElementById('webForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = new FormData(e.target);
  const citySel = document.getElementById('citySelect');
  const districtSel = document.getElementById('districtSelect');
  const order = {
    senderName: f.get('senderName').trim(), senderPhone: '966'+f.get('senderPhone').trim(),
    senderCityId: Number(f.get('senderCityId')), senderDistrictId: Number(f.get('senderDistrictId')),
    senderCity: document.getElementById('senderCitySelect').selectedOptions[0]?.textContent || '',
    senderDistrict: document.getElementById('senderDistrictSelect').selectedOptions[0]?.textContent || '',
    senderAddress: f.get('senderAddress').trim(),
    recipientName: f.get('recipientName').trim(),
    recipientPhone: '966'+f.get('recipientPhone').trim(),
    city: citySel.options[citySel.selectedIndex]?.textContent?.trim() || '',
    cityId: Number(f.get('cityId')),
    district: districtSel.options[districtSel.selectedIndex]?.textContent?.trim() || '',
    districtId: Number(f.get('districtId')),
    address: f.get('address').trim(),
    itemDescription: f.get('itemDescription').trim(),
    orderTotal: Number(f.get('orderTotal')),
    weightKg: Number(f.get('weightKg')),
    shipmentType: f.get('shipmentType') || 'normal',
    noOfBox: Number(f.get('noOfBox') || 1),
    payment: 'Prepaid',
  };
  Object.assign(order,window.savedSenderReference?.()||{});
  const submit = e.target.querySelector('[type=submit]'); submit.disabled = true;
  // New shipment: never reuse the previous courier/payment choice.
  resetSelection();
  // Keep the same request key when a network retry submits unchanged details.
  try { if(window.reviewShipment&&!await window.reviewShipment(order))return;await createOrderAndShowCouriers(order, document.getElementById('webError'), false);if(state.orderId)sessionStorage.removeItem('shippingFormDraft'); } finally { submit.disabled = false; }
});

// ---------- shipments list ----------
async function loadShipments() {
  if(typeof renderCustomerOrders==='function')return renderCustomerOrders();
}
document.getElementById('refreshShipments').addEventListener('click', loadShipments);

// ---------- hidden Admin (#/admin) ----------
let adminToken = sessionStorage.getItem('adminToken') || '';
function adminHeaders() { return { 'x-admin-token': adminToken }; }
async function adminApi(path, opts = {}) {
  const result=await api(path, { ...opts, headers: { ...(opts.headers || {}), ...adminHeaders() } });
  adminToken='';sessionStorage.removeItem('adminToken');return result;
}
function route() {
  const [hashRoute] = window.location.hash.split('?');
  const isAdmin = window.location.hash === '#/admin';
  if(isAdmin){window.paymentReturnActive=false;document.documentElement.classList.remove('payment-return');hide(document.getElementById('paymentReturn'));}
  if(window.paymentReturnActive){Object.keys(customerRoutes).forEach(v=>hide(document.getElementById('view-'+v)));show(document.getElementById('paymentReturn'));return;}
  document.body.classList.toggle('admin-mode', isAdmin);
  document.getElementById('tab-admin').classList.toggle('hidden', !isAdmin);
  if (isAdmin) {
    closeChat(false);
    Object.keys(customerRoutes).forEach((v) => document.getElementById('view-' + v).classList.add('hidden'));
    hide(document.getElementById('flowCard'));
    initAdmin();
  } else {
    // The form is the entry screen. Chat opens only through its launcher,
    // including when an old shared link still contains #/chat.
    const target = hashRoute.startsWith('#/receive/') ? 'receive'
      : Object.keys(customerRoutes).find(v => customerRoutes[v] === hashRoute) || 'form';
    showView(target, { navigate: false });
  }
}
window.addEventListener('hashchange', route);

async function initAdmin() {
  try {
    const st = await api('/api/admin/status');
    document.getElementById('adminSetupBox').classList.toggle('hidden', st.hasPassword);
    document.getElementById('adminLoginBox').classList.toggle('hidden', !st.hasPassword);
    if (st.authenticated || adminToken) { await loadAdmin(); }
  } catch (e) { showAdminError(e.message); }
}
function showAdminError(msg) { hide(document.getElementById('adminOk')); const el = document.getElementById('adminError'); el.textContent = msg; show(el); }
function showAdminOk(msg) { hide(document.getElementById('adminError')); const el = document.getElementById('adminOk'); el.textContent = msg; show(el); }

function renderSavedCredential(id,masked) {
  const input=document.getElementById(id),box=document.getElementById(id+'Saved');
  box.replaceChildren();box.dataset.saved=String(!!masked);
  const label=document.createElement('span');label.textContent=masked?'محفوظ — آخر 4 خانات':'غير محفوظ';box.append(label);
  if(masked){const value=document.createElement('bdi');value.dir='ltr';value.textContent=masked;box.append(value);}
  input.value='';input.placeholder=masked?'أدخل مفتاحًا جديدًا فقط إذا أردت تغييره':'أدخل المفتاح للربط';
}
async function loadAdmin() {
  try {
    const [t, m, s] = await Promise.all([
      adminApi('/api/admin/torod'), adminApi('/api/admin/moyasar'),
      adminApi('/api/admin/settings'),
    ]);
    hide(document.getElementById('adminError'));
    show(document.getElementById('adminPanel')); hide(document.getElementById('adminGate'));
    const connectionStatus=c=>`${c.configured?'المفاتيح محفوظة':'الربط غير مكتمل'} — ${c.verified?'تم التحقق':'لم يتم التحقق'} — ${c.mode==='live'?'بيئة فعلية':'بيئة تجريبية'}`;
    document.getElementById('torodStatus').textContent=connectionStatus(t);
    document.getElementById('moyasarStatus').textContent=connectionStatus(m);
    renderSavedCredential('torodClientId',t.maskedClientId);
    renderSavedCredential('torodClientSecret',t.maskedClientSecret);
    renderSavedCredential('moyasarPk',m.maskedPublishableKey);
    renderSavedCredential('moyasarSk',m.maskedSecretKey);
    document.getElementById('setMargin').value = s.marginValue;
    document.getElementById('setSort').value = s.defaultSort;
    document.getElementById('setDisabled').value = (s.disabledCouriers || []).join(', ');
    document.dispatchEvent(new Event('admin-loaded'));
  } catch (e) {
    adminToken = ''; sessionStorage.removeItem('adminToken');
    hide(document.getElementById('adminPanel')); show(document.getElementById('adminGate'));
    showAdminError(e.message);
  }
}
document.getElementById('adminSetupBtn').addEventListener('click', async () => {
  try {
    const password = document.getElementById('adminNewPass').value;
    if (password.length < 15) throw new Error('كلمة المرور يجب أن تكون 15 حرفًا على الأقل.');
    const r = await api('/api/admin/setup', {
      method: 'POST',
      body: JSON.stringify({ password,setupToken:document.getElementById('adminSetupToken').value }),
    });
    adminToken = ''; sessionStorage.removeItem('adminToken');
    await loadAdmin(); showAdminOk('تم إنشاء كلمة مرور الأدمن.');
  } catch (e) { showAdminError(e.message); }
});
document.getElementById('adminLoginBtn').addEventListener('click', async () => {
  try {
    const r = await api('/api/admin/login', { method: 'POST', body: JSON.stringify({ password: document.getElementById('adminPass').value,otp:document.getElementById('adminOtp').value.trim() }) });
    adminToken = ''; sessionStorage.removeItem('adminToken');
    document.getElementById('adminPass').value='';document.getElementById('adminOtp').value='';await loadAdmin();if(r.mustChangePassword){show(document.getElementById('adminChangeBox'));showAdminError('حدّث كلمة المرور إلى عبارة طويلة من 15 حرفًا على الأقل قبل تعديل الإعدادات.');}
  } catch (e) { showAdminError(e.message); }
});
function clearAdminSecrets(){for(const id of ['adminNewPass','adminSetupToken','adminPass','adminOtp','adminCurrentPass','adminNextPass','authenticaToken','authenticaCode','factorPassword','factorSecret','factorOtp','factorCodes','torodClientId','torodClientSecret','moyasarPk','moyasarSk','webhookSecretValue']){const el=document.getElementById(id);if(el)el.value='';}}
window.addEventListener('pagehide',clearAdminSecrets);
document.getElementById('adminLogoutBtn').addEventListener('click', async () => {
  clearAdminSecrets();
  try { await adminApi('/api/admin/logout', { method: 'POST' }); } catch { /* ignore */ }
  adminToken = ''; sessionStorage.removeItem('adminToken');
  hide(document.getElementById('adminPanel')); show(document.getElementById('adminGate'));
});
document.getElementById('adminChangePassBtn').addEventListener('click', () => show(document.getElementById('adminChangeBox')));
document.getElementById('adminChangeSubmit').addEventListener('click', async () => {
  try {
    await adminApi('/api/admin/change-password', { method: 'POST', body: JSON.stringify({
      currentPassword: document.getElementById('adminCurrentPass').value,
      newPassword: document.getElementById('adminNextPass').value,
    }) });
    adminToken = ''; sessionStorage.removeItem('adminToken');
    hide(document.getElementById('adminPanel')); show(document.getElementById('adminGate'));
    showAdminOk('تم تغيير كلمة المرور. سجّل الدخول بكلمة المرور الجديدة.');
  } catch (e) { showAdminError(e.message); }
});

function bindSave(btnId, fn) {
  document.getElementById(btnId).addEventListener('click', async () => {
    try { await fn(); showAdminOk('تم الحفظ بنجاح.'); } catch (e) { showAdminError(e.message); }
  });
}
bindSave('saveTorodBtn', () => adminApi('/api/admin/torod', { method: 'POST', body: JSON.stringify({ clientId: document.getElementById('torodClientId').value.trim(), clientSecret: document.getElementById('torodClientSecret').value }) }).then(loadAdmin));
bindSave('saveTorodUnverifiedBtn', () => adminApi('/api/admin/torod/unverified', { method: 'POST', body: JSON.stringify({ clientId: document.getElementById('torodClientId').value.trim(), clientSecret: document.getElementById('torodClientSecret').value }) }).then(loadAdmin));
bindSave('clearTorodBtn', () => adminApi('/api/admin/torod', { method: 'DELETE' }).then(loadAdmin));
bindSave('saveMoyasarBtn', () => adminApi('/api/admin/moyasar', { method: 'POST', body: JSON.stringify({ publishableKey: document.getElementById('moyasarPk').value.trim(), secretKey: document.getElementById('moyasarSk').value }) }).then(loadAdmin));
bindSave('saveMoyasarUnverifiedBtn', () => adminApi('/api/admin/moyasar/unverified', { method: 'POST', body: JSON.stringify({ publishableKey: document.getElementById('moyasarPk').value.trim(), secretKey: document.getElementById('moyasarSk').value }) }).then(loadAdmin));
bindSave('clearMoyasarBtn', () => adminApi('/api/admin/moyasar', { method: 'DELETE' }).then(loadAdmin));
bindSave('saveSettingsBtn', () => adminApi('/api/admin/settings', { method: 'POST', body: JSON.stringify({
  marginType: 'percent', marginValue: Number(document.getElementById('setMargin').value || 0),
  defaultSort: document.getElementById('setSort').value,
  disabledCouriers: document.getElementById('setDisabled').value.split(',').map((s) => s.trim()).filter(Boolean),
}) }));

route();
api('/api/health').then(h => {
  const badge = document.getElementById('serviceStatus');
  if (!badge) return;
  // Test mode: show the subtle "وضع تجريبي" badge; live mode: hide it.
  badge.textContent = h.mode === 'live' ? '' : 'وضع تجريبي';
  badge.classList.toggle('hidden', h.mode === 'live');
}).catch(() => {});
async function loadPendingOrders() {
  if(location.hash.startsWith('#/admin')||window.paymentReturnActive)return;
  await sessionReady;
  if(location.hash.split('?')[0]===customerRoutes.shipments)await loadShipments();
}
// orders-ui.js loads after this script. Wait for it before restoring a
// bookmarked order or the detail URL saved after a payment return.
document.addEventListener('DOMContentLoaded',loadPendingOrders,{once:true});


let catalogStatusTimer;
async function loadCatalogStatus(){
 clearTimeout(catalogStatusTimer);
 try{
  const r=await adminApi('/api/admin/catalog'),cities=r.catalogs.find(c=>c.catalog_key==='cities:all'),districts=r.catalogs.filter(c=>c.catalog_key.startsWith('get-all/districts?')&&c.updated_at);
  const saved=cities?.updated_at?`${cities.count} مدينة محفوظة، وأحياء ${districts.length} مدينة. آخر تحديث للمدن: ${new Date(cities.updated_at).toLocaleString('en-GB',{timeZone:'Asia/Riyadh',calendar:'gregory',numberingSystem:'latn'})}.`:'لم تُحفظ المدن بعد. احفظ مفاتيح طرود ثم اضغط إعادة الفحص.';
  document.getElementById('catalogStatus').textContent=saved+(r.job.running?` جاري التحديث: ${r.job.completed} من ${r.job.total}.`:r.job.failed||r.catalogs.some(c=>c.failed)?(cities?.updated_at?' تعذر تحديث بعض القوائم؛ ما زالت النسخة المحفوظة متاحة.':' تعذر جلب القوائم. تحقق من الربط وأعد المحاولة.'):'');
  document.getElementById('refreshCatalogBtn').disabled=r.job.running;
  if(r.job.running&&location.hash==='#/admin')catalogStatusTimer=setTimeout(loadCatalogStatus,2000);
 }catch(e){document.getElementById('catalogStatus').textContent=e.message;document.getElementById('refreshCatalogBtn').disabled=false;}
}
document.addEventListener('admin-loaded',loadCatalogStatus);
document.getElementById('refreshCatalogBtn').addEventListener('click',async()=>{
 const b=document.getElementById('refreshCatalogBtn');b.disabled=true;
 try{await adminApi('/api/admin/catalog/refresh',{method:'POST',body:'{}'});await loadCatalogStatus();}catch(e){showAdminError(e.message);b.disabled=false;}
});
