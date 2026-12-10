'use strict';
/* ShipChat PWA (/app) — a thin client over the exact same backend the
 * website uses: session + customer OTP, cities/districts, short-address
 * lookup, orders, couriers, Moyasar Payment Intents (embedded form and
 * Apple Pay), ship, orders list and the waybill label. No prices are
 * ever computed here; every price comes from the server. */
const $ = (s, r) => (r || document).querySelector(s);
const $$ = (s, r) => [...(r || document).querySelectorAll(s)];
const show = (el) => el && el.classList.remove('hidden');
const hide = (el) => el && el.classList.add('hidden');
function setError(el, msg) { if (!el) return; el.textContent = msg || ''; el.classList.toggle('hidden', !msg); }
function el(tag, cls, text) { const n = document.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n; }
function money(n) { const v = Number(n); return Number.isFinite(v) ? v.toFixed(2) : '—'; }
function digitsOf(value) { return String(value || '').replace(/[٠-٩]/g, c => String(c.charCodeAt(0) - 1632)).replace(/[۰-۹]/g, c => String(c.charCodeAt(0) - 1776)); }

async function api(path, opts = {}) {
  const catalog = (!opts.method || opts.method === 'GET') && /^\/api\/(cities|districts)(?:\?|$)/.test(path);
  for (let attempt = 0; attempt < 60; attempt++) {
    const res = await fetch(path, { ...opts, headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) } });
    const json = await res.json().catch(() => ({}));
    if (!res.ok || json.ok === false) throw new Error(json.error || `خطأ HTTP ${res.status}`);
    if (!catalog || res.status !== 202 || !json.loading) return json;
    await new Promise(resolve => setTimeout(resolve, 1000));
  }
  throw new Error('استغرق تحميل القائمة وقتًا طويلًا. أعد المحاولة.');
}
const sessionReady = api('/api/session').catch(() => null);
function requestKey() { return typeof crypto.randomUUID === 'function' ? crypto.randomUUID() : Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, '0')).join(''); }

/* ---------- shared presentation helpers (mirrors the website) ---------- */
function deliveryEstimate(courier) {
  const raw = String(courier.deliveryTime || '').replace(/[٠-٩۰-۹]/g, c => String(c.charCodeAt(0) - (c >= '۰' ? 1776 : 1632))).trim();
  if (/^(same day|نفس اليوم)$/i.test(raw)) return 'نفس اليوم';
  const match = raw.match(/(\d+(?:\.\d+)?)(?:\s*(?:[-–—]|to|إلى|الى)\s*(\d+(?:\.\d+)?))?\s*(business\s*days?|working\s*days?|days?|hours?|hrs?|أيام(?:\s*عمل)?|ايام(?:\s*عمل)?|يوم(?:\s*عمل)?|ساعات|ساعة)/i);
  const fallback = !raw && courier.days != null && courier.days !== '' ? Number(courier.days) : null;
  const first = match ? Number(match[1]) : fallback, last = match && match[2] ? Number(match[2]) : first;
  if (first == null || !Number.isFinite(first) || first <= 0 || last < first) return 'مدة التوصيل غير محددة';
  const hours = match && /hours?|hrs?|ساعة|ساعات/i.test(match[3]);
  const unit = n => hours ? (n >= 3 && n <= 10 ? 'ساعات' : 'ساعة') : (n >= 3 && n <= 10 ? 'أيام عمل' : 'يوم عمل');
  if (last !== first) return `من ${first} إلى ${last} ${unit(last)}`;
  if (first === 1) return hours ? 'ساعة واحدة' : 'يوم عمل واحد';
  if (first === 2) return hours ? 'ساعتان' : 'يومان عمل';
  return `${first} ${unit(first)}`;
}
function courierService(c) {
  return c?.service || { method: 'unknown', label: 'طريقة تسليم الشحنة غير محددة', description: 'تحقق من طريقة التسليم وشروط الشركة قبل الدفع.', notices: [], warning: '' };
}
function saleInfo(c) {
  const was = Number(c.regularPriceSar), price = Number(c.priceSar);
  if (!Number.isFinite(was) || !Number.isFinite(price) || was <= price) return null;
  return { was, pct: Math.round((1 - price / was) * 100) };
}
function weightPriceText(courier, compact = false) {
  const w = courier?.weightPricing; if (!w) return '';
  const sar = n => Number(n).toFixed(2);
  if (compact) return 'أساسي ' + sar(w.baseSaleSar) + ' ريال حتى ' + w.includedKg + ' كغ؛ زيادة الوزن ' + sar(w.surchargeSar) + ' ريال.';
  return 'السعر الأساسي ' + sar(w.baseSaleSar) + ' ريال حتى ' + w.includedKg + ' كغ' + (w.extraKg > 0 ? ' + وزن إضافي ' + w.extraKg + ' كغ × ' + w.extraKgSar + ' = ' + sar(w.surchargeSar) + ' ريال' : ' — بدون رسوم وزن إضافي') + '؛ الإجمالي ' + sar(courier.priceSar) + ' ريال.';
}
function servicePanel(courier) {
  const service = courierService(courier), panel = el('section', 'service-details');
  panel.setAttribute('aria-label', 'طريقة تسليم الشحنة وتنبيهات الشركة');
  panel.append(el('h3', null, 'قبل الدفع — ' + (courier?.name || 'شركة الشحن')));
  const wp = weightPriceText(courier); if (wp) { const p = el('p', 'weight-price-breakdown', wp); panel.append(p); }
  panel.append(el('strong', null, service.label));
  if (service.description) panel.append(el('p', null, service.description));
  if (service.notices?.length) { const list = el('ul'); for (const n of service.notices) list.append(el('li', null, n)); panel.append(list); }
  if (service.conflict) panel.append(el('p', null, service.conflict));
  if (service.warning) {
    const details = el('details'), summary = el('summary', null, 'نص تنبيه الشركة'), raw = el('p', 'provider-warning', service.warning);
    details.open = true; raw.dir = 'auto'; details.append(summary, raw); panel.append(details);
  }
  return panel;
}
function trackingStatusText(value) {
  const key = String(value || '').trim().toLowerCase().replace(/[_-]+/g, ' ').replace(/\s+/g, ' ');
  return ({ 'ready for pickup': 'جاهزة للاستلام من المرسل', 'pending pickup': 'بانتظار استلام الناقل', 'picked up': 'استلمها الناقل', 'in transit': 'في الطريق', 'out for delivery': 'خرجت للتوصيل', 'delivered': 'تم التسليم', 'cancelled': 'ملغاة', 'canceled': 'ملغاة', 'returned': 'أُعيدت للمرسل', 'pending': 'قيد التجهيز' })[key] || (/[\u0600-\u06ff]/.test(key) ? value : 'قيد المتابعة');
}
const STATUS_GROUPS = [
  { id: 'preparing', label: 'قيد التجهيز', tone: 'gold', states: ['order_creating', 'paid', 'shipping'] },
  { id: 'awaiting_payment', label: 'بانتظار الدفع', tone: 'gold', states: ['created', 'payment_creating', 'awaiting_payment'] },
  { id: 'issued', label: 'تم إصدار الشحنة', tone: 'green', states: ['shipped'] },
  { id: 'attention', label: 'يحتاج متابعة', tone: 'red', states: ['order_creation_failed', 'order_creation_unknown', 'order_review', 'payment_failed', 'payment_expired', 'payment_review', 'shipping_failed', 'shipping_unknown', 'shipping_price_changed', 'cancellation_pending', 'refund_unknown'] },
  { id: 'cancelled', label: 'ملغي', tone: 'grey', states: ['cancelled'] },
  { id: 'refund', label: 'استرداد', tone: 'grey', states: ['refund_requested', 'refund_processing', 'partially_refunded', 'refunded'] },
];
function statusChip(order) {
  const info = order.lifecycle || {};
  if (order.state === 'shipped' && info.trackingStatus && trackingStatusText(info.trackingStatus) === 'تم التسليم') return { label: 'تم التسليم', tone: 'grey' };
  const g = STATUS_GROUPS.find(g => g.states.includes(order.state));
  return g ? { label: g.label, tone: g.tone } : { label: order.state || '', tone: 'grey' };
}

/* ---------- tabs ---------- */
let currentTab = 'home';
function showTab(name) {
  currentTab = name;
  $$('.view').forEach(v => v.classList.toggle('active', v.dataset.view === name));
  $$('#tabbar button').forEach(b => b.classList.toggle('on', b.dataset.tab === name));
  $('#views').scrollTo(0, 0);
  if (name === 'home') loadHome();
  if (name === 'orders') loadOrders();
  if (name === 'account') { refreshAccount(); }
}
$$('#tabbar button').forEach(b => b.addEventListener('click', () => showTab(b.dataset.tab)));
$('#homeAccountBtn').addEventListener('click', () => showTab('account'));
$('#quickCalc').addEventListener('click', () => showTab('calc'));
$('#quickOrders').addEventListener('click', () => showTab('orders'));
$('#homeAllOrders').addEventListener('click', () => showTab('orders'));
$('#ctaNew').addEventListener('click', () => { showTab('flow'); });

