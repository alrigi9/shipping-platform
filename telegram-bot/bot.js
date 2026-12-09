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

const { TelegramClient } = require('./telegram');
const { ShipChatClient, ShipChatError } = require('./shipchat');
const { Catalog } = require('./catalog');
const { Session, STAGES, SHIPMENT_TYPE_LABELS } = require('./session');
const { GeminiAgent } = require('./agent');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const WELCOME =
  'هلا فيك في شيب شات! 👋\n\n' +
  'أنا هنا أساعدك تطلب بوليصة شحن بالمحادثة: تكتب لي تفاصيل الشحنة، أعرض لك شركات الشحن المتاحة وأسعارها، تدفع أونلاين من رابط الدفع، وتوصلك البوليصة هنا في تيلجرام.\n\n' +
  'نشحن مع سمسا وأرامكس وجي آند تي وريدبوكس، والدفع مسبق فقط.\n\n' +
  'عشان نبدأ، اكتب لي تفاصيل الشحنة — مثال:\n' +
  '«أبغى أشحن ملابس من الرياض حي النرجس لجدة حي الروضة، الوزن 2 كيلو، وقيمتها 200 ريال»\n\n' +
  'أو اكتب من وين الشحنة ورايحة لوين وأنا أسألك عن الباقي 🙂';

const HELP_TEXT =
  'أوامر البوت:\n' +
  '/start — بدء طلب جديد\n' +
  '/cancel — إلغاء الطلب الحالي\n' +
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
  const lines = ['🚚 شركات الشحن المتاحة (مرتبة من الأرخص):', ''];
  for (const c of couriers) {
    const was = c.regularPriceSar && c.regularPriceSar > c.priceSar
      ? ` (بدل ${c.regularPriceSar} ريال)`
      : '';
    const days = c.days ? ` — ${c.days} ${c.days === 1 ? 'يوم' : 'أيام'} تقريبًا` : '';
    lines.push(`• ${c.name}: ${c.priceSar} ريال${was}${days}`);
  }
  lines.push('', 'اختر الشركة من الأزرار بالأسفل.');
  return lines.join('\n');
}

class Bot {
  constructor({ telegram, agent, shipchatBaseUrl, catalogTtlMs, paymentPollIntervalMs, paymentPollMaxAttempts, shipchatClientFactory }) {
    this.telegram = telegram;
    this.agent = agent;
    this.shipchatBaseUrl = shipchatBaseUrl;
    this.shipchatClientFactory = shipchatClientFactory || ((chatId) => new ShipChatClient(this.shipchatBaseUrl));
    this.catalogTtlMs = catalogTtlMs;
    this.paymentPollIntervalMs = paymentPollIntervalMs;
    this.paymentPollMaxAttempts = paymentPollMaxAttempts;
    this.sessions = new Map(); // chatId -> Session
    this.clients = new Map(); // chatId -> ShipChatClient
    this.catalogs = new Map(); // chatId -> Catalog
    this.offset = 0;
    this.running = false;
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
    return this.telegram.sendMessage(chatId, text, extra);
  }

  // ---------- lifecycle ----------

