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
    const category=/^\/api\/(cities|districts|address)(?:[/?]|$)/.test(path)?'addresses':path.startsWith('/api/couriers')?'quotes':/^\/api\/orders$/.test(path)?'order':/^\/api\/(payments|invoices|charges)(?:[/?]|$)/.test(path)?'payment':/^\/api\/orders\//.test(path)?'tracking':null;
    const started=performance.now();
    const res = await fetch(path, {
      ...opts,
      headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
    }).catch(error=>{if(category)window.shipAnalytics?.request(category,performance.now()-started,0);throw error;});
    if(category)window.shipAnalytics?.request(category,performance.now()-started,res.status);
    const json = await res.json().catch(() => ({}));
    if (!res.ok || json.ok === false) throw new Error(json.error || `خطأ HTTP ${res.status}`);
    if(path.startsWith('/api/couriers')&&Array.isArray(json.couriers)&&json.couriers.length)window.shipAnalytics?.stage(2);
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
  chatPanel.classList.toggle('chat-short',(viewport?.height||window.innerHeight)<550);
  chatPanel.style.setProperty('--chat-viewport-height',(viewport?.height||window.innerHeight)+'px');
  chatPanel.style.setProperty('--chat-keyboard-offset',Math.max(0,window.innerHeight-(viewport?.height||window.innerHeight)-(viewport?.offsetTop||0))+'px');
}
function openChat(){
  if(document.body.classList.contains('admin-mode'))return;
  if(window.matchMedia('(max-width:760px)').matches&&!chatPanel.dataset.expansionChosen){chatPanel.classList.add('is-expanded');document.getElementById('chatExpand').setAttribute('aria-pressed','true');document.getElementById('chatExpand').setAttribute('aria-label','تصغير المحادثة');chatPanel.setAttribute('aria-modal','true');}
  fitChatPanel();show(chatPanel);document.body.classList.add('chat-mode');chatLauncher.setAttribute('aria-expanded','true');
  document.body.classList.toggle('chat-expanded',chatPanel.classList.contains('is-expanded'));
  document.getElementById('chatClose').focus({preventScroll:true});
}
function closeChat(restoreFocus=true){
  const wasOpen=!chatPanel.classList.contains('hidden');
  hide(chatPanel);document.body.classList.remove('chat-mode','chat-expanded');chatLauncher.setAttribute('aria-expanded','false');
  if(location.hash==='#/chat')history.replaceState(null,'',location.pathname+location.search+'#/');
  if(wasOpen&&restoreFocus){const trigger=chatLauncher.getClientRects().length?chatLauncher:document.getElementById('startWithChat');trigger?.focus({preventScroll:true});}
}
document.getElementById('chatExpand').addEventListener('click',()=>{
  chatPanel.dataset.expansionChosen='true';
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
  document.dispatchEvent(new CustomEvent('customer-view',{detail:{name}}));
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
// A failed milestone request must never block checkout or collect form contents.
let checkoutProgressQueue=Promise.resolve();
function trackCheckout(step,details={},orderId=state.orderId){
  if(!orderId)return;
  window.shipAnalytics?.order(orderId,{quotes_viewed:2,courier_selected:3,payment_clicked:4,card_ready:4}[step]||0);
  checkoutProgressQueue=checkoutProgressQueue.then(async()=>{
    const controller=new AbortController(),timeout=setTimeout(()=>controller.abort(),5000);
    try{await fetch('/api/orders/'+encodeURIComponent(orderId)+'/progress',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({step,...details}),signal:controller.signal});}
    finally{clearTimeout(timeout);}
  }).catch(()=>{});
}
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
  window.shipAnalytics?.clearOrder();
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
  calculatorChoice=null;hide(document.getElementById('calculatorChoiceNotice'));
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
    order={...order,creatorRole:order.creatorRole||document.getElementById('creatorRole').value};
    if(window.ensureCustomerVerification&&!await window.ensureCustomerVerification(order.creatorRole==='recipient'?order.recipientPhone:order.senderPhone,{role:order.creatorRole}))return;
    const fingerprint=JSON.stringify(order);
    if(!state.requestId||state.requestHash!==fingerprint){state.requestId=requestKey();state.requestHash=fingerprint;saveFlow();}
    const res = await api('/api/orders', { method: 'POST', headers:{'Idempotency-Key':state.requestId}, body: JSON.stringify(order) });
    state.order = order;
    state.orderId = res.orderId; state.orderNumber = res.orderNumber; saveFlow();window.shipAnalytics?.order(res.orderId);
    if(res.state&&res.state!=='created'){showView('shipments');throw new Error('حُفظ طلبك '+res.orderNumber+'. راجع حالته في الصفحة المعروضة قبل إعادة المحاولة.');}
    const list = await api('/api/couriers', { method: 'POST', body: JSON.stringify({ orderId: res.orderId, payment: order.payment }) });
    state.couriers = list.couriers;if(list.couriers.length)window.shipAnalytics?.stage(2);
    if (!state.couriers.length) throw new Error('لا توجد شركات شحن متاحة لهذا الطلب حالياً — جرّب مرة ثانية.');
    if (inChat) chatShowCouriers();
    else { renderCouriers(); show(document.getElementById('flowCard')); document.getElementById('flowCard').scrollIntoView({ behavior: 'smooth' }); }
  } catch (e) {
    trackCheckout('checkout_error',{phase:'quotes'});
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

function courierService(c) {
  return c?.service || {method:'unknown',label:'طريقة تسليم الشحنة غير محددة',description:'تحقق من طريقة التسليم وشروط الشركة قبل الدفع.',notices:[],warning:''};
}
function appendServiceSummary(parent, courier) {
  const service=courierService(courier),line=document.createElement('span');
  line.className='courier-method';line.textContent=service.label;parent.append(line);
  if(service.warning){const note=document.createElement('span');note.className='courier-notice';note.textContent='تنبيهات الشركة قبل الدفع';parent.append(note);}
}
function appendWeightPrice(parent,courier,compact=false){
  const w=courier?.weightPricing;if(!w)return;
  const note=document.createElement('p');note.className='weight-price-breakdown';
  const sar=n=>Number(n).toFixed(2);
  if(compact){note.textContent='أساسي '+sar(w.baseSaleSar)+' ريال حتى '+w.includedKg+' كغ؛ زيادة الوزن '+sar(w.surchargeSar)+' ريال.';parent.append(note);return;}
  note.textContent='السعر الأساسي '+sar(w.baseSaleSar)+' ريال حتى '+w.includedKg+' كغ'+(w.extraKg>0?' + وزن إضافي '+w.extraKg+' كغ × '+w.extraKgSar+' = '+sar(w.surchargeSar)+' ريال':' — بدون رسوم وزن إضافي')+'؛ الإجمالي '+sar(courier.priceSar)+' ريال.';
  parent.append(note);
}
function servicePanel(courier) {
  const service=courierService(courier),panel=document.createElement('section');
  panel.className='service-details';panel.setAttribute('aria-label','طريقة تسليم الشحنة وتنبيهات الشركة');
  const heading=document.createElement('h3');heading.textContent='قبل الدفع — '+(courier?.name||'شركة الشحن');panel.append(heading);appendWeightPrice(panel,courier);
  const label=document.createElement('strong');label.textContent=service.label;panel.append(label);
  const description=document.createElement('p');description.textContent=service.description;panel.append(description);
  if(service.notices?.length){const list=document.createElement('ul');for(const notice of service.notices){const item=document.createElement('li');item.textContent=notice;list.append(item);}panel.append(list);}
  if(service.conflict){const conflict=document.createElement('p');conflict.className='service-conflict';conflict.textContent=service.conflict;panel.append(conflict);}
  if(service.warning){const details=document.createElement('details'),summary=document.createElement('summary'),raw=document.createElement('p');
    // Keep all provider restrictions available, including unknown/untranslated wording.
    details.open=true;summary.textContent='نص تنبيه الشركة';raw.className='provider-warning';raw.dir='auto';raw.textContent=service.warning;details.append(summary,raw);panel.append(details);}
  return panel;
}

let courierRefreshPending=false;
async function refreshCourierOptions(inChat=false) {
  if(courierRefreshPending||paymentStartPending||paymentSubmitting||!state.orderId)return;
  const orderId=state.orderId,previousCouriers=state.couriers,err=document.getElementById(inChat?'chatError':'flowError');
  courierRefreshPending=true;hideError(err);
  const buttons=[...document.querySelectorAll('.refresh-couriers')];buttons.forEach(b=>{b.disabled=true;b.setAttribute('aria-busy','true');});
  try {
    const list=await api('/api/couriers',{method:'POST',body:JSON.stringify({orderId})});
    if(state.orderId!==orderId)return;
    clearCardPayment();state.selected=null;state.couriers=list.couriers;
    chatBox.querySelectorAll('.chat-payment-actions').forEach(node=>node.remove());
    hide(document.getElementById('paySection'));
    renderCouriers();if(inChat)chatShowCouriers();
    if(!state.couriers.length)throw new Error('لا توجد شركات متاحة لهذا المسار ونوع الشحنة حاليًا.');
  }catch(e){if(state.orderId===orderId){trackCheckout('checkout_error',{phase:'quotes'},orderId);showError(err,e.message);if(inChat)chatMsg(e.message,'bot');}}
  finally{courierRefreshPending=false;buttons.forEach(b=>{b.disabled=!!b.closest('#chatBox')&&(state.orderId!==orderId||state.couriers!==previousCouriers);b.removeAttribute('aria-busy');});}
}
document.getElementById('refreshCouriers').addEventListener('click',()=>refreshCourierOptions(false));

function renderCouriers() {
  trackCheckout('quotes_viewed');
  const courierOrderId=state.orderId,courierOptions=state.couriers;
  clearFormPayment();
  const box = document.getElementById('courierList');
  box.innerHTML = '';
  const preferred=matchingCalculatorChoice(state.order);
  const options=document.createElement('div');options.className='courier-options';
  const previous=preferred&&state.couriers.find(c=>String(c.partnerId)===preferred.partnerId&&c.available!==false),cards=new Map();
  if(preferred){
    const panel=document.createElement('section');panel.className='previous-carrier-choice';panel.setAttribute('aria-label','تأكيد اختيارك السابق');
    const title=document.createElement('h3');title.textContent='اختيارك السابق — '+(previous?.name||preferred.name);panel.append(title);
    if(previous){
      const amount=document.createElement('p');amount.className='previous-carrier-price';amount.textContent='السعر النهائي: '+Number(previous.priceSar).toFixed(2)+' ريال';panel.append(amount);
      const message=document.createElement('p');message.className='hint';message.textContent=Number(previous.priceSar)!==Number(preferred.priceSar)?'تغيّر السعر عن الحاسبة بعد تحديث تفاصيل الشحنة. راجع السعر الجديد قبل التأكيد.':'راجع السعر وطريقة التسليم، ثم أكد اختيارك للانتقال إلى الدفع.';panel.append(message);
      appendServiceSummary(panel,previous);const description=document.createElement('p');description.className='hint';description.textContent=courierService(previous).description;panel.append(description);
      const actions=document.createElement('div');actions.className='action-row';const confirm=document.createElement('button');confirm.type='button';confirm.className='primary';confirm.textContent='تأكيد الاختيار بالسعر النهائي';confirm.addEventListener('click',()=>cards.get(String(previous.partnerId))?.click());
      const change=document.createElement('button');change.type='button';change.className='secondary';change.textContent='تغيير الشركة';change.setAttribute('aria-expanded','false');change.addEventListener('click',()=>{options.hidden=false;change.setAttribute('aria-expanded','true');options.querySelector('[role=button]')?.focus();});actions.append(confirm,change);panel.append(actions);options.hidden=true;
    }else{const message=document.createElement('p');message.textContent='اختيارك السابق غير متاح لهذه الشحنة حاليًا. اختر شركة أخرى من العروض المحدثة أدناه.';panel.append(message);}
    box.append(panel);
  }
  box.append(options);
  state.couriers.forEach((c) => {
    const div = document.createElement('div');
    div.className = 'courier';
    div.innerHTML = safeHtml`<div><strong>${c.name}</strong><br><span class="small">${deliveryEstimate(c)}</span></div><div class="price">${c.priceSar} ريال</div>`;
    appendServiceSummary(div.firstElementChild,c);appendWeightPrice(div.firstElementChild,c,true);
    if(preferred?.partnerId===String(c.partnerId)){const badge=document.createElement('span');badge.className='quote-badge';badge.textContent='اختيارك السابق';div.firstElementChild.prepend(badge);}
    const sale = saleInfo(c);
    if (sale) div.querySelector('.price').prepend(...saleBadgeNodes(sale));
    div.setAttribute('aria-pressed','false');div.setAttribute('aria-label',c.name+'، '+c.priceSar+' ريال — اختيار ومتابعة الدفع');
    const choose=document.createElement('span');choose.className='courier-select-hint';choose.textContent='اختيار ومتابعة الدفع';div.firstElementChild.append(choose);
    div.setAttribute('role','button');div.tabIndex=c.available===false?-1:0;
    div.addEventListener('keydown',event=>{if(event.key==='Enter'||event.key===' '){event.preventDefault();div.click();}});
    div.setAttribute('aria-disabled',String(c.available===false));
    if(c.available===false){const note=document.createElement('span');note.className='courier-unavailable';note.textContent='غير متاحة مؤقتًا؛ اختر شركة أخرى.';div.append(note);}
    div.addEventListener('click', () => {
      if(c.available===false||courierRefreshPending||paymentStartPending||paymentSubmitting||state.orderId!==courierOrderId||state.couriers!==courierOptions)return;
      clearCardPayment();
      state.selected = c;saveFlow();trackCheckout('courier_selected',{courierId:c.partnerId});window.shipAnalytics?.stage(3);
      document.querySelectorAll('.courier').forEach((x) => x.classList.remove('selected'));
      div.classList.add('selected');
      div.setAttribute('aria-pressed','true');
      document.querySelectorAll('.courier').forEach(x=>{if(x!==div)x.setAttribute('aria-pressed','false');});
      document.getElementById('flowServiceDetails').replaceChildren(servicePanel(c));
      show(document.getElementById('paySection'));
      document.getElementById('shipBtn').classList.add('hidden');
      applyApplePayState(document.getElementById('flowApayBtn'), document.getElementById('flowApayNote'));
      document.getElementById('paySection').scrollIntoView({block:'start',behavior:matchMedia('(prefers-reduced-motion: reduce)').matches?'auto':'smooth'});
    });
    cards.set(String(c.partnerId),div);options.appendChild(div);
  });
  hide(document.getElementById('paySection'));
}

// ---------- step 2b: courier list INSIDE the chat ----------
function chatShowCouriers() {
  chatBox.querySelectorAll('.courier-btn,.refresh-couriers').forEach(button=>button.disabled=true);
  trackCheckout('quotes_viewed');
  const courierOrderId=state.orderId,courierOptions=state.couriers;
  chatMsg('تمام، هذه شركات الشحن المتاحة — مرتبة من الأرخص للأغلى. اضغط على الشركة اللي تبيها:', 'bot');
  const bubble = chatBubble();
  const wrap = document.createElement('div');
  state.couriers.forEach((c) => {
    const b = document.createElement('button');
    b.className = 'courier-btn';b.disabled=c.available===false;
    b.innerHTML = safeHtml`<strong>${c.name}</strong><span class="price">${c.priceSar} ريال</span><br><span class="small">${deliveryEstimate(c)}</span>`;
    appendServiceSummary(b,c);appendWeightPrice(b,c,true);
    const sale = saleInfo(c);
    if (sale) b.querySelector('.price').prepend(...saleBadgeNodes(sale));
    if(c.available===false){const note=document.createElement('span');note.className='courier-unavailable';note.textContent='غير متاحة مؤقتًا';b.append(note);}
    b.addEventListener('click', () => {
      if(courierRefreshPending||paymentStartPending||paymentSubmitting||state.orderId!==courierOrderId||state.couriers!==courierOptions)return;
      clearCardPayment();
      state.selected = c;saveFlow();trackCheckout('courier_selected',{courierId:c.partnerId});window.shipAnalytics?.stage(3);
      wrap.querySelectorAll('.courier-btn').forEach((x) => x.classList.remove('selected'));
      b.classList.add('selected');
      chatMsg(`اخترت شركة ${c.name} — ${c.priceSar} ريال.`, 'user');
      chatShowPayment();
    });
    wrap.appendChild(b);
  });
  bubble.appendChild(wrap);
  const refresh=document.createElement('button');refresh.type='button';refresh.className='secondary refresh-couriers';refresh.textContent='تحديث شركات الشحن';
  refresh.addEventListener('click',()=>{if(state.orderId===courierOrderId&&state.couriers===courierOptions)refreshCourierOptions(true);});bubble.append(refresh);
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
  chatBox.querySelectorAll('.chat-payment-actions').forEach(node=>node.remove());
  const paymentOrderId=state.orderId;
  chatMsg('الآن الدفع — الدفع مسبق فقط. اختر طريقة الدفع:', 'bot');
  const bubble = chatBubble();
  bubble.classList.add('chat-payment-actions');
  bubble.append(servicePanel(state.selected));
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
    if(state.orderId!==paymentOrderId)return;
    await startPayment('moyasar', 'chat', verifyBtn, true);
  });
  cardBtn.addEventListener('click', async () => {
    if(state.orderId!==paymentOrderId)return;
    await startPayment('moyasar', 'chat', verifyBtn, false);
  });
  verifyBtn.addEventListener('click', () => {if(state.orderId===paymentOrderId)verifyAndShip('chat');});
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
    trackCheckout('checkout_error',{phase:'payment'},orderId);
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
      on_failure: async () => { paymentSubmitting = false; trackCheckout('checkout_error',{phase:'payment'},orderId); },
    });
  } catch (error) { clearCardPayment(); throw error; }
}