/* ---------- searchable city/district selects ---------- */
function normalizeName(value) { return String(value || '').normalize('NFKD').replace(/[\u064B-\u065F\u0670\u0640]/g, '').replace(/[أإآ]/g, 'ا').replace(/ى/g, 'ي').replace(/ة/g, 'ه').toLowerCase().trim(); }
function makeSearchSelect(inputId, listId, labels) {
  const input = document.getElementById(inputId), list = document.getElementById(listId);
  let options = [], selected = null, active = -1, changeHandler = null;
  const close = () => { hide(list); input.setAttribute('aria-expanded', 'false'); active = -1; };
  function render() {
    if (input.disabled) return;
    const query = normalizeName(input.value), matches = options.filter(item => normalizeName(item.name + ' ' + (item.name_en || '')).includes(query)).slice(0, 30);
    list.replaceChildren(); active = -1;
    matches.forEach((item, index) => {
      const b = el('button', null, item.name);
      b.type = 'button'; b.id = listId + '-' + index; b.setAttribute('role', 'option'); b.setAttribute('aria-selected', 'false');
      b.addEventListener('pointerdown', e => e.preventDefault());
      b.addEventListener('click', () => choose(item));
      list.append(b);
    });
    if (!matches.length) list.append(el('div', 'sr-empty', labels.empty));
    show(list); input.setAttribute('aria-expanded', 'true');
  }
  function mark() { [...list.querySelectorAll('[role=option]')].forEach((item, index) => { item.setAttribute('aria-selected', String(index === active)); if (index === active) item.scrollIntoView({ block: 'nearest' }); }); }
  function choose(item) { selected = { id: item.id, name: item.name }; input.value = item.name; input.setCustomValidity(''); close(); if (changeHandler) changeHandler(selected); }
  input.addEventListener('focus', render);
  input.addEventListener('input', () => { selected = null; input.setCustomValidity(labels.pick); render(); if (changeHandler) changeHandler(null); });
  input.addEventListener('keydown', (event) => {
    const items = [...list.querySelectorAll('[role=option]')];
    if (event.key === 'Escape') { close(); return; }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault(); if (list.classList.contains('hidden')) render();
      const count = items.length; active = count ? (active < 0 ? (event.key === 'ArrowDown' ? 0 : count - 1) : (active + (event.key === 'ArrowDown' ? 1 : -1) + count) % count) : -1; mark();
    } else if (event.key === 'Enter' && !list.classList.contains('hidden')) {
      event.preventDefault(); if (items.length === 1 && active < 0) active = 0; if (active >= 0) items[active]?.click();
    }
  });
  input.addEventListener('blur', () => setTimeout(close, 150));
  document.addEventListener('pointerdown', (e) => { if (!input.parentElement.contains(e.target)) close(); });
  return {
    input,
    onChange(fn) { changeHandler = fn; },
    setOptions(items) { options = items || []; input.disabled = false; input.placeholder = labels.search; },
    loading() { input.disabled = true; input.placeholder = labels.loading; close(); },
    waiting() { input.disabled = true; input.value = ''; selected = null; input.placeholder = labels.waiting; close(); },
    failed() { input.disabled = true; input.placeholder = labels.failed; close(); },
    setValue(id, name) { selected = id ? { id, name } : null; input.value = name || ''; input.setCustomValidity(''); },
    get value() { return selected; },
  };
}
const cityLabels = { search: 'اكتب اسم المدينة للبحث', pick: 'اختر المدينة من نتائج البحث.', loading: 'جاري تحميل المدن…', failed: 'تعذر تحميل المدن', empty: 'لا توجد مدينة مطابقة. جرّب اسمًا آخر.', waiting: 'جاري تحميل المدن…' };
const districtLabels = { search: 'اكتب اسم الحي للبحث', pick: 'اختر الحي من نتائج البحث.', loading: 'جاري تحميل الأحياء…', failed: 'تعذر تحميل الأحياء', empty: 'لا يوجد حي مطابق. جرّب اسمًا آخر.', waiting: 'اختر المدينة أولًا' };
const senderCity = makeSearchSelect('senderCitySearch', 'senderCityResults', cityLabels);
const senderDistrict = makeSearchSelect('senderDistrictSearch', 'senderDistrictResults', districtLabels);
const recipientCity = makeSearchSelect('recipientCitySearch', 'recipientCityResults', cityLabels);
const recipientDistrict = makeSearchSelect('recipientDistrictSearch', 'recipientDistrictResults', districtLabels);
const calcFrom = makeSearchSelect('calcFromSearch', 'calcFromResults', cityLabels);
const calcTo = makeSearchSelect('calcToSearch', 'calcToResults', cityLabels);

let citiesCache = null;
async function loadCities() {
  if (citiesCache) return citiesCache;
  const r = await api('/api/cities');
  if (!Array.isArray(r.data) || !r.data.length) throw new Error('لا توجد مدن متاحة حاليًا.');
  citiesCache = r.data;
  return citiesCache;
}
async function wireDistricts(citySelect, districtSelect) {
  const city = citySelect.value;
  districtSelect.waiting();
  if (!city) return;
  districtSelect.loading();
  try {
    const r = await api('/api/districts?city_id=' + encodeURIComponent(city.id));
    if (citySelect.value?.id !== city.id) return;
    if (!Array.isArray(r.data) || !r.data.length) { districtSelect.failed(); return; }
    districtSelect.setOptions(r.data);
  } catch { if (citySelect.value?.id === city.id) districtSelect.failed(); }
}
senderCity.onChange(() => { clearSavedSender(); wireDistricts(senderCity, senderDistrict); });
recipientCity.onChange(() => wireDistricts(recipientCity, recipientDistrict));
async function initCatalogs() {
  [senderCity, recipientCity, calcFrom, calcTo].forEach(c => c.loading());
  senderDistrict.waiting(); recipientDistrict.waiting();
  try {
    const cities = await loadCities();
    [senderCity, recipientCity, calcFrom, calcTo].forEach(c => c.setOptions(cities));
  } catch { [senderCity, recipientCity, calcFrom, calcTo].forEach(c => c.failed()); }
}

/* ---------- phone inputs: 9-digit national number after +966 ---------- */
function nationalMobile(value) {
  let d = digitsOf(value).replace(/[^0-9]/g, '');
  if (d.startsWith('00966')) d = d.slice(5);
  else if (d.startsWith('966')) d = d.slice(3);
  else if (d.startsWith('0')) d = d.slice(1);
  return d.startsWith('5') ? d.slice(0, 9) : '';
}
function wireMobile(input) {
  if (!input) return;
  input.addEventListener('input', () => { input.value = nationalMobile(input.value); });
  input.addEventListener('paste', (event) => { event.preventDefault(); input.value = nationalMobile(event.clipboardData.getData('text')); input.dispatchEvent(new Event('input', { bubbles: true })); });
}
wireMobile($('#senderPhone')); wireMobile($('#recipientPhone')); wireMobile($('#otpPhone'));

/* ---------- home ---------- */
let homeLoaded = false;
async function loadHome() {
  // Current offer prices come from the server, never hardcoded here.
  try {
    const r = await api('/api/experience/content');
    const offer = r.offer;
    if (offer?.enabled && offer.couriers?.length) {
      $('#offerTitle').textContent = offer.title || 'أسعار الشحن الحالية';
      const rows = $('#offerRows'); rows.replaceChildren();
      const dots = ['#e4572e', '#c8102e', '#7b2d8b', '#d22630', '#0b6e4f'];
      offer.couriers.forEach((c, i) => {
        const row = el('div', 'prow');
        const name = el('span', 'pname');
        const dot = el('span', 'cdot'); dot.style.background = dots[i % dots.length];
        name.append(dot, document.createTextNode(c.name));
        row.append(name);
        if (c.includedKg) row.append(el('span', 'plim', 'حتى ' + c.includedKg + ' كغ'));
        const val = el('span', 'pval'); val.append(document.createTextNode(money(c.priceSar) + ' '));
        const small = el('small', null, 'ر.س'); val.append(small); row.append(val);
        rows.append(row);
      });
      $('#offerTerms').textContent = offer.terms || '';
      show($('#priceCard'));
    } else hide($('#priceCard'));
  } catch { hide($('#priceCard')); }
  // Latest order + a resumable pending order, from the account/guest list.
  try {
    const r = await api('/api/orders?page=1');
    const box = $('#homeRecent'); box.replaceChildren();
    const first = (r.orders || [])[0];
    if (first) box.append(orderCard(first, true));
    else { const p = el('p', 'hint', 'لا توجد شحنات بعد — ابدأ شحنتك الأولى من زر «شحنة جديدة».'); box.append(p); }
  } catch { $('#homeRecent').replaceChildren(el('p', 'hint', 'تعذر تحميل شحناتك الآن.')); }
  try {
    const r = await api('/api/orders?status=payment');
    const pending = (r.orders || []).find(o => !o.recipientOnly && !o.lifecycle?.cancelRequested && (o.state === 'created' || o.lifecycle?.actions?.canPay || o.lifecycle?.actions?.canRenew));
    if (pending) {
      $('#pendingText').textContent = 'طلب ' + (pending.orderNumber || pending.id) + ' محفوظ. ' + (pending.state === 'created' ? 'كمّله بدون إعادة البيانات؛ نحدّث أسعار الشحن قبل اختيار الشركة.' : 'راجع حالة الدفع وأكمل الطلب من هنا.');
      $('#pendingResume').onclick = () => resumeOrder(pending);
      show($('#pendingCard'));
    } else hide($('#pendingCard'));
  } catch { hide($('#pendingCard')); }
  homeLoaded = true;
}
$('#offerTermsBtn').addEventListener('click', () => $('#offerTerms').classList.toggle('hidden'));

