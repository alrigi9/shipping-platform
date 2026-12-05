'use strict';
/* Home -> shipment form -> courier -> payment. Guided chat is optional. */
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
  const res = await fetch(path, {
    ...opts,
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || json.ok === false) throw new Error(json.error || `خطأ HTTP ${res.status}`);
  return json;
}

// ---------- customer navigation ----------
const customerRoutes={home:'#/',form:'#/new',shipments:'#/orders'};
const chatPanel=document.getElementById('view-chat'),chatLauncher=document.getElementById('chatLauncher');
function fitChatPanel(){
  const viewport=window.visualViewport;
  chatPanel.style.setProperty('--chat-viewport-height',(viewport?.height||window.innerHeight)+'px');
  chatPanel.style.setProperty('--chat-keyboard-offset',Math.max(0,window.innerHeight-(viewport?.height||window.innerHeight)-(viewport?.offsetTop||0))+'px');
}
function openChat(){
  if(document.body.classList.contains('admin-mode'))return;
  fitChatPanel();show(chatPanel);document.body.classList.add('chat-mode');chatLauncher.setAttribute('aria-expanded','true');
  document.getElementById('chatClose').focus({preventScroll:true});
}
function closeChat(restoreFocus=true){
  const wasOpen=!chatPanel.classList.contains('hidden');
  hide(chatPanel);document.body.classList.remove('chat-mode');chatLauncher.setAttribute('aria-expanded','false');
  if(location.hash==='#/chat')history.replaceState(null,'',location.pathname+location.search+'#/');
  if(wasOpen&&restoreFocus)chatLauncher.focus({preventScroll:true});
}
document.getElementById('chatClose').addEventListener('click',()=>closeChat());
document.addEventListener('keydown',e=>{if(e.key==='Escape'&&!chatPanel.classList.contains('hidden')){e.preventDefault();closeChat();}});
document.addEventListener('pointerdown',e=>{if(!chatPanel.classList.contains('hidden')&&!chatPanel.contains(e.target)&&!chatLauncher.contains(e.target))closeChat(false);});
window.addEventListener('resize',fitChatPanel);
window.visualViewport?.addEventListener('resize',fitChatPanel);
window.visualViewport?.addEventListener('scroll',fitChatPanel);
function showView(name,{navigate=true}={}) {
  if(name==='chat')return openChat();
  closeChat(false);
  if(!customerRoutes[name])name='home';
  for(const v of Object.keys(customerRoutes))document.getElementById('view-'+v).classList.toggle('hidden',v!==name);
  document.body.classList.toggle('home-mode',name==='home');
  if(navigate&&location.hash!==customerRoutes[name])history.pushState(null,'',location.pathname+location.search+customerRoutes[name]);
  if (name !== 'form') hide(document.getElementById('flowCard'));
  if (name === 'shipments') loadShipments();
  if (name === 'form' && document.getElementById('citySelect').options.length <= 1) loadFormCities();
  window.scrollTo(0,0);
}
document.getElementById('homeCreateBtn').addEventListener('click',()=>showView('form'));
document.getElementById('chatLauncher').addEventListener('click',()=>showView('chat'));
document.getElementById('goFormBtn').addEventListener('click',()=>showView('form'));
document.querySelectorAll('[data-home]').forEach(b=>b.addEventListener('click',()=>showView('home')));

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
  paymentId: null,  // Moyasar invoice id
  gateway: 'moyasar',
};
try { Object.assign(state, JSON.parse(sessionStorage.getItem('shippingFlow') || '{}')); } catch {}
function saveFlow() { sessionStorage.setItem('shippingFlow', JSON.stringify(state)); }

function resetFlow() {
  sessionStorage.removeItem('shippingFlow');
  state.requestId = null; state.requestHash = null; state.orderId = null; state.orderNumber = null; state.couriers = []; state.selected = null; state.paymentId = null;
  hide(document.getElementById('flowCard'));
  hide(document.getElementById('paySection'));
  hide(document.getElementById('flowError')); hide(document.getElementById('flowOk'));
  document.getElementById('shipBtn').classList.add('hidden');
}

// ---------- Apple Pay availability ----------
// Apple Pay on the web is only offered by Safari (iOS/macOS) on a device
// with Apple Pay set up. The real check is ApplePaySession.canMakePayments().
// NOTE: we do NOT use ApplePaySession.canMakePaymentsWithActiveCard() here
// because it needs the Moyasar merchant identifier, which lives in the
// merchant's Moyasar dashboard, not in this code. The payment itself runs
// through the Moyasar hosted invoice page, where Apple Pay appears only if
// the merchant enabled Apple Pay in the Moyasar dashboard AND verified the
// domain for Apple Pay. If this device/browser cannot do Apple Pay, the
// button is shown disabled with a note and the card option is offered.
function applePayAvailable() {
  try {
    return !!(window.ApplePaySession && window.ApplePaySession.canMakePayments && window.ApplePaySession.canMakePayments());
  } catch { return false; }
}

