'use strict';
/* Frontend: WhatsApp-style structured chat + web form + courier picker +
   payment (Moyasar / Tap) + ship + shipments list + hidden Admin (#/admin).
   No Admin link exists anywhere in the public UI. */
const $ = (s) => document.querySelector(s);
const show = (el) => el.classList.remove('hidden');
const hide = (el) => el.classList.add('hidden');
function showError(el, msg) { el.textContent = msg; show(el); }
function hideError(el) { hide(el); el.textContent = ''; }

async function api(path, opts = {}) {
  const res = await fetch(path, {
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
    ...opts,
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || json.ok === false) throw new Error(json.error || `خطأ HTTP ${res.status}`);
  return json;
}

// ---------- tabs ----------
const tabs = ['chat', 'web', 'shipments'];
function showTab(name) {
  tabs.forEach((t) => {
    document.getElementById('tab-' + t).classList.toggle('hidden', t !== name);
    document.querySelector(`nav button[data-tab="${t}"]`).classList.toggle('active', t === name);
  });
  hide(document.getElementById('flowCard'));
  if (name === 'shipments') loadShipments();
}
document.querySelectorAll('nav button[data-tab]').forEach((b) => b.addEventListener('click', () => showTab(b.dataset.tab)));

// ---------- shared order state ----------
const state = {
  order: null,      // collected shipment data
  orderId: null,    // Torod order id
  couriers: [],
  selected: null,   // chosen courier
  paymentId: null,  // Moyasar invoice id or Tap charge id
  gateway: 'moyasar',
};

function resetFlow() {
  state.orderId = null; state.couriers = []; state.selected = null; state.paymentId = null;
  hide(document.getElementById('flowCard'));
  hide(document.getElementById('paySection'));
  hide(document.getElementById('flowError')); hide(document.getElementById('flowOk'));
  document.getElementById('shipBtn').classList.add('hidden');
}

// ---------- step 1: create order, step 2: courier list ----------
async function createOrderAndShowCouriers(order, errorEl) {
  hideError(errorEl);
  try {
    const res = await api('/api/orders', { method: 'POST', body: JSON.stringify(order) });
    state.order = order;
    state.orderId = res.orderId;
    const list = await api('/api/couriers', { method: 'POST', body: JSON.stringify({ orderId: res.orderId, payment: order.payment }) });
    state.couriers = list.couriers;
    renderCouriers(order.payment);
    show(document.getElementById('flowCard'));
    document.getElementById('flowCard').scrollIntoView({ behavior: 'smooth' });
  } catch (e) {
    showError(errorEl, e.message);
  }
}

function renderCouriers(payment) {
  const box = document.getElementById('courierList');
  box.innerHTML = '';
  state.couriers.forEach((c) => {
    const div = document.createElement('div');
    div.className = 'courier';
    div.innerHTML = `<div><strong>${c.name}</strong><br><span class="small">${c.deliveryTime || ''} ${c.days ? '• ' + c.days + ' يوم' : ''}</span></div><div class="price">${c.priceSar} ريال</div>`;
    div.addEventListener('click', () => {
      state.selected = c;
      document.querySelectorAll('.courier').forEach((x) => x.classList.remove('selected'));
      div.classList.add('selected');
      const pay = document.getElementById('paySection');
      show(pay);
      const isCod = payment === 'COD';
      document.getElementById('payBtn').classList.toggle('hidden', isCod);
      document.getElementById('gatewaySelect').closest('label').style.display = isCod ? 'none' : '';
      document.getElementById('gatewaySelect').style.display = isCod ? 'none' : '';
      document.getElementById('shipBtn').classList.toggle('hidden', !isCod);
    });
    box.appendChild(div);
  });
  hide(document.getElementById('paySection'));
}

// ---------- step 3: payment (Prepaid only) ----------
document.getElementById('payBtn').addEventListener('click', async () => {
  const err = document.getElementById('flowError');
  hideError(err);
  const gateway = document.getElementById('gatewaySelect').value;
  state.gateway = gateway;
  try {
    if (gateway === 'tap') {
      const r = await api('/api/charges/tap', { method: 'POST', body: JSON.stringify({
        orderId: state.orderId, amountSar: state.selected.priceSar,
        recipientName: state.order.recipientName, email: state.order.email,
        recipientPhone: state.order.recipientPhone,
        returnUrl: window.location.origin + window.location.pathname,
      }) });
      state.paymentId = r.id;
      if (r.url) window.open(r.url, '_blank');
      showOk('تم إنشاء رابط الدفع عبر Tap — ادفع في النافذة الجديدة، ثم اضغط "تحقق من الدفع والشحن" بالأسفل.');
      show(document.getElementById('shipBtn'));
      document.getElementById('shipBtn').textContent = 'تحقق من الدفع والشحن وإصدار البوليصة';
    } else {
      const r = await api('/api/invoices/moyasar', { method: 'POST', body: JSON.stringify({
        orderId: state.orderId, amountSar: state.selected.priceSar,
        description: `Shipment ${state.orderId} via ${state.selected.name}`,
      }) });
      state.paymentId = r.id;
      if (r.url) window.open(r.url, '_blank');
      showOk('تم إنشاء رابط الدفع عبر ميسر — ادفع في النافذة الجديدة (بطاقة تجريبية)، ثم اضغط "تحقق من الدفع والشحن" بالأسفل.');
      show(document.getElementById('shipBtn'));
      document.getElementById('shipBtn').textContent = 'تحقق من الدفع والشحن وإصدار البوليصة';
    }
  } catch (e) { showError(err, e.message); }
});

function showOk(msg) {
  const el = document.getElementById('flowOk');
  el.textContent = msg; show(el);
}

// ---------- step 4: ship & waybill ----------
document.getElementById('shipBtn').addEventListener('click', async () => {
  const err = document.getElementById('flowError');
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
    showOk(`تم إصدار البوليصة بنجاح!\nرقم التتبع: ${r.trackingId}\nشركة الشحن: ${state.selected.name}\nالسعر: ${r.priceSar} ريال\nالحالة: ${r.status}`);
    const ok = document.getElementById('flowOk');
    if (r.awsLabel) {
      const a = document.createElement('a');
      a.href = r.awsLabel; a.target = '_blank'; a.textContent = 'تحميل البوليصة PDF';
      a.style.display = 'block'; a.style.marginTop = '8px';
      ok.appendChild(a);
    }
    if (r.trackingUrl) {
      const a2 = document.createElement('a');
      a2.href = r.trackingUrl; a2.target = '_blank'; a2.textContent = 'تتبع الشحنة';
      a2.style.display = 'block'; a2.style.marginTop = '4px';
      ok.appendChild(a2);
    }
    loadShipments();
  } catch (e) { showError(err, e.message); }
});