/* ---------- price calculator ---------- */
function quoteRow(c, cheapest) {
  const row = el('div', 'quote-row');
  const info = el('div', 'cinfo');
  const name = el('span', 'cname', c.name || 'شركة الشحن');
  if (cheapest) name.append(el('span', 'best-tag', 'الأرخص'));
  info.append(name);
  info.append(el('span', 'cmeta', deliveryEstimate(c) + ' · ' + courierService(c).label));
  const wp = weightPriceText(c, true); if (wp) info.append(el('span', 'cmeta', wp));
  row.append(info);
  const price = el('span', 'cprice');
  const sale = saleInfo(c);
  if (sale) { price.append(el('s', null, money(sale.was))); const b = el('span', 'sale-badge', 'خصم ' + sale.pct + '%'); price.append(b); }
  price.append(document.createTextNode(money(c.priceSar)));
  price.append(el('small', null, 'ر.س'));
  row.append(price);
  return row;
}
let calcRouteInfo = null;
$('#calcBtn').addEventListener('click', async () => {
  const err = $('#calcError'); setError(err, '');
  hide($('#calcResults'));
  const from = calcFrom.value, to = calcTo.value;
  const weight = Number(digitsOf($('#calcWeightInput').value));
  if (!from || !to) { setError(err, 'اختر مدينتي الانطلاق والوصول من القائمة.'); return; }
  if (!Number.isFinite(weight) || weight < 0.1 || weight > 30) { setError(err, 'أدخل وزنًا بين 0.1 و 30 كغ.'); return; }
  const btn = $('#calcBtn'); btn.disabled = true; btn.textContent = 'جاري حساب الأسعار…';
  const noRetry = /لا يوجد عنوان استلام|اختر مدينة/;
  let r = null, lastErr = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    try { r = await api('/api/quote?from=' + from.id + '&to=' + to.id + '&weight=' + weight); break; }
    catch (e) { lastErr = e; if (noRetry.test(e.message || '') || attempt === 1) break; await new Promise(res => setTimeout(res, 1000)); }
  }
  btn.disabled = false; btn.textContent = 'احسب السعر';
  if (!r) {
    let msg = lastErr?.message || 'تعذر حساب الأسعار. حاول مجددًا.';
    if (!/أكمل نموذج الشحنة/.test(msg)) msg += ' أو أكمل نموذج الشحنة وسيظهر لك السعر الدقيق لمسارك.';
    setError(err, msg); return;
  }
  if (!Array.isArray(r.carriers) || !r.carriers.length) { setError(err, r.notice || 'لا توجد شركات شحن متاحة لهذا المسار حاليًا.'); return; }
  calcRouteInfo = { fromId: from.id, fromName: r.from?.name || from.name, toId: to.id, toName: r.to?.name || to.name, weight };
  $('#calcRoute').textContent = (r.from?.name || '') + ' ← ' + (r.to?.name || '') + ' · ' + r.weight + ' كغ';
  const list = $('#calcList'); list.replaceChildren();
  r.carriers.forEach((c, i) => list.append(quoteRow(c, i === 0)));
  $('#calcNote').textContent = (r.stale ? 'أسعار محفوظة من آخر محاولة ناجحة. ' : '') + 'اختر شركة مبدئيًا من نموذج الشحنة؛ نؤكد التوفر والسعر النهائي حسب تفاصيل الشحنة قبل الدفع.';
  show($('#calcResults'));
});
$('#calcOrder').addEventListener('click', () => {
  if (!calcRouteInfo) return;
  senderCity.setValue(calcRouteInfo.fromId, calcRouteInfo.fromName); wireDistricts(senderCity, senderDistrict);
  recipientCity.setValue(calcRouteInfo.toId, calcRouteInfo.toName); wireDistricts(recipientCity, recipientDistrict);
  $('#weightInput').value = String(calcRouteInfo.weight);
  showTab('flow'); gotoStep(1);
});
function wireStepper(minusId, plusId, inputId, step, min, max) {
  const input = document.getElementById(inputId);
  const set = (v) => { const n = Math.min(max, Math.max(min, Math.round(v * 10) / 10)); input.value = String(n); };
  document.getElementById(minusId).addEventListener('click', () => set((Number(digitsOf(input.value)) || 0) - step));
  document.getElementById(plusId).addEventListener('click', () => set((Number(digitsOf(input.value)) || 0) + step));
}
wireStepper('calcWMinus', 'calcWPlus', 'calcWeightInput', 0.5, 0.1, 30);
wireStepper('wMinus', 'wPlus', 'weightInput', 0.5, 0.1, 30);

/* ---------- customer account + SMS verification (mirrors the website) ---------- */
let account = null;
function verificationText() {
  if (account?.authenticated) return 'أنت مسجل الدخول: أكمل البيانات وراجعها، ثم أكد الشركة والسعر النهائي قبل الدفع. لا تحتاج رمزًا جديدًا في هذه الجلسة.';
  if (account?.enabled) return 'قبل إصدار طلبك بيوصلك رمز تحقق SMS على جوال صاحب الطلب لتأكيد الرقم — جهّز جوالك. لن يُخصم مبلغ عند التحقق، وبعد التحقق تؤكد الشركة والسعر قبل الدفع.';
  return 'اختر شركتك وادفع من هنا — البوليصة تصدر لك مباشرة بعد تأكيد الدفع.';
}
function renderVerifyNotices() { const t = verificationText(); $('#verifyNotice3').textContent = t; $('#verifyNotice5').textContent = t; }
async function refreshAccount() {
  try { account = await api('/api/customer/session'); } catch { if (!account) account = { enabled: false, authenticated: false, phone: null }; }
  renderVerifyNotices();
  renderAccount();
  return account;
}
function renderAccount() {
  const authed = !!account?.authenticated;
  $('#accountGuest').classList.toggle('hidden', authed);
  $('#accountUser').classList.toggle('hidden', !authed);
  if (authed) {
    $('#accPhone').textContent = account.phone || '';
    loadAccountDetails();
  }
  loadSavedAddresses();
}
let accountDetailsLoaded = false;
async function loadAccountDetails() {
  if (accountDetailsLoaded) { renderAddresses(); return; }
  accountDetailsLoaded = true;
  try {
    const r = await api('/api/account');
    if (r.profile?.name) {
      $('#accName').textContent = r.profile.name;
      $('#accAvatar').textContent = r.profile.name.trim().charAt(0) || 'ح';
      $('#helloTitle').textContent = 'هلا، ' + r.profile.name.trim().split(/\s+/)[0];
    }
  } catch { /* greeting stays generic */ }
  renderAddresses();
}
async function renderAddresses() {
  const box = $('#addressList'); if (!box) return;
  try {
    const r = await api('/api/account/addresses');
    box.replaceChildren();
    if (!r.addresses?.length) { box.append(el('p', 'hint', 'لا توجد عناوين محفوظة في حسابك بعد.')); return; }
    for (const a of r.addresses) {
      const card = el('div', 'address-card');
      const top = el('div', 'a-top');
      top.append(el('span', 'a-label', a.label || 'عنوان محفوظ'));
      if (a.isDefault) top.append(el('span', 'chip green', 'الافتراضي'));
      card.append(top);
      card.append(el('p', null, (a.name || '') + ' — ' + (a.phone || '')));
      card.append(el('p', null, [a.city, a.district, a.address].filter(Boolean).join('، ')));
      box.append(card);
    }
  } catch { box.replaceChildren(el('p', 'hint', 'تعذر تحميل العناوين المحفوظة.')); }
}

/* OTP sheet — same contract as the website dialog: send returns a
 * challengeId + resendAt; verify sets the customer session cookie. */