// Native Apple Pay starts synchronously, before loading config or an intent.
async function startPayment(gateway, context, verifyBtn, viaApplePay) {
  if(courierRefreshPending||paymentStartPending||paymentSubmitting)return;
  const err = context === 'chat' ? document.getElementById('chatError') : document.getElementById('flowError');
  hideError(err);
  if(!state.orderId||!state.selected){showError(err,'اختر شركة الشحن أولًا.');return;}
  const orderId=state.orderId,selected=state.selected;
  trackCheckout('payment_clicked',{courierId:selected.partnerId,method:viaApplePay?'applepay':'card'},orderId);
  window.shipAnalytics?.stage(4);window.shipAnalytics?.order(orderId);
  if (!viaApplePay && activeCardForm?.host.isConnected && activeCardForm.orderId === orderId && activeCardForm.selected === selected && activeCardForm.context === context) {
    activeCardForm.host.scrollIntoView({ block: 'center', behavior: 'smooth' });
    activeCardForm.host.querySelector('input')?.focus({ preventScroll: true });
    return;
  }
  paymentStartPending=true;
  const controls=[...document.querySelectorAll('.apay-btn,.pay-card-btn,.courier-btn,.refresh-couriers')].map(button=>({button,disabled:button.disabled}));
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
      if(state.orderId===orderId&&activeCardForm?.host.isConnected)trackCheckout('card_ready',{courierId:selected.partnerId,method:'card'},orderId);
      if (state.orderId !== orderId || state.selected !== selected) return;
      if (context !== 'chat') showOk('أكمل الدفع بالبطاقة في النموذج بالأسفل.');
    }
  } catch (e) {
    if(state.orderId===orderId){
      trackCheckout('checkout_error',{phase:'payment'},orderId);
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
  chatShipmentCompleted(state.orderId);
}

document.getElementById('shipBtn').addEventListener('click', () => verifyAndShip('form'));

// The conversation engine is in shipping-chat.js.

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

// Chat accepts correction/help commands even while asking for a phone number.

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
// Price calculator reuses the same city search as the form.
const quoteSearches=[
  setupCitySearch('quoteFromSelect','quoteFromSearch','quoteFromResults',cityLabels),
  setupCitySearch('quoteToSelect','quoteToSearch','quoteToResults',cityLabels),
];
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
    const selects=['citySelect','senderCitySelect','quoteFromSelect','quoteToSelect'].map(id=>document.getElementById(id));
    const statuses=document.querySelectorAll('[data-city-status]'),retries=document.querySelectorAll('[data-city-retry]');
    for(const sel of selects){sel.disabled=true;fillOptions(sel,[],'جاري تحميل المدن…');}citySearches.forEach(c=>c.loading());
    statuses.forEach(el=>el.textContent='جاري تحميل المدن…');retries.forEach(hide);
    try {
      const r=await api('/api/cities');
      if(!Array.isArray(r.data)||!r.data.length)throw new Error('لا توجد مدن متاحة حاليًا.');
      for(const sel of selects){fillOptions(sel,r.data,'اختر المدينة');sel.disabled=false;}
      citySearches.forEach(c=>c.set(r.data));quoteSearches.forEach(c=>c.set(r.data));statuses.forEach(el=>el.textContent='');
    } catch(e) {
      for(const sel of selects)fillOptions(sel,[],'تعذر تحميل المدن');citySearches.forEach(c=>c.failed());
      statuses.forEach(el=>el.textContent='تعذر تحميل المدن. أعد المحاولة.');retries.forEach(show);
    } finally {formCitiesRequest=null;}
  })();
  return formCitiesRequest;
}
async function loadFormDistricts(cityId, target='districtSelect') {
  const sel=document.getElementById(target),status=document.querySelector('[data-district-status="'+target+'"]'),retry=document.querySelector('[data-district-retry="'+target+'"]'),control=districtSearches[target];
  const requestId=String((Number(sel.dataset.requestId)||0)+1);sel.dataset.requestId=requestId;
  sel.dataset.cityId=String(cityId);sel.disabled=true;hide(retry);status.textContent='';
  fillOptions(sel,[],cityId?'جاري تحميل الأحياء…':'اختر المدينة أولًا');
  if(!cityId){control.waiting();return;}
  control.loading();
  try {
    const r=await api('/api/districts?city_id='+cityId);
    if(sel.dataset.cityId!==String(cityId)||sel.dataset.requestId!==requestId)return;
    if(!Array.isArray(r.data)||!r.data.length){fillOptions(sel,[],'لا توجد أحياء متاحة');control.failed();status.textContent='لا توجد أحياء متاحة لهذه المدينة حاليًا.';show(retry);return;}
    fillOptions(sel,r.data,'اختر الحي');sel.disabled=false;control.set(r.data);
  } catch(e) {
    if(sel.dataset.cityId!==String(cityId)||sel.dataset.requestId!==requestId)return;
    fillOptions(sel,[],'تعذر تحميل الأحياء');control.failed();status.textContent='تعذر تحميل الأحياء. أعد المحاولة.';show(retry);
  }
}
document.querySelectorAll('[data-city-retry]').forEach(button=>button.addEventListener('click',loadFormCities));
document.querySelectorAll('[data-district-retry]').forEach(button=>button.addEventListener('click',()=>loadFormDistricts(Number(document.getElementById(button.dataset.districtRetry==='senderDistrictSelect'?'senderCitySelect':'citySelect').value),button.dataset.districtRetry)));
document.getElementById('citySelect').addEventListener('change', e => loadFormDistricts(Number(e.target.value)));
document.getElementById('senderCitySelect').addEventListener('change', e => loadFormDistricts(Number(e.target.value), 'senderDistrictSelect'));

