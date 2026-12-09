'use strict';
// ShipChat Telegram order bot.
// Polls Telegram getUpdates, keeps one session per chat, drives the order
// flow through the ShipChat server API (see ENDPOINTS.md):
//   collect fields (Gemini agent) -> review -> SMS OTP if required
//   -> create order -> carrier list -> Moyasar invoice link
//   -> watch payment -> deliver waybill PDF + tracking in Telegram.
// Prices always come from the server; the bot never states a price the
// backend did not return.
//
// Note: this module does not load config.js (which requires secrets).
// main() loads it; tests construct Bot with explicit options instead.

const path = require('path');
const { TelegramClient } = require('./telegram');
const { ShipChatClient, ShipChatError } = require('./shipchat');
const { Catalog } = require('./catalog');
const { Session, STAGES, FIELD_LABELS, SHIPMENT_TYPE_LABELS } = require('./session');
const { GeminiAgent, sanitizeFields, normalizeDigits } = require('./agent');
const { loadPendingPayments, savePendingPayments } = require('./pendingPayments');
const { LocationPicker, menu, editable } = require('./location-picker');
const {parseContact, isCompoundContact} = require('./input-parser');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const WELCOME = 'هلا فيك في شيب شات 👋\nأنت المرسل أو المستلم في هذه الشحنة؟';

const HELP_TEXT =
  'أوامر البوت:\n' +
  '/start — بدء طلب جديد\n' +
  '/cancel — إلغاء الطلب الحالي\n' +
  '/locations — متابعة خطوة العنوان الحالية\n' +
  '/help — هذه المساعدة\n\n' +
  'اكتب تفاصيل شحنتك بأي صيغة، وأنا أجمع البيانات وأعرض لك الشركات والأسعار.';

function carrierButtons(couriers) {
  return {
    reply_markup: {
      inline_keyboard: couriers.map((c) => [{
        text: `${c.name} — ${c.priceSar} ريال`,
        callback_data: `carrier:${c.partnerId}`,
      }]),
    },
  };
}

function carrierListText(couriers) {
  const lines = ['اختر شركة الشحن:', ''];
  for (const c of couriers) {
    const days=Number(c.days);
    const duration=days>0 && Number.isFinite(days) ? (days===1 ? 'يوم' : days===2 ? 'يومان' : `${days} ${days<=10 ? 'أيام' : 'يومًا'}`) : '';
    lines.push(`${c.name} — ${c.priceSar} ريال`);
    const details=[duration,deliveryLabel(c)].filter(Boolean).join(' · ');
    if (details) lines.push(details);
    lines.push('');
  }
  return lines.join('\n').trim();
}

function deliveryLabel(courier) {
  return ({branch:'تسليم للفرع',pickup:'استلام من عنوان المرسل',locker:'تسليم للخزانة',point:'تسليم لنقطة الشركة',no_pickup:'الاستلام من عنوان المرسل غير متاح',unknown:'طريقة التسليم غير محددة'})[courier.service?.method] || courier.service?.label || '';
}

function paymentNotice(courier) {
  const notices=(courier?.service?.notices || []).map(notice=>
    /استرداد.*بعد طباعة|إلغاء.*بعد طباعة/.test(notice) ? 'لا إلغاء أو استرداد بعد طباعة البوليصة.' : notice.replace(/^بحسب شروط الشركة:\s*/,''));
  if (courier?.service?.warning && !notices.length) notices.push('راجع شروط الشركة قبل الدفع.');
  return [...new Set(notices)].join('\n');
}

function paymentButtons(session) {
  const buttons=session.paymentAcked ? [] : [[session.checkoutUrl ? {text:'💳 ادفع داخل تيلجرام',web_app:{url:session.checkoutUrl}} : {text:'💳 ادفع في المتصفح',url:session.paymentUrl}]];
  buttons.push([{text:'تحديث حالة الدفع',callback_data:'refresh_payment'}]);
  if (session.selectedCourier?.service?.warning || session.selectedCourier?.service?.notices?.length) {
    buttons.push([{text:'شروط الشركة',callback_data:`terms:${session.selectedCourier.partnerId}`}]);
  }
  return {reply_markup:{inline_keyboard:buttons}};
}

class Bot {
  constructor({ telegram, agent, shipchatBaseUrl, catalogTtlMs, paymentPollIntervalMs, paymentPollMaxAttempts, shipchatClientFactory, pendingPaymentsPath }) {
    this.telegram = telegram;
    this.agent = agent;
    this.shipchatBaseUrl = shipchatBaseUrl;
    this.shipchatClientFactory = shipchatClientFactory || ((chatId) => new ShipChatClient(this.shipchatBaseUrl));
    this.catalogTtlMs = catalogTtlMs;
    this.paymentPollIntervalMs = paymentPollIntervalMs;
    this.paymentPollMaxAttempts = paymentPollMaxAttempts;
    // Durable record of payments being watched (see pendingPayments.js).
    // Defaults to a file next to the bot; tests pass a temp path.
    this.pendingPaymentsPath = pendingPaymentsPath || process.env.SHIPCHAT_PENDING_PAYMENTS_PATH || path.join(__dirname, 'pending-payments.json');
    this.sessions = new Map(); // chatId -> Session
    this.clients = new Map(); // chatId -> ShipChatClient
    this.catalogs = new Map(); // chatId -> Catalog
    this.offset = 0;
    this.running = false;
    this.locations = new LocationPicker(this);
  }

  sessionFor(chatId) {
    if (!this.sessions.has(chatId)) this.sessions.set(chatId, new Session(chatId));
    return this.sessions.get(chatId);
  }

  clientFor(chatId) {
    if (!this.clients.has(chatId)) this.clients.set(chatId, this.shipchatClientFactory(chatId));
    return this.clients.get(chatId);
  }

  catalogFor(chatId) {
    if (!this.catalogs.has(chatId)) this.catalogs.set(chatId, new Catalog(this.clientFor(chatId), { ttlMs: this.catalogTtlMs }));
    return this.catalogs.get(chatId);
  }

