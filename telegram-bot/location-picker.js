'use strict';
const { randomBytes } = require('node:crypto');
const { STAGES } = require('./session');
const { sanitizeFields } = require('./agent');

const PAGE_SIZE = 8;
const FIELDS = {
  senderCity: {label:'مدينة المرسل', city:true, side:'s', id:'senderCityId'},
  senderDistrict: {label:'حي المرسل', city:false, side:'s', id:'senderDistrictId', parent:'senderCityId'},
  city: {label:'مدينة المستلم', city:true, side:'r', id:'cityId'},
  district: {label:'حي المستلم', city:false, side:'r', id:'districtId', parent:'cityId'},
};
const editable = session => !session.orderId && [STAGES.COLLECTING, STAGES.REVIEW, STAGES.NEEDS_CITY, STAGES.NEEDS_DISTRICT].includes(session.stage);
function menu(group) {
  const rows=[
    [{text:'📍 مدينة المرسل',callback_data:'loc:senderCity'},{text:'حي المرسل',callback_data:'loc:senderDistrict'}],
    [{text:'📍 مدينة المستلم',callback_data:'loc:city'},{text:'حي المستلم',callback_data:'loc:district'}],
    [{text:'عنوان مرسل محفوظ',callback_data:'saved:s'},{text:'عنوان مستلم محفوظ',callback_data:'saved:r'}],
  ];
  if (group==='sender') return {reply_markup:{inline_keyboard:[rows[0],[rows[2][0]]]}};
  if (group==='recipient') return {reply_markup:{inline_keyboard:[rows[1],[rows[2][1]]]}};
  if (group==='shipment') return {reply_markup:{inline_keyboard:[[{text:'تعديل العناوين',callback_data:'locations'}]]}};
  return {reply_markup:{inline_keyboard:rows}};
}

class LocationPicker {
  constructor(bot) { this.bot = bot; }

  async open(chatId, session, field, query = '') {
    const spec = FIELDS[field];
    if (!spec || !editable(session)) return this.bot.send(chatId, 'تعديل العنوان متاح قبل إنشاء الطلب. لطلب جديد أرسل /start.');
    if (!spec.city && !session.fields[spec.parent]) {
      return this.open(chatId, session, spec.side === 's' ? 'senderCity' : 'city');
    }
    // Enter search mode even on a cold-cache/network failure so retry text
    // is handled as a search, never as a customer name/address by the model.
    const choice = {field, query:String(query).trim().slice(0,80), options:[], page:0, cityId:spec.city ? null : session.fields[spec.parent], previousCityId:spec.city ? session.fields[spec.id] : null};
    session.pendingChoice = choice;
    session.stage = spec.city ? STAGES.NEEDS_CITY : STAGES.NEEDS_DISTRICT;
    try {
      const catalog = this.bot.catalogFor(chatId);
      choice.options = spec.city ? await catalog.searchCities(choice.query) : await catalog.searchDistricts(choice.cityId, choice.query);
      choice.options = choice.options.filter(item => item.name && Number(item.id) > 0);
      await this.render(chatId, session);
    } catch {
      await this.render(chatId, session, 'تعذر تحميل القائمة الآن. اضغط «تحديث» أو أعد البحث بعد قليل.');
    }
  }

