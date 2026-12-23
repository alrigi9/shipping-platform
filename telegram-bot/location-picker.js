'use strict';
const { randomBytes } = require('node:crypto');
const { STAGES } = require('./session');
const { sanitizeFields } = require('./agent');
const {otpErrorMessage}=require('./shipchat');

const PAGE_SIZE = 8;
const FIELDS = {
  senderCity: {label:'مدينة المرسل', city:true, side:'s', id:'senderCityId'},
  senderDistrict: {label:'حي المرسل', city:false, side:'s', id:'senderDistrictId', parent:'senderCityId'},
  city: {label:'مدينة المستلم', city:true, side:'r', id:'cityId'},
  district: {label:'حي المستلم', city:false, side:'r', id:'districtId', parent:'cityId'},
};
const editable = session => !session.orderId && [STAGES.COLLECTING, STAGES.REVIEW, STAGES.NEEDS_CITY, STAGES.NEEDS_DISTRICT].includes(session.stage);
function menu(field) {
  const keys = field === 'edit' ? ['city','district','senderCity','senderDistrict'] : FIELDS[field] ? [field] : [];
  return {reply_markup:{inline_keyboard:keys.map(key=>[{text:FIELDS[key].label,callback_data:`loc:${key}`}])}};
}

class LocationPicker {
  constructor(bot) { this.bot = bot; }
  savedButton(session){const group=session.nextStep()?.group;if(!['sender','recipient'].includes(group))return [];return [[{text:group==='sender'?'مستودعاتي وعناويني — للمرسل':'عناويني المحفوظة — للمستلم',callback_data:`address:${session.roleToken}:${group==='sender'?'s':'r'}`}]];}


  async start(chatId,session,user={}){
    const role=session.creatorRole,side=role==='recipient'?'r':'s';
    const display=[user.first_name,user.last_name].filter(v=>typeof v==='string').join(' ');
    const name=sanitizeFields({senderName:this.bot.telegram.capabilities?.channel==='instagram'?require('./instagram-ui').suggestedName(display):display}).senderName;
    session.nameSuggestion=role!=='broker'&&name?{name,role,token:randomBytes(6).toString('hex')}:null;
    const shared=this.bot.sharedPhone.get(chatId);
    session.phoneSuggestion=role!=='broker'&&shared?{phone:shared,role,token:randomBytes(6).toString('hex')}:null;
    try{
      const client=this.bot.clientFor(chatId),auth=await client.customerSession();
      if(auth.authenticated){
        this.bot.accounts.remember(chatId,client,auth);
        const phone=sanitizeFields({senderPhone:auth.phone}).senderPhone;
        if(role!=='broker'&&phone)session.phoneSuggestion={phone,role,token:randomBytes(6).toString('hex')};
        const result=await client.getAddresses(),preferred=(result.addresses||[]).find(a=>a.isDefault);
        if(preferred){session.pendingChoice={saved:true,suggested:true,side,options:[preferred],page:0};session.stage=STAGES.NEEDS_CITY;return this.render(chatId,session);}
      }
    }catch{await this.bot.send(chatId,'تعذر تحميل عناوينك الآن. يمكنك إعادة المحاولة من زر مستودعاتي وعناويني أو إدخال بياناتك.');}
    return this.manualStart(chatId,session);
  }
  async manualStart(chatId,session){
    const p=session.nameSuggestion,role=session.creatorRole,phone=session.phoneSuggestion;
    if(p&&phone&&p.role===role&&phone.role===role&&role!=='broker'&&session.nextStep()?.key===role+'Contact'&&!session.fields[role==='sender'?'senderName':'recipientName']&&!session.fields[role==='sender'?'senderPhone':'recipientPhone']){
      const token=randomBytes(6).toString('hex');session.identitySuggestion={token,role,name:p.name,phone:phone.phone};
      return this.bot.send(chatId,`نستخدم هذه البيانات للشحنة؟\nالاسم: ${p.name}\nالجوال: ينتهي بـ ${phone.phone.slice(-4)}`,{reply_markup:{inline_keyboard:[[{text:'استخدم بياناتي',callback_data:`identity:${token}:use`},{text:'تعديل البيانات',callback_data:`identity:${token}:edit`}],...this.savedButton(session)]}});
    }
    if(p&&p.role===role&&!session.fields[role==='sender'?'senderName':'recipientName'])return this.bot.send(chatId,`اسمك في حسابك: ${p.name}\nنستخدمه على البوليصة؟ تقدر تعدّله.`,{reply_markup:{inline_keyboard:[[{text:'استخدم هذا الاسم',callback_data:`name:${p.token}:use`},{text:'تعديل الاسم',callback_data:`name:${p.token}:edit`}],...this.savedButton(session)]}});
    if(role!=='broker'&&session.creatorVerifiedPhone)return this.bot.send(chatId,`جوالك المتحقق ينتهي بـ ${session.creatorVerifiedPhone.slice(-4)}. نبدأ ببياناتك بصفتك ${role==='sender'?'المرسل':'المستلم'}: أرسل اسمك، أو اختر عنوانًا محفوظًا.`,{reply_markup:{inline_keyboard:this.savedButton(session)}});
    return this.bot.send(chatId,`${role==='broker'?'تم التحقق من حساب الوسيط. نبدأ ببيانات المرسل الفعلي':`نبدأ ببياناتك بصفتك ${role==='sender'?'المرسل':'المستلم'}`}. اختر من مستودعاتك وعناوينك المحفوظة، أو أرسل ${role==='broker'?'اسم المرسل وجواله':'اسمك وجوالك'}.\n${role==='broker'?'الطلب والبوليصة يتبعان حسابك أنت.':'إذا احتجنا تحققًا، سيصلك الرمز أنت.'}`,{reply_markup:{keyboard:[[{text:'مستودعاتي وعناويني'}],[{text:'مشاركة جوالي',request_contact:true}],[{text:'الرئيسية'}]],resize_keyboard:true,one_time_keyboard:true}});
  }
  async confirmName(chatId,session,token,action){
    const p=session.nameSuggestion,role=session.creatorRole,key=role==='sender'?'senderName':'recipientName';
    if(!editable(session)||session.pendingChoice||!p||p.token!==token||p.role!==role||session.nextStep()?.key!==role+'Contact'||session.fields[key]||!['use','edit'].includes(action))return this.bot.send(chatId,'استخدم الخيارات في الخطوة الحالية.');
    session.nameSuggestion=null;session.pendingChoice=null;
    if(action==='use')session.fields[key]=p.name;
    await this.bot.send(chatId,action==='use'?`تم اختيار الاسم: ${p.name}.`:'اكتب الاسم الذي تريده على الشحنة.',{reply_markup:{keyboard:[[{text:'مشاركة جوالي',request_contact:true}],[{text:'الرئيسية'}]],resize_keyboard:true,one_time_keyboard:true}});
    if(action==='use')return this.resume(chatId,session);
  }