const otpSheet = { resolve: null, challengeId: null, requestId: null, resendAt: 0, timer: null, sending: false, verifying: false };
function otpCountdown() {
  const left = Math.max(0, Math.ceil((otpSheet.resendAt - Date.now()) / 1000));
  const btn = $('#otpSend');
  btn.disabled = left > 0 || otpSheet.sending || account?.enabled === false;
  btn.textContent = left > 0 ? 'إعادة الإرسال بعد ' + left + ' ث' : (otpSheet.challengeId ? 'إعادة إرسال الرمز' : 'إرسال رمز التحقق');
}
function openOtp({ phone, role }) {
  return new Promise((resolve) => {
    otpSheet.resolve = resolve; otpSheet.challengeId = null; otpSheet.requestId = null; otpSheet.resendAt = 0;
    $('#otpTitle').textContent = role === 'broker' ? 'تأكيد جوال وسيط الشحن' : role === 'login' ? 'تسجيل الدخول برقم الجوال' : 'تأكيد رقم الجوال';
    $('#otpMsg').textContent = role === 'broker'
      ? 'أدخل جوالك أنت. رمز التحقق والطلب يتبعان حسابك، وليس جوال المرسل أو المستلم.'
      : role === 'login' ? 'أدخل جوالك وبيوصلك رمز تحقق برسالة SMS.'
      : 'أكد جوالك لإكمال الشحنة. بياناتك المدخلة محفوظة؛ بعد التحقق تؤكد الشركة والسعر قبل الدفع.';
    const phoneInput = $('#otpPhone');
    phoneInput.value = nationalMobile(phone || account?.phone || '');
    phoneInput.readOnly = role === 'sender' || role === 'recipient';
    $('#otpCode').value = '';
    hide($('#otpCodeBox')); setError($('#otpError'), '');
    if (account?.enabled === false) { setError($('#otpError'), 'تسجيل الدخول بالجوال غير متاح حاليًا.'); }
    $('#otpSheet').classList.add('open');
    clearInterval(otpSheet.timer); otpSheet.timer = setInterval(otpCountdown, 1000); otpCountdown();
  });
}
function closeOtp(result) {
  $('#otpSheet').classList.remove('open');
  clearInterval(otpSheet.timer);
  const resolve = otpSheet.resolve; otpSheet.resolve = null;
  if (resolve) resolve(result);
}
$('#otpCancel').addEventListener('click', () => closeOtp(false));
$('#otpSend').addEventListener('click', async () => {
  if (otpSheet.sending || Date.now() < otpSheet.resendAt) return;
  const phone = $('#otpPhone').value;
  if (!/^5\d{8}$/.test(phone)) { setError($('#otpError'), 'أدخل 9 أرقام تبدأ بـ5 بعد مفتاح السعودية.'); return; }
  otpSheet.sending = true; otpCountdown(); setError($('#otpError'), '');
  try {
    otpSheet.requestId = otpSheet.requestId || requestKey();
    const r = await api('/api/customer/otp/send', { method: 'POST', body: JSON.stringify({ phone, requestId: otpSheet.requestId }) });
    if (!$('#otpSheet').classList.contains('open')) return;
    if (r.authenticated) { await refreshAccount(); closeOtp(true); return; }
    otpSheet.requestId = null;
    otpSheet.resendAt = Number(r.resendAt) || 0;
    if (r.status === 'failed' || !r.challengeId) { otpSheet.challengeId = null; hide($('#otpCodeBox')); throw new Error('فشل الإرسال السابق. يمكنك طلب رمز جديد بعد انتهاء الانتظار.'); }
    otpSheet.challengeId = r.challengeId;
    show($('#otpCodeBox'));
    $('#otpMsg').textContent = r.status === 'accepted' ? 'أرسلنا الرمز. اختر الرمز المقترح فوق لوحة المفاتيح إن ظهر، أو الصقه من الرسالة.' : 'نتيجة الإرسال غير مؤكدة. أدخل الرمز إن وصلك وانتظر قبل إعادة الإرسال.';
    $('#otpCode').focus();
  } catch (e) { setError($('#otpError'), e.message); }
  finally { otpSheet.sending = false; otpCountdown(); }
});
$('#otpVerify').addEventListener('click', async () => {
  if (!otpSheet.challengeId || otpSheet.verifying) return;
  const code = digitsOf($('#otpCode').value).replace(/[^0-9]/g, '');
  if (code.length < 4) { setError($('#otpError'), 'أدخل رمز التحقق من الرسالة النصية.'); return; }
  otpSheet.verifying = true; setError($('#otpError'), '');
  try {
    await api('/api/customer/otp/verify', { method: 'POST', body: JSON.stringify({ challengeId: otpSheet.challengeId, otp: code }) });
    await refreshAccount();
    closeOtp(true);
  } catch (e) { setError($('#otpError'), e.message); }
  finally { otpSheet.verifying = false; }
});
async function ensureVerification(phone, role) {
  const c = await refreshAccount();
  if (c.authenticated) return true;
  if (!c.enabled && role !== 'broker') return true;
  return openOtp({ phone: role === 'broker' ? '' : phone, role });
}
$('#loginBtn').addEventListener('click', async () => { await openOtp({ phone: '', role: 'login' }); });
async function doLogout(all) {
  try { await api('/api/customer/logout', { method: 'POST', body: JSON.stringify({ all }) }); } catch { /* session may already be gone */ }
  accountDetailsLoaded = false;
  sessionStorage.removeItem('shipchatAppFlow');
  await refreshAccount();
  showTab('home');
}
$('#logoutBtn').addEventListener('click', () => doLogout(false));
$('#logoutAllBtn').addEventListener('click', () => doLogout(true));

/* ---------- shipment flow ---------- */
const flow = {
  role: 'sender', step: 1, shipmentType: 'normal', boxes: 1,
  order: null, orderId: null, orderNumber: null, orderHash: null,
  couriers: [], selected: null,
  paymentId: null, paymentKind: null, renew: null,
  requestId: null, requestHash: null,
  savedSenderId: null, savedSenderVersion: null,
};
function saveFlow() {
  try { sessionStorage.setItem('shipchatAppFlow', JSON.stringify({ orderId: flow.orderId, orderNumber: flow.orderNumber, order: flow.order, selected: flow.selected, paymentId: flow.paymentId, paymentKind: flow.paymentKind, renew: flow.renew })); } catch { /* storage is a convenience only */ }
}
function setRole(role) {
  flow.role = role;
  $$('#roleSeg button').forEach(b => b.classList.toggle('on', b.dataset.role === role));
  $('#roleHint').textContent = role === 'broker'
    ? 'أنشئ الشحنة لعميل؛ رمز التحقق يصل إلى جوالك أنت، والبوليصة تظهر في حسابك. أدخل بيانات المرسل والمستلم الفعلية.'
    : 'الطلب يتبع حسابك المتحقق. بيانات المرسل والمستلم مخصصة لاستلام الطرد وتوصيله.';
}
$$('#roleSeg button').forEach(b => b.addEventListener('click', () => setRole(b.dataset.role)));
function setType(type) {
  flow.shipmentType = type;
  $$('#typeSeg button').forEach(b => b.classList.toggle('on', b.dataset.type === type));
}
$$('#typeSeg button').forEach(b => b.addEventListener('click', () => setType(b.dataset.type)));
$('#bMinus').addEventListener('click', () => { flow.boxes = Math.max(1, flow.boxes - 1); $('#boxVal').textContent = flow.boxes; });
$('#bPlus').addEventListener('click', () => { flow.boxes = Math.min(100, flow.boxes + 1); $('#boxVal').textContent = flow.boxes; });

/* Saved sender addresses (verified accounts only). Picking one fills the
 * sender fields and rides as senderAddressId, exactly like the website;
 * any manual edit drops the reference and the typed data is used. */
let savedAddresses = [], suppressSavedClear = false;
function clearSavedSender() {
  if (suppressSavedClear) return;
  flow.savedSenderId = null; flow.savedSenderVersion = null;
  const sel = $('#savedSenderSelect'); if (sel && sel.value) sel.value = '';
}
['senderName', 'senderPhone', 'senderAddress'].forEach(id => $('#' + id).addEventListener('input', clearSavedSender));
async function loadSavedAddresses() {
  const box = $('#savedSenderBox'), sel = $('#savedSenderSelect');
  if (!account?.authenticated) { savedAddresses = []; hide(box); return; }
  try { const r = await api('/api/account/addresses'); savedAddresses = r.addresses || []; } catch { savedAddresses = []; }
  if (!savedAddresses.length) { hide(box); return; }
  sel.replaceChildren(new Option('اكتب العنوان يدويًا', ''));
  for (const a of savedAddresses) sel.add(new Option((a.label || 'عنوان محفوظ') + ' — ' + (a.city || '') + '، ' + (a.district || ''), String(a.id)));
  show(box);
}
$('#savedSenderSelect').addEventListener('change', async (e) => {
  const a = savedAddresses.find(x => String(x.id) === e.target.value);
  if (!a) { clearSavedSender(); return; }
  suppressSavedClear = true;
  try {
    $('#senderName').value = a.name || '';
    $('#senderPhone').value = nationalMobile(a.phone || '');
    $('#senderAddress').value = a.address || '';
    if (a.cityId) { senderCity.setValue(a.cityId, a.city || ''); await wireDistricts(senderCity, senderDistrict); if (a.districtId) senderDistrict.setValue(a.districtId, a.district || ''); }
  } finally { suppressSavedClear = false; }
  flow.savedSenderId = a.id; flow.savedSenderVersion = a.version;
});

/* National Address short-code lookup (optional, both parties). */
const SHORT_RE = /^[A-Za-z]{4}\d{4}$/;
async function applyShortAddress(side) {
  const isSender = side === 'sender';
  const codeEl = isSender ? $('#senderShort') : $('#recipientShort');
  const statusEl = isSender ? $('#senderShortStatus') : $('#recipientShortStatus');
  const btn = isSender ? $('#senderShortBtn') : $('#recipientShortBtn');
  const citySel = isSender ? senderCity : recipientCity;
  const districtSel = isSender ? senderDistrict : recipientDistrict;
  const addressEl = isSender ? $('#senderAddress') : $('#recipientAddress');
  const code = digitsOf(codeEl.value).replace(/[\s-]/g, '').toUpperCase();
  if (!code) { statusEl.textContent = ''; return; }
  if (!SHORT_RE.test(code)) { statusEl.textContent = 'العنوان المختصر 4 أحرف ثم 4 أرقام، مثال: RRRD2929.'; return; }
  btn.disabled = true; statusEl.textContent = 'جاري جلب العنوان من العنوان الوطني…';
  try {
    const r = await api('/api/address/lookup?code=' + encodeURIComponent(code));
    const cities = await loadCities();
    const city = r.city && cities.find(c => String(c.id) === String(r.city.id));
    let district = null;
    if (city) {
      citySel.setValue(city.id, city.name);
      await wireDistricts(citySel, districtSel);
      const dr = await api('/api/districts?city_id=' + encodeURIComponent(city.id));
      districtSel.setOptions(dr.data || []);
      district = r.district && (dr.data || []).find(d => String(d.id) === String(r.district.id));
      if (district) districtSel.setValue(district.id, district.name);
    }
    if (r.address) addressEl.value = r.address;
    if (isSender) clearSavedSender();
    const missing = [!city && 'المدينة', !district && 'الحي', !r.address && 'العنوان التفصيلي'].filter(Boolean);
    statusEl.textContent = missing.length ? 'تم جلب بيانات العنوان؛ أكمل ' + missing.join(' و') + ' من الحقول.' : 'تم تحديث المدينة والحي والعنوان من العنوان الوطني. راجع البيانات قبل المتابعة.';
  } catch (e) { statusEl.textContent = e.message; }
  finally { btn.disabled = false; }
}
$('#senderShortBtn').addEventListener('click', () => applyShortAddress('sender'));
$('#recipientShortBtn').addEventListener('click', () => applyShortAddress('recipient'));

