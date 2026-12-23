'use strict';
// Per-chat conversation state. One session per Telegram chat id, so many
// customers at once never mix. Sessions live in memory; a service restart
// drops in-flight conversations (the customer just starts again with
// /start — no order is created until the review step, so nothing is
// lost except the typed fields).

// Collect the chosen creator first; shipping field meanings never change.
const {randomBytes} = require('node:crypto');
const FIELD_GROUPS = [
  {key:'recipient', label:'بيانات المستلم', fields:['recipientName','recipientPhone','city','district','address']},
  {key:'sender', label:'بيانات المرسل', fields:['senderName','senderPhone','senderCity','senderDistrict','senderAddress']},
  {key:'shipment', label:'تفاصيل الشحنة', fields:['itemDescription','weightKg','orderTotal']},
];
const STEPS = [
  {key:'recipientContact', group:'recipient', fields:['recipientName','recipientPhone']},
  {key:'city', group:'recipient', fields:['city']},
  {key:'district', group:'recipient', fields:['district']},
  {key:'address', group:'recipient', fields:['address']},
  {key:'senderContact', group:'sender', fields:['senderName','senderPhone']},
  {key:'senderCity', group:'sender', fields:['senderCity']},
  {key:'senderDistrict', group:'sender', fields:['senderDistrict']},
  {key:'senderAddress', group:'sender', fields:['senderAddress']},
  {key:'itemDescription', group:'shipment', fields:['itemDescription']},
  {key:'weightKg', group:'shipment', fields:['weightKg']},
  {key:'orderTotal', group:'shipment', fields:['orderTotal']},
];

const FIELD_LABELS = {
  senderName: 'اسم المرسل',
  senderPhone: 'جوال المرسل',
  senderCity: 'مدينة المرسل',
  senderDistrict: 'حي المرسل',
  senderAddress: 'عنوان المرسل',
  recipientName: 'اسم المستلم',
  recipientPhone: 'جوال المستلم',
  city: 'مدينة الوصول',
  district: 'حي الوصول',
  address: 'عنوان الوصول',
  itemDescription: 'وصف الشحنة',
  orderTotal: 'قيمة الشحنة',
  weightKg: 'الوزن',
};

// Stages of one order conversation.
const STAGES = {
  CHOOSING_ROLE: 'choosing_role', // explicit sender/recipient choice
  COLLECTING: 'collecting', // gathering fields with the AI agent
  NEEDS_CITY: 'needs_city', // a city name needs disambiguation (buttons)
  NEEDS_DISTRICT: 'needs_district', // a district name needs disambiguation
  REVIEW: 'review', // summary shown, waiting for confirm
  VERIFYING: 'verifying', // SMS OTP in progress
  ACCOUNT_PHONE: 'account_phone', // phone for saved-address sign-in
  CHOOSING_CARRIER: 'choosing_carrier', // carrier buttons shown
  AWAITING_PAYMENT: 'awaiting_payment', // payment link sent, watching
  DONE: 'done', // waybill delivered
};

const SHIPMENT_TYPES = ['normal', 'cold', 'quick'];
const SHIPMENT_TYPE_LABELS = { normal: 'عادي', cold: 'مبرد', quick: 'سريع' };

class Session {
  constructor(chatId) {
    this.chatId = chatId;
    this.stage = STAGES.CHOOSING_ROLE;
    this.creatorRole = null;
    this.brokerPhone = null;
    this.roleToken = randomBytes(6).toString('hex');
    this.fields = {
      senderName: '',
      senderPhone: '',
      senderCity: '',
      senderCityId: null,
      senderDistrict: '',
      senderDistrictId: null,
      senderAddress: '',
      senderShortCode: '',
      recipientName: '',
      recipientPhone: '',
      city: '',
      cityId: null,
      district: '',
      districtId: null,
      address: '',
      shortCode: '',
      itemDescription: '',
      orderTotal: null,
      weightKg: null,
      noOfBox: 1,
      shipmentType: 'normal',
    };
    // Disambiguation context: {kind: 'senderCity'|'city'|'senderDistrict'|'district', options: [...]}
    this.pendingChoice = null;
    this.editing = false;
    this.orderId = null;
    this.orderNumber = null;
    this.idempotencyKey = null;
    this.couriers = [];
    this.selectedCourier = null;
    this.invoiceId = null;
    this.paymentUrl = null;
    this.checkoutUrl = null;
    this.challengeId = null;
    this.otpPhone = null;
    this.verificationPurpose = 'order';
    this.creatorVerifiedPhone = null;
    this.creatorProfile = null;
    this.otpSends=0;this.otpAttempts=0;this.activityReason='';
    this.paymentPolls = 0;
    this.paymentWatchTimer = null;
    // True once the bot told the customer their payment was received
    // and the waybill is being issued (sent once per order).
    this.paymentAcked = false;
    this.updatedAt = Date.now();
    this.history = [];
    this.undo = [];
    this.workspace = null;
    this.preferred = null;
    this.journeyId = null;
    this.historyLogin = null;
    this.nameSuggestion = null;
    this.phoneSuggestion = null;
    this.identitySuggestion = null;
    this.accountPhoneSuggestion = null;
  }

  touch() {
    this.updatedAt = Date.now();
  }

  chooseRole(role) {
    if (this.stage !== STAGES.CHOOSING_ROLE || !['sender','recipient','broker'].includes(role) || this.orderId) return false;
    this.creatorRole = role;
    this.stage = STAGES.COLLECTING;
    return true;
  }