// ---------- WhatsApp-style structured chat ----------
const chatSteps = [
  { key: 'recipientName', q: 'أهلاً بك في منصة الشحن! وش اسم المستلم؟', validate: (v) => v.trim().length >= 2 || 'الاسم قصير — اكتب الاسم كامل.' },
  { key: 'recipientPhone', q: 'وش رقم جوال المستلم؟ (يبدأ بـ 05 ويتكون من 10 أرقام)', validate: (v) => /^05\d{8}$/.test(v.trim()) || 'رقم الجوال غير صحيح — يجب أن يبدأ بـ 05 ويكون 10 أرقام.' },
  { key: 'email', q: 'وش البريد الإلكتروني؟ (اكتب "تخطي" إذا ما عندك)', validate: () => true },
  { key: 'city', q: 'وش المدينة؟ (حالياً ندعم الرياض)', validate: (v) => v.trim().length >= 2 || 'اكتب اسم المدينة.' },
  { key: 'district', q: 'وش الحي؟ (مثال: الأمل)', validate: (v) => v.trim().length >= 2 || 'اكتب اسم الحي.' },
  { key: 'address', q: 'اكتب العنوان كامل (اسم الشارع ورقم المبنى):', validate: (v) => v.trim().length >= 5 || 'العنوان غير كامل.' },
  { key: 'shortAddress', q: 'وش العنوان الوطني المختصر؟ (4 أحرف و 4 أرقام — مثال: RBJA4250 — أو اكتب "تخطي")', validate: (v) => !v.trim() || v.trim() === 'تخطي' || /^[A-Za-z]{4}\d{4}$/.test(v.trim()) || 'العنوان الوطني غلط — لازم يكون 4 أحرف و 4 أرقام، لأن النظام ما قبله. تأكد منه وحاول مرة ثانية.' },
  { key: 'itemDescription', q: 'وش وصف الشحنة؟ (مثال: ملابس)', validate: (v) => v.trim().length >= 3 || 'اكتب وصف الشحنة.' },
  { key: 'orderTotal', q: 'كم قيمة الطلب بالريال؟', validate: (v) => Number(v) > 0 || 'القيمة يجب أن تكون أكبر من صفر.' },
  { key: 'weightKg', q: 'كم وزن الشحنة بالكيلو؟ (أقصى 30 كغ)', validate: (v) => Number(v) > 0 && Number(v) <= 30 || 'الوزن يجب أن يكون بين 0 و 30 كغ.' },
  { key: 'payment', q: 'طريقة الدفع؟ اكتب "COD" للدفع عند الاستلام أو "Prepaid" للدفع المسبق.', validate: (v) => /^(cod|prepaid)$/i.test(v.trim()) || 'اكتب COD أو Prepaid فقط.' },
];
const chatAnswers = {};
let chatStep = 0;
const chatBox = document.getElementById('chatBox');
function chatMsg(text, who) {
  const d = document.createElement('div');
  d.className = 'msg ' + who;
  d.textContent = text;
  chatBox.appendChild(d);
  chatBox.scrollTop = chatBox.scrollHeight;
}
function chatAsk() {
  if (chatStep < chatSteps.length) chatMsg(chatSteps[chatStep].q, 'bot');
}
chatAsk();
async function chatSend() {
  const input = document.getElementById('chatInput');
  const val = input.value.trim();
  if (!val) return;
  input.value = '';
  chatMsg(val, 'user');
  const step = chatSteps[chatStep];
  const valid = step.validate(val);
  if (valid !== true) { chatMsg(valid, 'bot'); return; }
  let v = val;
  if (step.key === 'email' && v === 'تخطي') v = 'customer@example.com';
  if (step.key === 'shortAddress' && v === 'تخطي') v = '';
  if (step.key === 'payment') v = /^cod$/i.test(v) ? 'COD' : 'Prepaid';
  chatAnswers[step.key] = v;
  chatStep += 1;
  if (chatStep < chatSteps.length) { chatAsk(); return; }
  const order = {
    recipientName: chatAnswers.recipientName,
    recipientPhone: chatAnswers.recipientPhone,
    email: chatAnswers.email,
    city: chatAnswers.city,
    cityId: 3,
    district: chatAnswers.district,
    districtId: 1,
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
  await createOrderAndShowCouriers(order, document.getElementById('chatError'));
  const card = document.getElementById('chatSummaryCard');
  card.innerHTML = `<h3>ملخص الشحنة</h3>
    <p>المستلم: ${order.recipientName} — ${order.recipientPhone}</p>
    <p>${order.city} — ${order.district} — ${order.address}</p>
    <p>الوصف: ${order.itemDescription} — القيمة: ${order.orderTotal} ريال — الوزن: ${order.weightKg} كغ</p>
    <p>الدفع: ${order.payment === 'COD' ? 'عند الاستلام' : 'مسبق'}</p>`;
  show(card);
}
document.getElementById('chatSend').addEventListener('click', chatSend);
document.getElementById('chatInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') chatSend(); });