function gotoStep(n) {
  flow.step = n;
  $$('.fstep-pane').forEach(p => p.classList.toggle('active', Number(p.dataset.pane) === n));
  $('#flowStepLabel').textContent = n >= 6 ? 'اكتمل الطلب' : 'الخطوة ' + n + ' من 5';
  $('#flowProg').style.width = Math.min(100, (n / 5) * 100) + '%';
  $('#views').scrollTo(0, 0);
  if (n === 5) buildReview();
}
$('#flowBack').addEventListener('click', () => { if (flow.step > 1 && flow.step < 6) gotoStep(flow.step - 1); else showTab('home'); });
$$('[data-prev]').forEach(b => b.addEventListener('click', () => gotoStep(Math.max(1, flow.step - 1))));

function validateParty(side) {
  const isSender = side === 'sender';
  const name = (isSender ? $('#senderName') : $('#recipientName')).value.trim();
  const phone = (isSender ? $('#senderPhone') : $('#recipientPhone')).value;
  const city = isSender ? senderCity.value : recipientCity.value;
  const district = isSender ? senderDistrict.value : recipientDistrict.value;
  const address = (isSender ? $('#senderAddress') : $('#recipientAddress')).value.trim();
  const who = isSender ? 'المرسل' : 'المستلم';
  if (name.length < 2) return 'أدخل اسم ' + who + ' كاملًا.';
  if (!/^5\d{8}$/.test(phone)) return 'جوال ' + who + ' يجب أن يكون 9 أرقام تبدأ بـ5.';
  if (!city) return 'اختر مدينة ' + who + ' من نتائج البحث.';
  if (!district) return 'اختر حي ' + who + ' من نتائج البحث.';
  if (address.length < 5) return 'أدخل العنوان التفصيلي لـ' + who + ' (الشارع ورقم المبنى).';
  return '';
}
function collectOrder() {
  return {
    creatorRole: flow.role,
    senderName: $('#senderName').value.trim(), senderPhone: '966' + $('#senderPhone').value,
    senderCityId: Number(senderCity.value?.id), senderDistrictId: Number(senderDistrict.value?.id),
    senderCity: senderCity.value?.name || '', senderDistrict: senderDistrict.value?.name || '',
    senderAddress: $('#senderAddress').value.trim(),
    recipientName: $('#recipientName').value.trim(), recipientPhone: '966' + $('#recipientPhone').value,
    city: recipientCity.value?.name || '', cityId: Number(recipientCity.value?.id),
    district: recipientDistrict.value?.name || '', districtId: Number(recipientDistrict.value?.id),
    address: $('#recipientAddress').value.trim(),
    itemDescription: $('#itemDesc').value.trim(),
    orderTotal: Number(digitsOf($('#orderTotal').value)),
    weightKg: Number(digitsOf($('#weightInput').value)),
    shipmentType: flow.shipmentType, noOfBox: flow.boxes, payment: 'Prepaid',
    ...(flow.savedSenderId ? { senderAddressId: flow.savedSenderId, senderAddressVersion: flow.savedSenderVersion } : {}),
  };
}
$('#toStep2').addEventListener('click', () => { const m = validateParty('sender'); setError($('#step1Error'), m); if (!m) gotoStep(2); });
$('#toStep3').addEventListener('click', () => { const m = validateParty('recipient'); setError($('#step2Error'), m); if (!m) gotoStep(3); });
$('#toStep4').addEventListener('click', async () => {
  const item = $('#itemDesc').value.trim();
  const weight = Number(digitsOf($('#weightInput').value));
  const total = Number(digitsOf($('#orderTotal').value));
  let m = '';
  if (item.length < 3) m = 'أدخل وصفًا للمحتوى (3 أحرف على الأقل).';
  else if (!Number.isFinite(weight) || weight < 0.1 || weight > 30) m = 'أدخل وزنًا بين 0.1 و 30 كغ.';
  else if (!Number.isFinite(total) || total <= 0) m = 'أدخل قيمة المحتويات بالريال.';
  setError($('#step3Error'), m); if (m) return;
  const btn = $('#toStep4'); btn.disabled = true; btn.textContent = 'جاري تجهيز الطلب…';
  try { await ensureOrderAndCouriers(); gotoStep(4); }
  catch (e) { setError($('#step3Error'), e.message); }
  finally { btn.disabled = false; btn.textContent = 'التالي: اختيار الشركة'; }
});

async function ensureOrderAndCouriers() {
  const order = collectOrder();
  const fingerprint = JSON.stringify(order);
  if (flow.orderId && flow.orderHash && flow.orderHash !== fingerprint) {
    // Details changed after an order was created: start a fresh order,
    // never reuse the previous courier/payment choice.
    flow.orderId = null; flow.orderNumber = null; flow.selected = null;
    flow.paymentId = null; flow.paymentKind = null; flow.renew = null;
    flow.requestId = null; clearCardPayment();
  }
  if (!flow.orderId) {
    const creatorPhone = flow.role === 'recipient' ? $('#recipientPhone').value : $('#senderPhone').value;
    const ok = await ensureVerification(creatorPhone, flow.role);
    if (!ok) throw new Error('أكمل تأكيد الجوال للمتابعة — بدون التحقق ما نقدر ننشئ الطلب.');
    if (!flow.requestId || flow.requestHash !== fingerprint) { flow.requestId = requestKey(); flow.requestHash = fingerprint; }
    const res = await api('/api/orders', { method: 'POST', headers: { 'Idempotency-Key': flow.requestId }, body: JSON.stringify(order) });
    flow.order = order; flow.orderId = res.orderId; flow.orderNumber = res.orderNumber; flow.orderHash = fingerprint;
    if (res.state && res.state !== 'created') {
      if (res.state === 'order_creation_failed') throw new Error('تعذر تجهيز الطلب لدى مزود الشحن. راجع الحالة من «شحناتي» أو عدّل البيانات وحاول مجددًا.');
      for (let i = 0; i < 10; i++) {
        const o = await api('/api/orders/' + encodeURIComponent(flow.orderId));
        if (o.state === 'created') break;
        if (o.state === 'order_creation_failed') throw new Error('تعذر تجهيز الطلب لدى مزود الشحن. راجع الحالة من «شحناتي» أو عدّل البيانات وحاول مجددًا.');
        await new Promise(r => setTimeout(r, 1500));
      }
    }
    saveFlow();
  }
  const list = await api('/api/couriers', { method: 'POST', body: JSON.stringify({ orderId: flow.orderId }) });
  flow.couriers = list.couriers || [];
  if (!flow.couriers.length) throw new Error('لا توجد شركات شحن متاحة لهذا الطلب حاليًا — جرّب مرة ثانية.');
  renderCarriers();
  show($('#refreshCarriers'));
}
function renderCarriers() {
  const box = $('#carrierList'); box.replaceChildren();
  const o = flow.order;
  if (o) $('#carrierRouteHint').textContent = 'مرتبة من الأرخص للأغلى — ' + o.senderCity + ' ← ' + o.city + ' · ' + o.weightKg + ' كغ. اختر بنفسك، والدفع قبل إصدار البوليصة.';
  flow.couriers.forEach((c, i) => {
    const b = el('button', 'carrier'); b.type = 'button';
    if (flow.selected && String(flow.selected.partnerId) === String(c.partnerId)) b.classList.add('sel');
    b.setAttribute('aria-disabled', String(c.available === false));
    const info = el('span', 'cinfo');
    const name = el('span', 'cname', c.name);
    if (i === 0 && c.available !== false) name.append(el('span', 'best-tag', 'الأرخص'));
    info.append(name);
    let meta = deliveryEstimate(c) + ' · ' + courierService(c).label;
    const wp = weightPriceText(c, true); if (wp) meta += ' · ' + wp;
    info.append(el('span', 'cmeta', meta));
    if (c.available === false) info.append(el('span', 'cmeta', 'غير متاحة مؤقتًا؛ اختر شركة أخرى.'));
    const price = el('span', 'cprice');
    const sale = saleInfo(c);
    if (sale) { price.append(el('s', null, money(sale.was))); price.append(el('span', 'sale-badge', 'خصم ' + sale.pct + '%')); }
    price.append(document.createTextNode(money(c.priceSar)));
    price.append(el('small', null, 'ر.س'));
    b.append(el('span', 'radio'), info, price);
    b.addEventListener('click', () => {
      if (c.available === false || paymentStartPending || paymentSubmitting) return;
      flow.selected = c; saveFlow(); renderCarriers();
    });
    box.append(b);
  });
  $('#toStep5').disabled = !flow.selected;
}
$('#refreshCarriers').addEventListener('click', async () => {
  if (!flow.orderId || paymentStartPending || paymentSubmitting) return;
  setError($('#step4Error'), '');
  try {
    const list = await api('/api/couriers', { method: 'POST', body: JSON.stringify({ orderId: flow.orderId }) });
    flow.couriers = list.couriers || []; flow.selected = null; saveFlow(); renderCarriers();
    if (!flow.couriers.length) setError($('#step4Error'), 'لا توجد شركات متاحة لهذا المسار ونوع الشحنة حاليًا.');
  } catch (e) { setError($('#step4Error'), e.message); }
});
$('#toStep5').addEventListener('click', () => { if (flow.selected) gotoStep(5); });