  async send(chatId, text, extra = {}) {
    const result = await this.telegram.sendMessage(chatId, text, extra);
    const session = this.sessions.get(chatId);
    if (session && [STAGES.COLLECTING, STAGES.NEEDS_CITY, STAGES.NEEDS_DISTRICT, STAGES.REVIEW].includes(session.stage)) {
      session.history.push({ role: 'assistant', text });
      if (session.history.length > 20) session.history.splice(0, session.history.length - 20);
    }
    return result;
  }

  // ---------- lifecycle ----------

  async start() {
    this.running = true;
    // eslint-disable-next-line no-console
    console.log('[bot] ShipChat Telegram bot started (polling).');
    // Resume any payment watch that was in flight when the process
    // stopped, so a paid customer still gets their waybill.
    await this.resumePendingPayments();
    while (this.running) {
      try {
        const updates = await this.telegram.getUpdates(this.offset, 30);
        for (const update of updates || []) {
          this.offset = Math.max(this.offset, update.update_id + 1);
          await this.handleUpdate(update);
        }
      } catch (e) {
        // 409 = another getUpdates consumer is running (e.g. a test
        // script). Back off instead of hammering Telegram.
        // eslint-disable-next-line no-console
        console.error('[bot] poll error:', e.message);
        await sleep(e.status === 409 ? 10_000 : 3_000);
      }
    }
  }

  stop() {
    this.running = false;
    for (const session of this.sessions.values()) session.stopPaymentWatch();
  }

  // ---------- pending-payment persistence ----------

  // Records the chat's payment watch durably (see pendingPayments.js).
  // Called when the payment link is sent; the record is removed once
  // the payment resolves (delivered, failed, cancelled, new /start).
  rememberPendingPayment(chatId, session) {
    try {
      const client = this.clients.get(chatId);
      const jar = client && client.jar ? client.jar : null;
      const records = loadPendingPayments(this.pendingPaymentsPath)
        .filter((r) => String(r.chatId) !== String(chatId));
      records.push({
        chatId,
        orderId: session.orderId,
        orderNumber: session.orderNumber,
        creatorRole: session.creatorRole,
        invoiceId: session.invoiceId || null,
        paymentUrl: session.paymentUrl || null,
        checkoutUrl: session.checkoutUrl || null,
        selectedCourier: session.selectedCourier || null,
        paymentAcked: !!session.paymentAcked,
        courierName: session.selectedCourier?.name || '',
        courierPriceSar: session.selectedCourier?.priceSar ?? null,
        paymentPolls: session.paymentPolls || 0,
        cookies: jar ? Object.fromEntries(jar.cookies.entries()) : {},
        updatedAt: Date.now(),
      });
      savePendingPayments(this.pendingPaymentsPath, records);
    } catch (e) {
      // Persistence must never break the order flow; the in-memory
      // watch still works for this process lifetime.
      // eslint-disable-next-line no-console
      console.error('[bot] rememberPendingPayment failed:', e.message);
    }
  }

  forgetPendingPayment(chatId) {
    try {
      const records = loadPendingPayments(this.pendingPaymentsPath)
        .filter((r) => String(r.chatId) !== String(chatId));
      savePendingPayments(this.pendingPaymentsPath, records);
    } catch (e) {
      // eslint-disable-next-line no-console
      console.error('[bot] forgetPendingPayment failed:', e.message);
    }
  }

  // Resumes watches recorded before a restart. Only a fresh session is
  // resumed into — a live conversation is never clobbered.
  async resumePendingPayments() {
    const records = loadPendingPayments(this.pendingPaymentsPath);
    for (const record of records) {
      const chatId = record.chatId;
      const session = this.sessionFor(chatId);
      if (!session.isUntouched()) continue;
      session.stage = STAGES.AWAITING_PAYMENT;
      session.orderId = record.orderId;
      session.orderNumber = record.orderNumber;
      session.creatorRole = record.creatorRole || null;
      session.invoiceId = record.invoiceId || null;
      session.paymentUrl = record.paymentUrl || null;
      session.checkoutUrl = record.checkoutUrl || null;
      session.paymentAcked = !!record.paymentAcked;
      session.selectedCourier = record.selectedCourier || (record.courierName
        ? { name: record.courierName, priceSar: record.courierPriceSar }
        : null);
      session.paymentPolls = Math.min(record.paymentPolls || 0, this.paymentPollMaxAttempts || 40);
      const client = this.clientFor(chatId);
      if (client.jar && record.cookies) {
        for (const [name, value] of Object.entries(record.cookies)) client.jar.cookies.set(name, value);
      }
      this.startPaymentWatch(chatId, session);
      // eslint-disable-next-line no-console
      console.log('[bot] resumed payment watch for order', record.orderNumber);
    }
  }