// ---------- web form ----------
document.getElementById('webForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = new FormData(e.target);
  const order = {
    recipientName: f.get('recipientName').trim(),
    recipientPhone: f.get('recipientPhone').trim(),
    email: (f.get('email') || 'customer@example.com').trim(),
    city: 'Riyadh',
    cityId: Number(f.get('cityId')),
    district: 'Al Amal',
    districtId: Number(f.get('districtId')),
    address: f.get('address').trim(),
    shortAddress: (f.get('shortAddress') || '').trim(),
    itemDescription: f.get('itemDescription').trim(),
    orderTotal: Number(f.get('orderTotal')),
    weightKg: Number(f.get('weightKg')),
    noOfBox: Number(f.get('noOfBox') || 1),
    payment: f.get('payment'),
  };
  resetFlow();
  await createOrderAndShowCouriers(order, document.getElementById('webError'));
});

// ---------- shipments list ----------
async function loadShipments() {
  const box = document.getElementById('shipmentsList');
  try {
    const r = await api('/api/shipments');
    if (!r.shipments.length) { box.innerHTML = '<p class="small">لا توجد شحنات بعد.</p>'; return; }
    box.innerHTML = r.shipments.map((s) => `<div class="ship">
      <strong>${s.courier_name || ''}</strong> — ${s.status || ''}<br>
      رقم التتبع: <strong>${s.tracking_id || '—'}</strong><br>
      المستلم: ${s.recipient_name || ''} — ${s.recipient_phone || ''}<br>
      السعر: ${s.price_sar} ريال — الدفع: ${s.payment}<br>
      ${s.aws_label ? `<a href="${s.aws_label}" target="_blank">تحميل البوليصة PDF</a>` : ''}
      ${s.tracking_url ? ` • <a href="${s.tracking_url}" target="_blank">تتبع</a>` : ''}
    </div>`).join('');
  } catch (e) { box.innerHTML = `<div class="error">${e.message}</div>`; }
}
document.getElementById('refreshShipments').addEventListener('click', loadShipments);