function buildReview() {
  const o = flow.order, c = flow.selected;
  if (!o || !c) return;
  const box = $('#reviewBox'); box.replaceChildren();
  const rows = [
    ['المرسل', o.senderName + ' · ' + o.senderCity],
    ['المستلم', o.recipientName + ' · ' + o.city],
    ['الشحنة', o.itemDescription + ' · ' + o.weightKg + ' كغ · ' + (o.noOfBox || 1) + ' صندوق'],
    ['الشركة', c.name],
  ];
  for (const [k, v] of rows) { const r = el('div', 'rrow'); r.append(el('span', null, k), el('b', null, v)); box.append(r); }
  const total = el('div', 'rrow total'); total.append(el('span', null, 'الإجمالي'), el('b', null, money(c.priceSar) + ' ريال')); box.append(total);
  $('#serviceDetails').replaceChildren(servicePanel(c));
  applyApplePayState();
  renderVerifyNotices();
}

/* ---------- embedded Moyasar payment (same flow as the website) ---------- */
let paymentStartPending = false, paymentSubmitting = false, activeCardForm = null;
function applePayAvailable() {
  try { return !!(window.ApplePaySession && window.ApplePaySession.canMakePayments && window.ApplePaySession.canMakePayments()); } catch { return false; }
}
function applyApplePayState() {
  const ok = applePayAvailable();
  $('#apayBtn').disabled = !ok;
  $('#apayNote').classList.toggle('hidden', ok);
}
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
  $$('.mysr-host').forEach(n => n.remove());
}
function paymentCallbacks(orderId, selected) {
  const isCurrent = () => flow.orderId === orderId && flow.selected === selected;
  const approvedIntent = (r) => {
    if (!isCurrent()) return false;
    if (r.amountHalalas !== Math.round(selected.priceSar * 100) || r.currency !== 'SAR') throw new Error('تغير مبلغ الدفع؛ حدّث شركات الشحن قبل الدفع.');
    flow.renew = null; saveFlow();
    return { payment_intent: { id: r.intentId, client_secret: r.clientSecret } };
  };
  const showVerify = () => show($('#verifyShipBtn'));
  const failPayment = (message) => setError($('#payError'), message);
  return {
    on_initiating: async () => {
      if (flow.orderId !== orderId || flow.selected !== selected) return false;
      const body = { orderId, courierPartnerId: selected.partnerId };
      if (flow.renew) { body.renew = true; body.previousPaymentId = flow.renew.previousPaymentId; }
      let r;
      try { r = await api('/api/payments/moyasar/intent', { method: 'POST', body: JSON.stringify(body) }); }
      catch (e) { failPayment(e.message); return false; }
      if (!isCurrent()) return false;
      if (r.alreadyShipped) { showPayOk('البوليصة صدرت مسبقًا.'); if (r.result) showSuccess(r.result); return false; }
      if (r.alreadyPaid) { flow.paymentId = r.paymentId; flow.paymentKind = 'intent'; saveFlow(); await verifyAndShip(); return false; }
      if (r.resumeInvoice) {
        const link = el('a', 'btn primary wide', 'أكمل الدفع على الفاتورة الحالية');
        link.href = r.url || '#'; link.target = '_blank'; link.rel = 'noopener noreferrer';
        $('#cardFormBox').append(link);
        failPayment('لديك فاتورة دفع سابقة ما زالت صالحة — أكملها من الرابط أعلاه ثم اضغط «تحقق من الدفع والشحن».');
        showVerify();
        return false;
      }
      if (r.pendingPayment) { failPayment(r.message); showVerify(); return false; }
      if (r.canRenew) {
        try {
          const retry = await api('/api/payments/moyasar/intent', { method: 'POST', body: JSON.stringify({ orderId, courierPartnerId: selected.partnerId, renew: true, previousPaymentId: flow.paymentId }) });
          if (retry.intentId && retry.clientSecret) return approvedIntent(retry);
        } catch { /* fall through to the message below */ }
        failPayment(r.message || 'انتهت محاولة الدفع؛ أنشئ محاولة جديدة من «شحناتي».');
        return false;
      }
      if (!r.intentId || !r.clientSecret) { failPayment(r.message || 'تعذر إنشاء جلسة الدفع.'); return false; }
      return approvedIntent(r);
    },
    on_completed: async (payment) => {
      try {
        await api('/api/payments/moyasar/' + encodeURIComponent(orderId) + '/attach', { method: 'POST', body: JSON.stringify({ paymentId: payment.id }) });
      } catch {
        if (!isCurrent()) return;
        flow.paymentId = payment.id; flow.paymentKind = 'intent'; saveFlow();
        failPayment('تم إنشاء الدفعة لكن تعذر ربطها فورًا — اضغط «تحقق من الدفع والشحن» بالأسفل.');
        showVerify();
        return;
      }
      if (!isCurrent()) return;
      flow.paymentId = payment.id; flow.paymentKind = 'intent'; saveFlow();
      if (payment.status === 'paid') { await verifyAndShip(); showVerify(); return; }
      showVerify();
    },
  };
}
async function renderEmbeddedPayment() {
  const orderId = flow.orderId, selected = flow.selected;
  const config = await api('/api/payments/moyasar/config');
  if (flow.orderId !== orderId || flow.selected !== selected) return;
  clearCardPayment();
  const host = el('div', 'mysr-host');
  const formEl = el('div', 'mysr-form'); formEl.id = 'mysr-card-form';
  host.append(formEl);
  $('#cardFormBox').append(host);
  activeCardForm = { host, orderId, selected };
  const callbacks = paymentCallbacks(orderId, selected);
  try {
    window.Moyasar.init({
      element: '#' + formEl.id,
      amount: Math.round(selected.priceSar * 100), currency: 'SAR',
      description: `Shipment ${orderId} via ${selected.name}`,
      publishable_api_key: config.publishableKey,
      callback_url: location.origin + '/app/?order=' + encodeURIComponent(orderId),
      methods: ['creditcard'], supported_networks: ['mada', 'visa', 'mastercard', 'amex'],
      language: 'ar', use_payment_intent: true,
      on_initiating: async () => {
        if (paymentStartPending || paymentSubmitting || !host.isConnected) return false;
        paymentSubmitting = true;
        try {
          const approved = await callbacks.on_initiating();
          if (!approved || !host.isConnected) { paymentSubmitting = false; return false; }
          return approved;
        } catch (error) { paymentSubmitting = false; setError($('#payError'), error.message); return false; }
      },
      on_completed: async (payment) => {
        try { await callbacks.on_completed(payment); }
        finally { paymentSubmitting = false; }
      },
      on_failure: async () => { paymentSubmitting = false; },
    });
  } catch (error) { clearCardPayment(); throw error; }
}
async function startPayment(viaApplePay) {
  if (paymentStartPending || paymentSubmitting) return;
  setError($('#payError'), ''); hide($('#payOk'));
  if (!flow.orderId || !flow.selected) { setError($('#payError'), 'اختر شركة الشحن أولًا.'); return; }
  const orderId = flow.orderId, selected = flow.selected;
  if (!viaApplePay && activeCardForm?.host.isConnected && activeCardForm.orderId === orderId && activeCardForm.selected === selected) {
    activeCardForm.host.scrollIntoView({ block: 'center', behavior: 'smooth' });
    activeCardForm.host.querySelector('input')?.focus({ preventScroll: true });
    return;
  }
  paymentStartPending = true;
  $('#apayBtn').disabled = true; $('#cardBtn').disabled = true;
  try {
    if (viaApplePay) {
      if (!applePayAvailable()) throw new Error('Apple Pay غير متوفر على هذا الجهاز — استخدم البطاقة.');
      clearCardPayment();
      const callbacks = paymentCallbacks(orderId, selected);
      await openApplePay({
        amount: Math.round(selected.priceSar * 100),
        loadConfig: () => api('/api/payments/moyasar/config'),
        prepare: callbacks.on_initiating, completed: callbacks.on_completed,
        isCurrent: () => flow.orderId === orderId && flow.selected === selected,
      });
    } else {
      await loadMoyasarForm();
      if (flow.orderId !== orderId || flow.selected !== selected) return;
      await renderEmbeddedPayment();
      if (flow.orderId === orderId && activeCardForm?.host.isConnected) showPayOk('أكمل الدفع بالبطاقة في النموذج بالأسفل.');
    }
  } catch (e) {
    if (flow.orderId === orderId) setError($('#payError'), e.message);
  } finally {
    paymentStartPending = false;
    $('#cardBtn').disabled = false;
    applyApplePayState();
  }
}
$('#apayBtn').addEventListener('click', () => startPayment(true));
$('#cardBtn').addEventListener('click', () => startPayment(false));
function showPayOk(msg) { const n = $('#payOk'); n.textContent = msg; show(n); }
function safeLabelUrl(value) {
  if (typeof value !== 'string' || !value.trim()) return '';
  try { const u = new URL(value, location.origin); return u.origin === location.origin && /^\/api\/orders\/[^/]+\/label$/.test(u.pathname) ? u.href : ''; } catch { return ''; }
}
async function verifyAndShip() {
  setError($('#payError'), '');
  try {
    if (flow.paymentKind === 'intent' && flow.paymentId) {
      try { await api('/api/payments/moyasar/' + encodeURIComponent(flow.orderId) + '/attach', { method: 'POST', body: JSON.stringify({ paymentId: flow.paymentId }) }); } catch { /* ship below reports the real state */ }
    }
    const o = flow.order;
    const r = await api('/api/ship', {
      method: 'POST', body: JSON.stringify({
        orderId: flow.orderId, courierPartnerId: flow.selected.partnerId, courierName: flow.selected.name,
        quotedPriceSar: flow.selected.priceSar, payment: o.payment, gateway: 'moyasar',
        paymentId: flow.paymentId, recipientName: o.recipientName, recipientPhone: o.recipientPhone,
        city: o.city, district: o.district, address: o.address,
        itemDescription: o.itemDescription, orderTotal: o.orderTotal, weightKg: o.weightKg,
      }),
    });
    showSuccess(r);
  } catch (e) { setError($('#payError'), e.message); show($('#verifyShipBtn')); }
}
$('#verifyShipBtn').addEventListener('click', () => verifyAndShip());
function showSuccess(r) {
  sessionStorage.removeItem('shipchatAppFlow');
  $('#wbCarrier').textContent = flow.selected?.name || '';
  $('#wbTracking').textContent = r.trackingId || '';
  $('#wbOrderNumber').textContent = r.orderNumber || flow.orderNumber || flow.orderId || '';
  const pdf = $('#wbPdf'), url = safeLabelUrl(r.awsLabel);
  if (url) { pdf.href = url; show(pdf); } else hide(pdf);
  gotoStep(6);
}
$('#wbOrders').addEventListener('click', () => showTab('orders'));
$('#wbAgain').addEventListener('click', () => { resetFlow(); gotoStep(1); });
function resetFlow() {
  Object.assign(flow, { order: null, orderId: null, orderNumber: null, orderHash: null, couriers: [], selected: null, paymentId: null, paymentKind: null, renew: null, requestId: null, requestHash: null });
  clearCardPayment();
  $('#carrierList').replaceChildren();
  setError($('#payError'), ''); hide($('#payOk')); hide($('#verifyShipBtn'));
  sessionStorage.removeItem('shipchatAppFlow');
}