  async handleUpdate(update) {
    try {
      if (update.callback_query) {
        await this.handleCallback(update.callback_query);
        return;
      }
      const message = update.message;
      if (!message) return;
      const chatId = message.chat.id;
      if (message.chat.type && message.chat.type !== 'private') {
        await this.send(chatId,'لخصوصية بياناتك، افتح المحادثة الخاصة مع البوت وأرسل /start.');
        return;
      }
      const session = this.sessionFor(chatId);
      session.touch();

      if (message.contact && !session.creatorRole && !session.orderId) return this.promptRole(chatId,session);
      if (message.contact && message.contact.phone_number) {
        if (session.stage === STAGES.ACCOUNT_PHONE) return this.locations.phone(chatId,session,message.contact.phone_number);
        if (!editable(session)) return this.send(chatId,'أكمل الخطوة الحالية أولًا؛ تغيير البيانات متاح قبل إنشاء الطلب.');
        await this.handleContact(chatId, session, message.contact.phone_number);
        return;
      }
      const text = (message.text || '').trim();
      if (!text) {
        await this.send(chatId, 'أرسل لي تفاصيل الشحنة كتابةً لو سمحت 🙂');
        return;
      }
      if (text === '/start') return this.handleStart(chatId, session);
      if (text === '/cancel') return this.handleCancel(chatId, session);
      if (text === '/help') return this.send(chatId, HELP_TEXT);
      if (!session.creatorRole && !session.orderId) return this.promptRole(chatId,session);
      if (text === '/locations' && editable(session)) {
        session.pendingChoice=null;
        session.stage=STAGES.COLLECTING;
        return this.promptMissing(chatId,session);
      }

      if (session.stage === STAGES.ACCOUNT_PHONE) return this.locations.phone(chatId,session,text);
      if (session.stage === STAGES.VERIFYING) return this.handleOtpCode(chatId, session, text);
      if (session.pendingChoice) {
        if (session.pendingChoice.saved) return this.locations.render(chatId,session);
        if (isCompoundContact(text)) {
          const group=session.pendingChoice.field.startsWith('sender') ? 'sender' : 'recipient';
          session.pendingChoice=null;
          session.stage=STAGES.COLLECTING;
          return this.handleCollecting(chatId,session,text,group);
        }
        return this.locations.open(chatId,session,session.pendingChoice.field,text);
      }
      if (session.stage === STAGES.REVIEW) return this.handleReviewText(chatId, session, text);
      if (session.stage === STAGES.CHOOSING_CARRIER) {
        await this.send(chatId, carrierListText(session.couriers), carrierButtons(session.couriers));
        return;
      }
      if (session.stage === STAGES.AWAITING_PAYMENT) {
        const buttons = paymentButtons(session);
        const message=session.paymentAcked ? 'تم تأكيد الدفع. نتابع إصدار البوليصة؛ لا تدفع مرة أخرى.' : `طلبك ${session.orderNumber} بانتظار الدفع.\n${paymentNotice(session.selectedCourier)}`.trim();
        await this.send(chatId,message,buttons);
        return;
      }
      if (session.stage === STAGES.DONE) {
        await this.send(chatId, 'تم طلبك السابق. لبدء طلب جديد أرسل /start 🙂');
        return;
      }
      const step=session.nextStep()?.key;
      if (['city','district','senderCity','senderDistrict'].includes(step) && !isCompoundContact(text)) {
        return this.locations.open(chatId,session,step,text);
      }
      await this.handleCollecting(chatId, session, text);
    } catch (e) {
      // eslint-disable-next-line no-console
      console.error('[bot] update error:', e.message);
      const chatId = update.message?.chat?.id || update.callback_query?.message?.chat?.id;
      if (chatId) {
        await this.send(chatId, 'عذرًا، صار خلل بسيط. حاول مرة ثانية، وإذا تكرر أرسل /start لبدء طلب جديد.').catch(() => {});
      }
    }
  }

  // ---------- commands ----------

  async handleStart(chatId, session) {
    session.resetForNewOrder();
    this.forgetPendingPayment(chatId);
    session.stopPaymentWatch();
    const client = this.clientFor(chatId);
    try {
      await client.ensureSession();
    } catch (e) {
      // eslint-disable-next-line no-console
      console.error('[bot] ensureSession failed:', e.message);
      await this.send(chatId, 'عذرًا، المنصة غير متاحة حاليًا. حاول بعد قليل.');
      return;
    }
    // Warm the city catalog in the background so name lookups are instant.
    this.catalogFor(chatId).loadCities().catch(() => {});
    await this.promptRole(chatId,session);
  }

  async promptRole(chatId,session) {
    session.stage = STAGES.CHOOSING_ROLE;
    return this.send(chatId,WELCOME,{reply_markup:{inline_keyboard:[[
      {text:'📦 أنا المرسل',callback_data:`role:${session.roleToken}:sender`},
      {text:'📬 أنا المستلم',callback_data:`role:${session.roleToken}:recipient`},
    ]]}});
  }

  async handleCancel(chatId, session) {
    session.stopPaymentWatch();
    this.forgetPendingPayment(chatId);
    session.resetForNewOrder();
    await this.send(chatId, 'تم إلغاء الطلب الحالي. أرسل /start لبدء طلب جديد 🙂');
  }

  async handleContact(chatId, session, phoneNumber) {
    const normalized = normalizeDigits(phoneNumber).replace(/[\s-]/g, '');
    const local = normalized.startsWith('+966') ? '0' + normalized.slice(4) : normalized.startsWith('966') ? '0' + normalized.slice(3) : normalized;
    if (!/^05\d{8}$/.test(local)) {
      await this.send(chatId, 'رقم الجوال غير سعودي. اكتب رقمك بصيغة 05xxxxxxxx لو سمحت.');
      return;
    }
    const step = session.nextStep();
    if (!step?.key.endsWith('Contact')) {
      if (session.pendingChoice) return this.locations.render(chatId,session);
      return this.promptMissing(chatId,session);
    }
    const field = step.group === 'recipient' ? 'recipientPhone' : 'senderPhone';
    session.fields[field] = local;
    if (field === 'senderPhone') {
      delete session.fields.senderAddressId;
      delete session.fields.senderAddressVersion;
    }
    return this.locations.resume(chatId,session);
  }

  // ---------- collecting ----------