// ---------- homepage price calculator (no order needed) ----------
// Prices come from GET /api/quote — the same Admin pricing as the order
// flow (enabled carriers only, sale prices, cheapest first). Rows are
// built with textContent only: carrier names arrive from the provider.
// Sale display: the struck-through price comes from the Admin was-price
// (regularPriceSar), never from the Torod cost (basePriceSar) — the cost
// can sit below the sale price, which would hide the discount entirely.
function saleInfo(c) {
  const was = Number(c.regularPriceSar), price = Number(c.priceSar);
  if (!Number.isFinite(was) || !Number.isFinite(price) || was <= price) return null;
  return { was, pct: Math.round((1 - price / was) * 100) };
}
function saleBadgeNodes(sale) {
  const old = document.createElement('s');
  old.className = 'quote-old-price';
  old.textContent = sale.was.toFixed(2);
  const badge = document.createElement('span');
  badge.className = 'quote-badge';
  badge.textContent = 'خصم ' + sale.pct + '%';
  return [old, badge];
}
let calculatorChoice=null;
function matchingCalculatorChoice(order){return calculatorChoice&&order&&Number(order.senderCityId)===calculatorChoice.fromId&&Number(order.cityId)===calculatorChoice.toId&&Number(order.weightKg)===calculatorChoice.weight&&(order.shipmentType||'normal')==='normal'&&Number(order.noOfBox||1)===1?calculatorChoice:null;}
window.getCalculatorChoice=()=>calculatorChoice;
function chooseCalculatorCarrier(c,route){
  if(paymentStartPending||paymentSubmitting)return;
  if(state.paymentId&&!confirm('بدأ الدفع لطلب سابق. متابعة نموذج شحنة جديدة دون إلغاء الطلب السابق؟'))return;
  resetSelection();showView('form');window.refreshShipmentWorkspace?.();
  prefillFormCity('senderCitySelect','senderCitySearch',route.fromId,route.fromName);
  prefillFormCity('citySelect','citySearch',route.toId,route.toName);
  document.getElementById('weightKg').value=String(route.weight);
  calculatorChoice={partnerId:String(c.partnerId??c.id),name:c.name,priceSar:c.priceSar,service:c.service,...route};
  const note=document.getElementById('calculatorChoiceNotice');note.textContent='اختيارك المبدئي: '+c.name+' — '+Number(c.priceSar).toFixed(2)+' ريال. '+courierService(c).label+'. أكمل البيانات؛ بعد التحقق من الجوال عند الحاجة نحدّث العرض وتؤكد الشركة والسعر قبل الدفع.';show(note);
  document.getElementById('webForm').dispatchEvent(new Event('input',{bubbles:true}));
  note.scrollIntoView({behavior:'smooth',block:'center'});document.getElementById('senderName').focus({preventScroll:true});
}
document.getElementById('webForm').addEventListener('change',()=>{
  if(!calculatorChoice)return;
  const form=document.getElementById('webForm'),d=Object.fromEntries(new FormData(form));
  if(!matchingCalculatorChoice(d)){calculatorChoice=null;const note=document.getElementById('calculatorChoiceNotice');note.textContent='تغيّرت تفاصيل الشحنة؛ سنعرض الشركات والأسعار المناسبة للبيانات الجديدة بعد المراجعة.';show(note);}
});
function quoteCarrierRow(c, cheapest,route) {
  const row = document.createElement('div');
  row.className = 'quote-carrier';
  const info = document.createElement('div');
  const name = document.createElement('span');
  name.className = 'quote-name';
  name.textContent = c.name || 'شركة الشحن';
  info.append(name);
  if (cheapest) {
    const tag = document.createElement('span');
    tag.className = 'quote-badge quote-cheapest';
    tag.textContent = 'الأرخص';
    info.append(tag);
  }
  const days = document.createElement('span');
  days.className = 'quote-days';
  days.textContent = deliveryEstimate(c);
  info.append(days);
  appendServiceSummary(info,c);
  const method=document.createElement('p');method.className='quote-service-description';method.textContent=courierService(c).description;info.append(method);
  if(courierService(c).warning){const details=document.createElement('details'),summary=document.createElement('summary'),warning=document.createElement('p');details.className='quote-conditions';summary.textContent='شروط وتنبيهات الشركة';warning.textContent=courierService(c).warning;warning.dir='auto';details.append(summary,warning);info.append(details);}
  appendWeightPrice(info,c,true);row.append(info);
  const price = document.createElement('span');
  price.className = 'quote-price';
  const sale = saleInfo(c);
  if (sale) price.append(...saleBadgeNodes(sale));
  price.append(document.createTextNode(Number(c.priceSar).toFixed(2) + ' ريال'));
  const actions=document.createElement('div');actions.className='quote-actions';actions.append(price);
  const choose=document.createElement('button');choose.type='button';choose.className='primary';choose.textContent='اختر الشركة';choose.setAttribute('aria-label','اختر شركة '+c.name);choose.disabled=c.available===false;choose.addEventListener('click',()=>chooseCalculatorCarrier(c,route));actions.append(choose);row.append(actions);
  return row;
}
function prefillFormCity(selectId, inputId, cityId, cityName) {
  const select = document.getElementById(selectId), input = document.getElementById(inputId);
  select.value = String(cityId);
  input.value = cityName;
  input.setCustomValidity('');
  select.dispatchEvent(new Event('change', { bubbles: true }));
}
document.getElementById('quoteForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const fromId = Number(document.getElementById('quoteFromSelect').value);
  const toId = Number(document.getElementById('quoteToSelect').value);
  const weight = Number(document.getElementById('quoteWeight').value);
  const status = document.getElementById('quoteStatus'), results = document.getElementById('quoteResults'), submit = document.getElementById('quoteSubmit');
  if (!fromId || !toId) { status.textContent = 'اختر مدينتي الانطلاق والوصول من القائمة.'; return; }
  if (!Number.isFinite(weight) || weight < 0.1 || weight > 30) { status.textContent = 'أدخل وزنًا بين 0.1 و 30 كغ.'; return; }
  submit.disabled = true;
  status.textContent = 'جاري حساب الأسعار…';
  results.replaceChildren();
  hide(results);
  // A provider hiccup retries once after a second; deterministic errors
  // (no pickup for the city, bad city) never retry. A failed quote points
  // to the form below, which creates a fresh pickup from the sender's own
  // address when ordering — so a route the calculator cannot price (e.g.
  // a broken pickup) still works as a real order.
  const noRetry = /لا يوجد عنوان استلام|اختر مدينة/;
  let r = null, lastErr = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    try { r = await api('/api/quote?from=' + fromId + '&to=' + toId + '&weight=' + weight); break; }
    catch (err) {
      lastErr = err;
      if (noRetry.test(err.message || '') || attempt === 1) break;
      status.textContent = 'تعذر الوصول إلى مزود الشحن، جارٍ إعادة المحاولة…';
      await new Promise(resolve => setTimeout(resolve, 1000));
    }
  }
  submit.disabled = false;
  if (!r) {
    let msg = lastErr?.message || 'تعذر حساب الأسعار. حاول مجددًا.';
    if (!/أكمل النموذج بالأسفل/.test(msg)) msg += ' أو أكمل النموذج بالأسفل وسيظهر لك السعر الدقيق لمسارك.';
    status.textContent = msg;
    return;
  }
  if (!Array.isArray(r.carriers) || !r.carriers.length) {
    status.textContent = r.notice || 'لا توجد شركات شحن متاحة لهذا المسار حاليًا. جرّب مسارًا آخر أو أكمل النموذج بالأسفل.';
    return;
  }
  status.textContent = 'الأسعار من ' + (r.from?.name || '') + ' إلى ' + (r.to?.name || '') + ' — وزن ' + r.weight + ' كغ.' + (r.stale ? ' (أسعار محفوظة من آخر محاولة ناجحة)' : '');
  r.carriers.forEach((c, i) => results.append(quoteCarrierRow(c,i===0,{fromId,toId,weight,fromName:r.from?.name||'',toName:r.to?.name||''})));
  const note=document.createElement('p');note.className='hint';note.textContent='اختر شركة مبدئيًا، ثم أكمل البيانات. نؤكد التوفر والسعر حسب تفاصيل الشحنة قبل الدفع. مدة التوصيل لا تعني موعد حضور المندوب.';results.append(note);
  show(results);
});