/* ---------- orders ---------- */
const ordersState = { page: 1, status: '', search: '' };
function orderCard(order, compact = false) {
  const d = order.order || {}, info = order.lifecycle || {};
  const card = el('div', 'ship-card');
  const top = el('div', 'ship-top');
  const chipInfo = statusChip(order);
  top.append(el('span', 'chip ' + chipInfo.tone, chipInfo.label), el('span', 'ship-num', order.orderNumber || order.id));
  card.append(top);
  const route = el('div', 'route');
  route.append(document.createTextNode(d.sender?.city || d.senderCity || ''));
  const arr = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  arr.setAttribute('class', 'arr'); arr.setAttribute('width', '18'); arr.setAttribute('height', '18'); arr.setAttribute('viewBox', '0 0 24 24'); arr.setAttribute('fill', 'none'); arr.setAttribute('stroke', 'currentColor'); arr.setAttribute('stroke-width', '2.2'); arr.setAttribute('stroke-linecap', 'round'); arr.setAttribute('stroke-linejoin', 'round');
  arr.innerHTML = '<path d="M19 12H5"/><path d="m12 19-7-7 7-7"/>';
  route.append(arr, document.createTextNode(d.city || ''));
  if (order.selected?.name || order.selected?.priceSar != null) {
    route.append(el('small', null, ' · ' + [order.selected?.name, order.selected?.priceSar != null ? money(order.selected.priceSar) + ' ر.س' : ''].filter(Boolean).join(' · ')));
  }
  card.append(route);
  const meta = el('div', 'ship-meta');
  if (info.trackingId) { const s = el('span'); s.append(document.createTextNode('رقم التتبع: ')); const b = el('bdi', null, info.trackingId); s.append(b); meta.append(s); }
  if (info.trackingStatus) meta.append(el('span', null, trackingStatusText(info.trackingStatus)));
  if (d.itemDescription) meta.append(el('span', null, d.itemDescription + ' — ' + (d.weightKg ?? '') + ' كغ'));
  if (meta.childNodes.length) card.append(meta);
  if (!compact && info.lastError && !order.result) card.append(el('p', 'error', info.lastError));
  const actions = el('div', 'ship-actions');
  const pdfUrl = order.result ? safeLabelUrl(order.result.awsLabel) : '';
  if (pdfUrl) { const a = el('a', 'btn grow', 'البوليصة PDF'); a.href = pdfUrl; a.target = '_blank'; a.rel = 'noopener'; actions.append(a); }
  if (compact) {
    const b = el('button', 'btn primary grow', 'متابعة الطلب'); b.type = 'button';
    b.addEventListener('click', () => showTab('orders'));
    actions.append(b);
  } else {
    const syncBtn = el('button', 'btn grow', 'تحديث الحالة'); syncBtn.type = 'button';
    syncBtn.addEventListener('click', async () => {
      syncBtn.disabled = true;
      try { await api('/api/orders/' + encodeURIComponent(order.id) + '/sync', { method: 'POST', body: '{}' }); await loadOrders(); if (currentTab === 'home') loadHome(); }
      catch (e) { card.append(el('p', 'error', e.message)); }
      finally { syncBtn.disabled = false; }
    });
    actions.append(syncBtn);
    if (order.state === 'created') {
      const b = el('button', 'btn goldb grow', 'اختيار الشركة والدفع'); b.type = 'button';
      b.addEventListener('click', () => resumeOrder(order)); actions.append(b);
    } else if (info.actions?.canPay) {
      const b = el('button', 'btn goldb grow', 'أكمل الدفع'); b.type = 'button';
      b.addEventListener('click', () => resumeOrder(order)); actions.append(b);
    } else if (info.actions?.canRenew) {
      const b = el('button', 'btn goldb grow', 'محاولة دفع جديدة'); b.type = 'button';
      b.addEventListener('click', () => resumeOrder(order, true)); actions.append(b);
    }
    if (info.actions?.canRetryCreation) {
      const b = el('button', 'btn grow', 'إعادة تجهيز الطلب'); b.type = 'button';
      b.addEventListener('click', async () => {
        b.disabled = true;
        try { await api('/api/orders/' + encodeURIComponent(order.id) + '/retry-creation', { method: 'POST', body: '{}' }); await loadOrders(); }
        catch (e) { card.append(el('p', 'error', e.message)); }
        finally { b.disabled = false; }
      });
      actions.append(b);
    }
  }
  if (actions.childNodes.length) card.append(actions);
  return card;
}
async function loadOrders() {
  const box = $('#ordersList');
  try {
    const r = await api('/api/orders?page=' + ordersState.page + '&search=' + encodeURIComponent(ordersState.search) + '&status=' + encodeURIComponent(ordersState.status));
    box.replaceChildren();
    if (!r.orders?.length) {
      const empty = el('div', 'empty-state');
      empty.append(el('h3', null, 'لا توجد شحنات مطابقة'));
      empty.append(el('p', null, 'ابدأ شحنة جديدة، أو عدّل البحث لعرض طلباتك.'));
      const b = el('button', 'btn primary', 'إنشاء شحنة'); b.type = 'button';
      b.addEventListener('click', () => showTab('flow'));
      empty.append(b); box.append(empty);
      hide($('#ordersPager'));
      return;
    }
    for (const o of r.orders) box.append(orderCard(o));
    $('#ordersPageInfo').textContent = 'صفحة ' + r.page + ' — ' + r.total + ' طلب';
    $('#ordersPrev').disabled = r.page <= 1;
    $('#ordersNext').disabled = r.page * 50 >= r.total;
    show($('#ordersPager'));
  } catch (e) {
    box.replaceChildren(el('p', 'error', e.message));
    hide($('#ordersPager'));
  }
}
$$('#orderFilters button').forEach(b => b.addEventListener('click', () => {
  $$('#orderFilters button').forEach(x => x.classList.toggle('on', x === b));
  ordersState.status = b.dataset.status; ordersState.page = 1; loadOrders();
}));
$('#orderSearchForm').addEventListener('submit', (e) => { e.preventDefault(); ordersState.search = $('#orderSearch').value.trim(); ordersState.page = 1; loadOrders(); });
$('#ordersPrev').addEventListener('click', () => { if (ordersState.page > 1) { ordersState.page--; loadOrders(); } });
$('#ordersNext').addEventListener('click', () => { ordersState.page++; loadOrders(); });