  async handleCollecting(chatId, session, text, groupOverride) {
    await this.telegram.sendChatAction(chatId, 'typing');
    const history = session.history || (session.history = []);
    const local=await parseContact(text,session,this.catalogFor(chatId),groupOverride);
    const extracted=local.complete ? {fields:{},wantsCancel:false} : await this.agent.respond(text, history, session.fields,local.group,session.creatorRole);
    const fields={...sanitizeFields(extracted.fields),...local.fields};
    const wantsCancel=extracted.wantsCancel;
    // A clear contact row belongs to the requested participant, even if
    // the model repeats the other participant's data from earlier history.
    if (Object.keys(local.fields).length && !/المرسل.*المستلم|المستلم.*المرسل/s.test(text)) {
      for (const key of Object.keys(fields)) {
        if (local.group==='recipient' && key.startsWith('sender')) delete fields[key];
        if (local.group==='sender' && ['recipientName','recipientPhone','city','district','address','shortCode'].includes(key)) delete fields[key];
      }
    }
    history.push({ role: 'user', text });
    if (history.length > 20) history.splice(0, history.length - 20);

    if (wantsCancel) {
      session.resetForNewOrder();
      await this.send(chatId, 'تم إلغاء الطلب. أرسل /start متى ما احتجت 🙂');
      return;
    }

    const validated = sanitizeFields(fields);
    if (Object.keys(validated).some(key=>key.startsWith('sender'))) {
      delete session.fields.senderAddressId;
      delete session.fields.senderAddressVersion;
    }
    // A corrected place name must be resolved again, never kept with an old ID.
    for (const side of [
      ['senderCity', 'senderCityId', 'senderDistrict', 'senderDistrictId'],
      ['city', 'cityId', 'district', 'districtId'],
    ]) {
      const [city, cityId, district, districtId] = side;
      if (validated[city] && validated[city] !== session.fields[city]) {
        session.fields[cityId] = null;
        session.fields[districtId] = null;
        if (!validated[district]) session.fields[district] = '';
      }
      if (validated[district] && validated[district] !== session.fields[district]) session.fields[districtId] = null;
    }
    Object.assign(session.fields, validated);
    const progressed = await this.resolveGeography(chatId, session);
    if (!progressed) return; // waiting on disambiguation buttons / lookup error

    if (session.isComplete()) {
      await this.showReview(chatId, session);
      return;
    }

    await this.promptMissing(chatId, session);
  }

  async promptMissing(chatId, session) {
    if (!session.creatorRole) return this.promptRole(chatId,session);
    // Model text is never an authority for completion or backend actions.
    // Ask from the actual stored fields and record the message the user saw.
    session.stage = STAGES.COLLECTING;
    session.pendingChoice = null;
    const step = session.nextStep();
    if (!step) return this.showReview(chatId,session);
    const missing = session.missingFields();
    if (['city','district','senderCity','senderDistrict'].includes(step.key)) {
      const label = {city:'مدينة المستلم',district:'حي المستلم',senderCity:'مدينة المرسل',senderDistrict:'حي المرسل'}[step.key];
      return this.send(chatId,`اختر ${label}:`,menu(step.key));
    }
    const labels = step.fields.filter(field=>missing.includes(field)).map(field=>FIELD_LABELS[field]);
    const prompts = {
      address:'اكتب عنوان المستلم: الشارع ورقم المبنى أو وصف المكان.',
      senderAddress:'اكتب عنوان المرسل: الشارع ورقم المبنى أو وصف المكان.',
      itemDescription:'وش محتويات الشحنة؟',
      weightKg:'كم وزن الشحنة بالكيلو؟',
      orderTotal:'كم قيمة المحتويات بالريال؟',
    };
    await this.send(chatId,prompts[step.key] || `أرسل ${labels.join(' و')}.`);
  }

  // Resolves city/district names to catalog IDs and short codes to full
  // addresses. Returns false when the conversation must wait (buttons
  // shown or an error message sent); true when resolution is done.
  async resolveGeography(chatId, session) {
    const f = session.fields;
    const client = this.clientFor(chatId);

    // National Address short codes first: they fill city + district +
    // street address in one lookup.
    for (const side of [{ codeField: 'senderShortCode', cityField: 'senderCity', cityIdField: 'senderCityId', districtField: 'senderDistrict', districtIdField: 'senderDistrictId', addressField: 'senderAddress' }, { codeField: 'shortCode', cityField: 'city', cityIdField: 'cityId', districtField: 'district', districtIdField: 'districtId', addressField: 'address' }]) {
      const code = f[side.codeField];
      const step = session.nextStep();
      if (!code || !step || ![side.cityField,side.districtField,side.addressField].includes(step.key)) continue;
      const needsLookup = !f[side.cityIdField] || !f[side.districtIdField] || !f[side.addressField];
      if (!needsLookup) continue;
      try {
        const res = await client.lookupShortAddress(code);
        if (res.city) { f[side.cityField] = res.city.name; f[side.cityIdField] = res.city.id; }
        if (res.district) { f[side.districtField] = res.district.name; f[side.districtIdField] = res.district.id; }
        if (res.address && !f[side.addressField]) f[side.addressField] = res.address;
        if (!res.matched) {
          await this.send(chatId, `العنوان المختصر ${code} صحيح، لكن ${res.unmatched.includes('city') ? 'المدينة' : 'الحي'} ما تطابق مع قائمتنا. اكتب ${res.unmatched.includes('city') ? 'المدينة' : 'الحي'} يدويًا لو سمحت.`);
        }
      } catch (e) {
        f[side.codeField] = '';
        await this.send(chatId, `العنوان المختصر ${code} غير صحيح أو غير مسجل. اكتب العنوان كاملًا يدويًا لو سمحت (المدينة، الحي، الشارع).`);
        return false;
      }
    }

    // Every manually supplied location is confirmed through a backend
    // catalog button, including an exact single match.
    const field = session.nextStep()?.key;
    if (['city','district','senderCity','senderDistrict'].includes(field) && f[field] && !f[`${field}Id`]) {
      await this.locations.open(chatId,session,field,f[field]);
      return false;
    }
    return true;
  }

  // ---------- review / confirm ----------

  async showReview(chatId, session) {
    if (!session.creatorRole) return this.promptRole(chatId,session);
    session.stage = STAGES.REVIEW;
    session.editing = false;
    await this.send(chatId, `${session.summary()}\n\nبعد التأكيد قد يصلك رمز تحقق على جوالك ${session.creatorPhone()} قبل عرض الشركات.`, {
      reply_markup: {
        inline_keyboard: [
          [{ text: '✅ تأكيد وإظهار شركات الشحن', callback_data: 'confirm' }],
          [{ text: '✏️ تعديل البيانات', callback_data: 'edit' }],
        ],
      },
    });
  }

  async handleReviewText(chatId, session, text) {
    if (/^(?:كمل|كمّل|اكمل|أكمل|تأكيد|تاكيد|أكد|اكد|موافق|نعم|تمام)[.!؟\s]*$/.test(text.trim())) {
      return this.handleConfirm(chatId, session);
    }
    // A correction in the review stage: extract it and re-show the review.
    session.stage = STAGES.COLLECTING;
    await this.handleCollecting(chatId, session, text);
  }