// ---------- hidden Admin (#/admin) ----------
let adminToken = sessionStorage.getItem('adminToken') || '';
function adminHeaders() { return { 'x-admin-token': adminToken }; }
async function adminApi(path, opts = {}) {
  return api(path, { ...opts, headers: { ...(opts.headers || {}), ...adminHeaders() } });
}
function route() {
  const isAdmin = window.location.hash === '#/admin';
  document.getElementById('tab-admin').classList.toggle('hidden', !isAdmin);
  document.getElementById('mainNav').style.display = isAdmin ? 'none' : '';
  ['chat', 'web', 'shipments'].forEach((t) => document.getElementById('tab-' + t).classList.toggle('hidden', isAdmin));
  if (isAdmin) initAdmin();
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
function showAdminError(msg) { const el = document.getElementById('adminError'); el.textContent = msg; show(el); }
function showAdminOk(msg) { const el = document.getElementById('adminOk'); el.textContent = msg; show(el); }

async function loadAdmin() {
  try {
    const [t, m, tp, s] = await Promise.all([
      adminApi('/api/admin/torod'), adminApi('/api/admin/moyasar'),
      adminApi('/api/admin/tap'), adminApi('/api/admin/settings'),
    ]);
    show(document.getElementById('adminPanel')); hide(document.getElementById('adminGate'));
    document.getElementById('torodStatus').textContent = t.configured ? `مضبوط: ${t.maskedClientId || ''} — ${t.verified ? 'تم التحقق' : 'لم يتم التحقق'} — ${t.baseUrl}` : 'غير مضبوط';
    document.getElementById('moyasarStatus').textContent = m.configured ? `مضبوط: ${m.maskedPublishableKey || ''} — ${m.verified ? 'تم التحقق' : 'لم يتم التحقق'}` : 'غير مضبوط';
    document.getElementById('tapStatus').textContent = tp.configured ? `مضبوط: ${tp.maskedSecretKey || ''} — ${tp.verified ? 'تم التحقق' : 'لم يتم التحقق'}` : 'غير مضبوط';
    document.getElementById('setMargin').value = s.marginValue;
    document.getElementById('setCodFee').value = s.codFeeSar;
    document.getElementById('setSort').value = s.defaultSort;
    document.getElementById('setDisabled').value = (s.disabledCouriers || []).join(', ');
  } catch (e) {
    adminToken = ''; sessionStorage.removeItem('adminToken');
    hide(document.getElementById('adminPanel')); show(document.getElementById('adminGate'));
    showAdminError(e.message);
  }
}
document.getElementById('adminSetupBtn').addEventListener('click', async () => {
  try {
    const r = await api('/api/admin/setup', { method: 'POST', body: JSON.stringify({ password: document.getElementById('adminNewPass').value }) });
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
    showAdminOk('تم تغيير كلمة المرور.');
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
bindSave('saveTapBtn', () => adminApi('/api/admin/tap', { method: 'POST', body: JSON.stringify({ secretKey: document.getElementById('tapSk').value }) }).then(loadAdmin));
bindSave('saveTapUnverifiedBtn', () => adminApi('/api/admin/tap/unverified', { method: 'POST', body: JSON.stringify({ secretKey: document.getElementById('tapSk').value }) }).then(loadAdmin));
bindSave('clearTapBtn', () => adminApi('/api/admin/tap', { method: 'DELETE' }).then(loadAdmin));
bindSave('saveSettingsBtn', () => adminApi('/api/admin/settings', { method: 'POST', body: JSON.stringify({
  marginValue: Number(document.getElementById('setMargin').value || 0),
  codFeeSar: Number(document.getElementById('setCodFee').value || 0),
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
loadShipments();