  async confirmIdentity(chatId,session,token,action){
    const p=session.identitySuggestion,role=session.creatorRole,prefix=role==='sender'?'sender':'recipient';
    if(!editable(session)||session.pendingChoice||!p||p.token!==token||p.role!==role||role==='broker'||session.nextStep()?.key!==role+'Contact'||session.fields[prefix+'Name']||session.fields[prefix+'Phone']||!['use','edit'].includes(action))return this.bot.send(chatId,'استخدم الخيارات في الخطوة الحالية.');
    session.identitySuggestion=null;session.nameSuggestion=null;session.phoneSuggestion=null;
    if(action==='use')return this.bot.handleContact(chatId,session,p.phone,{first_name:p.name});
    return this.bot.send(chatId,'أرسل الاسم والجوال اللذين تريدهما للشحنة، في رسالة واحدة أو كلًّا على حدة.',{reply_markup:{keyboard:[[{text:'مشاركة جوالي',request_contact:true}],[{text:'الرئيسية'}]],resize_keyboard:true,one_time_keyboard:true}});
  }

  async accountPhonePrompt(chatId,session,purpose,text){
    const phone=this.bot.sharedPhone.get(chatId);
    session.accountPhoneSuggestion=phone?{phone,purpose,token:randomBytes(6).toString('hex')}:null;
    if(!phone)return this.bot.send(chatId,text,{reply_markup:{keyboard:[[{text:'مشاركة جوالي',request_contact:true}],[{text:'الرئيسية'}]],resize_keyboard:true,one_time_keyboard:true}});
    const p=session.accountPhoneSuggestion;
    return this.bot.send(chatId,`نرسل رمز التحقق إلى جوالك المنتهي بـ ${phone.slice(-4)}؟`,{reply_markup:{inline_keyboard:[[{text:'استخدم رقمي',callback_data:`accountphone:${p.token}:use`},{text:'رقم آخر',callback_data:`accountphone:${p.token}:edit`}]]}});
  }
  async confirmAccountPhone(chatId,session,token,action){
    const p=session.accountPhoneSuggestion;
    if(!p||p.token!==token||!['use','edit'].includes(action)||(p.purpose==='history'?session.historyLogin?.phase!=='phone':session.stage!==STAGES.ACCOUNT_PHONE||session.verificationPurpose!==p.purpose))return this.bot.send(chatId,'انتهى هذا الاختيار؛ تابع من أحدث رسالة.');
    session.accountPhoneSuggestion=null;
    if(action==='edit')return this.bot.send(chatId,'اكتب جوال حسابك، أو شاركه من الزر.',{reply_markup:{keyboard:[[{text:'مشاركة جوالي',request_contact:true}],[{text:'الرئيسية'}]],resize_keyboard:true,one_time_keyboard:true}});
    if(p.purpose==='history')return this.bot.experience.loginInput(chatId,session,p.phone);
    if(['broker','creator'].includes(p.purpose))return this.bot.brokerPhoneInput(chatId,session,p.phone);
    return this.phone(chatId,session,p.phone);
  }