  async start() {
    this.running = true;
    // eslint-disable-next-line no-console
    console.log('[bot] ShipChat Telegram bot started (polling).');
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

  async handleUpdate(update) {
    try {
      if (update.callback_query) {
        await this.handleCallback(update.callback_query);
        return;
      }
      const message = update.message;
      if (!message) return;
      const chatId = message.chat.id;
      const session = this.sessionFor(chatId);
      session.touch();

      if (message.contact && message.contact.phone_number) {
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

      if (session.stage === STAGES.VERIFYING) return this.handleOtpCode(chatId, session, text);
      if (session.stage === STAGES.REVIEW) return this.handleReviewText(chatId, session, text);
      if (session.stage === STAGES.CHOOSING_CARRIER || session.stage === STAGES.AWAITING_PAYMENT) {
        await this.send(chatId, 'اختر من الأزرار بالأسفل لو سمحت 🙂');
        return;
      }
      if (session.stage === STAGES.DONE) {
        await this.send(chatId, 'تم طلبك السابق. لبدء طلب جديد أرسل /start 🙂');
        return;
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
    await this.send(chatId, WELCOME);
  }

  async handleCancel(chatId, session) {
    session.stopPaymentWatch();
    session.resetForNewOrder();
    await this.send(chatId, 'تم إلغاء الطلب الحالي. أرسل /start لبدء طلب جديد 🙂');
  }

  async handleContact(chatId, session, phoneNumber) {
    const normalized = String(phoneNumber).replace(/[\s-]/g, '');
    const local = normalized.startsWith('+966') ? '0' + normalized.slice(4) : normalized.startsWith('966') ? '0' + normalized.slice(3) : normalized;
    if (!/^05\d{8}$/.test(local)) {
      await this.send(chatId, 'رقم الجوال غير سعودي. اكتب رقمك بصيغة 05xxxxxxxx لو سمحت.');
      return;
    }
    session.fields.senderPhone = local;
    await this.send(chatId, 'تمام، حفظت رقمك 👍', { reply_markup: { remove_keyboard: true } });
    await this.handleCollecting(chatId, session, `رقم جوالي ${local}`);
  }

  // ---------- collecting ----------

  async handleCollecting(chatId, session, text) {
    const client = this.clientFor(chatId);
    await this.telegram.sendChatAction(chatId, 'typing');
    const history = session.history || (session.history = []);
    const { fields, reply, wantsCancel } = await this.agent.respond(text, history, session.fields);
    history.push({ role: 'user', text });
    history.push({ role: 'assistant', text: reply });
    if (history.length > 20) history.splice(0, history.length - 20);

    if (wantsCancel) {
      session.resetForNewOrder();
      await this.send(chatId, 'تم إلغاء الطلب. أرسل /start متى ما احتجت 🙂');
      return;
    }

    Object.assign(session.fields, fields);
    const progressed = await this.resolveGeography(chatId, session);
    if (!progressed) return; // waiting on disambiguation buttons / lookup error

    if (session.isComplete()) {
      await this.showReview(chatId, session);
      return;
    }

    // Ask for the sender phone with a share-contact shortcut when it is
    // the only missing sender field.
    let extra = {};
    const missing = session.missingFields();
    if (missing.includes('senderPhone') && session.fields.senderPhone === '') {
      extra = {
        reply_markup: {
          keyboard: [[{ text: '📱 مشاركة رقم جوالي', request_contact: true }]],
          one_time_keyboard: true,
          resize_keyboard: true,
        },
      };
    }
    await this.send(chatId, reply, extra);
  }

  // Resolves city/district names to catalog IDs and short codes to full
  // addresses. Returns false when the conversation must wait (buttons
  // shown or an error message sent); true when resolution is done.
  async resolveGeography(chatId, session) {
    const f = session.fields;
    const catalog = this.catalogFor(chatId);
    const client = this.clientFor(chatId);

    // National Address short codes first: they fill city + district +
    // street address in one lookup.
    for (const side of [{ codeField: 'senderShortCode', cityField: 'senderCity', cityIdField: 'senderCityId', districtField: 'senderDistrict', districtIdField: 'senderDistrictId', addressField: 'senderAddress' }, { codeField: 'shortCode', cityField: 'city', cityIdField: 'cityId', districtField: 'district', districtIdField: 'districtId', addressField: 'address' }]) {
      const code = f[side.codeField];
      if (!code) continue;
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

    // City names -> IDs (sender first, then recipient).
    for (const side of [{ nameField: 'senderCity', idField: 'senderCityId', kind: 'senderCity' }, { nameField: 'city', idField: 'cityId', kind: 'city' }]) {
      if (f[side.nameField] && !f[side.idField]) {
        let matches;
        try {
          matches = await catalog.resolveCity(f[side.nameField]);
        } catch (e) {
          await this.send(chatId, 'تعذر جلب قائمة المدن الآن. حاول بعد لحظات.');
          return false;
        }
        if (!matches.length) {
          await this.send(chatId, `ما لقيت مدينة باسم «${f[side.nameField]}» داخل السعودية. تأكد من الاسم وأعد كتابته لو سمحت.`);
          f[side.nameField] = '';
          return false;
        }
        if (matches.length > 1) {
          session.pendingChoice = { kind: side.kind, options: matches };
          session.stage = STAGES.NEEDS_CITY;
          await this.send(chatId, `أي مدينة تقصد بـ«${f[side.nameField]}»؟`, {
            reply_markup: {
              inline_keyboard: matches.map((c) => [{ text: c.name, callback_data: `city:${side.kind === 'senderCity' ? 's' : 'r'}:${c.id}` }]),
            },
          });
          return false;
        }
        f[side.nameField] = matches[0].name;
        f[side.idField] = Number(matches[0].id);
      }
    }

    // District names -> IDs (needs the city ID first).
    for (const side of [{ nameField: 'senderDistrict', idField: 'senderDistrictId', cityIdField: 'senderCityId', kind: 'senderDistrict' }, { nameField: 'district', idField: 'districtId', cityIdField: 'cityId', kind: 'district' }]) {
      if (f[side.nameField] && !f[side.idField] && f[side.cityIdField]) {
        let matches;
        try {
          matches = await catalog.resolveDistrict(f[side.cityIdField], f[side.nameField]);
        } catch (e) {
          await this.send(chatId, 'تعذر جلب قائمة الأحياء الآن. حاول بعد لحظات.');
          return false;
        }
        if (!matches.length) {
          await this.send(chatId, `ما لقيت حي باسم «${f[side.nameField]}» في ${side.kind === 'senderDistrict' ? f.senderCity : f.city}. تأكد من الاسم وأعد كتابته لو سمحت.`);
          f[side.nameField] = '';
          return false;
        }
        if (matches.length > 1) {
          session.pendingChoice = { kind: side.kind, options: matches };
          session.stage = STAGES.NEEDS_DISTRICT;
          await this.send(chatId, `أي حي تقصد بـ«${f[side.nameField]}»؟`, {
            reply_markup: {
              inline_keyboard: matches.slice(0, 8).map((d) => [{ text: d.name, callback_data: `dist:${side.kind === 'senderDistrict' ? 's' : 'r'}:${d.id}` }]),
            },
          });
          return false;
        }
        f[side.nameField] = matches[0].name;
        f[side.idField] = Number(matches[0].id);
      }
    }
    return true;
  }

  // ---------- review / confirm ----------

  async showReview(chatId, session) {
    session.stage = STAGES.REVIEW;
    await this.send(chatId, session.summary(), {
      reply_markup: {
        inline_keyboard: [
          [{ text: '✅ تأكيد وإظهار شركات الشحن', callback_data: 'confirm' }],
          [{ text: '✏️ تعديل البيانات', callback_data: 'edit' }],
        ],
      },
    });
  }

  async handleReviewText(chatId, session, text) {
    // A correction in the review stage: extract it and re-show the review.
    session.stage = STAGES.COLLECTING;
    await this.handleCollecting(chatId, session, text);
  }

  async handleConfirm(chatId, session) {
    const client = this.clientFor(chatId);
    // SMS verification gate (only when the server requires it).
    let auth;
    try {
      auth = await client.customerSession();
    } catch (e) {
      await this.send(chatId, `تعذر التحقق من حالة الجوال: ${e.message}`);
      return;
    }
    if (auth.enabled && !auth.authenticated) {
      session.stage = STAGES.VERIFYING;
      session.otpPhone = session.fields.senderPhone;
      try {
        const sent = await client.sendOtp(session.otpPhone);
        session.challengeId = sent.challengeId;
        await this.send(chatId, `أرسلنا رمز تحقق برسالة نصية إلى ${session.otpPhone}. اكتب الرمز هنا (4-8 أرقام) للمتابعة. الرمز صالح 5 دقائق.`);
      } catch (e) {
        session.stage = STAGES.REVIEW;
        await this.send(chatId, `تعذر إرسال رمز التحقق: ${e.message} حاول التأكيد مرة أخرى.`);
      }
      return;
    }
    await this.createOrderAndShowCouriers(chatId, session);
  }

  async handleOtpCode(chatId, session, text) {
    const code = text.replace(/[\s-]/g, '');
    if (!/^\d{4,8}$/.test(code)) {
      await this.send(chatId, 'الرمز يتكون من 4 إلى 8 أرقام. اكتب الرمز المرسل إلى جوالك لو سمحت.');
      return;
    }
    const client = this.clientFor(chatId);
    try {
      await client.verifyOtp(session.challengeId, code);
    } catch (e) {
      await this.send(chatId, `رمز التحقق غير صحيح أو انتهت صلاحيته: ${e.message} أعد كتابة الرمز، أو أرسل /start لبدء طلب جديد.`);
      return;
    }
    await this.send(chatId, 'تم تأكيد جوالك ✅');
    session.stage = STAGES.COLLECTING;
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
    await this.send(chatId, `${carrierListText(couriers)}\n\nرقم الطلب: ${session.orderNumber}`, carrierButtons(couriers));
  }

  async handleCarrierPicked(chatId, session, partnerId, callbackQueryId) {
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
      this.startPaymentWatch(chatId, session);
      return;
    }
    if (invoice.alreadyShipped) {
      await this.send(chatId, 'البوليصة صدرت مسبقًا لهذا الطلب. جاري جلبها…');
      this.startPaymentWatch(chatId, session);
      return;
    }
    if (!invoice.url) {
      await this.send(chatId, 'تعذر إنشاء رابط الدفع: لم يرجع مزود الدفع رابطًا. حاول اختيار الشركة مرة أخرى.');
      return;
    }
    session.invoiceId = invoice.invoiceId || invoice.id;
    session.paymentUrl = invoice.url;
    session.stage = STAGES.AWAITING_PAYMENT;
    session.paymentPolls = 0;
    await this.send(chatId, `اخترت ${courier.name} — ${courier.priceSar} ريال.\n\nادفع من الرابط بالأسفل (يفتح صفحة الدفع في المتصفح). الرابط صالح 30 دقيقة.\nرقم الطلب: ${session.orderNumber}`, {
      reply_markup: {
        inline_keyboard: [[{ text: `💳 ادفع الآن — ${courier.priceSar} ريال`, url: invoice.url }]],
      },
    });
    this.startPaymentWatch(chatId, session);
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
      session.stage = STAGES.CHOOSING_CARRIER;
      await this.send(chatId, 'انتهت صلاحية رابط الدفع أو فشلت المحاولة ولم يتم خصم أي مبلغ. اضغط الزر لإنشاء رابط دفع جديد.', {
        reply_markup: { inline_keyboard: [[{ text: '🔄 رابط دفع جديد', callback_data: 'newinvoice' }]] },
      });
      return;
    }
    if (session.paymentPolls >= this.paymentPollMaxAttempts) {
      session.stopPaymentWatch();
      await this.send(chatId, 'ما زال الدفع قيد التأكيد. إذا دفعت بالفعل فستصلك البوليصة هنا فور إصدارها — وإذا لم تدفع بعد، الرابط أعلاه صالح 30 دقيقة من إنشائه.');
    }
  }

  async deliverWaybill(chatId, session, result) {
    session.stage = STAGES.DONE;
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
    const session = this.sessionFor(chatId);
    session.touch();
    const data = query.data || '';
    const [kind, ...rest] = data.split(':');

    try {
      if (kind === 'confirm') {
        await this.telegram.answerCallbackQuery(query.id);
        await this.handleConfirm(chatId, session);
        return;
      }
      if (kind === 'edit') {
        await this.telegram.answerCallbackQuery(query.id);
        session.stage = STAGES.COLLECTING;
        await this.send(chatId, 'تمام، وش تبي تعدل؟ اكتب التعديل وأنا أحدّث البيانات.');
        return;
      }
      if (kind === 'city' || kind === 'dist') {
        await this.handleGeoChoice(chatId, session, query, kind, rest);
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
      await this.telegram.answerCallbackQuery(query.id, 'خيار غير معروف.');
    } catch (e) {
      // eslint-disable-next-line no-console
      console.error('[bot] callback error:', e.message);
      await this.telegram.answerCallbackQuery(query.id, 'صار خلل، حاول مرة ثانية.').catch(() => {});
    }
  }

  async handleGeoChoice(chatId, session, query, kind, rest) {
    const [side, id] = rest;
    const choice = session.pendingChoice;
    if (!choice || (kind === 'city' && choice.kind !== (side === 's' ? 'senderCity' : 'city')) || (kind === 'dist' && choice.kind !== (side === 's' ? 'senderDistrict' : 'district'))) {
      await this.telegram.answerCallbackQuery(query.id, 'انتهت صلاحية هذا الاختيار.');
      return;
    }
    const picked = choice.options.find((o) => String(o.id) === String(id));
    if (!picked) {
      await this.telegram.answerCallbackQuery(query.id, 'الاختيار غير متاح.');
      return;
    }
    const f = session.fields;
    if (kind === 'city' && side === 's') { f.senderCity = picked.name; f.senderCityId = Number(picked.id); }
    if (kind === 'city' && side === 'r') { f.city = picked.name; f.cityId = Number(picked.id); }
    if (kind === 'dist' && side === 's') { f.senderDistrict = picked.name; f.senderDistrictId = Number(picked.id); }
    if (kind === 'dist' && side === 'r') { f.district = picked.name; f.districtId = Number(picked.id); }
    session.pendingChoice = null;
    session.stage = STAGES.COLLECTING;
    await this.telegram.answerCallbackQuery(query.id, `اخترت ${picked.name}`);
    await this.telegram.editMessageText(chatId, query.message.message_id, `✅ ${picked.name}`).catch(() => {});
    const progressed = await this.resolveGeography(chatId, session);
    if (!progressed) return;
    if (session.isComplete()) await this.showReview(chatId, session);
    else await this.send(chatId, 'تمام، وش باقي من البيانات؟');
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
      this.startPaymentWatch(chatId, session);
      return;
    }
    if (!invoice.url) {
      await this.send(chatId, 'تعذر إنشاء رابط دفع جديد: لم يرجع مزود الدفع رابطًا.');
      return;
    }
    session.invoiceId = invoice.invoiceId || invoice.id;
    session.paymentUrl = invoice.url;
    session.stage = STAGES.AWAITING_PAYMENT;
    session.paymentPolls = 0;
    await this.send(chatId, `رابط دفع جديد — ${session.selectedCourier.priceSar} ريال (صالح 30 دقيقة):`, {
      reply_markup: { inline_keyboard: [[{ text: `💳 ادفع الآن — ${session.selectedCourier.priceSar} ريال`, url: invoice.url }]] },
    });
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