  creatorPhone() {
    return this.creatorRole === 'broker' ? this.brokerPhone : this.creatorRole === 'sender' ? this.fields.senderPhone : this.creatorRole === 'recipient' ? this.fields.recipientPhone : null;
  }

  orderedGroups() {
    return ['sender','broker'].includes(this.creatorRole) ? [FIELD_GROUPS[1],FIELD_GROUPS[0],FIELD_GROUPS[2]] : FIELD_GROUPS;
  }

  // Fields the bot still needs (labels, in collection order).
  missingFields() {
    const missing = [];
    for (const group of this.orderedGroups()) {
      for (const field of group.fields) {
        // Branch drop-off (owner rule, 2026-12-12): the sender hands the
        // shipment to the carrier branch himself, so his district alone
        // is his address — a detailed sender street address is required
        // only when no district is known yet.
        if (field === 'senderAddress' && this.fields.senderDistrict) continue;
        const value = this.fields[field];
        const idField = {senderCity:'senderCityId', senderDistrict:'senderDistrictId', city:'cityId', district:'districtId'}[field];
        if (value === '' || value === null || value === undefined || (idField && !this.fields[idField])) missing.push(field);
      }
    }
    return missing;
  }

  // Next group that still has missing fields, or null when complete.
  nextMissingGroup() {
    const missing = this.missingFields();
    for (const group of this.orderedGroups()) {
      if (group.fields.some(f => missing.includes(f))) return group;
    }
    return null;
  }

  nextStep() {
    const missing = this.missingFields();
    if (!this.creatorRole) return null;
    const ordered = this.orderedGroups().flatMap(group => STEPS.filter(step => step.group === group.key));
    return ordered.find(step => step.fields.some(field => missing.includes(field))) || null;
  }

  isComplete() {
    return !!this.creatorRole && (this.creatorRole!=='broker'||!!this.brokerPhone) && this.missingFields().length === 0;
  }

  // True when nothing has happened in this conversation yet: fresh
  // fields, no history, no order. The restart-resume path only ever
  // touches such sessions — a live conversation is never clobbered.
  isUntouched() {
    if (this.stage !== STAGES.CHOOSING_ROLE || this.creatorRole || this.orderId) return false;
    if ((this.history || []).length > 0 || this.pendingChoice) return false;
    const fresh = new Session(this.chatId);
    return JSON.stringify(this.fields) === JSON.stringify(fresh.fields);
  }

  // Plain-text summary for the review step. Prices are NOT here — the
  // customer picks the carrier (and sees its price) in the next step.
  summary() {
    const f = this.fields;
    const lines = [
      '📦 تأكيد بيانات الشحنة:',
      `أنت ${this.creatorRole === 'broker' ? 'وسيط شحن' : this.creatorRole === 'sender' ? 'المرسل' : 'المستلم'} — جوال صاحب الطلب: ${this.creatorPhone() || ''}`,
      '',
      `المرسل: ${f.senderName} — ${f.senderPhone}`,
      `من: ${f.senderCity}، ${/^حي\s/.test(f.senderDistrict)?f.senderDistrict:'حي '+f.senderDistrict}`,
      `عنوان المرسل: ${f.senderAddress || f.senderDistrict}`,
      '',
      `المستلم: ${f.recipientName} — ${f.recipientPhone}`,
      `إلى: ${f.city}، ${/^حي\s/.test(f.district)?f.district:'حي '+f.district}`,
      `عنوان التوصيل: ${f.address}`,
      '',
      `الشحنة: ${f.itemDescription}`,
      `الوزن: ${f.weightKg} كغ`,
      `قيمة الشحنة: ${f.orderTotal} ريال`,
      `النوع: ${SHIPMENT_TYPE_LABELS[f.shipmentType] || 'عادي'}`,
      `عدد الصناديق: ${f.noOfBox}`,
    ];
    return lines.join('\n');
  }

  // Body for POST /api/orders, exactly the website's field names.
  orderBody() {
    const f = this.fields;
    return {
      creatorRole: this.creatorRole,
      senderName: f.senderName,
      senderPhone: f.senderPhone,
      senderCityId: f.senderCityId,
      senderDistrictId: f.senderDistrictId,
      senderCity: f.senderCity,
      senderDistrict: f.senderDistrict,
      // No detailed sender address given: the district name is the
      // sender address (branch drop-off — see missingFields).
      senderAddress: f.senderAddress || f.senderDistrict,
      recipientName: f.recipientName,
      recipientPhone: f.recipientPhone,
      cityId: f.cityId,
      districtId: f.districtId,
      city: f.city,
      district: f.district,
      address: f.address,
      itemDescription: f.itemDescription,
      orderTotal: f.orderTotal,
      weightKg: f.weightKg,
      noOfBox: f.noOfBox,
      shipmentType: f.shipmentType,
      ...(f.senderAddressId ? {senderAddressId: f.senderAddressId, senderAddressVersion: f.senderAddressVersion} : {}),
    };
  }

  resetForNewOrder() {
    this.stopPaymentWatch();
    const chatId = this.chatId;
    const fresh = new Session(chatId);
    Object.assign(this, fresh);
  }

  stopPaymentWatch() {
    if (this.paymentWatchTimer) {
      if (this.paymentWatchTimer !== true) clearInterval(this.paymentWatchTimer);
      this.paymentWatchTimer = null;
    }
  }
}

module.exports = { Session, STAGES, FIELD_GROUPS, FIELD_LABELS, SHIPMENT_TYPES, SHIPMENT_TYPE_LABELS };