  async offerPhone(chatId,session){
    const p=session.phoneSuggestion,role=session.creatorRole;
    if(!p||p.role!==role||role==='broker'||session.nextStep()?.key!==role+'Contact'||!session.fields[role==='sender'?'senderName':'recipientName']||session.fields[role==='sender'?'senderPhone':'recipientPhone'])return false;
    await this.bot.send(chatId,`نستخدم جوالك المنتهي بـ ${p.phone.slice(-4)}؟`,{reply_markup:{inline_keyboard:[[{text:'استخدم رقمي',callback_data:`phone:${p.token}:use`},{text:'رقم آخر',callback_data:`phone:${p.token}:edit`}],...this.savedButton(session)]}});
    return true;
  }
  async confirmPhone(chatId,session,token,action){
    const p=session.phoneSuggestion,role=session.creatorRole,key=role==='sender'?'senderPhone':'recipientPhone';
    if(!editable(session)||session.pendingChoice||!p||p.token!==token||p.role!==role||role==='broker'||session.nextStep()?.key!==role+'Contact'||session.fields[key]||!['use','edit'].includes(action))return this.bot.send(chatId,'استخدم الخيارات في الخطوة الحالية.');
    session.phoneSuggestion=null;
    if(action==='use')return this.bot.handleContact(chatId,session,p.phone);
    this.bot.sharedPhone.forget(chatId);
    return this.bot.send(chatId,'اكتب رقم الجوال الذي تريده لهذه الشحنة، أو شارك جوالك.',{reply_markup:{keyboard:[[{text:'مشاركة جوالي',request_contact:true}],[{text:'الرئيسية'}]],resize_keyboard:true,one_time_keyboard:true}});
  }