// ---------- optional National Address short-code lookup ----------
// Empty code = no-op (manual entry stays). A valid 8-char code asks Torod
// for the full registered address and fills this side's city, district and
// street address; anything Torod cannot match stays for manual selection.
const SHORT_ADDRESS_RE = /^[A-Za-z]{4}\d{4}$/;
function normalizeShortAddress(v){ return String(v||'').replace(/[\s-]/g,'').toUpperCase(); }
const shortAddressTargets = {
  sender: { code: 'senderShortAddress', status: 'senderShortStatus', citySelect: 'senderCitySelect', citySearch: 'senderCitySearch', districtSelect: 'senderDistrictSelect', districtSearch: 'senderDistrictSearch', address: 'senderAddress' },
  recipient: { code: 'shortAddress', status: 'shortAddressStatus', citySelect: 'citySelect', citySearch: 'citySearch', districtSelect: 'districtSelect', districtSearch: 'districtSearch', address: 'recipientAddress' },
};
const shortAddressRequests = {};
async function applyShortAddress(side) {
  const t=shortAddressTargets[side],codeInput=document.getElementById(t.code),status=document.getElementById(t.status);
  const button=document.getElementById(side==='sender'?'senderShortFetch':'shortFetch'),code=normalizeShortAddress(codeInput.value);
  if(!code){status.textContent='';return;}
  if(!SHORT_ADDRESS_RE.test(code)){status.textContent='العنوان المختصر 4 أحرف ثم 4 أرقام، مثال: RRRD2929.';return;}
  if(shortAddressRequests[side]?.code===code)return;
  const request={code};shortAddressRequests[side]=request;
  const current=()=>shortAddressRequests[side]===request&&normalizeShortAddress(codeInput.value)===code;
  button.disabled=true;button.setAttribute('aria-busy','true');status.textContent='جاري جلب العنوان من طرود…';
  try {
    const r=await api('/api/address/lookup?code='+encodeURIComponent(code));
    if(!current())return;
    // Finish reads before replacing any field, and use only catalog-backed IDs.
    if(formCitiesRequest)await formCitiesRequest;
    if(!current())return;
    const citySelect=document.getElementById(t.citySelect),cityInput=document.getElementById(t.citySearch);
    let cities=null;
    if(r.city&&![...citySelect.options].some(o=>o.value===String(r.city.id))){cities=(await api('/api/cities')).data;if(!current())return;}
    const cityOptions=cities||[...citySelect.options].filter(o=>o.value).map(o=>({id:o.value,name:o.textContent}));
    const city=r.city&&cityOptions.find(c=>String(c.id)===String(r.city.id));
    const districts=city?(await api('/api/districts?city_id='+encodeURIComponent(city.id))).data:[];
    if(!current())return;
    const district=city&&r.district&&districts.find(d=>String(d.id)===String(r.district.id));
    const districtSelect=document.getElementById(t.districtSelect),districtInput=document.getElementById(t.districtSearch);
    // Retire an older manual-city request, including one for the same city.
    districtSelect.dataset.requestId=String((Number(districtSelect.dataset.requestId)||0)+1);
    districtSelect.dataset.cityId=city?String(city.id):'';
    if(cities){fillOptions(citySelect,cities,'اختر المدينة');citySelect.disabled=false;citySearches.find(c=>c.input===cityInput).set(cities);}
    citySelect.value=city?String(city.id):'';cityInput.value=city?city.name:(r.cityName||'');cityInput.setCustomValidity(city?'':cityLabels.pick);
    fillOptions(districtSelect,districts,city?'اختر الحي':'اختر المدينة أولًا');districtSelect.disabled=!city;
    const control=districtSearches[t.districtSelect];
    if(city){control.set(districts);districtSelect.value=district?String(district.id):'';districtInput.value=district?district.name:(r.districtName||'');districtInput.setCustomValidity(district?'':districtLabels.pick);}
    else control.waiting();
    document.querySelector('[data-district-status="'+t.districtSelect+'"]').textContent='';hide(document.querySelector('[data-district-retry="'+t.districtSelect+'"]'));
    const address=document.getElementById(t.address);address.value=r.address||'';codeInput.value=code;
    // Invalidate the saved-address shortcut and update the form draft, just like a manual edit.
    delete shortAddressRequests[side];button.disabled=false;button.removeAttribute('aria-busy');
    address.dispatchEvent(new Event('input',{bubbles:true}));
    const missing=[!city&&'المدينة',!district&&'الحي',!r.address&&'العنوان التفصيلي'].filter(Boolean);
    status.textContent=missing.length?'تم جلب بيانات العنوان؛ أكمل '+missing.join(' و')+' من الحقول أدناه.':'تم تحديث المدينة والحي والعنوان من طرود، واستبدال الاختيارات السابقة. راجع البيانات قبل المتابعة.';
    document.dispatchEvent(new CustomEvent('address-lookup-applied',{detail:{side,code,complete:missing.length===0}}));
  }catch(e){if(current())status.textContent=e.message;}
  finally{if(shortAddressRequests[side]===request){delete shortAddressRequests[side];button.disabled=false;button.removeAttribute('aria-busy');}}
}
function cancelShortAddressLookup(side) {
  if(!shortAddressRequests[side])return;
  delete shortAddressRequests[side];
  const button=document.getElementById(side==='sender'?'senderShortFetch':'shortFetch');button.disabled=false;button.removeAttribute('aria-busy');
  document.getElementById(shortAddressTargets[side].status).textContent='تغيّرت البيانات أثناء الجلب؛ اضغط جلب العنوان لتطبيق الرمز الحالي.';
}
document.getElementById('senderShortFetch').addEventListener('click', () => applyShortAddress('sender'));
document.getElementById('shortFetch').addEventListener('click', () => applyShortAddress('recipient'));
document.getElementById('savedSender').addEventListener('change',()=>cancelShortAddressLookup('sender'));
for (const [side, t] of Object.entries(shortAddressTargets)) {
  for(const id of [t.code,t.citySearch,t.districtSearch,t.address])document.getElementById(id).addEventListener('input',()=>cancelShortAddressLookup(side));
  document.getElementById(t.citySelect).addEventListener('change',()=>cancelShortAddressLookup(side));
  document.getElementById(t.code).addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); applyShortAddress(side); } });
}
// Fetch address catalogs only when a shipment form is requested, not on admin load.