  async handleConfirm(chatId, session) {
    if (session.stage !== STAGES.REVIEW) {
      await this.send(chatId, 'هذا التأكيد يخص خطوة سابقة. أكمل الخطوة الحالية أو أرسل /start لطلب جديد.');
      return;
    }
    if (!session.isComplete()) return this.promptMissing(chatId, session);
    if (!await this.resolveGeography(chatId, session)) return;
    const client = this.clientFor(chatId);
    // SMS verification gate (only when the server requires it).
    let auth;
    try {
      auth = await client.customerSession();
    } catch (e) {
      await this.send(chatId, `تعذر التحقق من حالة الجوال: ${e.message}`);
      return;
    }
    const creatorPhone=session.creatorPhone();
    const authenticatedPhone=sanitizeFields({senderPhone:auth.phone}).senderPhone;
    if (!auth.enabled && auth.authenticated && authenticatedPhone!==creatorPhone) {
      return this.send(chatId,'الجلسة الحالية تخص رقمًا مختلفًا. يلزم إتاحة تحقق جوال صاحب الطلب قبل المتابعة.');
    }
    if (auth.enabled && (!auth.authenticated || authenticatedPhone!==creatorPhone)) {
      session.verificationPurpose = 'order';
      session.stage = STAGES.VERIFYING;
      session.otpPhone = creatorPhone;
      try {
        const sent = await client.sendOtp(session.otpPhone);
        if (sent.authenticated && sanitizeFields({senderPhone:sent.phone}).senderPhone===creatorPhone) {
          return this.createOrderAndShowCouriers(chatId,session);
        }
        session.challengeId = sent.challengeId;
        await this.send(chatId, `أرسلنا رمز تحقق برسالة نصية إلى ${session.otpPhone}. اكتب الرمز هنا (4-8 أرقام) للمتابعة. الرمز صالح 5 دقائق.`, {
          reply_markup: { inline_keyboard: [[{ text: '🔄 إعادة إرسال الرمز', callback_data: 'resend_otp' }]] },
        });
      } catch (e) {
        session.stage = STAGES.REVIEW;
        await this.send(chatId, `تعذر إرسال رمز التحقق: ${e.message} حاول التأكيد مرة أخرى.`);
      }
      return;
    }
    await this.createOrderAndShowCouriers(chatId, session);
  }

  async handleOtpCode(chatId, session, text) {
    const code = normalizeDigits(text).replace(/[\s-]/g, '');
    if (!/^\d{4,8}$/.test(code)) {
      await this.send(chatId, 'الرمز يتكون من 4 إلى 8 أرقام. اكتب الرمز المرسل إلى جوالك لو سمحت.');
      return;
    }
    const client = this.clientFor(chatId);
    try {
      const auth=await client.verifyOtp(session.challengeId, code);
      if (!auth.authenticated || sanitizeFields({senderPhone:auth.phone}).senderPhone!==session.otpPhone || (session.verificationPurpose==='order' && session.otpPhone!==session.creatorPhone())) {
        throw new Error('تعذر مطابقة الجوال المؤكد مع جوال صاحب الطلب.');
      }
    } catch (e) {
      await this.send(chatId, `رمز التحقق غير صحيح أو انتهت صلاحيته: ${e.message} أعد كتابة الرمز، أو اضغط زر إعادة الإرسال لرمز جديد.`, {
        reply_markup: { inline_keyboard: [[{ text: '🔄 إعادة إرسال الرمز', callback_data: 'resend_otp' }]] },
      });
      return;
    }
    await this.send(chatId, 'تم تأكيد جوالك ✅');
    session.stage = STAGES.COLLECTING;
    if (session.verificationPurpose.startsWith('saved:')) {
      const side=session.verificationPurpose.split(':')[1];
      session.verificationPurpose='order';
      return this.locations.saved(chatId,session,side);
    }
    await this.createOrderAndShowCouriers(chatId, session);
  }

  // ---------- order / carriers / payment ----------

  async createOrderAndShowCouriers(chatId, session) {
    const client = this.clientFor(chatId);
    await this.send(chatId, 'جاري إنشاء الطلب وجلب شركات الشحن… ⏳');
    let created;
    try {
      created = await client.createOrder(session.orderBody(), session.idempotencyKey || undefined);
      session.idempotencyKey = created.idempotencyKey;
      session.orderId = created.orderId;
      session.orderNumber = created.orderNumber;
    } catch (e) {
      await this.send(chatId, `تعذر إنشاء الطلب: ${e.message}`);
      session.stage = STAGES.REVIEW;
      return;
    }

    // The server creates the Torod order in the background; wait for
    // state 'created' before asking for couriers. A reused order may
    // already be past 'created' (e.g. 'awaiting_payment') — the
    // couriers endpoint then returns the stored quote, so any settled
    // state except a failed creation is worth trying.
    let order = null;
    for (let attempt = 0; attempt < 20; attempt++) {
      try {
        order = await client.getOrder(session.orderId);
      } catch (e) {
        await this.send(chatId, `تعذر متابعة الطلب: ${e.message}`);
        session.stage = STAGES.REVIEW;
        return;
      }
      if (order.state === 'order_creation_failed') {
        session.stage = STAGES.REVIEW;
        await this.send(chatId, 'تعذر إنشاء الطلب لدى شركة الشحن. جرّب مرة أخرى بالضغط على زر إعادة المحاولة.', {
          reply_markup: { inline_keyboard: [[{ text: '🔄 إعادة محاولة إنشاء الطلب', callback_data: 'retry_create' }]] },
        });
        return;
      }
      if (order.state !== 'order_creating' && order.state !== 'order_creation_unknown') break;
      await sleep(3000);
    }
    if (!order || order.state === 'order_creating' || order.state === 'order_creation_unknown') {
      session.stage = STAGES.REVIEW;
      await this.send(chatId, 'الطلب ما زال قيد التجهيز لدى شركة الشحن. أرسل /start وحاول بعد قليل.');
      return;
    }

    let couriersRes;
    try {
      couriersRes = await client.getCouriers(session.orderId);
    } catch (e) {
      await this.send(chatId, `تعذر جلب شركات الشحن: ${e.message}`);
      session.stage = STAGES.REVIEW;
      return;
    }
    const couriers = (couriersRes.couriers || []).filter((c) => c.available !== false);
    if (!couriers.length) {
      session.stage = STAGES.REVIEW;
      await this.send(chatId, 'لا توجد شركة شحن تخدم هذا المسار حاليًا. جرّب نوع شحنة آخر (عادي/مبرد/سريع) أو مسارًا آخر، أو أرسل /start لبدء طلب جديد.');
      return;
    }
    session.couriers = couriers;
    session.stage = STAGES.CHOOSING_CARRIER;
    await this.send(chatId, carrierListText(couriers), carrierButtons(couriers));
  }