  async render(chatId, session, error = '') {
    const p = session.pendingChoice;
    p.token = randomBytes(6).toString('hex');
    const spec = FIELDS[p.field];
    const title = spec?.label || (p.side === 's' ? 'عنوان المرسل المحفوظ' : 'عنوان المستلم المحفوظ');
    const totalPages = Math.max(1,Math.ceil(p.options.length/PAGE_SIZE));
    p.page = Math.max(0,Math.min(p.page,totalPages-1));
    const start = p.page*PAGE_SIZE;
    const prefix = `pick:${p.token}`;
    const buttons = p.options.slice(start,start+PAGE_SIZE).map((item,index)=>[{
      text: String(p.saved ? `${item.isDefault ? '⭐ ' : ''}${item.label} — ${item.city}` : item.name).slice(0,60),
      callback_data:`${prefix}:item:${start+index}`,
    }]);
    const nav = [];
    if (p.page>0) nav.push({text:'السابق',callback_data:`${prefix}:page:${p.page-1}`});
    if (p.page+1<totalPages) nav.push({text:'المزيد',callback_data:`${prefix}:page:${p.page+1}`});
    if (nav.length) buttons.push(nav);
    if (!p.saved) buttons.push([{text:'عرض الكل',callback_data:`${prefix}:all`},{text:'تحديث',callback_data:`${prefix}:refresh`}]);
    buttons.push([{text:'رجوع',callback_data:`${prefix}:back`}]);
    const empty = p.saved ? 'لا توجد عناوين محفوظة في حسابك. ارجع لإدخال العنوان.' : 'ما لقيت نتائج. جرّب جزءًا آخر من الاسم أو اضغط «عرض الكل».';
    const note = p.saved ? 'اختر عنوانًا من حسابك؛ تطبيقه هنا لا يعدّل العنوان المحفوظ.' : 'اكتب جزءًا من الاسم بالعربي أو الإنجليزي للبحث، ثم اختر من الأزرار.';
    await this.bot.send(chatId, `${title}${p.query ? ` — البحث: ${p.query}` : ''}\n${error || (p.options.length ? `${p.options.length} نتيجة · صفحة ${p.page+1} من ${totalPages}` : empty)}\n${note}`, {reply_markup:{inline_keyboard:buttons}});
  }

  async handle(chatId, session, query, parts) {
    const [token, action, value] = parts;
    const p = session.pendingChoice;
    if (!editable(session) || !p || p.token !== token) {
      return this.bot.telegram.answerCallbackQuery(query.id,'انتهت صلاحية هذه الأزرار؛ استخدم أحدث قائمة.');
    }
    await this.bot.telegram.answerCallbackQuery(query.id);
    if (action === 'back') {
      session.pendingChoice = null;
      session.stage = STAGES.COLLECTING;
      if (session.isComplete()) return this.bot.showReview(chatId,session);
      return this.bot.promptMissing(chatId,session);
    }
    if (action === 'page') {
      const page = Number(value);
      if (Number.isInteger(page) && page>=0 && page*PAGE_SIZE<p.options.length) p.page=page;
      return this.render(chatId,session);
    }
    if (!p.saved && ['all','refresh'].includes(action)) {
      if (action === 'refresh') {
        const catalog = this.bot.catalogFor(chatId);
        if (FIELDS[p.field].city) catalog.cities=null;
        else catalog.districts.delete(Number(p.cityId));
      }
      return this.open(chatId,session,p.field,action==='all' ? '' : p.query);
    }
    const index = Number(value);
    if (action!=='item' || !Number.isInteger(index) || index<p.page*PAGE_SIZE || index>=(p.page+1)*PAGE_SIZE || !p.options[index]) return;
    if (p.saved) return this.applySaved(chatId,session,p.options[index]);
    const spec=FIELDS[p.field], f=session.fields, item=p.options[index];
    if (!spec.city && Number(f[spec.parent])!==Number(p.cityId)) return this.open(chatId,session,p.field);
    const changed = Number(f[spec.id])!==Number(item.id);
    f[p.field]=item.name;
    f[spec.id]=Number(item.id);
    if (spec.side==='s') { delete f.senderAddressId; delete f.senderAddressVersion; f.senderShortCode=''; }
    else f.shortCode='';
    if (spec.city && changed) {
      const district=spec.side==='s' ? 'senderDistrict' : 'district';
      // Keep an extracted district name for a first city selection, but
      // discard the previous city's district when editing an existing city.
      if (p.previousCityId) f[district]='';
      f[`${district}Id`]=null;
    }
    session.pendingChoice=null;
    session.stage=STAGES.COLLECTING;
    await this.bot.telegram.editMessageText(chatId,query.message.message_id,`✅ ${spec.label}: ${item.name}`).catch(()=>{});
    if (spec.city) return this.open(chatId,session,spec.side==='s' ? 'senderDistrict' : 'district', f[spec.side==='s' ? 'senderDistrict' : 'district']);
    return this.resume(chatId,session);
  }