// ---------- step 1: create order ----------
// inChat=true renders couriers/payment/waybill inside the chat;
// inChat=false uses the shared flowCard (form flow).
async function createOrderAndShowCouriers(order, errorEl, inChat) {
  hideError(errorEl);
  try {
    await sessionReady;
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
function renderCouriers() {
  const box = document.getElementById('courierList');
  box.innerHTML = '';
  state.couriers.forEach((c) => {
    const div = document.createElement('div');
    div.className = 'courier';
    div.innerHTML = safeHtml`<div><strong>${c.name}</strong><br><span class="small">${c.deliveryTime || ''} ${c.days ? '• ' + c.days + ' يوم' : ''}</span></div><div class="price">${c.priceSar} ريال</div>`;
    div.addEventListener('click', () => {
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
  const bubble = chatBubble('');
  const wrap = document.createElement('div');
  state.couriers.forEach((c) => {
    const b = document.createElement('button');
    b.className = 'courier-btn';
    b.innerHTML = safeHtml`<strong>${c.name}</strong><span class="price">${c.priceSar} ريال</span><br><span class="small">${c.deliveryTime || ''} ${c.days ? '• ' + c.days + ' يوم' : ''}</span>`;
    b.addEventListener('click', () => {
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
function chatShowPayment() {
  chatMsg('الآن الدفع — الدفع مسبق فقط. اختر طريقة الدفع:', 'bot');
  const bubble = chatBubble('');
  const apayOk = applePayAvailable();
  bubble.innerHTML = `
    <button class="apay-btn" data-pay="apple" ${apayOk ? '' : 'disabled'}> Pay — ادفع عبر Apple Pay</button>
    ${apayOk ? '' : '<div class="pay-note">Apple Pay غير متوفر على هذا الجهاز/المتصفح — استخدم البطاقة بالأسفل.</div>'}
    <button class="pay-card-btn" data-pay="card">ادفع بالبطاقة — مدى / فيزا / ماستركارد</button>
    <div class="pay-note">الدفع عبر ميسر — صفحة دفع آمنة. Apple Pay يظهر في صفحة ميسر إذا كان مفعّلاً في حساب التاجر وتم توثيق الدومين لـ Apple Pay.</div>
    <button class="primary hidden" data-pay="verify">تحقق من الدفع والشحن وإصدار البوليصة</button>`;
  const verifyBtn = bubble.querySelector('[data-pay="verify"]');
  bubble.querySelector('[data-pay="apple"]').addEventListener('click', async () => {
    await startPayment('moyasar', 'chat', verifyBtn, true);
  });
  bubble.querySelector('[data-pay="card"]').addEventListener('click', async () => {
    await startPayment('moyasar', 'chat', verifyBtn, false);
  });
  verifyBtn.addEventListener('click', () => verifyAndShip('chat'));
}

// Shared payment start. viaApplePay only changes the note shown — the
// payment itself always runs through the Moyasar hosted invoice page,
// where Apple Pay is offered when the merchant has it enabled.
async function startPayment(gateway, context, verifyBtn, viaApplePay) {
  const err = context === 'chat' ? document.getElementById('chatError') : document.getElementById('flowError');
  hideError(err);
  try {
      const r = await api('/api/invoices/moyasar', { method: 'POST', body: JSON.stringify({
        orderId: state.orderId, courierPartnerId: state.selected.partnerId,
        description: `Shipment ${state.orderId} via ${state.selected.name}`,
      }) });
      if(r.alreadyShipped){if(context==='chat')chatWaybill(r.result);else{showOk('البوليصة صدرت مسبقًا.');appendWaybillLinks(document.getElementById('flowOk'),r.result);}return;}
      if(r.alreadyPaid){state.paymentId=r.invoiceId;state.gateway='moyasar';saveFlow();return verifyAndShip(context);}
      state.paymentId = r.id; state.gateway = 'moyasar'; saveFlow();
      if(r.canRenew){showView('shipments');throw new Error('انتهت الفاتورة؛ يمكنك إنشاء محاولة جديدة لنفس الطلب من صفحة حالته.');}
      if (r.requiresReview) throw new Error(r.message);
      if (safeUrl(r.url)) {
        const link = document.createElement('a'); link.href = safeUrl(r.url); link.target = '_blank'; link.rel = 'noopener noreferrer'; link.textContent = 'فتح صفحة الدفع';
        (context === 'chat' ? chatBubble('') : document.getElementById('paySection')).appendChild(link);
        window.open(safeUrl(r.url), '_blank', 'noopener,noreferrer');
      }
      const note = viaApplePay
        ? 'تم إنشاء رابط الدفع عبر ميسر — أكمل الدفع عبر Apple Pay في صفحة ميسر (تظهر إذا كانت مفعّلة في حساب التاجر)، ثم اضغط "تحقق من الدفع والشحن" بالأسفل.'
        : 'تم إنشاء رابط الدفع عبر ميسر — ادفع بالبطاقة في النافذة الجديدة، ثم اضغط "تحقق من الدفع والشحن" بالأسفل.';
      if (context === 'chat') {
        chatMsg(note, 'bot');
        show(verifyBtn);
      } else {
        showOk(note);
        show(document.getElementById('shipBtn'));
      }
  } catch (e) {
    showError(err, e.message);
    if (context === 'chat') chatMsg('صار خطأ في الدفع: ' + e.message, 'bot');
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
    const o = state.order;
    const r = await api('/api/ship', { method: 'POST', body: JSON.stringify({
      orderId: state.orderId, courierPartnerId: state.selected.partnerId, courierName: state.selected.name,
      quotedPriceSar: state.selected.priceSar, payment: o.payment, gateway: state.gateway,
      paymentId: state.paymentId, recipientName: o.recipientName, recipientPhone: o.recipientPhone,
      email: o.email, city: o.city, district: o.district, address: o.address,
      itemDescription: o.itemDescription, orderTotal: o.orderTotal, weightKg: o.weightKg,
    }) });
    if (context === 'chat') {
      chatWaybill(r);
    } else {
      showOk(`تم إصدار البوليصة بنجاح!\nرقم الطلب: ${r.orderNumber || state.orderNumber || state.orderId}\nرقم التتبع: ${r.trackingId}\nشركة الشحن: ${state.selected.name}\nالسعر: ${r.priceSar} ريال\nالحالة: ${r.status}`);
      const ok = document.getElementById('flowOk');
      appendWaybillLinks(ok, r);
    }
    sessionStorage.removeItem('shippingFlow');
    loadShipments();
  } catch (e) {
    showError(err, e.message);
    if (context === 'chat') chatMsg('تعذر إصدار البوليصة: ' + e.message, 'bot');
  }
}

function appendWaybillLinks(container, r) {
  if (safeUrl(r.awsLabel)) {
    const a = document.createElement('a');
    a.href = safeUrl(r.awsLabel); a.target = '_blank'; a.rel = 'noopener noreferrer'; a.textContent = 'عرض البوليصة (تحميل PDF)';
    a.style.display = 'block'; a.style.marginTop = '8px';
    container.appendChild(a);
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
  const bubble = chatBubble('');
  const card = document.createElement('div');
  card.className = 'waybill-card';
  card.innerHTML = safeHtml`
    <strong>البوليصة جاهزة</strong><br>
    رقم الطلب: ${r.orderNumber || state.orderNumber || state.orderId}<br>
    رقم التتبع: <strong>${r.trackingId}</strong><br>
    شركة الشحن: ${state.selected.name}<br>
    السعر: ${r.priceSar} ريال<br>
    الحالة: ${r.status || ''}`;
  if (safeUrl(r.awsLabel)) {
    const a = document.createElement('a');
    a.href = safeUrl(r.awsLabel); a.target = '_blank'; a.rel = 'noopener noreferrer';
    a.textContent = 'عرض البوليصة';
    a.style.display = 'block'; a.style.marginTop = '8px';
    card.appendChild(a);
  }
  if (safeUrl(r.trackingUrl)) {
    const a2 = document.createElement('a');
    a2.href = safeUrl(r.trackingUrl); a2.target = '_blank'; a2.rel = 'noopener noreferrer'; a2.textContent = 'تتبع الشحنة';
    a2.style.display = 'block'; a2.style.marginTop = '4px';
    card.appendChild(a2);
  }
  bubble.appendChild(card);
  renderChips([{ label: 'أبغى شحنة جديدة', primary: true, onClick: () => startNewShipment() }]);
}

document.getElementById('shipBtn').addEventListener('click', () => verifyAndShip('form'));

// ---------- WhatsApp-style structured chat (the default view) ----------
// Address entry has TWO options (picked at the address step):
//  A) National Address auto-fill: type the short code (4 letters + 4 digits),
//     the server looks it up at Torod (GET /api/address/lookup) and auto-fills
//     city/district/address; the user confirms before continuing. Wrong code
//     -> "العنوان الوطني غلط، تأكد من الرمز" + retry / switch to manual.
//  B) Manual entry: city, district and address typed by hand, no short code.
const BASE_CHAT_STEPS = [
  { key: 'senderName', q: 'نبدأ بالمرسل: وش اسمه الكامل؟', validate: v => v.trim().length >= 2 || 'اكتب اسم المرسل كامل.' },
  { key: 'senderPhone', q: 'وش جوال المرسل؟', validate: v => /^05\d{8}$/.test(v.trim()) || 'اكتب جوال المرسل: 05 ثم 8 أرقام.' },
  { key: 'senderEmail', q: 'وش البريد الإلكتروني للمرسل؟', validate: v => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v) || 'اكتب بريدًا إلكترونيًا صحيحًا.' },
  { key: 'senderCity', q: 'من أي مدينة تُستلم الشحنة؟', validate: v => v.trim().length >= 2 || 'اكتب مدينة المرسل.' },
  { key: 'senderDistrict', q: 'وش حي المرسل؟', validate: v => v.trim().length >= 2 || 'اكتب حي المرسل.' },
  { key: 'senderAddress', q: 'اكتب عنوان استلام الشحنة: الشارع ورقم المبنى والتفاصيل.', validate: v => v.trim().length >= 5 || 'أكمل عنوان استلام الشحنة.' },
  { key: 'recipientName', q: 'وش اسم المستلم؟', validate: (v) => v.trim().length >= 2 || 'الاسم قصير — اكتب الاسم كامل.' },
  { key: 'recipientPhone', q: 'وش رقم جوال المستلم؟ (يبدأ بـ 05 ويتكون من 10 أرقام)', validate: (v) => /^05\d{8}$/.test(v.trim()) || 'رقم الجوال غير صحيح — يجب أن يبدأ بـ 05 ويكون 10 أرقام.' },
  { key: 'email', q: 'وش البريد الإلكتروني للمستلم؟', validate: v => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v) || 'اكتب بريدًا إلكترونيًا صحيحًا.' },
  { key: 'addressMethod', q: 'كيف تبي تدخل العنوان؟ اضغط على أحد الخيارين بالأسفل:', validate: () => true },
  { key: 'itemDescription', q: 'وش وصف الشحنة؟ (مثال: ملابس)', validate: (v) => v.trim().length >= 3 || 'اكتب وصف الشحنة.' },
  { key: 'orderTotal', q: 'كم قيمة الطلب بالريال؟', validate: (v) => Number(v) > 0 || 'القيمة يجب أن تكون أكبر من صفر.' },
  { key: 'weightKg', q: 'كم وزن الشحنة بالكيلو؟ (أقصى 30 كغ)', validate: (v) => Number(v) > 0 && Number(v) <= 30 || 'الوزن يجب أن يكون بين 0 و 30 كغ.' },
  { key: 'payment', q: 'طريقة الدفع مسبق فقط — اضغط "الدفع المسبق" للمتابعة.', validate: (v) => /^prepaid$/i.test(v.trim()) || 'الدفع مسبق فقط — اضغط زر "الدفع المسبق" بالأسفل.' },
];
// Sub-steps inserted right after 'addressMethod' depending on the choice.
const CHAT_MANUAL_ADDRESS_STEPS = [
  { key: 'city', q: 'وش المدينة؟', validate: (v) => v.trim().length >= 2 || 'اكتب اسم المدينة.' },
  { key: 'district', q: 'وش الحي؟ (مثال: الأمل)', validate: (v) => v.trim().length >= 2 || 'اكتب اسم الحي.' },
  { key: 'address', q: 'اكتب العنوان كامل (اسم الشارع ورقم المبنى):', validate: (v) => v.trim().length >= 5 || 'العنوان غير كامل.' },
];
const CHAT_SHORT_CODE_STEP = { key: 'shortAddressLookup', q: 'اكتب العنوان الوطني المختصر (4 أحرف و 4 أرقام — مثال: RBJA4250):', validate: (v) => /^[A-Za-z]{4}\d{4}$/.test(v.trim()) || 'العنوان الوطني غلط — لازم يكون 4 أحرف و 4 أرقام. تأكد من الرمز وحاول مرة ثانية.' };
let chatSteps = [...BASE_CHAT_STEPS];
const chatAnswers = {};
let chatStep = 0;
let chatStarted = false;
let chatAwaitingConfirm = false; // waiting for the user to confirm a looked-up address
let chatLookupResult = null;     // last /api/address/lookup result
const chatBox = document.getElementById('chatBox');

function chatMsg(text, who) {
  const d = document.createElement('div');
  d.className = 'msg ' + who;
  d.textContent = text;
  chatBox.appendChild(d);
  chatBox.scrollTop = chatBox.scrollHeight;
  return d;
}
function chatBubble(html) {
  const d = document.createElement('div');
  d.className = 'msg bot';
  d.innerHTML = html;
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
  if (chatStep < chatSteps.length) {
    chatMsg(chatSteps[chatStep].q, 'bot');
    if (chatSteps[chatStep].key === 'addressMethod') askAddressMethodChips();
    if (chatSteps[chatStep].key === 'payment') {
      renderChips([{ label: 'الدفع المسبق', primary: true, onClick: () => { chatMsg('الدفع المسبق', 'user'); chatAnswer('Prepaid'); } }]);
    }
  }
}
// The two address options, shown as two clear buttons at the address step.
function askAddressMethodChips() {
  renderChips([
    { label: 'العنوان الوطني — يعبّي نفسه', primary: true, onClick: () => { chatMsg('العنوان الوطني — يعبّي نفسه', 'user'); chooseAddressMethod('auto'); } },
    { label: 'أدخل العنوان يدوياً', onClick: () => { chatMsg('أدخل العنوان يدوياً', 'user'); chooseAddressMethod('manual'); } },
  ]);
}
function chooseAddressMethod(mode) {
  chatAnswers.addressMethod = mode;
  if (mode === 'auto') {
    chatSteps.splice(chatStep + 1, 0, CHAT_SHORT_CODE_STEP);
  } else {
    chatSteps.splice(chatStep + 1, 0, ...CHAT_MANUAL_ADDRESS_STEPS);
  }
  chatStep += 1;
  chatAsk();
}
// After a looked-up address is shown, the user confirms it here.
function confirmChatAddress() {
  const f = chatLookupResult;
  if (!f) return;
  if (!f.cityId || !f.districtId || !f.address) { chatMsg('العنوان غير مكتمل؛ أدخله يدويًا.', 'bot'); switchChatToManual(); return; }
  chatAnswers.city = f.cityName;
  chatAnswers.cityId = f.cityId;
  chatAnswers.district = f.districtName;
  chatAnswers.districtId = f.districtId;
  chatAnswers.address = f.address || '';
  chatMsg('تم تأكيد العنوان.', 'user');
  chatAwaitingConfirm = false;
  chatLookupResult = null;
  chatStep += 1; // move past the short-code step
  chatAsk();
}
// From a looked-up address, switch to manual entry instead.
function switchChatToManual() {
  chatAwaitingConfirm = false;
  chatLookupResult = null;
  chatAnswers.addressMethod = 'manual';
  chatSteps.splice(chatStep + 1, 0, ...CHAT_MANUAL_ADDRESS_STEPS);
  chatStep += 1;
  chatMsg('تمام، بندخل العنوان يدوياً.', 'bot');
  chatAsk();
}
// Manual entry: try to resolve the typed city/district names to Torod IDs
// using authoritative catalogs; an unresolved address must be corrected.
async function resolveNames(cityName, districtName) {
  const match = (item, name) => [item.name,item.name_ar,item.name_en,item.title].some(v => String(v || '').trim().toLowerCase() === name.trim().toLowerCase());
  const cities = await api('/api/cities');
  const city = (cities.data || []).find(c => match(c, cityName));
  if (!city) throw new Error('لم يتم العثور على المدينة: ' + cityName + '. استخدم النموذج لاختيارها من القائمة.');
  const districts = await api('/api/districts?city_id=' + city.id);
  const district = (districts.data || []).find(d => match(d, districtName));
  if (!district) throw new Error('لم يتم العثور على الحي: ' + districtName + '. استخدم النموذج لاختياره من القائمة.');
  return { cityId: city.id, districtId: district.id };
}
async function resolveManualCityDistrict() {
  const sender = await resolveNames(chatAnswers.senderCity, chatAnswers.senderDistrict);
  chatAnswers.senderCityId = sender.cityId; chatAnswers.senderDistrictId = sender.districtId;
  if (chatAnswers.addressMethod === 'manual') Object.assign(chatAnswers, await resolveNames(chatAnswers.city, chatAnswers.district));
}
function startChatFlow() {
  if (chatStarted) return;
  chatStarted = true;
  chatStep = 0;
  chatMsg('تمام! بسألك كم سؤال عن الشحنة، وبعدها تختار شركة الشحن وتدفع، وتوصلك البوليصة هنا في المحادثة.', 'bot');
  chatAsk();
}
function startNewShipment() {
  Object.keys(chatAnswers).forEach((k) => delete chatAnswers[k]);
  chatSteps = [...BASE_CHAT_STEPS];
  chatStarted = false;
  chatAwaitingConfirm = false;
  chatLookupResult = null;
  resetFlow();
  hide(document.getElementById('chatSummaryCard'));
  chatMsg('أبغى شحنة جديدة؟ اضغط الزر بالأسفل.', 'bot');
  renderChips([{ label: 'أبغى شحنة', primary: true, onClick: () => startChatFlow() }]);
}
async function chatAnswer(val) {
  const step = chatSteps[chatStep];
  if (!step) return;
  if (chatAwaitingConfirm) { chatMsg('اضغط "تأكيد العنوان" أو "تعديل يدوي" بالأسفل.', 'bot'); return; }
  if (step.key === 'addressMethod') { chatMsg('اضغط على أحد الخيارين بالأسفل.', 'bot'); askAddressMethodChips(); return; }
  const valid = step.validate(val);
  if (valid !== true) { chatMsg(valid, 'bot'); return; }
  // Option A: look the short code up at Torod and ask the user to confirm.
  if (step.key === 'shortAddressLookup') {
    const code = val.trim().toUpperCase();
    chatAnswers.shortAddress = code;
    chatMsg('جاري البحث عن عنوانك...', 'bot');
    try {
      const found = await api('/api/address/lookup?shortAddress=' + encodeURIComponent(code));
      chatLookupResult = found;
      chatAwaitingConfirm = true;
      chatMsg(`لقيت عنوانك:\nالمدينة: ${found.cityName || '—'}\nالحي: ${found.districtName || '—'}\nالعنوان: ${found.address || '—'}\nهل هذا العنوان صحيح؟`, 'bot');
      renderChips([
        { label: 'تأكيد العنوان', primary: true, onClick: () => confirmChatAddress() },
        { label: 'تعديل يدوي', onClick: () => switchChatToManual() },
      ]);
    } catch (e) {
      // Wrong code or no data from Torod — exact message from the spec.
      chatMsg(e.message, 'bot');
      renderChips([
        { label: 'حاول مرة ثانية', primary: true, onClick: () => { chatAsk(); } },
        { label: 'أدخل العنوان يدوياً', onClick: () => switchChatToManual() },
      ]);
    }
    return;
  }
  let v = val;
  if (step.key === 'payment') v = 'Prepaid'; // Prepaid only.
  chatAnswers[step.key] = v;
  chatStep += 1;
  if (chatStep < chatSteps.length) { chatAsk(); return; }
  try { await resolveManualCityDistrict(); } catch (e) { chatMsg(e.message, 'bot'); renderChips([{ label: 'تعديل البيانات في النموذج', onClick: () => showView('form') }]); return; }
  const order = {
    senderName: chatAnswers.senderName, senderPhone: chatAnswers.senderPhone, senderEmail: chatAnswers.senderEmail,
    senderCity: chatAnswers.senderCity, senderDistrict: chatAnswers.senderDistrict,
    senderCityId: chatAnswers.senderCityId, senderDistrictId: chatAnswers.senderDistrictId, senderAddress: chatAnswers.senderAddress,
    recipientName: chatAnswers.recipientName,
    recipientPhone: chatAnswers.recipientPhone,
    email: chatAnswers.email,
    city: chatAnswers.city,
    cityId: Number(chatAnswers.cityId),
    district: chatAnswers.district,
    districtId: Number(chatAnswers.districtId),
    address: chatAnswers.address,
    shortAddress: chatAnswers.shortAddress || '',
    itemDescription: chatAnswers.itemDescription,
    orderTotal: Number(chatAnswers.orderTotal),
    weightKg: Number(chatAnswers.weightKg),
    noOfBox: 1,
    payment: chatAnswers.payment,
  };
  chatMsg('تمام، كل البيانات كاملة. جاري إنشاء الطلب وعرض شركات الشحن...', 'bot');
  resetFlow();
  await createOrderAndShowCouriers(order, document.getElementById('chatError'), true);
  const card = document.getElementById('chatSummaryCard');
  card.innerHTML = safeHtml`<h3>ملخص الشحنة</h3>
    <p>المرسل: ${order.senderName} — ${order.senderPhone}</p>
    <p>الاستلام: ${order.senderCity} — ${order.senderDistrict} — ${order.senderAddress}</p>
    <p>المستلم: ${order.recipientName} — ${order.recipientPhone}</p>
    <p>${order.city} — ${order.district} — ${order.address}</p>
    <p>الوصف: ${order.itemDescription} — القيمة: ${order.orderTotal} ريال — الوزن: ${order.weightKg} كغ</p>
    <p>الدفع: مسبق</p>`;
  chatBox.appendChild(card);show(card);chatBox.scrollTop=chatBox.scrollHeight;
}
async function chatSend() {
  const input = document.getElementById('chatInput');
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
document.getElementById('chatSend').addEventListener('click', chatSend);
document.getElementById('chatInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') chatSend(); });

// Greeting + "أبغى شحنة" starter chip (chat is the landing page).
chatMsg('أهلاً بك! أقدر أساعدك تصدر بوليصة شحنة: تجاوب على أسئلتي، تختار شركة الشحن، تدفع، وتوصلك البوليصة هنا في المحادثة.', 'bot');
renderChips([{ label: 'أبغى شحنة', primary: true, onClick: () => { chatMsg('أبغى شحنة', 'user'); startChatFlow(); } }]);

// ---------- web form: two address options (same as the chat) ----------
let formAddressMode = 'auto'; // 'auto' = National Address auto-fill | 'manual' = by hand
function setFormAddressMode(mode) {
  formAddressMode = mode;
  document.getElementById('addrAutoPanel').classList.toggle('hidden', mode !== 'auto');
  document.getElementById('addrManualPanel').classList.remove('hidden');
  document.getElementById('addrAutoBtn').style.fontWeight = mode === 'auto' ? 'bold' : 'normal';
  document.getElementById('addrManualBtn').style.fontWeight = mode === 'manual' ? 'bold' : 'normal';
}
document.getElementById('addrAutoBtn').addEventListener('click', () => setFormAddressMode('auto'));
document.getElementById('addrManualBtn').addEventListener('click', () => setFormAddressMode('manual'));
setFormAddressMode('auto');

// Option A (form): look the short code up at Torod and auto-fill the fields.
// The filled values stay editable — the user reviews them before submitting.
document.getElementById('formLookupBtn').addEventListener('click', async () => {
  const codeEl = document.getElementById('formShortCode');
  const resEl = document.getElementById('formLookupResult');
  const errEl = document.getElementById('formLookupError');
  hideError(resEl); hideError(errEl);
  const code = codeEl.value.trim().toUpperCase();
  if (!/^[A-Za-z]{4}\d{4}$/.test(code)) {
    showError(errEl, 'العنوان الوطني غلط، تأكد من الرمز');
    return;
  }
  try {
    const found = await api('/api/address/lookup?shortAddress=' + encodeURIComponent(code));
    if (!found.cityId || !found.districtId || !found.address) throw new Error('العنوان المسترجع غير مكتمل؛ أدخله يدويًا.');
    const citySel = document.getElementById('citySelect');
    const districtSel = document.getElementById('districtSelect');
    if (found.cityId) {
      if (![...citySel.options].some((o) => o.value === String(found.cityId))) {
        const opt = document.createElement('option');
        opt.value = found.cityId; opt.textContent = found.cityName || found.cityId;
        citySel.appendChild(opt);
      }
      citySel.value = String(found.cityId);
      await loadFormDistricts(found.cityId);
    }
    if (found.districtId) {
      if (![...districtSel.options].some((o) => o.value === String(found.districtId))) {
        const opt = document.createElement('option');
        opt.value = found.districtId; opt.textContent = found.districtName || found.districtId;
        districtSel.appendChild(opt);
      }
      districtSel.value = String(found.districtId);
    }
    document.querySelector('#webForm input[name="address"]').value = found.address || '';
    document.getElementById('formShortAddressHidden').value = found.shortAddress || code;
    show(document.getElementById('addrManualPanel'));
    resEl.textContent = `تم العثور على العنوان: ${found.cityName || ''} — ${found.districtName || ''} — ${found.address || ''}. راجع البيانات بالأسفل وعدّلها إذا احتجت، ثم أرسل النموذج.`;
    show(resEl);
  } catch (e) {
    // Wrong code or no data from Torod — exact message from the spec.
    showError(errEl, e.message);
  }
});

function fillOptions(sel, items, placeholder) {
  sel.replaceChildren(new Option(placeholder, ''));
  for (const item of items) sel.add(new Option(item.name || item.name_ar || item.name_en || item.title || String(item.id), String(item.id)));
}
async function loadFormCities() {
  try {
    const r = await api('/api/cities');
    for (const id of ['citySelect','senderCitySelect']) fillOptions(document.getElementById(id), r.data || [], 'اختر المدينة');
  } catch (e) { showError(document.getElementById('webError'), 'تعذر تحميل المدن: ' + e.message); }
}
async function loadFormDistricts(cityId, target = 'districtSelect') {
  const sel = document.getElementById(target);
  fillOptions(sel, [], 'اختر الحي');
  sel.dataset.cityId = String(cityId);
  if (!cityId) return;
  try {
    const r = await api('/api/districts?city_id=' + cityId);
    if (sel.dataset.cityId === String(cityId)) fillOptions(sel, r.data || [], 'اختر الحي');
  } catch (e) { showError(document.getElementById('webError'), 'تعذر تحميل الأحياء: ' + e.message); }
}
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
    senderName: f.get('senderName').trim(), senderPhone: f.get('senderPhone').trim(), senderEmail: f.get('senderEmail').trim(),
    senderCityId: Number(f.get('senderCityId')), senderDistrictId: Number(f.get('senderDistrictId')),
    senderCity: document.getElementById('senderCitySelect').selectedOptions[0]?.textContent || '',
    senderDistrict: document.getElementById('senderDistrictSelect').selectedOptions[0]?.textContent || '',
    senderAddress: f.get('senderAddress').trim(),
    recipientName: f.get('recipientName').trim(),
    recipientPhone: f.get('recipientPhone').trim(),
    email: (f.get('email') || '').trim(),
    city: citySel.options[citySel.selectedIndex]?.textContent?.trim() || '',
    cityId: Number(f.get('cityId')),
    district: districtSel.options[districtSel.selectedIndex]?.textContent?.trim() || '',
    districtId: Number(f.get('districtId')),
    address: f.get('address').trim(),
    shortAddress: (f.get('shortAddress') || '').trim(),
    itemDescription: f.get('itemDescription').trim(),
    orderTotal: Number(f.get('orderTotal')),
    weightKg: Number(f.get('weightKg')),
    noOfBox: Number(f.get('noOfBox') || 1),
    payment: f.get('payment'),
  };
  const submit = e.target.querySelector('[type=submit]'); submit.disabled = true;
  // Keep the same request key when a network retry submits unchanged details.
  try { await createOrderAndShowCouriers(order, document.getElementById('webError'), false); } finally { submit.disabled = false; }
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
  return api(path, { ...opts, headers: { ...(opts.headers || {}), ...adminHeaders() } });
}
function route() {
  const [hashRoute, hashQuery = ''] = window.location.hash.split('?');
  const setupToken = new URLSearchParams(hashQuery).get('setup');
  if (hashRoute === '#/admin' && setupToken) {
    sessionStorage.setItem('adminSetupToken', setupToken);
    history.replaceState(null, '', window.location.pathname + window.location.search + '#/admin');
  }
  const isAdmin = window.location.hash === '#/admin';
  document.body.classList.toggle('admin-mode', isAdmin);
  document.getElementById('tab-admin').classList.toggle('hidden', !isAdmin);
  if (isAdmin) {
    closeChat(false);
    Object.keys(customerRoutes).forEach((v) => document.getElementById('view-' + v).classList.add('hidden'));
    document.body.classList.remove('home-mode');
    hide(document.getElementById('flowCard'));
    initAdmin();
  } else {
    showView(Object.keys(customerRoutes).find(v=>customerRoutes[v]===hashRoute)||'home',{navigate:false});
    if(hashRoute==='#/chat')openChat();
  }
}
window.addEventListener('hashchange', route);

async function initAdmin() {
  try {
    const st = await api('/api/admin/status');
    document.getElementById('adminSetupBox').classList.toggle('hidden', st.hasPassword);
    document.getElementById('adminLoginBox').classList.toggle('hidden', !st.hasPassword);
    if (adminToken) { await loadAdmin(); }
  } catch (e) { showAdminError(e.message); }
}
function showAdminError(msg) { hide(document.getElementById('adminOk')); const el = document.getElementById('adminError'); el.textContent = msg; show(el); }
function showAdminOk(msg) { hide(document.getElementById('adminError')); const el = document.getElementById('adminOk'); el.textContent = msg; show(el); }

async function loadAdmin() {
  try {
    const [t, m, s] = await Promise.all([
      adminApi('/api/admin/torod'), adminApi('/api/admin/moyasar'),
      adminApi('/api/admin/settings'),
    ]);
    hide(document.getElementById('adminError'));
    show(document.getElementById('adminPanel')); hide(document.getElementById('adminGate'));
    document.getElementById('torodStatus').textContent = t.configured ? `مضبوط: ${t.maskedClientId || ''} — ${t.verified ? 'تم التحقق' : 'لم يتم التحقق'} — ${t.baseUrl}` : 'غير مضبوط';
    document.getElementById('moyasarStatus').textContent = m.configured ? `مضبوط: ${m.maskedPublishableKey || ''} — ${m.verified ? 'تم التحقق' : 'لم يتم التحقق'}` : 'غير مضبوط';
    document.getElementById('setMargin').value = s.marginValue;
    document.getElementById('setSort').value = s.defaultSort;
    document.getElementById('setDisabled').value = (s.disabledCouriers || []).join(', ');
    for (const id of ['torodClientId','torodClientSecret','moyasarPk','moyasarSk']) document.getElementById(id).value = '';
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
    if (password.length < 6) throw new Error('كلمة المرور يجب أن تكون 6 أحرف على الأقل.');
    const r = await api('/api/admin/setup', {
      method: 'POST',
      headers: { 'x-setup-token': sessionStorage.getItem('adminSetupToken') || '' },
      body: JSON.stringify({ password }),
    });
    sessionStorage.removeItem('adminSetupToken');
    adminToken = r.token; sessionStorage.setItem('adminToken', adminToken);
    await loadAdmin(); showAdminOk('تم إنشاء كلمة مرور الأدمن.');
  } catch (e) { showAdminError(e.message); }
});
document.getElementById('adminLoginBtn').addEventListener('click', async () => {
  try {
    const r = await api('/api/admin/login', { method: 'POST', body: JSON.stringify({ password: document.getElementById('adminPass').value }) });
    adminToken = r.token; sessionStorage.setItem('adminToken', adminToken);
    await loadAdmin();
  } catch (e) { showAdminError(e.message); }
});
document.getElementById('adminLogoutBtn').addEventListener('click', async () => {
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
document.getElementById('walletBtn').addEventListener('click', async () => {
  try {
    const r = await adminApi('/api/admin/wallet');
    document.getElementById('walletBox').textContent = JSON.stringify(r.balance);
  } catch (e) { showAdminError(e.message); }
});

route();
api('/api/health').then(h => {
  const banner = document.getElementById('serviceStatus');
  banner.classList.toggle('hidden', h.ready === true);
}).catch(() => {});
async function loadPendingOrders() {
  if(location.hash.startsWith('#/admin'))return;
  try{
    await sessionReady;
    if(location.hash.startsWith('#/admin'))return;
    const returning=new URLSearchParams(location.search).get('order');
    if(returning){
      // Fetch the owned order directly, including orders outside the first history page.
      try{await api('/api/orders/'+encodeURIComponent(returning));await api('/api/orders/'+encodeURIComponent(returning)+'/sync',{method:'POST',body:'{}'});}catch{}
      if(!location.hash.startsWith('#/admin'))showView('shipments');
    }else if(location.hash===customerRoutes.shipments)loadShipments();
  }catch{}
}
loadPendingOrders();