  async handleCarrierPicked(chatId, session, partnerId, callbackQueryId) {
    if (session.stage !== STAGES.CHOOSING_CARRIER) {
      await this.telegram.answerCallbackQuery(callbackQueryId, 'هذا الاختيار يخص خطوة سابقة؛ أكمل الخطوة الحالية.');
      return;
    }
    const courier = session.couriers.find((c) => String(c.partnerId) === String(partnerId));
    if (!courier) {
      await this.telegram.answerCallbackQuery(callbackQueryId, 'شركة الشحن غير متاحة الآن؛ حدّث القائمة.');
      return;
    }
    session.selectedCourier = courier;
    await this.telegram.answerCallbackQuery(callbackQueryId, `اخترت ${courier.name}`);
    const client = this.clientFor(chatId);
    let invoice;
    try {
      invoice = await client.createInvoice(session.orderId, partnerId);
    } catch (e) {
      await this.send(chatId, `تعذر إنشاء رابط الدفع: ${e.message} حاول اختيار الشركة مرة أخرى.`);
      return;
    }
    if (invoice.alreadyPaid) {
      await this.send(chatId, 'تم الدفع مسبقًا لهذا الطلب. جاري متابعة إصدار البوليصة…');
      this.rememberPendingPayment(chatId, session);
      this.startPaymentWatch(chatId, session);
      return;
    }
    if (invoice.alreadyShipped) {
      await this.send(chatId, 'البوليصة صدرت مسبقًا لهذا الطلب. جاري جلبها…');
      this.rememberPendingPayment(chatId, session);
      this.startPaymentWatch(chatId, session);
      return;
    }
    if (!invoice.url) {
      await this.send(chatId, 'تعذر إنشاء رابط الدفع: لم يرجع مزود الدفع رابطًا. حاول اختيار الشركة مرة أخرى.');
      return;
    }
    session.invoiceId = invoice.invoiceId || invoice.id;
    session.paymentUrl = invoice.url;
    await this.prepareEmbeddedCheckout(chatId,session);
    session.stage = STAGES.AWAITING_PAYMENT;
    session.paymentPolls = 0;
    const text=[`${courier.name} — ${courier.priceSar} ريال`,deliveryLabel(courier),paymentNotice(courier),'',`رقم الطلب: ${session.orderNumber}`,'رابط الدفع صالح 30 دقيقة.'].filter(line=>line!==undefined).join('\n');
    await this.send(chatId, text, paymentButtons(session));
    this.rememberPendingPayment(chatId, session);
    this.startPaymentWatch(chatId, session);
  }

  async prepareEmbeddedCheckout(chatId,session) {
    session.checkoutUrl=null;
    try {
      const checkout=await this.clientFor(chatId).createEmbeddedCheckout(session.orderId,session.invoiceId);
      const url=new URL(checkout.url);
      if (url.protocol!=='https:' || url.hostname!=='shipchat.app' || !/^\/telegram-checkout\/[a-f0-9]{32}$/.test(url.pathname)) throw new Error('Invalid checkout URL');
      session.checkoutUrl=checkout.url;
    } catch {
      // Keep the same hosted invoice usable during a temporary page/API outage.
      console.warn('[bot] Embedded checkout unavailable; hosted invoice retained.');
    }
  }

  startPaymentWatch(chatId, session) {
    session.stopPaymentWatch();
    session.paymentWatchTimer = setInterval(async () => {
      try {
        await this.checkPayment(chatId, session);
      } catch (e) {
        // eslint-disable-next-line no-console
        console.error('[bot] payment watch error:', e.message);
      }
    }, this.paymentPollIntervalMs);
    session.paymentWatchTimer.unref?.();
  }

  async checkPayment(chatId, session) {
    session.paymentPolls += 1;
    const client = this.clientFor(chatId);
    let order;
    try {
      order = await client.syncOrder(session.orderId);
    } catch (e) {
      if (e instanceof ShipChatError && e.status === 429) return; // retry next tick
      throw e;
    }
    const result = order.result;
    if (result && result.trackingId) {
      session.stopPaymentWatch();
      await this.deliverWaybill(chatId, session, result);
      return;
    }
    if (['payment_failed', 'payment_expired'].includes(order.state)) {
      session.stopPaymentWatch();
      this.forgetPendingPayment(chatId);
      session.stage = STAGES.CHOOSING_CARRIER;
      await this.send(chatId, 'انتهت صلاحية الفاتورة أو فشلت محاولة الدفع. اضغط الزر لتحديث الفاتورة؛ سيتحقق النظام من المحاولة السابقة أولًا.', {
        reply_markup: { inline_keyboard: [[{ text: '🔄 رابط دفع جديد', callback_data: 'newinvoice' }]] },
      });
      return;
    }
    // The server moved the order out of awaiting_payment, but the
    // waybill is not issued yet: the payment is confirmed and the
    // shipment is being prepared. Tell the customer once, so they do
    // not panic (or pay twice) while the page/watcher catches up —
    // this is the live 2026-12-09 sh0000000028 case.
    if ((order.lifecycle?.paymentState === 'paid' || order.state === 'paid') && !session.paymentAcked) {
      session.paymentAcked = true;
      this.rememberPendingPayment(chatId,session);
      await this.send(chatId, 'تم استلام الدفع ✅ جاري إصدار البوليصة… بتصلك هنا خلال لحظات مع رقم التتبع. لا تدفع مرة ثانية.');
    }
    if (session.paymentPolls >= this.paymentPollMaxAttempts) {
      session.stopPaymentWatch();
      await this.send(chatId, 'ما زال الدفع قيد التأكيد. إذا دفعت بالفعل فستصلك البوليصة هنا فور إصدارها — وإذا لم تدفع بعد، الرابط أعلاه صالح 30 دقيقة من إنشائه. اضغط زر التحديث للتحقق مرة أخرى.', {
        reply_markup: { inline_keyboard: [[{ text: '🔄 تحديث حالة الدفع', callback_data: 'refresh_payment' }]] },
      });
    }
  }