// ---------- web form (secondary option) ----------
document.getElementById('webForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = new FormData(e.target);
  const citySel = document.getElementById('citySelect');
  const districtSel = document.getElementById('districtSelect');
  const order = {
    creatorRole:f.get('creatorRole')||'sender',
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
  const isAdmin = hashRoute === '#/admin';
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
    document.getElementById('setMarginType').value = s.marginType;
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
  marginType: document.getElementById('setMarginType').value, marginValue: Number(document.getElementById('setMargin').value || 0),
  defaultSort: document.getElementById('setSort').value,
}) }).then(()=>document.dispatchEvent(new Event('pricing-settings-saved'))));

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
  const r=await adminApi('/api/admin/catalog'),cities=r.catalogs.find(c=>c.catalog_key==='cities:all:sa'),districts=r.catalogs.filter(c=>c.catalog_key.startsWith('get-all/districts?')&&c.updated_at);
  const saved=cities?.updated_at?`${cities.count} مدينة محفوظة، وأحياء ${districts.length} مدينة. آخر تحديث للمدن: ${new Date(cities.updated_at).toLocaleString('en-GB',{timeZone:'Asia/Riyadh',calendar:'gregory',numberingSystem:'latn'})}.`:'لم تُحفظ المدن بعد. احفظ مفاتيح طرود ثم اضغط إعادة الفحص.';
  document.getElementById('catalogStatus').textContent=saved+(r.job.running?` جاري التحديث: ${r.job.completed} من ${r.job.total}.`:r.job.failed||r.catalogs.some(c=>c.failed)?(cities?.updated_at?' تعذر تحديث بعض القوائم؛ ما زالت النسخة المحفوظة متاحة.':' تعذر جلب القوائم. تحقق من الربط وأعد المحاولة.'):'');
  document.getElementById('refreshCatalogBtn').disabled=r.job.running;
  if(r.job.running&&location.hash.startsWith('#/admin'))catalogStatusTimer=setTimeout(loadCatalogStatus,2000);
 }catch(e){document.getElementById('catalogStatus').textContent=e.message;document.getElementById('refreshCatalogBtn').disabled=false;}
}
document.addEventListener('admin-loaded',loadCatalogStatus);
document.getElementById('refreshCatalogBtn').addEventListener('click',async()=>{
 const b=document.getElementById('refreshCatalogBtn');b.disabled=true;
 try{await adminApi('/api/admin/catalog/refresh',{method:'POST',body:'{}'});await loadCatalogStatus();}catch(e){showAdminError(e.message);b.disabled=false;}
});