  async open(chatId, session, field, query = '') {
    const spec = FIELDS[field];
    if (!spec || !editable(session)) return this.bot.send(chatId, 'تعديل العنوان متاح قبل إنشاء الطلب. لطلب جديد أرسل /start.');
    // Old global menu buttons must not skip the contact step or switch sides.
    if (!session.editing && session.nextStep()?.key !== field) {
      if (session.pendingChoice) return this.render(chatId,session);
      return this.bot.promptMissing(chatId,session);
    }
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
      session.activityReason='catalog_unavailable';
      await this.render(chatId, session, 'تعذر تحميل القائمة الآن. اضغط «تحديث» أو أعد البحث بعد قليل.');
    }
  }

  async render(chatId, session, error = '') {
    const p = session.pendingChoice;
    p.token = randomBytes(6).toString('hex');
    const spec = FIELDS[p.field];
    const title = spec?.label || (p.side === 's' ? 'مستودعاتي وعناويني — عنوان المرسل' : 'عناويني المحفوظة — عنوان المستلم');
    const totalPages = Math.max(1,Math.ceil(p.options.length/PAGE_SIZE));
    p.page = Math.max(0,Math.min(p.page,totalPages-1));
    const start = p.page*PAGE_SIZE;
    const prefix = `pick:${p.token}`;
    if(p.suggested){const a=p.options[0];return this.bot.send(chatId,`تستخدم عنوانك المحفوظ «${a.label}»؟\n${a.city} — ${a.district}\nسيُستخدم عنوانًا ${p.side==='s'?'للمرسل':'للمستلم'}.`,{reply_markup:{inline_keyboard:[[{text:'استخدم العنوان',callback_data:`${prefix}:item:0`}],[{text:'اختر عنوانًا آخر',callback_data:`${prefix}:other`},{text:'عنوان جديد',callback_data:`${prefix}:back`}]]}});}
    const buttons = p.options.slice(start,start+PAGE_SIZE).map((item,index)=>[{
      text: String(p.saved ? `${item.isDefault ? '⭐ ' : ''}${item.label} — ${item.city}` : item.name).slice(0,60),
      callback_data:`${prefix}:item:${start+index}`,
    }]);
    const nav = [];
    if (p.page>0) nav.push({text:'السابق',callback_data:`${prefix}:page:${p.page-1}`});
    if (p.page+1<totalPages) nav.push({text:'المزيد',callback_data:`${prefix}:page:${p.page+1}`});
    if (nav.length) buttons.push(nav);
    if (!p.saved) buttons.push([{text:'عرض الكل',callback_data:`${prefix}:all`},{text:'تحديث',callback_data:`${prefix}:refresh`}]);
    buttons.push([{text:p.saved?'إدخال عنوان جديد':'رجوع',callback_data:`${prefix}:back`}]);
    const empty = p.saved ? 'لا توجد مستودعات أو عناوين محفوظة في حسابك بعد. اختر إدخال عنوان جديد.' : 'ما لقيت نتائج. جرّب جزءًا آخر من الاسم أو اضغط «عرض الكل».';
    const note = p.saved ? 'اختر عنوانًا من حسابك؛ تطبيقه هنا لا يعدّل العنوان المحفوظ.' : 'اختر من الأزرار أو اكتب الاسم للبحث.';
    await this.bot.send(chatId, `${title}${p.query ? ` — البحث: ${p.query}` : ''}\n${error || (p.options.length ? (p.page ? `صفحة ${p.page+1}` : '') : empty)}\n${note}`, {reply_markup:{inline_keyboard:buttons}});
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
      if(p.suggested)return this.manualStart(chatId,session);
      if (session.isComplete()) return this.bot.showReview(chatId,session);
      return this.bot.promptMissing(chatId,session);
    }
    if(p.suggested&&action==='other')return this.saved(chatId,session,p.side);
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
    if (spec.city) {
      const districtField = spec.side==='s' ? 'senderDistrict' : 'district';
      // A district name the customer already wrote that exactly matches
      // one district of the just-picked city is accepted directly too
      // (owner rule, 2026-12-12) — no second picker.
      if (f[districtField] && await this.bot.resolveTextGeography(chatId,session,districtField)) return this.resume(chatId,session);
      // Recipient district fallback (owner rule, 2026-12-12): a stored
      // recipient district name that matches nothing in the just-picked
      // city must not open the district picker — continue instead.
      if (spec.side==='r' && f.district && await this.bot.recipientDistrictFallback(chatId,session)) return this.resume(chatId,session);
      return this.open(chatId,session,districtField, f[districtField]);
    }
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
      return this.bot.send(chatId,'العناوين المحفوظة خاصة بحسابك. تحقق من جوالك أولًا لعرضها.',{reply_markup:{inline_keyboard:[[{text:'تحقق من الجوال لعرض عناويني',callback_data:`address:${session.roleToken}:${side}:login`}],[{text:'إدخال العنوان يدويًا',callback_data:'locations'}]]}});
    }
    this.bot.accounts.remember(chatId,client,auth);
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
    const auth=await this.bot.clientFor(chatId).customerSession();if(auth.authenticated)return this.saved(chatId,session,side);
    session.pendingChoice=null;
    session.verificationPurpose=`saved:${side}`;
    session.stage=STAGES.ACCOUNT_PHONE;
    return this.accountPhonePrompt(chatId,session,session.verificationPurpose,'اكتب جوال حسابك بصيغة 05xxxxxxxx. سنرسل رمز تحقق لعرض عناوينك المحفوظة؛ لن يتم إنشاء طلب بهذه الخطوة.');
  }

  async phone(chatId, session, text) {
    session.accountPhoneSuggestion=null;
    const phone=sanitizeFields({senderPhone:text}).senderPhone;
    if (!phone) return this.bot.send(chatId,'اكتب رقم جوال سعودي صحيح بصيغة 05xxxxxxxx، أو /cancel للإلغاء.');
    try {
      const client=this.bot.clientFor(chatId),sent=await client.sendOtp(phone);
      if(sent.authenticated&&sanitizeFields({senderPhone:sent.phone}).senderPhone===phone){session.stage=STAGES.COLLECTING;return this.saved(chatId,session,session.verificationPurpose.split(':')[1]);}
      session.otpPhone=phone;
      if(!sent.challengeId)throw new Error('Missing challenge');session.otpSends++;session.challengeId=sent.challengeId;
      session.stage=STAGES.VERIFYING;
      await this.bot.send(chatId,'أرسلنا رمز التحقق. اكتب الرمز لعرض عناوين حسابك المحفوظة.');
    } catch(e) {
      session.activityReason=e.status===429?'rate_limited':'otp_send_failed';await this.bot.send(chatId,otpErrorMessage(e,true));
    }
  }
}
module.exports={LocationPicker,menu,editable,PAGE_SIZE,FIELDS};