  async deliverWaybill(chatId, session, result) {
    session.stage = STAGES.DONE;
    this.forgetPendingPayment(chatId);
    const client = this.clientFor(chatId);
    try {
      const pdf = await client.downloadLabel(session.orderId);
      await this.telegram.sendDocument(chatId, pdf, `waybill-${result.trackingId}.pdf`,
        `✅ صدرت بوليصتك!\n\nرقم الطلب: ${session.orderNumber}\nرقم التتبع: ${result.trackingId}\nشركة الشحن: ${session.selectedCourier?.name || ''}\nالسعر: ${result.priceSar} ريال`);
    } catch (e) {
      await this.send(chatId, `✅ صدرت بوليصتك!\n\nرقم الطلب: ${session.orderNumber}\nرقم التتبع: ${result.trackingId}\nشركة الشحن: ${session.selectedCourier?.name || ''}\nالسعر: ${result.priceSar} ريال\n\nتعذر إرسال ملف البوليصة هنا (${e.message})، لكنها متاحة في موقع شيب شات برقم الطلب.`);
      return;
    }
    await this.send(chatId, 'شكرًا لاستخدامك شيب شات! لطلب شحنة جديدة أرسل /start 🙂');
  }

  // ---------- callbacks ----------

  async handleCallback(query) {
    const chatId = query.message.chat.id;
    if (query.message.chat.type && query.message.chat.type !== 'private') {
      await this.telegram.answerCallbackQuery(query.id,'استخدم المحادثة الخاصة مع البوت.');
      return;
    }
    const session = this.sessionFor(chatId);
    session.touch();
    const data = query.data || '';
    const [kind, ...rest] = data.split(':');

    try {
      if (kind === 'role') {
        const [token,role]=rest;
        if (token!==session.roleToken || !session.chooseRole(role)) {
          return this.telegram.answerCallbackQuery(query.id,'هذا الاختيار قديم؛ أكمل الخطوة الحالية أو ابدأ طلبًا جديدًا.');
        }
        await this.telegram.answerCallbackQuery(query.id);
        return this.send(chatId,`نبدأ ببياناتك بصفتك ${role==='sender' ? 'المرسل' : 'المستلم'}. أرسل اسمك وجوالك.\nرمز التحقق بيصلك أنت قبل إنشاء الطلب.`);
      }
      if (!session.creatorRole && !session.orderId) {
        await this.telegram.answerCallbackQuery(query.id);
        return this.promptRole(chatId,session);
      }
      if (kind === 'terms') {
        const courier=session.selectedCourier;
        if (!courier || String(courier.partnerId)!==rest[0] || ![STAGES.AWAITING_PAYMENT,STAGES.CHOOSING_CARRIER].includes(session.stage)) {
          return this.telegram.answerCallbackQuery(query.id,'اختر الشركة أولًا لعرض شروطها.');
        }
        await this.telegram.answerCallbackQuery(query.id);
        const details=[courier.service?.description,...(courier.service?.notices || []),courier.service?.warning].filter(Boolean);
        await this.send(chatId,`شروط ${courier.name}:\n\n${[...new Set(details)].join('\n\n') || 'لم يرد تنبيه إضافي من الشركة.'}`);
        return;
      }
      if (kind === 'pick') return this.locations.handle(chatId,session,query,rest);
      if (['loc','saved','login-address','locations'].includes(kind)) {
        await this.telegram.answerCallbackQuery(query.id);
        if (!editable(session)) return this.send(chatId,'تعديل العناوين متاح قبل إنشاء الطلب. لطلب جديد أرسل /start.');
        if (kind==='loc') return this.locations.open(chatId,session,rest[0]);
        if (kind==='saved' || kind==='login-address') return this.promptMissing(chatId,session);
        session.pendingChoice=null;
        session.stage=STAGES.COLLECTING;
        return this.promptMissing(chatId,session);
      }
      if (kind === 'confirm') {
        await this.telegram.answerCallbackQuery(query.id);
        await this.handleConfirm(chatId, session);
        return;
      }
      if (kind === 'edit') {
        await this.telegram.answerCallbackQuery(query.id);
        if (!editable(session)) return this.send(chatId,'هذا الزر يخص خطوة سابقة. لطلب جديد أرسل /start.');
        if (!session.isComplete()) return this.promptMissing(chatId,session);
        session.pendingChoice=null;
        session.editing=true;
        session.stage = STAGES.COLLECTING;
        await this.send(chatId, 'اكتب البيانات التي تريد تعديلها، أو اختر المدينة أو الحي:',menu('edit'));
        return;
      }
      if (kind === 'city' || kind === 'dist') {
        await this.telegram.answerCallbackQuery(query.id,'هذه أزرار نسخة سابقة. أرسل /locations لاختيار الموقع من القائمة الجديدة.');
        return;
      }
      if (kind === 'carrier') {
        await this.handleCarrierPicked(chatId, session, rest[0], query.id);
        return;
      }
      if (kind === 'newinvoice') {
        await this.telegram.answerCallbackQuery(query.id);
        await this.renewInvoice(chatId, session);
        return;
      }
      if (kind === 'retry_create') {
        await this.telegram.answerCallbackQuery(query.id);
        await this.retryCreation(chatId, session);
        return;
      }
      if (kind === 'resend_otp') {
        await this.handleResendOtp(chatId, session, query.id);
        return;
      }
      if (kind === 'refresh_payment') {
        await this.handleRefreshPayment(chatId, session, query.id);
        return;
      }
      await this.telegram.answerCallbackQuery(query.id, 'خيار غير معروف.');
    } catch (e) {
      // eslint-disable-next-line no-console
      console.error('[bot] callback error:', e.message);
      await this.telegram.answerCallbackQuery(query.id, 'صار خلل، حاول مرة ثانية.').catch(() => {});
    }
  }

