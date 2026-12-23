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
const {randomUUID}=require('node:crypto');
const {DeliveryQueue}=require('./delivery');
const {Experience,nav}=require('./experience');
const { TelegramClient } = require('./telegram');
const { ShipChatClient, ShipChatError, otpErrorMessage } = require('./shipchat');
const { Accounts } = require('./accounts');
const { SharedPhone } = require('./shared-phone');
const { Catalog } = require('./catalog');
const { Session, STAGES, FIELD_LABELS, SHIPMENT_TYPE_LABELS } = require('./session');
const { GeminiAgent, sanitizeFields, normalizeDigits } = require('./agent');
const { LocationPicker, menu, editable } = require('./location-picker');
const {parseContact, isCompoundContact} = require('./input-parser');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const WELCOME = 'هلا فيك في شيب شات 👋\nأنت في هذه الشحنة؟';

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

function paymentButtons(session,instagram=false) {
  const buttons=session.paymentAcked ? [] : [[session.checkoutUrl ? {text:instagram?`ادفع ${session.selectedCourier?.priceSar} ريال`:'💳 ادفع داخل تيلجرام',web_app:{url:session.checkoutUrl}} : {text:instagram?`ادفع ${session.selectedCourier?.priceSar} ريال`:'💳 ادفع في المتصفح',url:session.paymentUrl}]];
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
    this.accounts = new Accounts(this);
    this.sharedPhone = new SharedPhone(this);
    this.contactKeyboards = new Set();
    this.catalogs = new Map(); // chatId -> Catalog
    this.offset = 0;
    this.running = false;
    this.activeUpdates = 0;
    this.locations = new LocationPicker(this);
    this.delivery = new DeliveryQueue(this);
    this.experience = new Experience(this);
  }

  sessionFor(chatId) {
    if (!this.sessions.has(chatId)) this.sessions.set(chatId, new Session(chatId));
    return this.sessions.get(chatId);
  }

  clientFor(chatId) {
    const job=this.delivery?.jobs.get(this.sessions.get(chatId)?.orderId);
    if(job&&String(job.chatId)===String(chatId))return this.delivery.client(job);
    if (!this.clients.has(chatId)) this.clients.set(chatId, this.accounts.restore(chatId,this.shipchatClientFactory(chatId)));
    return this.clients.get(chatId);
  }

  catalogFor(chatId) {
    if (!this.catalogs.has(chatId)) this.catalogs.set(chatId, new Catalog(this.clientFor(chatId), { ttlMs: this.catalogTtlMs }));
    return this.catalogs.get(chatId);
  }

  async send(chatId, text, extra = {}) {
    const session = this.sessions.get(chatId);
    const ownContact=editable(session||{})&&session?.nextStep()?.key===session.creatorRole+'Contact';
    const canShare=session?.historyLogin?session.historyLogin.phase==='phone':ownContact||session?.stage===STAGES.ACCOUNT_PHONE;
    if(extra.reply_markup?.keyboard&&!canShare){
      extra={...extra,reply_markup:{...extra.reply_markup,keyboard:extra.reply_markup.keyboard.map(row=>row.filter(button=>!button.request_contact)).filter(row=>row.length)}};
    }
    if(this.telegram.capabilities?.nativeReplyKeyboard!==false&&this.contactKeyboards.has(chatId)&&!canShare){
      if(extra.reply_markup?.inline_keyboard){
        await this.telegram.sendMessage(chatId,session?.stage===STAGES.VERIFYING||session?.historyLogin?.phase==='code'?'أكمل التحقق بالرمز.':'نكمل من الخطوة التالية.',{reply_markup:{remove_keyboard:true}});
      }else if(!extra.reply_markup)extra={...extra,reply_markup:{remove_keyboard:true}};
      this.contactKeyboards.delete(chatId);
    }
    if(this.telegram.capabilities?.nativeReplyKeyboard!==false&&extra.reply_markup?.keyboard?.some(row=>row.some(button=>button.request_contact)))this.contactKeyboards.add(chatId);
    else if(extra.reply_markup?.keyboard||extra.reply_markup?.remove_keyboard)this.contactKeyboards.delete(chatId);
    const result = await this.telegram.sendMessage(chatId, text, extra);
    if (session && [STAGES.COLLECTING, STAGES.NEEDS_CITY, STAGES.NEEDS_DISTRICT, STAGES.REVIEW].includes(session.stage)) {
      session.history.push({ role: 'assistant', text });
      if (session.history.length > 20) session.history.splice(0, session.history.length - 20);
    }
    return result;
  }

  // ---------- lifecycle ----------

  async start() {
    this.running = true;
    this.manager?.start();
    // eslint-disable-next-line no-console
    console.log('[bot] ShipChat Telegram bot started (polling).');
    // Resume any payment watch that was in flight when the process
    // stopped, so a paid customer still gets their waybill.
    await this.resumePendingPayments();
    try{await this.telegram.call?.('setMyCommands',{commands:[{command:'start',description:'الرئيسية'},{command:'new',description:'شحنة جديدة'},{command:'orders',description:'طلباتي والبوالص'},{command:'quote',description:'حساب السعر'},{command:'help',description:'مساعدة'},{command:'cancel',description:'إغلاق المسودة'}]});}catch{console.error('[bot] command menu setup unavailable');}
    while (this.running) {
      try {
        const updates = await this.telegram.getUpdates(this.offset, 30);
        if(!this.running)break;
        // Preserve order within a conversation, while slow catalogs do not block all chats.
        const groups=new Map();
        for(const update of updates||[]){const id=update.message?.chat?.id||update.callback_query?.message?.chat?.id||0;if(!groups.has(id))groups.set(id,[]);groups.get(id).push(update);}
        const work=[...groups.values()];
        for(let i=0;i<work.length;i+=4)await Promise.all(work.slice(i,i+4).map(async batch=>{this.activeUpdates++;try{for(const update of batch)await this.handleUpdate(update);}finally{this.activeUpdates--;}}));
        for(const update of updates||[])this.offset=Math.max(this.offset,update.update_id+1);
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
    this.manager?.stop();
    this.delivery.stop();
    for (const session of this.sessions.values()) session.stopPaymentWatch();
  }

  async drain(timeoutMs=125000){
    this.stop();const deadline=Date.now()+timeoutMs;
    while(this.delivery.busy.size||this.delivery.maintenanceBusy||this.activeUpdates||this.manager?.busy){if(Date.now()>=deadline)return false;await sleep(50);}
    return true;
  }

  // ---------- pending-payment persistence ----------

  // Records the chat's payment watch durably (see pendingPayments.js).
  // Kept per order until resolved, with acknowledgement receipts across restarts.
  rememberPendingPayment(chatId,session) { return this.delivery.track(chatId,session); }
  // /start and /cancel close drafts only; durable order work stays queued.
  forgetPendingPayment() {}
  async resumePendingPayments() {
    this.delivery.load();this.delivery.start();
    for(const job of this.delivery.jobs.values()){
      if(job.closed)continue;
      const s=this.sessionFor(job.chatId);if(!s.isUntouched())continue;
      Object.assign(s,{orderId:job.orderId,orderNumber:job.orderNumber,creatorRole:job.creatorRole||null,
        invoiceId:job.invoiceId,paymentUrl:job.paymentUrl,checkoutUrl:job.checkoutUrl,selectedCourier:job.selectedCourier,
        paymentAcked:!!job.paymentAcked,paymentWatchTimer:true,stage:job.deliveryMessageId?STAGES.DONE:STAGES.AWAITING_PAYMENT});
    }
  }

  async handleUpdate(update) {
    const began=Date.now(),activityChat=update.message?.chat?.id||update.callback_query?.message?.chat?.id;
    if(activityChat&&this.sessions.has(activityChat))this.sessions.get(activityChat).activityReason='';
    try{return await this.processUpdate(update);}finally{if(activityChat&&this.sessions.has(activityChat))await this.experience.activity(activityChat,Date.now()-began);}
  }

  async processUpdate(update){
    try {
      if (update.callback_query) {
        await this.handleCallback(update.callback_query);
        return;
      }
      const message = update.message;
      if (!message) return;
      if(this.manager && await this.manager.handle(message))return;
      const chatId = message.chat.id;
      if (message.chat.type && message.chat.type !== 'private') {
        await this.send(chatId,'لخصوصية بياناتك، افتح المحادثة الخاصة مع البوت وأرسل /start.');
        return;
      }
      const session = this.sessionFor(chatId);
      session.touch();
      if(message.contact)this.sharedPhone.remember(message);

      if(session.historyLogin&&message.contact?.phone_number)return this.experience.loginInput(chatId,session,message.contact.phone_number);
      if(message.web_app_data?.data&&['creator','broker'].includes(session.verificationPurpose))return this.creatorGatePrompt(chatId,session);
      if(message.web_app_data?.data)return this.experience.webData(chatId,session,message.web_app_data.data);
      if (message.contact && !session.creatorRole && !session.orderId) return this.promptRole(chatId,session);
      if (message.contact && message.contact.phone_number) {
        if (session.stage === STAGES.ACCOUNT_PHONE) return ['broker','creator'].includes(session.verificationPurpose)?this.brokerPhoneInput(chatId,session,message.contact.phone_number):this.locations.phone(chatId,session,message.contact.phone_number);
        if (!editable(session)) return this.send(chatId,'أكمل الخطوة الحالية أولًا؛ تغيير البيانات متاح قبل إنشاء الطلب.');
        if(message.contact.user_id&&message.from?.id&&String(message.contact.user_id)===String(message.from.id)&&session.nextStep()?.group!==session.creatorRole)return this.send(chatId,'هذه بيانات طرف آخر. أدخل جواله أو أرسل جهة اتصاله، وليس مشاركة جوالك أنت.');
        await this.handleContact(chatId, session, message.contact.phone_number, message.contact);
        return;
      }
      const text = (message.text || '').trim();
      if (!text) {
        if(session.stage===STAGES.ACCOUNT_PHONE&&['creator','broker'].includes(session.verificationPurpose))return this.creatorGatePrompt(chatId,session);
        if (session.stage === STAGES.VERIFYING || session.historyLogin?.phase === 'code') {
          return this.send(chatId, 'ما زلنا ننتظر رمز التحقق. اكتب الرمز المرسل برسالة نصية إلى جوالك للمتابعة.', {
            reply_markup: { inline_keyboard: [[{
              text: 'إعادة إرسال الرمز',
              callback_data: session.historyLogin?.phase === 'code' ? 'account:resend' : 'resend_otp',
            }]] },
          });
        }
        await this.send(chatId, 'أرسل لي تفاصيل الشحنة كتابةً لو سمحت 🙂');
        return;
      }
      if (text === '/start'||text==='الرئيسية') return this.experience.home(chatId);
      if (text === '/new') return this.handleStart(chatId,session);
      if (text === '/orders') return this.experience.orders(chatId);
      if (text === '/quote') return this.experience.open(chatId,session,'calculator');
      if (text === 'رجوع') return this.experience.callback(chatId,session,'flow',['back']);
      if (text === '/cancel') return this.handleCancel(chatId, session);
      if (text === '/help') return this.experience.help(chatId);
      if(session.historyLogin)return this.experience.loginInput(chatId,session,text);
      if (!session.creatorRole && !session.orderId) return this.promptRole(chatId,session);
      if (text === '/locations' && editable(session)) {
        session.pendingChoice=null;
        session.stage=STAGES.COLLECTING;
        return this.promptMissing(chatId,session);
      }

      if(text==='مستودعاتي وعناويني'&&editable(session)){const group=session.nextStep()?.group;if(['sender','recipient'].includes(group))return this.locations.saved(chatId,session,group==='sender'?'s':'r');return this.promptMissing(chatId,session);}
      if(editable(session)){const answer=this.experience.faq(text,session);if(answer){await this.send(chatId,answer);return this.promptMissing(chatId,session);}this.experience.snapshot(session);}
      if (session.stage === STAGES.ACCOUNT_PHONE) return ['broker','creator'].includes(session.verificationPurpose)?this.brokerPhoneInput(chatId,session,text):this.locations.phone(chatId,session,text);
      if (session.stage === STAGES.VERIFYING) return this.handleOtpCode(chatId, session, text);
      if(editable(session)&&await this.acceptRoute(chatId,session,text))return;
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
        const buttons = paymentButtons(session,this.telegram.capabilities?.channel==='instagram');
        const message=session.paymentAcked ? 'تم تأكيد الدفع. نتابع إصدار البوليصة؛ لا تدفع مرة أخرى.' : `طلبك ${session.orderNumber} بانتظار الدفع.\n${paymentNotice(session.selectedCourier)}`.trim();
        await this.send(chatId,message,buttons);
        return;
      }
      if (session.stage === STAGES.DONE) {
        await this.send(chatId,'بوليصتك جاهزة. وش تحب تسوي؟',{reply_markup:{inline_keyboard:[[{text:'شحنة جديدة',callback_data:'home:new'}],[{text:'طلباتي',callback_data:'home:orders'}],[{text:'عرض البوليصة',callback_data:`order:${session.orderId}:view-label`}]]}});
        return;
      }
      const step=session.nextStep()?.key;
      if (['city','district','senderCity','senderDistrict'].includes(step) && !isCompoundContact(text)) {
        // A typed answer that exactly matches one catalog entry IS the
        // answer, not a search: accept it and move on (owner rule).
        if (await this.acceptTypedGeography(chatId, session, step, text)) {
          if (!await this.resolveGeography(chatId, session)) return;
          if (session.isComplete()) return this.showReview(chatId, session);
          return this.promptMissing(chatId, session);
        }
        return this.locations.open(chatId,session,step,text);
      }
      await this.handleCollecting(chatId, session, text);
    } catch (e) {
      // eslint-disable-next-line no-console
      console.error('[bot] update error:', e.message);
      const chatId = update.message?.chat?.id || update.callback_query?.message?.chat?.id;
      if (chatId) {
        this.sessionFor(chatId).activityReason='unexpected';
        await this.send(chatId, 'عذرًا، صار خلل بسيط. حاول مرة ثانية، وإذا تكرر أرسل /start لبدء طلب جديد.').catch(() => {});
      }
    }
  }

  // ---------- commands ----------

  async handleStart(chatId, session) {
    // Promote a valid per-order session before resetting the shipment conversation.
    const previousClient=this.clientFor(chatId);
    try{const auth=await previousClient.customerSession();if(auth.authenticated)this.accounts.remember(chatId,previousClient,auth);else this.accounts.forget(chatId);}catch{/* checkout checks again before creating an order */}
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
    await this.experience.event(chatId,'started');
    await this.send(chatId,'نبدأ شحنة جديدة.',{reply_markup:{remove_keyboard:true}});
    await this.promptRole(chatId,session);
  }

  async promptRole(chatId,session) {
    session.stage = STAGES.CHOOSING_ROLE;
    return this.send(chatId,WELCOME,{reply_markup:{inline_keyboard:[[
      {text:'📦 أنا المرسل',callback_data:`role:${session.roleToken}:sender`},
      {text:'📬 أنا المستلم',callback_data:`role:${session.roleToken}:recipient`},
    ],[
      {text:'👤 أنا وسيط شحن',callback_data:`role:${session.roleToken}:broker`},
    ]]}});
  }

  async creatorGatePrompt(chatId,session){
    if(session.stage===STAGES.VERIFYING)return this.send(chatId,'أكمل التحقق أولًا: اكتب الرمز المرسل إلى جوالك.',{reply_markup:{inline_keyboard:[[{text:'إعادة إرسال الرمز',callback_data:'resend_otp'}]]}});
    return this.locations.accountPhonePrompt(chatId,session,'creator','أرسل جوالك أنت للتحقق أولًا، ثم نكمل بيانات الشحنة.');
  }

  async beginBroker(chatId,session){return this.beginCreator(chatId,session);}

  async beginCreator(chatId,session,user){
    if(user)session.creatorProfile={first_name:user.first_name,last_name:user.last_name};
    session.stage=STAGES.ACCOUNT_PHONE;session.verificationPurpose='creator';
    try{
      const client=this.clientFor(chatId),auth=await client.customerSession();
      const phone=sanitizeFields({senderPhone:auth.phone}).senderPhone;
      if(auth.authenticated&&phone&&(!session.creatorPhone()||session.creatorPhone()===phone))return this.creatorVerified(chatId,session,auth);
      this.accounts.forget(chatId);
    }catch{session.activityReason='session_unavailable';return this.send(chatId,'تعذر التحقق من جلسة جوالك. أعد المحاولة قبل إدخال بيانات الشحنة.',{reply_markup:{inline_keyboard:[[{text:'إعادة المحاولة',callback_data:'creator:retry'}]]}});}
    return this.locations.accountPhonePrompt(chatId,session,'creator','أرسل جوالك أنت أو شاركه للتحقق أولًا، ثم نكمل بيانات الشحنة. إذا كان الرقم متحققًا في جلستك فلن نطلب رمزًا جديدًا.');
  }

  async creatorVerified(chatId,session,auth){
    const phone=sanitizeFields({senderPhone:auth.phone}).senderPhone;
    if(!auth.authenticated||!phone||(session.otpPhone&&session.otpPhone!==phone))throw new Error('تعذر مطابقة جوال صاحب الطلب.');
    this.accounts.remember(chatId,this.clientFor(chatId),auth);
    session.creatorVerifiedPhone=phone;
    if(session.creatorRole==='broker')session.brokerPhone=phone;
    else session.fields[session.creatorRole==='sender'?'senderPhone':'recipientPhone']=phone;
    session.challengeId=null;session.otpPhone=null;session.stage=STAGES.COLLECTING;session.verificationPurpose='order';
    return this.locations.start(chatId,session,session.creatorProfile||{});
  }

  async brokerPhoneInput(chatId,session,text){
    session.accountPhoneSuggestion=null;
    const phone=sanitizeFields({senderPhone:text}).senderPhone;if(!phone)return this.send(chatId,'أرسل رقم جوالك أنت بصيغة 05xxxxxxxx.');
    session.otpPhone=phone;
    try{
      const client=this.clientFor(chatId),auth=await client.customerSession();
      if(auth.authenticated&&sanitizeFields({senderPhone:auth.phone}).senderPhone===phone)return this.creatorVerified(chatId,session,auth);
      const r=await client.sendOtp(phone);
      if(r.authenticated&&sanitizeFields({senderPhone:r.phone}).senderPhone===phone)return this.creatorVerified(chatId,session,r);
      if(!r.challengeId)throw new Error('Missing challenge');session.otpSends++;session.challengeId=r.challengeId;session.stage=STAGES.VERIFYING;
      return this.send(chatId,'أرسلنا رمز التحقق إلى جوالك أنت. اكتبه أولًا، ثم نكمل بيانات الشحنة.',{reply_markup:{inline_keyboard:[[{text:'إعادة إرسال الرمز',callback_data:'resend_otp'}]]}});
    }catch(e){session.activityReason=e.status===429?'rate_limited':'otp_send_failed';return this.send(chatId,otpErrorMessage(e,true));}
  }

  async handleCancel(chatId, session) {
    session.stopPaymentWatch();
    this.forgetPendingPayment(chatId);
    session.resetForNewOrder();
    await this.send(chatId, 'تم إغلاق المسودة. متابعة الطلبات السابقة مستمرة. أرسل /start للبدء.');
  }

  async handleContact(chatId, session, phoneNumber, contact = {}) {
    const normalized = normalizeDigits(phoneNumber).replace(/[\s-]/g, '');
    const local = normalized.startsWith('+966') ? '0' + normalized.slice(4) : normalized.startsWith('966') ? '0' + normalized.slice(3) : /^5\d{8}$/.test(normalized) ? '0' + normalized : normalized;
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
    const nameField=step.group==='recipient'?'recipientName':'senderName';
    const contactName=[contact.first_name,contact.last_name].filter(v=>typeof v==='string').join(' ').trim();
    if(!session.fields[nameField]){const clean=sanitizeFields({[nameField]:contactName});if(clean[nameField])session.fields[nameField]=clean[nameField];}
    if (field === 'senderPhone') {
      delete session.fields.senderAddressId;
      delete session.fields.senderAddressVersion;
    }
    return this.locations.resume(chatId,session);
  }

  // ---------- collecting ----------

  async acceptRoute(chatId,session,text){
    if(session.pendingChoice?.saved||!['senderCity','city'].includes(session.pendingChoice?.field||session.nextStep()?.key))return false;
    const route=String(text).match(/(?:^|\s)من\s+(.+?)\s+(?:إلى\s*|الى\s*|لـ?\s*)(.+?)(?:[،,\n]|$)/);
    if(!route)return false;
    const cityText=value=>value.replace(/\s+حي\s+.*$/,'').trim();
    const from=cityText(route[1]),to=cityText(route[2]);
    if(!from||!to)return false;
    const catalog=this.catalogFor(chatId),cities=await catalog.loadCities();
    const normalize=require('./catalog').normalizeName;
    for(const [key,value]of [['senderCity',from],['city',to]]){
      if(session.fields[key]!==value){session.fields[key]=value;session.fields[key+'Id']=null;const district=key==='city'?'district':'senderDistrict';session.fields[district]='';session.fields[district+'Id']=null;}
      const variants=[value,...(key==='city'&&value.startsWith('ل')?['ا'+value]:[])];
      const exact=cities.filter(c=>[c.name,c.name_en].some(n=>n&&variants.some(v=>normalize(n)===normalize(v))));
      if(exact.length===1){session.fields[key]=exact[0].name;session.fields[key+'Id']=Number(exact[0].id);}
    }
    session.pendingChoice=null;session.stage=STAGES.COLLECTING;
    await this.promptMissing(chatId,session);return true;
  }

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
    if(session.creatorRole==='broker'&&!session.brokerPhone)return this.beginBroker(chatId,session);
    // Model text is never an authority for completion or backend actions.
    // Ask from the actual stored fields and record the message the user saw.
    session.stage = STAGES.COLLECTING;
    session.pendingChoice = null;
    const step = session.nextStep();
    if (!step) return this.showReview(chatId,session);
    const missing = session.missingFields();
    if(await this.locations.offerPhone(chatId,session))return;
    if (['city','district','senderCity','senderDistrict'].includes(step.key)) {
      const label = {city:'مدينة المستلم',district:'حي المستلم',senderCity:'مدينة المرسل',senderDistrict:'حي المرسل'}[step.key];
      await this.experience.event(chatId,'address');
      const options=menu(step.key);options.reply_markup.inline_keyboard.push([{text:'بحث بواجهة كاملة',callback_data:'workspace:location'}],...this.locations.savedButton(session),...nav().reply_markup.inline_keyboard);
      return this.send(chatId,`${this.experience.progress(session)}\nاختر ${label}:`,options);
    }
    const labels = step.fields.filter(field=>missing.includes(field)).map(field=>FIELD_LABELS[field]);
    const prompts = {
      address:'اكتب عنوان المستلم: الشارع ورقم المبنى أو وصف المكان.',
      senderAddress:'اكتب عنوان المرسل: الشارع ورقم المبنى أو وصف المكان.',
      itemDescription:'وش محتويات الشحنة؟',
      weightKg:'كم وزن الشحنة بالكيلو؟',
      orderTotal:'كم قيمة المحتويات بالريال؟',
    };
    await this.experience.event(chatId,step.group==='shipment'?'details':'contact');
    const text=prompts[step.key] || `أرسل ${labels.join(' و')}.`;
    await this.send(chatId,`${this.experience.progress(session)}\n${text}`,{reply_markup:{inline_keyboard:[...this.locations.savedButton(session),...nav().reply_markup.inline_keyboard]}});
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

    // Geography values the customer supplied in his own text are
    // resolved field by field (owner rule, 2026-12-12): a single exact
    // catalog match is accepted directly — no picker, no tap
    // confirmation; an unmatched recipient district takes the fallback;
    // only an ambiguous or unmatched value opens the picker.
    for (;;) {
      const field = session.nextStep()?.key;
      if (!['city','district','senderCity','senderDistrict'].includes(field)) return true;
      if (!f[field] || f[`${field}Id`]) return true;
      if (field === 'district' && await this.recipientDistrictFallback(chatId, session)) continue;
      if (await this.resolveTextGeography(chatId, session, field)) continue;
      await this.locations.open(chatId,session,field,f[field]);
      return false;
    }
  }

  // Accepts a text-supplied city/district value in place when it
  // resolves to exactly one catalog entry (exact normalized-name
  // match). Stores the catalog name and ID. Returns false when there
  // is no such confident match, so the caller keeps the picker path.
  async resolveTextGeography(chatId, session, field) {
    const f = session.fields;
    if (!f[field] || f[`${field}Id`]) return false;
    try {
      const catalog = this.catalogFor(chatId);
      let item = null;
      if (field === 'senderCity' || field === 'city') {
        item = await catalog.resolveCityExact(f[field]);
      } else {
        const parentId = field === 'senderDistrict' ? f.senderCityId : f.cityId;
        if (!parentId) return false;
        item = await catalog.resolveDistrictExact(parentId, f[field]);
      }
      if (!item) return false;
      f[field] = item.name;
      f[`${field}Id`] = Number(item.id);
      return true;
    } catch {
      return false; // catalog unavailable: the picker path handles it
    }
  }

  // A geography answer typed at the step that asked for it: store the
  // text, then try the direct acceptance above before treating the
  // text as a picker search.
  async acceptTypedGeography(chatId, session, field, text) {
    const clean = sanitizeFields({ [field]: text })[field];
    if (!clean) return false;
    const f = session.fields;
    if (f[field] !== clean) { f[field] = clean; f[`${field}Id`] = null; }
    return this.resolveTextGeography(chatId, session, field);
  }

  // Owner rule (2026-12-12): when the customer WROTE a recipient district
  // name that matches no catalog district of the resolved city, do not
  // stop at the district picker. Continue with a valid default district
  // of the city (the first one the catalog returns) as the district ID,
  // and keep the customer's written district name and full address text
  // exactly as written — the courier delivers by the written address and
  // the recipient's phone. Returns true when the fallback was applied.
  // A district name that DOES match keeps the normal picker
  // confirmation, and no district text at all keeps the normal prompt.
  async recipientDistrictFallback(chatId, session) {
    const f = session.fields;
    if (!f.district || f.districtId || !f.cityId) return false;
    try {
      const catalog = this.catalogFor(chatId);
      const districts = await catalog.loadDistricts(f.cityId);
      if (!districts.length) return false;
      if (catalog.findMatches(districts, f.district, 1).length > 0) return false;
      f.districtId = Number(districts[0].id);
      await this.send(chatId, `حي «${f.district}» مو موجود بقائمة أحياء ${f.city}، فكمّلنا طلبك على عنوانك المكتوب كاملًا مثل ما هو، والمندوب بيوصّل عليه وبيتواصل مع المستلم على جواله.`);
      return true;
    } catch {
      return false; // catalog unavailable: the normal picker path handles it
    }
  }

  // ---------- review / confirm ----------

  async showReview(chatId, session) {
    if (!session.creatorRole) return this.promptRole(chatId,session);
    session.stage = STAGES.REVIEW;
    session.editing = false;
    await this.experience.event(chatId,'review');
    await this.send(chatId, `${session.summary()}\n\nراجع بيانات الشحنة ثم أكّد لعرض الشركات. إذا تغيّر جوالك أو انتهت جلسة التحقق سنطلب التحقق مجددًا.`, {
      reply_markup: {
        inline_keyboard: [
          [{ text: '✅ تأكيد وإظهار شركات الشحن', callback_data: 'confirm' }],
          [{ text: '✏️ تعديل البيانات', callback_data: 'workspace:review' }],
          [{text:'رجوع',callback_data:'flow:back'},{text:'الرئيسية',callback_data:'home'}],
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
    if(auth.authenticated)this.accounts.remember(chatId,client,auth);else this.accounts.forget(chatId);
    if(session.creatorRole==='broker'&&!auth.authenticated&&!auth.enabled)return this.send(chatId,'تحقق حساب الوسيط غير متاح حاليًا. حاول لاحقًا.');
    const creatorPhone=session.creatorPhone();
    const authenticatedPhone=sanitizeFields({senderPhone:auth.phone}).senderPhone;
    if (!auth.enabled && auth.authenticated && authenticatedPhone!==creatorPhone) {
      return this.send(chatId,'الجلسة الحالية تخص رقمًا مختلفًا. يلزم إتاحة تحقق جوال صاحب الطلب قبل المتابعة.');
    }
    if (auth.enabled && (!auth.authenticated || authenticatedPhone!==creatorPhone)) {
      session.verificationPurpose = 'order';
      session.stage = STAGES.VERIFYING;
      session.otpPhone = creatorPhone;
      await this.experience.event(chatId,'otp');
      try {
        const sent = await client.sendOtp(session.otpPhone);
        if (sent.authenticated && sanitizeFields({senderPhone:sent.phone}).senderPhone===creatorPhone) {
          this.accounts.remember(chatId,client,sent);
          return this.createOrderAndShowCouriers(chatId,session);
        }
        session.challengeId = sent.challengeId;session.otpSends++;
        await this.send(chatId, `أرسلنا رمز تحقق برسالة نصية إلى ${session.otpPhone}. اكتب الرمز هنا (4-8 أرقام) للمتابعة. الرمز صالح 5 دقائق.`, {
          reply_markup: { inline_keyboard: [[{ text: '🔄 إعادة إرسال الرمز', callback_data: 'resend_otp' }]] },
        });
      } catch (e) {
        session.stage = STAGES.REVIEW;
        session.activityReason=e.status===429?'rate_limited':'otp_send_failed';await this.send(chatId,otpErrorMessage(e,true));
      }
      return;
    }
    await this.createOrderAndShowCouriers(chatId, session);
  }

  async handleOtpCode(chatId, session, text) {
    const code = normalizeDigits(text).replace(/[\s-]/g, '');
    if (!/^\d{4,8}$/.test(code)) {
      session.activityReason='otp_format';
      await this.send(chatId, 'الرمز يتكون من 4 إلى 8 أرقام. اكتب الرمز المرسل إلى جوالك لو سمحت.');
      return;
    }
    const client = this.clientFor(chatId);
    try {
      session.otpAttempts++;
      const auth=await client.verifyOtp(session.challengeId, code);
      if (!auth.authenticated || sanitizeFields({senderPhone:auth.phone}).senderPhone!==session.otpPhone || (session.verificationPurpose==='order' && session.otpPhone!==session.creatorPhone())) {
        throw new Error('تعذر مطابقة الجوال المؤكد مع جوال صاحب الطلب.');
      }
      this.accounts.remember(chatId,client,auth);
      if(['broker','creator'].includes(session.verificationPurpose)){
        await this.experience.event(chatId,'verified');
        await this.send(chatId,'تم تأكيد جوالك ✅');
        return this.creatorVerified(chatId,session,auth);
      }
    } catch (e) {
      session.activityReason=e.status===429?'rate_limited':'otp_invalid';
      await this.send(chatId, `رمز التحقق غير صحيح أو انتهت صلاحيته: ${e.message} أعد كتابة الرمز، أو اضغط زر إعادة الإرسال لرمز جديد.`, {
        reply_markup: { inline_keyboard: [[{ text: '🔄 إعادة إرسال الرمز', callback_data: 'resend_otp' }]] },
      });
      return;
    }
    await this.experience.event(chatId,'verified');
    await this.send(chatId, 'تم تأكيد جوالك ✅');
    session.stage = STAGES.COLLECTING;
    if(session.verificationPurpose==='broker'){session.verificationPurpose='order';return this.locations.start(chatId,session,{});}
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
      session.idempotencyKey = session.idempotencyKey || randomUUID();
      created = await client.createOrder(session.orderBody(), session.idempotencyKey);
      session.idempotencyKey = created.idempotencyKey;
      session.orderId = created.orderId;
      session.orderNumber = created.orderNumber;
      this.delivery.track(chatId,session);
      this.experience.deleteDraft(chatId);
    } catch (e) {
      session.activityReason='order_failed';await this.send(chatId, `تعذر إنشاء الطلب: ${e.message}`);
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
      await this.send(chatId, 'الطلب ما زال قيد التجهيز لدى شركة الشحن. افتح «طلباتي» لمتابعة حالته دون إنشاء طلب آخر.');
      return;
    }

    let couriersRes;
    try {
      couriersRes = await client.getCouriers(session.orderId);
    } catch (e) {
      session.activityReason='carriers_failed';await this.send(chatId, `تعذر جلب شركات الشحن: ${e.message}`);
      session.stage = STAGES.REVIEW;
      return;
    }
    const couriers = (couriersRes.couriers || []).filter((c) => c.available !== false);
    if (!couriers.length) {
      session.stage = STAGES.REVIEW;
      session.activityReason='no_carriers';
      await this.send(chatId, 'لا توجد شركة شحن تخدم هذا المسار حاليًا. جرّب نوع شحنة آخر (عادي/مبرد/سريع) أو مسارًا آخر، أو أرسل /start لبدء طلب جديد.');
      return;
    }
    session.couriers = couriers;
    session.stage = STAGES.CHOOSING_CARRIER;
    await this.experience.event(chatId,'companies');
    const options=carrierButtons(couriers);options.reply_markup.inline_keyboard.push([{text:'مقارنة التفاصيل',callback_data:'workspace:companies'}]);
    const selected=couriers.find(c=>String(c.partnerId)===session.preferred?.partnerId);
    await this.send(chatId,(selected?`اختيارك السابق: ${selected.name} — السعر النهائي ${selected.priceSar} ريال. أكّد الشركة أو غيّرها.\n\n`:'')+carrierListText(couriers), options);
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
    if(callbackQueryId)await this.telegram.answerCallbackQuery(callbackQueryId, `اخترت ${courier.name}`);
    const client = this.clientFor(chatId);
    let invoice;
    try {
      invoice = await client.createInvoice(session.orderId, partnerId);
    } catch (e) {
      session.activityReason='payment_failed';await this.send(chatId, `تعذر إنشاء رابط الدفع: ${e.message} حاول اختيار الشركة مرة أخرى.`);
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
    await this.experience.event(chatId,'payment');
    session.paymentPolls = 0;
    const notice=paymentNotice(courier);
    const text=[`${courier.name} — ${courier.priceSar} ريال`,deliveryLabel(courier),this.telegram.capabilities?.channel==='instagram'&&notice.length>160?'راجع شروط الشركة قبل الدفع.':notice,'',`رقم الطلب: ${session.orderNumber}`,'رابط الدفع صالح 30 دقيقة.'].filter(line=>line!==undefined).join('\n');
    const job=this.rememberPendingPayment(chatId,session);
    await this.delivery.report(job,'watching');
    await this.delivery.card(job,text);
    this.startPaymentWatch(chatId, session);
  }

  async prepareEmbeddedCheckout(chatId,session) {
    session.checkoutUrl=null;
    try {
      // Channels that present the bot under their own name (Instagram)
      // ask the server for the neutral /checkout/ path; Telegram keeps
      // /telegram-checkout/. The capability lives on the transport.
      const neutral=!!this.telegram?.capabilities?.neutralCheckout;
      const checkout=await this.clientFor(chatId).createEmbeddedCheckout(session.orderId,session.invoiceId,{variant:neutral?'neutral':'telegram'});
      const url=new URL(checkout.url);
      const pathPattern=neutral ? /^\/checkout\/[a-f0-9]{32}$/ : /^\/telegram-checkout\/[a-f0-9]{32}$/;
      if (url.protocol!=='https:' || url.hostname!=='shipchat.app' || !pathPattern.test(url.pathname)) throw new Error('Invalid checkout URL');
      session.checkoutUrl=checkout.url;
    } catch {
      // Keep the same hosted invoice usable during a temporary page/API outage.
      console.warn('[bot] Embedded checkout unavailable; hosted invoice retained.');
    }
  }

  startPaymentWatch(chatId,session) {
    this.delivery.track(chatId,session);this.delivery.start();session.paymentWatchTimer=true;
  }
  async checkPayment(chatId,session) {
    const job=this.delivery.jobs.get(session.orderId)||this.delivery.track(chatId,session);
    if(job)return this.delivery.check(job);
  }
  async deliverWaybill(chatId,session,result) {
    const job=this.delivery.jobs.get(session.orderId)||this.delivery.track(chatId,session);
    await this.delivery.deliver(job,result);this.delivery.mirror(job);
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
      if(['creator','broker'].includes(session.verificationPurpose)&&!['role','accountphone','resend_otp','creator','home','orders','order','account','support'].includes(kind)){
        await this.telegram.answerCallbackQuery(query.id);return this.creatorGatePrompt(chatId,session);
      }
      if(kind==='creator'){await this.telegram.answerCallbackQuery(query.id);if(!session.creatorRole||!['creator','broker'].includes(session.verificationPurpose))return this.send(chatId,'تابع من الخطوة الحالية.');return this.beginCreator(chatId,session);}
      if(kind==='accountphone'){await this.telegram.answerCallbackQuery(query.id);return this.locations.confirmAccountPhone(chatId,session,rest[0],rest[1]);}
      if(['home','orders','accountorders','account','workspace','flow','draft','order','support'].includes(kind)){await this.telegram.answerCallbackQuery(query.id);return this.experience.callback(chatId,session,kind,rest);}
      if(kind==='pick'&&rest[1]==='item')this.experience.snapshot(session);
      if (kind === 'role') {
        const [token,role]=rest;
        if (token!==session.roleToken || !session.chooseRole(role)) {
          return this.telegram.answerCallbackQuery(query.id,'هذا الاختيار قديم؛ أكمل الخطوة الحالية أو ابدأ طلبًا جديدًا.');
        }
        await this.telegram.answerCallbackQuery(query.id);
        await this.experience.event(chatId,'role');
        return this.beginCreator(chatId,session,query.from||{});
      }
      if (!session.creatorRole && !session.orderId) {
        await this.telegram.answerCallbackQuery(query.id);
        return this.promptRole(chatId,session);
      }
      if(kind==='identity'){await this.telegram.answerCallbackQuery(query.id);return this.locations.confirmIdentity(chatId,session,rest[0],rest[1]);}
      if(kind==='phone'){await this.telegram.answerCallbackQuery(query.id);return this.locations.confirmPhone(chatId,session,rest[0],rest[1]);}
      if(kind==='name'){await this.telegram.answerCallbackQuery(query.id);return this.locations.confirmName(chatId,session,rest[0],rest[1]);}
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
      if(kind==='address'){
        await this.telegram.answerCallbackQuery(query.id);
        const [token,side,action]=rest,group=session.nextStep()?.group;
        if(token!==session.roleToken||!editable(session)||!['s','r'].includes(side)||group!==(side==='s'?'sender':'recipient'))return this.send(chatId,'استخدم زر العناوين في الخطوة الحالية.');
        return action==='login'?this.locations.login(chatId,session,side):this.locations.saved(chatId,session,side);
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
      console.error('[bot] callback error:', e.message);session.activityReason='unexpected';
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
    await this.experience.event(chatId,'payment');
    session.paymentPolls = 0;
    await this.send(chatId, `رابط دفع جديد — ${session.selectedCourier.priceSar} ريال (صالح 30 دقيقة).\n${paymentNotice(session.selectedCourier)}`.trim(), paymentButtons(session,this.telegram.capabilities?.channel==='instagram'));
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
  // configured daily limit per phone); its error is shown as-is when the limit hits.
  async handleResendOtp(chatId, session, callbackQueryId) {
    if (session.stage !== STAGES.VERIFYING || !session.otpPhone) {
      await this.telegram.answerCallbackQuery(callbackQueryId, 'لا يوجد تحقق جارٍ حاليًا.');
      return;
    }
    await this.telegram.answerCallbackQuery(callbackQueryId, 'جاري إرسال رمز جديد…');
    const client = this.clientFor(chatId);
    try {
      const sent = await client.sendOtp(session.otpPhone);
      if (sent.authenticated && sanitizeFields({senderPhone:sent.phone}).senderPhone===session.otpPhone) {
        if(['broker','creator'].includes(session.verificationPurpose))return this.creatorVerified(chatId,session,sent);
        session.stage=STAGES.REVIEW;
        return this.handleConfirm(chatId,session);
      }
      session.challengeId = sent.challengeId;session.otpSends++;
      await this.send(chatId, `أرسلنا رمز تحقق جديدًا برسالة نصية إلى ${session.otpPhone}. اكتب الرمز هنا (4-8 أرقام) للمتابعة. الرمز صالح 5 دقائق.`, {
        reply_markup: { inline_keyboard: [[{ text: '🔄 إعادة إرسال الرمز', callback_data: 'resend_otp' }]] },
      });
    } catch (e) {
      session.activityReason=e.status===429?'rate_limited':'otp_send_failed';await this.send(chatId,otpErrorMessage(e,true));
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
  const {Manager,serviceKey}=require('./manager');
  bot.manager=new Manager({telegram,baseUrl:config.shipchatBaseUrl,key:serviceKey(config.telegramToken)});
  let stopping=false;
  const shutdown = async () => {
    if(stopping)return;stopping=true;
    console.log('[bot] Shutting down; finishing active work.');
    if(!await bot.drain())console.error('[bot] Stop deadline reached; persisted jobs will resume.');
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