function orderBodyFromDetails(d) {
  return {
    creatorRole: d.creator?.role || 'sender',
    senderName: d.sender?.name || '', senderPhone: d.sender?.phone || '',
    senderCityId: d.sender?.cityId, senderDistrictId: d.sender?.districtId,
    senderCity: d.sender?.city || '', senderDistrict: d.sender?.district || '', senderAddress: d.sender?.address || '',
    recipientName: d.recipientName || '', recipientPhone: d.recipientPhone || '',
    city: d.city || '', cityId: d.cityId, district: d.district || '', districtId: d.districtId, address: d.address || '',
    itemDescription: d.itemDescription || '', orderTotal: d.orderTotal, weightKg: d.weightKg,
    shipmentType: d.shipmentType || 'normal', noOfBox: d.noOfBox || 1, payment: 'Prepaid',
  };
}
async function fillFormFromDetails(d) {
  suppressSavedClear = true;
  try {
    setRole(d.creator?.role || 'sender'); setType(d.shipmentType || 'normal');
    $('#senderName').value = d.sender?.name || '';
    $('#senderPhone').value = nationalMobile(d.sender?.phone || '');
    $('#senderAddress').value = d.sender?.address || '';
    if (d.sender?.cityId) { senderCity.setValue(d.sender.cityId, d.sender.city || ''); await wireDistricts(senderCity, senderDistrict); if (d.sender?.districtId) senderDistrict.setValue(d.sender.districtId, d.sender.district || ''); }
    $('#recipientName').value = d.recipientName || '';
    $('#recipientPhone').value = nationalMobile(d.recipientPhone || '');
    $('#recipientAddress').value = d.address || '';
    if (d.cityId) { recipientCity.setValue(d.cityId, d.city || ''); await wireDistricts(recipientCity, recipientDistrict); if (d.districtId) recipientDistrict.setValue(d.districtId, d.district || ''); }
    $('#itemDesc').value = d.itemDescription || '';
    $('#weightInput').value = String(d.weightKg ?? 1);
    $('#orderTotal').value = String(d.orderTotal ?? '');
    flow.boxes = d.noOfBox || 1; $('#boxVal').textContent = flow.boxes;
  } finally { suppressSavedClear = false; }
}
async function resumeOrder(order, renew = false) {
  resetFlow();
  const d = order.order || {};
  flow.orderId = order.id; flow.orderNumber = order.orderNumber;
  flow.paymentId = order.paymentId || null;
  if (renew) flow.renew = { renew: true, previousPaymentId: order.lifecycle?.invoiceId || order.paymentId };
  await fillFormFromDetails(d);
  flow.order = orderBodyFromDetails(d);
  flow.orderHash = JSON.stringify(flow.order);
  if (order.selected) flow.selected = order.selected;
  saveFlow();
  showTab('flow');
  if (order.state === 'created' || !order.selected) {
    gotoStep(4);
    try {
      const list = await api('/api/couriers', { method: 'POST', body: JSON.stringify({ orderId: order.id }) });
      flow.couriers = list.couriers || []; renderCarriers(); show($('#refreshCarriers'));
    } catch (e) { setError($('#step4Error'), e.message); show($('#refreshCarriers')); }
  } else {
    gotoStep(5);
  }
}

/* ---------- payment return (3DS comes back to /app/?order=…) ---------- */
let returnOrderId = null;
async function handlePaymentReturn() {
  const params = new URLSearchParams(location.search);
  const orderId = params.get('order');
  if (!orderId) return false;
  returnOrderId = orderId;
  history.replaceState(null, '', '/app/');
  showTab('orders');
  show($('#returnCard'));
  const returnedPaymentId = params.get('id');
  if (returnedPaymentId) {
    try { await api('/api/payments/moyasar/' + encodeURIComponent(orderId) + '/attach', { method: 'POST', body: JSON.stringify({ paymentId: returnedPaymentId }) }); } catch { /* sync below reports the real state */ }
  }
  await checkReturn();
  return true;
}
function finishReturn(order) {
  $('#returnTitle').textContent = 'تم تأكيد الدفع';
  $('#returnMsg').textContent = order.result ? 'تم تأكيد الدفع وإصدار الشحنة. بوليصتك جاهزة في تفاصيل الطلب بالأسفل.' : 'تم تأكيد الدفع. يمكنك متابعة إصدار البوليصة من تفاصيل طلبك؛ لا تحتاج إلى دفع جديد.';
  hide($('#returnCheck')); hide($('#returnPay'));
  loadOrders();
}
async function checkReturn() {
  if (!returnOrderId) return;
  const title = $('#returnTitle'), msg = $('#returnMsg');
  hide($('#returnCheck')); hide($('#returnPay'));
  title.textContent = 'جاري تأكيد الدفع';
  msg.textContent = 'نتحقق من نتيجة الدفع ونجهّز طلبك. لا تدفع مرة أخرى ولا تنشئ طلبًا جديدًا.';
  try {
    for (let attempt = 0; attempt < 3; attempt++) {
      let order;
      try { order = await api('/api/orders/' + encodeURIComponent(returnOrderId) + '/sync', { method: 'POST', body: '{}' }); }
      catch (e) {
        const saved = await api('/api/orders/' + encodeURIComponent(returnOrderId));
        if (saved.lifecycle?.paymentState === 'paid') { finishReturn(saved); return; }
        throw e;
      }
      const info = order.lifecycle || {};
      if (info.paymentState === 'paid') { finishReturn(order); return; }
      const failed = ['failed', 'expired', 'canceled', 'voided'].includes(info.paymentState) || order.state === 'payment_expired';
      if (failed && (info.actions?.canPay || info.actions?.canRenew)) {
        title.textContent = 'لم يكتمل الدفع';
        msg.textContent = 'يمكنك إعادة الدفع لنفس الطلب ' + (order.orderNumber || '') + '؛ لن ننشئ طلب شحن جديدًا.';
        const payBtn = $('#returnPay'); show(payBtn);
        payBtn.onclick = () => { hide($('#returnCard')); resumeOrder(order, !info.actions.canPay); };
        show($('#returnCheck'));
        loadOrders();
        return;
      }
      if (['review', 'mismatch', 'authorized', 'duplicate_paid', 'refunded', 'partially_refunded'].includes(info.paymentState) || info.cancelRequested) {
        title.textContent = 'الدفع يحتاج متابعة';
        msg.textContent = 'طلبك ' + (order.orderNumber || '') + ' محفوظ. تواصل معنا لمراجعة حالته قبل إجراء أي دفع جديد.';
        show($('#returnCheck'));
        loadOrders();
        return;
      }
      if (attempt < 2) await new Promise(r => setTimeout(r, 5000));
    }
    title.textContent = 'بانتظار تأكيد الدفع';
    msg.textContent = 'لم تصل نتيجة نهائية بعد. لا تعِد الدفع؛ اضغط تحديث الحالة للتحقق مرة أخرى.';
    show($('#returnCheck'));
  } catch {
    title.textContent = 'تعذر تأكيد الدفع الآن';
    msg.textContent = 'قد يتأخر الرد أو ينقطع الاتصال. هذا لا يعني فشل الدفع؛ لا تدفع مرة أخرى قبل التحقق.';
    show($('#returnCheck'));
  }
  loadOrders();
}
$('#returnCheck').addEventListener('click', () => checkReturn());
$('#returnDismiss').addEventListener('click', () => hide($('#returnCard')));

/* ---------- install (PWA) ---------- */
let deferredPrompt = null;
window.addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); deferredPrompt = e; updateInstallBanner(); });
window.addEventListener('appinstalled', () => { deferredPrompt = null; updateInstallBanner(); });
function isStandalone() { return window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true; }
function updateInstallBanner() {
  let dismissed = false;
  try { dismissed = localStorage.getItem('shipchatAppInstallDismissed') === '1'; } catch { /* private mode */ }
  $('#installBanner').classList.toggle('hidden', isStandalone() || dismissed);
}
$('#ibClose').addEventListener('click', () => { try { localStorage.setItem('shipchatAppInstallDismissed', '1'); } catch { } updateInstallBanner(); });
function openInstallSheet() {
  const ios = /iphone|ipad|ipod/i.test(navigator.userAgent);
  $$('.os-tabs button').forEach(b => b.classList.toggle('on', (b.dataset.os === 'ios') === ios));
  $$('.isteps').forEach(s => s.classList.toggle('on', (s.dataset.osSteps === 'ios') === ios));
  $('#installSheet').classList.add('open');
}
$$('.os-tabs button').forEach(b => b.addEventListener('click', () => {
  $$('.os-tabs button').forEach(x => x.classList.toggle('on', x === b));
  $$('.isteps').forEach(s => s.classList.toggle('on', s.dataset.osSteps === b.dataset.os));
}));
$('#installClose').addEventListener('click', () => $('#installSheet').classList.remove('open'));
$('#ibInstall').addEventListener('click', async () => {
  if (deferredPrompt) {
    deferredPrompt.prompt();
    const choice = await deferredPrompt.userChoice.catch(() => null);
    if (choice?.outcome === 'accepted') { deferredPrompt = null; updateInstallBanner(); return; }
  }
  openInstallSheet();
});

/* ---------- init ---------- */
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('/app/sw.js', { scope: '/app/' }).catch(() => { /* the app still works without offline shell */ });
}
(async function init() {
  updateInstallBanner();
  initCatalogs();
  gotoStep(1);
  await sessionReady;
  await refreshAccount();
  const returned = await handlePaymentReturn();
  if (!returned) showTab('home');
})();