  async renewInvoice(chatId, session) {
    if (!session.orderId || !session.selectedCourier) {
      await this.send(chatId, 'لا يوجد طلب قيد الدفع. أرسل /start لبدء طلب جديد.');
      return;
    }
    const client = this.clientFor(chatId);
    let invoice;
    try {
      invoice = await client.createInvoice(session.orderId, session.selectedCourier.partnerId, { renew: true, previousInvoiceId: session.invoiceId });
    } catch (e) {
      await this.send(chatId, `تعذر إنشاء رابط دفع جديد: ${e.message}`);
      return;
    }
    if (invoice.alreadyPaid || invoice.alreadyShipped) {
      this.rememberPendingPayment(chatId, session);
      this.startPaymentWatch(chatId, session);
      return;
    }
    if (!invoice.url) {
      await this.send(chatId, 'تعذر إنشاء رابط دفع جديد: لم يرجع مزود الدفع رابطًا.');
      return;
    }
    session.invoiceId = invoice.invoiceId || invoice.id;
    session.paymentUrl = invoice.url;
    await this.prepareEmbeddedCheckout(chatId,session);
    session.stage = STAGES.AWAITING_PAYMENT;
    session.paymentPolls = 0;
    await this.send(chatId, `رابط دفع جديد — ${session.selectedCourier.priceSar} ريال (صالح 30 دقيقة).\n${paymentNotice(session.selectedCourier)}`.trim(), paymentButtons(session));
    this.rememberPendingPayment(chatId, session);
    this.startPaymentWatch(chatId, session);
  }

  async retryCreation(chatId, session) {
    if (!session.orderId) {
      await this.send(chatId, 'لا يوجد طلب لإعادة محاولته. أرسل /start لبدء طلب جديد.');
      return;
    }
    const client = this.clientFor(chatId);
    try {
      await client.retryCreation(session.orderId);
    } catch (e) {
      await this.send(chatId, `تعذرت إعادة المحاولة: ${e.message}`);
      return;
    }
    await this.send(chatId, 'جاري إعادة إنشاء الطلب…');
    await this.createOrderAndShowCouriers(chatId, session);
  }

  // OTP resend: the SMS may never arrive, and without this the customer
  // is stuck in VERIFYING with no way forward except /start (which
  // drops the whole order). The server rate-limits sends (1/min,
  // 3/day per phone); its error is shown as-is when the limit hits.
  async handleResendOtp(chatId, session, callbackQueryId) {
    if (session.stage !== STAGES.VERIFYING || !session.otpPhone) {
      await this.telegram.answerCallbackQuery(callbackQueryId, 'لا يوجد تحقق جارٍ حاليًا.');
      return;
    }
    await this.telegram.answerCallbackQuery(callbackQueryId, 'جاري إرسال رمز جديد…');
    const client = this.clientFor(chatId);
    try {
      const sent = await client.sendOtp(session.otpPhone);
      if (sent.authenticated && sanitizeFields({senderPhone:sent.phone}).senderPhone===session.creatorPhone()) {
        session.stage=STAGES.REVIEW;
        return this.handleConfirm(chatId,session);
      }
      session.challengeId = sent.challengeId;
      await this.send(chatId, `أرسلنا رمز تحقق جديدًا برسالة نصية إلى ${session.otpPhone}. اكتب الرمز هنا (4-8 أرقام) للمتابعة. الرمز صالح 5 دقائق.`, {
        reply_markup: { inline_keyboard: [[{ text: '🔄 إعادة إرسال الرمز', callback_data: 'resend_otp' }]] },
      });
    } catch (e) {
      await this.send(chatId, `تعذر إرسال رمز جديد: ${e.message} حاول بعد قليل، أو أرسل /start لبدء طلب جديد.`);
    }
  }

  // Manual payment-status refresh: the watch stops after
  // paymentPollMaxAttempts, so without this a customer whose payment
  // confirms late has no way to get the waybill delivered. Re-syncs
  // once now; if the payment is still pending, the watch restarts for
  // another full round instead of going silent.
  async handleRefreshPayment(chatId, session, callbackQueryId) {
    if (session.stage !== STAGES.AWAITING_PAYMENT || !session.orderId) {
      await this.telegram.answerCallbackQuery(callbackQueryId, 'لا يوجد دفع قيد الانتظار حاليًا.');
      return;
    }
    await this.telegram.answerCallbackQuery(callbackQueryId, 'جاري التحقق من حالة الدفع…');
    session.paymentPolls = 0;
    await this.checkPayment(chatId, session);
    if (session.stage === STAGES.AWAITING_PAYMENT) {
      this.startPaymentWatch(chatId, session);
    }
  }
}

async function main() {
  const config = require('./config');
  const telegram = new TelegramClient(config.telegramToken);
  const agent = new GeminiAgent(config.geminiKey, config.geminiModel);
  const bot = new Bot({
    telegram,
    agent,
    shipchatBaseUrl: config.shipchatBaseUrl,
    catalogTtlMs: config.catalogTtlMs,
    paymentPollIntervalMs: config.paymentPollIntervalMs,
    paymentPollMaxAttempts: config.paymentPollMaxAttempts,
  });
  const shutdown = () => {
    // eslint-disable-next-line no-console
    console.log('[bot] Shutting down.');
    bot.stop();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  await bot.start();
}

if (require.main === module) {
  main().catch((e) => {
    // eslint-disable-next-line no-console
    console.error('[bot] Fatal:', e.message);
    process.exit(1);
  });
}

module.exports = { Bot, WELCOME, HELP_TEXT, carrierButtons, carrierListText };