  async resume(chatId, session) {
    if (!await this.bot.resolveGeography(chatId,session)) return;
    if (session.isComplete()) return this.bot.showReview(chatId,session);
    return this.bot.promptMissing(chatId,session);
  }

  async saved(chatId, session, side) {
    if (!['s','r'].includes(side) || !editable(session)) return this.bot.send(chatId,'اختر العنوان قبل إنشاء الطلب.');
    const client=this.bot.clientFor(chatId);
    const auth=await client.customerSession();
    if (!auth.authenticated) {
      session.pendingChoice=null;
      session.stage=STAGES.COLLECTING;
      return this.bot.send(chatId,'العناوين المحفوظة خاصة بحسابك. تحقق من جوالك أولًا لعرضها.',{reply_markup:{inline_keyboard:[[{text:'تحقق من الجوال لعرض عناويني',callback_data:`login-address:${side}`}],[{text:'إدخال العنوان يدويًا',callback_data:'locations'}]]}});
    }
    const result=await client.getAddresses();
    session.pendingChoice={saved:true,side,options:result.addresses || [],page:0};
    session.stage=STAGES.NEEDS_CITY;
    return this.render(chatId,session);
  }

  async applySaved(chatId, session, selected) {
    const side=session.pendingChoice.side;
    const result=await this.bot.clientFor(chatId).getAddresses();
    const current=(result.addresses || []).find(item=>item.id===selected.id);
    if (!current || current.version!==selected.version) {
      await this.bot.send(chatId,'تغير العنوان المحفوظ؛ اختره من القائمة المحدثة.');
      return this.saved(chatId,session,side);
    }
    const f=session.fields;
    if (side==='s') Object.assign(f,{senderName:current.name,senderPhone:current.phone,senderCity:current.city,senderCityId:current.cityId,senderDistrict:current.district,senderDistrictId:current.districtId,senderAddress:current.address,senderShortCode:'',senderAddressId:current.id,senderAddressVersion:current.version});
    else Object.assign(f,{recipientName:current.name,recipientPhone:current.phone,city:current.city,cityId:current.cityId,district:current.district,districtId:current.districtId,address:current.address,shortCode:''});
    session.pendingChoice=null;
    session.stage=STAGES.COLLECTING;
    await this.bot.send(chatId,`تم اختيار العنوان: ${current.label}.`);
    return this.resume(chatId,session);
  }

  async login(chatId, session, side) {
    if (!editable(session) || !['s','r'].includes(side)) return;
    session.pendingChoice=null;
    session.verificationPurpose=`saved:${side}`;
    session.stage=STAGES.ACCOUNT_PHONE;
    await this.bot.send(chatId,'اكتب جوال حسابك بصيغة 05xxxxxxxx. سنرسل رمز تحقق لعرض عناوينك المحفوظة؛ لن يتم إنشاء طلب بهذه الخطوة.');
  }

  async phone(chatId, session, text) {
    const phone=sanitizeFields({senderPhone:text}).senderPhone;
    if (!phone) return this.bot.send(chatId,'اكتب رقم جوال سعودي صحيح بصيغة 05xxxxxxxx، أو /cancel للإلغاء.');
    try {
      const sent=await this.bot.clientFor(chatId).sendOtp(phone);
      session.otpPhone=phone;
      session.challengeId=sent.challengeId;
      session.stage=STAGES.VERIFYING;
      await this.bot.send(chatId,'أرسلنا رمز التحقق. اكتب الرمز لعرض عناوين حسابك المحفوظة.');
    } catch {
      await this.bot.send(chatId,'تعذر إرسال الرمز الآن. حاول لاحقًا أو أرسل /cancel.');
    }
  }
}
module.exports={LocationPicker,menu,editable,PAGE_SIZE,FIELDS};
