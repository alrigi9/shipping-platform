'use strict';
const crypto=require('node:crypto');
const {STAGES}=require('./session');
const {sanitizeFields}=require('./agent');
const {otpErrorMessage}=require('./shipchat');
const {loadPendingPayments,savePendingPayments}=require('./pendingPayments');
const {editable}=require('./location-picker');
const nav=()=>({reply_markup:{inline_keyboard:[[{text:'رجوع',callback_data:'flow:back'},{text:'تعديل',callback_data:'flow:edit'},{text:'الرئيسية',callback_data:'home'}]]}});
class Experience {
 constructor(bot){this.bot=bot;this.draftPath=bot.pendingPaymentsPath+'.drafts';this.supportPath=bot.pendingPaymentsPath+'.support';this.supportJobs=loadPendingPayments(this.supportPath);this.supportClients=new Map();this.authClients=new Map();}
 snapshot(s){if(!editable(s))return;s.undo=s.undo||[];s.undo.push({fields:{...s.fields},creatorRole:s.creatorRole});if(s.undo.length>16)s.undo.shift();}
 async activity(chatId,elapsed){
  if(this.bot.telegram.capabilities?.channel!=='instagram')return;
  const s=this.bot.sessionFor(chatId);s.journeyId=s.journeyId||crypto.randomUUID();
  const stages={choosing_role:'role',account_phone:'phone',verifying:'otp',review:'review',choosing_carrier:'payment',awaiting_payment:'payment',done:'done'};
  let step=(s.historyLogin?(s.historyLogin.phase==='code'?'otp':'phone'):null)||stages[s.stage]||s.pendingChoice?.field||s.nextStep()?.key||'shipment';
  if(!['role','phone','otp','senderContact','recipientContact','senderCity','senderDistrict','senderAddress','city','district','address','shipment','itemDescription','orderTotal','weightKg','review','payment','done'].includes(step))step='shipment';
  try{await this.bot.clientFor(chatId).instagramJourney?.({id:s.journeyId,conversationRef:crypto.createHash('sha256').update('instagram:'+String(chatId)).digest('hex'),stage:s.stage,step,role:s.creatorRole||null,reason:s.activityReason||'',otpSends:s.otpSends||0,otpAttempts:s.otpAttempts||0,responseMs:Math.min(3600000,Math.max(0,elapsed)),...(s.orderId?{orderId:s.orderId}:{})});}catch{/* Metrics never change order outcomes. */}
 }
 async event(chatId,stage){if(this.bot.telegram.capabilities?.channel==='instagram')return;const s=this.bot.sessionFor(chatId);s.journeyId=s.journeyId||crypto.randomUUID();try{await this.bot.clientFor(chatId).journey?.({id:s.journeyId,stage,...(s.orderId?{orderId:s.orderId}:{})});}catch{/* telemetry never changes checkout outcome */}}

 async home(chatId){
  const s=this.bot.sessionFor(chatId);s.historyLogin=null;s.accountPhoneSuggestion=null;this.authClients.delete(chatId);const draft=loadPendingPayments(this.draftPath).find(r=>String(r.chatId)===String(chatId)&&r.expiresAt>Date.now());
  const buttons=[[{text:'📦 شحنة جديدة',callback_data:'home:new'},{text:'حساب السعر',callback_data:'workspace:calculator'}],
   [{text:'طلباتي',callback_data:'home:orders'},{text:'مساعدة',callback_data:'home:help'}]];
  if(s.creatorRole&&!s.orderId)buttons.unshift([{text:'متابعة المسودة الحالية',callback_data:'flow:resume'}]);
  if(draft)buttons.push([{text:'استعادة المسودة المحفوظة',callback_data:'draft:restore'},{text:'حذف المسودة',callback_data:'draft:delete'}]);
  if(s.creatorRole&&!s.orderId)buttons.push([{text:'حفظ المسودة ساعتين',callback_data:'draft:save'}]);
  return this.bot.send(chatId,'هلا فيك في شيب شات 👋\nأنشئ شحنتك، قارن الشركات، وتابع بوليصتك من هنا.',{reply_markup:{inline_keyboard:buttons}});
 }
 progress(s){
  const step=s.nextStep();if(!step)return 'المرحلة ٤: مراجعة الشحنة';
  if(step.group==='shipment')return 'المرحلة ٣: تفاصيل الطرد';
  const first=s.creatorRole==='recipient'?'recipient':'sender';
  return `المرحلة ${step.group===first?'١':'٢'}: بيانات ${step.group==='sender'?'المرسل':'المستلم'}`;
 }
 async help(chatId){return this.bot.send(chatId,'أقدر أساعدك في إنشاء شحنة أو متابعة طلب.\nالسعر وطريقة تسليم الطرد تظهر قبل الدفع، وتصل البوليصة هنا بعد تأكيده.',{reply_markup:{inline_keyboard:[[{text:'طلب مساعدة من الإدارة',callback_data:'support:new'},{text:'ردود الإدارة',callback_data:'support:replies'}],[{text:'الرئيسية',callback_data:'home'}]]}});}
 faq(text,s){if(!/[؟?]|^(هل|كيف|وين|وش|ليش|متى)/.test(text))return null;
  if(/مندوب|البيت|بيتي|الفرع|فرع|خزان/.test(text))return s.selectedCourier?.service?.label||'طريقة التسليم تختلف حسب الشركة. ستظهر قبل الدفع: استلام من عنوان المرسل أو تسليم للفرع أو الخزانة.';
  if(/دفع|بطاق|ابل|أبل|Apple/i.test(text))return 'بعد اختيار الشركة تفتح نافذة الدفع داخل تيلجرام. بيانات البطاقة تذهب لميسّر، وتظهر البوليصة هنا بعد تأكيد الدفع.';
  if(/شرك|سعر|أسعار|اسعار/.test(text))return 'نعرض الشركات المتاحة لمسارك ووزن طردك، مع السعر النهائي وطريقة التسليم قبل الدفع.';
  if(/رمز|تحقق|كود/.test(text))return 'رمز التحقق يرسل إلى جوال صاحب الطلب الذي اخترت دوره، سواء المرسل أو المستلم أو وسيط الشحن.';
  return 'أقدر أساعدك من «مساعدة». نكمل من نفس الخطوة دون تسجيل سؤالك ضمن بيانات الشحنة.';
 }
 saveDraft(chatId){const s=this.bot.sessionFor(chatId);if(s.orderId||!s.creatorRole)return false;
  const rows=loadPendingPayments(this.draftPath).filter(r=>String(r.chatId)!==String(chatId)&&r.expiresAt>Date.now());
  rows.push({chatId,orderId:'draft',fields:sanitizeFields(s.fields),ids:Object.fromEntries(['cityId','districtId','senderCityId','senderDistrictId'].map(k=>[k,s.fields[k]])),creatorRole:s.creatorRole,preferred:s.preferred||null,updatedAt:Date.now(),expiresAt:Date.now()+7200000});savePendingPayments(this.draftPath,rows);return true;
 }
 deleteDraft(chatId){savePendingPayments(this.draftPath,loadPendingPayments(this.draftPath).filter(r=>String(r.chatId)!==String(chatId)));}
 async open(chatId,s,mode){
  if(['location','review'].includes(mode)&&!editable(s))return this.bot.send(chatId,'هذه النافذة متاحة قبل إنشاء الطلب.');
  if(mode==='calculator'&&s.orderId)return this.bot.send(chatId,'لبدء حساب جديد اختر «شحنة جديدة». طلبك الحالي يبقى في «طلباتي».');
  const nonce=crypto.randomBytes(12).toString('hex');const field=s.nextStep()?.key;
  if(mode==='location'&&!['city','district','senderCity','senderDistrict'].includes(field))return this.bot.promptMissing(chatId,s);
  if(mode==='companies'&&(s.stage!==STAGES.CHOOSING_CARRIER||!s.orderId))return this.bot.send(chatId,'أكمل بيانات الشحنة أولًا.');
  const payload={nonce,mode,...(mode==='location'?{field,cityId:s.fields[field.startsWith('sender')?'senderCityId':'cityId']} : mode==='review'?{fields:s.fields,creatorRole:s.creatorRole}:mode==='companies'?{orderId:s.orderId,preferred:s.preferred?.partnerId}: {})};
  try{const w=await this.bot.clientFor(chatId).workspace(payload);const u=new URL(w.url);if(u.protocol!=='https:'||u.hostname!=='shipchat.app'||!/^\/telegram-workspace\/[a-f0-9]{32}$/.test(u.pathname))throw new Error('Invalid workspace');
   s.workspace={nonce,mode,field,cityId:payload.cityId,role:s.creatorRole,orderId:s.orderId,expiresAt:w.expiresAt};
   return this.bot.send(chatId,'افتح النافذة، ثم أكّد اختيارك للعودة إلى المحادثة.',{reply_markup:{keyboard:[[{text:mode==='calculator'?'حاسبة الشحن':mode==='companies'?'مقارنة الشركات':mode==='review'?'مراجعة الشحنة':'البحث والاختيار',web_app:{url:w.url}}],[{text:'الرئيسية'}]],resize_keyboard:true,one_time_keyboard:true}});
  }catch{return this.bot.send(chatId,'تعذر فتح النافذة الآن. يمكنك إكمال الخطوات من أزرار المحادثة.');}
 }
 async webData(chatId,s,raw){
  let b;try{if(raw.length>4096)throw new Error();b=JSON.parse(raw);}catch{return this.bot.send(chatId,'تعذر قراءة الاختيار. افتح النافذة مجددًا.');}
  const w=s.workspace;if(!w||w.nonce!==b.nonce||w.expiresAt<Date.now()||w.role!==s.creatorRole||w.orderId!==s.orderId)return this.bot.send(chatId,'هذا الاختيار قديم. افتح نافذة جديدة للخطوة الحالية.');
  if(w.mode==='location'&&b.action==='location'&&editable(s)&&s.nextStep()?.key===w.field){
   const district=w.field.toLowerCase().includes('district'),city=s.fields[w.field.startsWith('sender')?'senderCityId':'cityId'];
   if(district&&city!==w.cityId)return this.bot.promptMissing(chatId,s);
   const list=district?await this.bot.catalogFor(chatId).loadDistricts(city):await this.bot.catalogFor(chatId).loadCities();
   const selected=list.find(c=>Number(c.id)===Number(b.id));if(!selected)return this.bot.send(chatId,'الاختيار غير متاح. اختر من القائمة الحالية.');
   this.snapshot(s);const previous=s.fields[w.field+'Id'];s.fields[w.field]=selected.name;s.fields[w.field+'Id']=Number(selected.id);
   if(!district&&previous!==Number(selected.id)){const d=w.field==='city'?'district':'senderDistrict';s.fields[d]='';s.fields[d+'Id']=null;}
   s.workspace=null;s.pendingChoice=null;return this.bot.locations.resume(chatId,s);
  }
  if(w.mode==='review'&&b.action==='review'&&editable(s)){
   const allowed=['senderName','senderPhone','senderAddress','recipientName','recipientPhone','address','itemDescription','weightKg','orderTotal'];const clean=sanitizeFields(b.fields||{}),geo={};
   if(allowed.some(k=>Object.hasOwn(b.fields||{},k)&&(!Object.hasOwn(clean,k)||clean[k]===''||clean[k]==null)))return this.bot.send(chatId,'راجع الحقول غير المكتملة وأرقام الجوال قبل اعتماد التعديل.');
   const cities=await this.bot.catalogFor(chatId).loadCities();
   for(const prefix of ['sender','']){const c=prefix?'senderCity':'city',d=prefix?'senderDistrict':'district';if(!Object.hasOwn(b.fields||{},c+'Id'))continue;
    const city=cities.find(x=>Number(x.id)===Number(b.fields[c+'Id']));if(!city)return this.bot.send(chatId,'اختر مدينة من القائمة الحالية.');
    const districts=await this.bot.catalogFor(chatId).loadDistricts(city.id),district=districts.find(x=>Number(x.id)===Number(b.fields[d+'Id']));if(!district)return this.bot.send(chatId,'اختر حيًا تابعًا للمدينة التي اخترتها.');
    geo[c]=city.name;geo[c+'Id']=Number(city.id);geo[d]=district.name;geo[d+'Id']=Number(district.id);
   }
   this.snapshot(s);for(const k of allowed)if(Object.hasOwn(clean,k))s.fields[k]=clean[k];Object.assign(s.fields,geo);delete s.fields.senderAddressId;delete s.fields.senderAddressVersion;s.workspace=null;return this.bot.promptMissing(chatId,s);
  }
  if(w.mode==='companies'&&b.action==='company'&&s.stage===STAGES.CHOOSING_CARRIER){s.workspace=null;return this.bot.handleCarrierPicked(chatId,s,String(b.partnerId),null);}
  if(w.mode==='calculator'&&b.action==='calculator'&&!s.orderId){
   const cities=await this.bot.catalogFor(chatId).loadCities(),from=cities.find(c=>Number(c.id)===Number(b.from)),to=cities.find(c=>Number(c.id)===Number(b.to));
   if(!from||!to||!Number.isFinite(b.weight)||b.weight<.1||b.weight>30)return this.bot.send(chatId,'راجع المدن والوزن من الحاسبة.');
   const quote=await this.bot.clientFor(chatId).quote(from.id,to.id,b.weight);const picked=(quote.carriers||[]).find(c=>String(c.partnerId)===String(b.partnerId));if(!picked)return this.bot.send(chatId,'العرض تغيّر. أعد حساب السعر.');
   s.fields.senderCity=from.name;s.fields.senderCityId=Number(from.id);s.fields.senderDistrict='';s.fields.senderDistrictId=null;
   s.fields.city=to.name;s.fields.cityId=Number(to.id);s.fields.district='';s.fields.districtId=null;s.fields.weightKg=b.weight;
   s.preferred={partnerId:String(picked.partnerId),priceSar:picked.priceSar};s.workspace=null;
   return s.creatorRole?this.bot.promptMissing(chatId,s):this.bot.promptRole(chatId,s);
  }
  return this.bot.send(chatId,'انتهت هذه الخطوة. تابع من أحدث رسالة.');
 }
 async orders(chatId,page=1,account=false){
  const local=account?[]:[...this.bot.delivery.jobs.values()].filter(j=>String(j.chatId)===String(chatId));let items=local,total=0;
  try{const accountClient=this.bot.clients.get(chatId)||this.bot.clientFor(chatId);const result=await accountClient.getOrders?.(account?Math.floor((page-1)/10)+1:1);total=result?.total||0;
  if(accountClient.jar&&result?.orders){for(const o of result.orders){const j=this.bot.delivery.jobs.get(o.id);if(j&&String(j.chatId)===String(chatId)&&!o.recipientOnly){j.cookies=Object.fromEntries(accountClient.jar.cookies);this.bot.delivery.clients.delete(o.id);}}this.bot.delivery.save();}
  if(result?.orders)items=[...local,...result.orders.filter(o=>!local.some(j=>j.orderId===o.id)).map(o=>({orderId:o.id,orderNumber:o.orderNumber,kind:o.state,trackingId:o.result?.trackingId}))];}catch{}
  items.sort((a,b)=>(b.createdAt||0)-(a.createdAt||0));
  if(!items.length)return this.bot.send(chatId,'لا توجد طلبات مرتبطة بهذه المحادثة أو جلستك الحالية.',{reply_markup:{inline_keyboard:[[{text:'تسجيل الدخول لطلباتي السابقة',callback_data:'account:login'}],[{text:'شحنة جديدة',callback_data:'home:new'}]]}});
  const offset=account?((page-1)%10)*5:(page-1)*5;
  for(const j of items.slice(offset,offset+5))await this.bot.send(chatId,`${j.orderNumber||j.orderId}\n${j.deliveryMessageId?'البوليصة أُرسلت':j.paymentAcked?'تم الدفع — متابعة الإصدار':j.kind==='tracking'?'الشحنة تحت المتابعة':'عرض حالة الطلب'}${j.trackingId?'\nالتتبع: '+j.trackingId:''}`,{reply_markup:{inline_keyboard:[[{text:'فتح الطلب',callback_data:`order:${j.orderId}:refresh`},{text:'البوليصة',callback_data:`order:${j.orderId}:label`}]]}});
  const buttons=[[{text:'طلباتي برقم جوالي',callback_data:'account:login'}]];if((account?total:items.length)>page*5)buttons.push([{text:'المزيد',callback_data:(account?'accountorders:':'orders:')+(page+1)}]);if(!account&&total>50)buttons.push([{text:'كل طلبات الحساب',callback_data:'accountorders:1'}]);if(buttons.length)await this.bot.send(chatId,'تصفح الطلبات',{reply_markup:{inline_keyboard:buttons}});
 }
 async orderAction(chatId,id,action){
  if(!/^[a-zA-Z0-9_-]{1,40}$/.test(id))return;
  let j=this.bot.delivery.jobs.get(id);
  if(j&&String(j.chatId)!==String(chatId))return this.bot.send(chatId,'الطلب غير متاح في هذه المحادثة.');
  if(!j){const o=await this.bot.clientFor(chatId).getOrder(id);if(o.recipientOnly)return this.bot.send(chatId,'إدارة البوليصة متاحة لصاحب الطلب.');j=this.bot.delivery.track(chatId,{orderId:id,orderNumber:o.orderNumber,selectedCourier:o.selected,paymentAcked:o.lifecycle?.paymentState==='paid'});}
  if(action==='choose'){const c=this.bot.delivery.client(j),o=await c.getOrder(id);if(o.state!=='created')return this.bot.delivery.check(j,{force:true});const s=this.bot.sessionFor(chatId);s.resetForNewOrder();Object.assign(s,{orderId:id,orderNumber:j.orderNumber,creatorRole:j.creatorRole||null,stage:STAGES.CHOOSING_CARRIER});const result=await c.getCouriers(id);s.couriers=(result.couriers||[]).filter(x=>x.available!==false);if(!s.couriers.length)return this.bot.send(chatId,'لا تتوفر شركات لهذا المسار الآن.');return this.open(chatId,s,'companies');}
  if(action==='support')return this.support(chatId,id,this.bot.delivery.client(j));
  if(action==='terms')return this.bot.send(chatId,[j.selectedCourier?.name,...(j.selectedCourier?.service?.notices||[]),j.selectedCourier?.service?.warning].filter(Boolean).join('\n')||'لا توجد شروط إضافية واردة من الشركة.');
  if(action==='pay')return this.pay(j);
  if(action==='label'||action==='view-label'||action==='share'){
   const o=await this.bot.delivery.client(j).getOrder(id);if(!o.result?.trackingId)return this.bot.send(chatId,'البوليصة لم تصدر بعد. متابعة الطلب مستمرة.');
   if(!j.deliveryMessageId)return this.bot.delivery.check(j,{force:true});
   if(action==='share'){
    const url=await this.bot.delivery.waybillLink(j);
    const pdf=await this.bot.delivery.client(j).downloadLabel(id);
    const caption=`بوليصة شحنتك\nشركة الشحن: ${j.selectedCourier?.name||''}\nرقم التتبع: ${o.result.trackingId}${url?'\nعرض وتحميل البوليصة: '+url:''}`;
    return this.bot.telegram.sendDocument(chatId,pdf,`waybill-${o.result.trackingId}.pdf`,caption);
   }
   if(action==='view-label'){
    if(!await this.bot.delivery.waybillLink(j))return this.bot.send(chatId,'تعذر تجهيز رابط العرض الآن. يمكنك تنزيل الملف المرفق أو المحاولة مجددًا.');
   }else{
    const pdf=await this.bot.delivery.client(j).downloadLabel(id);await this.bot.telegram.sendDocument(chatId,pdf,`waybill-${o.result.trackingId}.pdf`,'نسخة من بوليصة '+j.orderNumber);
   }
   return this.bot.delivery.card(j,'بوليصة طلبك '+j.orderNumber+' جاهزة للعرض والتنزيل.');
  }
  j.blocked=false;return this.bot.delivery.check(j,{force:true});
 }
 async login(chatId,s){
  const existing=this.bot.clients.get(chatId)||this.bot.clientFor(chatId);
  const auth=await existing.customerSession();
  if(auth.authenticated){this.bot.accounts.remember(chatId,existing,auth);s.historyLogin=null;this.authClients.delete(chatId);return this.orders(chatId,1,true);}
  this.bot.accounts.forget(chatId);
  const {ShipChatClient}=require('./shipchat');
  const client=existing instanceof ShipChatClient?new ShipChatClient(existing.baseUrl,existing.fetch):existing;
  await client.ensureSession();this.authClients.set(chatId,client);s.historyLogin={phase:'phone'};
  return this.bot.locations.accountPhonePrompt(chatId,s,'history','أرسل جوال حسابك لعرض طلباتك السابقة. سنؤكده برمز SMS؛ لن ننشئ شحنة.');
 }
 async loginInput(chatId,s,text,{resend=false}={}){
  s.accountPhoneSuggestion=null;
  const auth=s.historyLogin,c=this.authClients.get(chatId);if(!auth||!c)return this.home(chatId);
  const sending=resend||auth.phase==='phone';
  try{
   if(sending){
    const phone=sanitizeFields({senderPhone:text}).senderPhone;if(!phone)return this.bot.send(chatId,'أرسل رقم جوال سعودي صحيح.');
    if(auth.phase==='phone')auth.phone=phone;
    const r=await c.sendOtp(phone);
    if(r.authenticated&&sanitizeFields({senderPhone:r.phone}).senderPhone===phone){this.bot.accounts.remember(chatId,c,r);this.authClients.delete(chatId);s.historyLogin=null;return this.orders(chatId,1,true);}
    if(!r.challengeId)throw new Error('لم يبدأ التحقق.');s.otpSends++;auth.challengeId=r.challengeId;auth.phase='code';
    return this.bot.send(chatId,'أرسلنا رمز التحقق إلى '+phone+'. اكتب الرمز لعرض الطلبات.',{reply_markup:{inline_keyboard:[[{text:'إعادة إرسال الرمز',callback_data:'account:resend'},{text:'الرئيسية',callback_data:'home'}]]}});
   }
   const code=require('./agent').normalizeDigits(text).replace(/[\s-]/g,'');if(!/^\d{4,8}$/.test(code)){s.activityReason='otp_format';return this.bot.send(chatId,'اكتب رمز التحقق المرسل إلى جوالك.');}
   s.otpAttempts++;const result=await c.verifyOtp(auth.challengeId,code);if(!result.authenticated||sanitizeFields({senderPhone:result.phone}).senderPhone!==auth.phone)throw new Error('لم يتطابق الجوال.');
   this.bot.accounts.remember(chatId,c,result);this.authClients.delete(chatId);s.historyLogin=null;return this.orders(chatId,1,true);
  }catch(e){
   s.activityReason=e.status===429?'rate_limited':sending?'otp_send_failed':'otp_invalid';
   console.warn('[bot] account OTP '+(sending?'send':'verify')+' failed; status='+(Number(e.status)||'transport'));
   return this.bot.send(chatId,otpErrorMessage(e,sending),{reply_markup:{inline_keyboard:[[{text:sending?'إعادة محاولة الإرسال':'إعادة إرسال الرمز',callback_data:'account:resend'},{text:'الرئيسية',callback_data:'home'}]]}});
  }
 }
 async pay(j){
  const c=this.bot.delivery.client(j),o=await c.syncOrder(j.orderId);
  if(o.result||o.lifecycle?.paymentState==='paid'||o.state==='paid')return this.bot.delivery.check(j,{force:true});
  if(['cancelled','refunded'].includes(o.state))return this.bot.send(j.chatId,'هذا الطلب مغلق. ابدأ شحنة جديدة.');
  const renew=['payment_expired','payment_failed'].includes(o.state);
  const invoice=await c.createInvoice(j.orderId,j.selectedCourier.partnerId,{renew,previousInvoiceId:j.invoiceId});
  if(invoice.alreadyPaid||invoice.alreadyShipped)return this.bot.delivery.check(j,{force:true});
  j.invoiceId=invoice.invoiceId||invoice.id;j.paymentUrl=invoice.url;j.checkoutUrl=null;
  try{const neutral=!!this.bot.telegram?.capabilities?.neutralCheckout;const w=await c.createEmbeddedCheckout(j.orderId,j.invoiceId,{variant:neutral?'neutral':'telegram'});const u=new URL(w.url);const pathPattern=neutral?/^\/checkout\/[a-f0-9]{32}$/:/^\/telegram-checkout\/[a-f0-9]{32}$/;if(u.protocol==='https:'&&u.hostname==='shipchat.app'&&pathPattern.test(u.pathname))j.checkoutUrl=w.url;}catch{}
  j.closed=false;j.blocked=false;j.kind='payment';j.nextAt=0;this.bot.delivery.save();
  return this.bot.delivery.card(j,`${j.orderNumber}\n${j.selectedCourier.name} — ${invoice.amount!=null?Number(invoice.amount)/100:j.selectedCourier.priceSar} ريال\nأكمل الدفع من الزر أدناه. لا تدفع مرة أخرى إذا سبق خصم المبلغ.`);
 }
 async support(chatId,orderId,client){
  const active=this.supportJobs.find(x=>String(x.chatId)===String(chatId)&&x.linkedOrder===orderId&&!x.closed);
  if(active)return this.bot.send(chatId,'طلب المساعدة موجود: '+active.orderId+'\nسيصلك الرد هنا عند تحديثه.');
  const r=await client.support(orderId,orderId?'checkout':'addresses');
  const j={v:2,chatId,orderId:r.id,linkedOrder:orderId,cookies:Object.fromEntries(client.jar?.cookies||[]),createdAt:Date.now(),updatedAt:Date.now()};
  this.supportJobs.push(j);savePendingPayments(this.supportPath,this.supportJobs);this.supportClients.set(r.id,client);
  return this.bot.send(chatId,'وصل طلب المساعدة للإدارة: '+r.id+'\nسيصلك رد الإدارة هنا.');
 }
 async pollSupport(){
  this.bot.accounts.prune();
  this.bot.sharedPhone.prune();
  const {ShipChatClient}=require('./shipchat');
  savePendingPayments(this.draftPath,loadPendingPayments(this.draftPath));
  this.supportJobs=this.supportJobs.filter(j=>!j.closed||Date.now()-j.updatedAt<90*86400000);
  for(const j of this.supportJobs){
   if(j.closed||Date.now()-(j.polledAt||0)<60000)continue;j.polledAt=Date.now();
   try{
    let c=this.supportClients.get(j.orderId);if(!c){const base=this.bot.shipchatClientFactory(j.chatId);c=base instanceof ShipChatClient?new ShipChatClient(base.baseUrl,base.fetch):base;if(c.jar){c.jar.cookies.clear();for(const [k,v]of Object.entries(j.cookies||{}))c.jar.cookies.set(k,v);}this.supportClients.set(j.orderId,c);}
    const data=c.supportReply?await c.supportReply(j.orderId):await c.supportReplies(),r=data.request||(data.requests||[]).find(x=>x.id===j.orderId);if(!r)continue;
    const digest=crypto.createHash('sha256').update(r.response||'').digest('hex');
    if(r.response&&j.responseHash!==digest){await this.bot.send(j.chatId,'رد الإدارة — '+j.orderId+'\n'+r.response);j.responseHash=digest;}
    if(r.status==='resolved'&&(!r.response||j.responseHash===digest))j.closed=true;j.updatedAt=Date.now();
    savePendingPayments(this.supportPath,this.supportJobs);
   }catch{/* retry next minute; no private message content in logs */}
  }
 }
 async callback(chatId,s,kind,rest){
  if(kind==='account'){if(rest[0]==='resend'&&s.historyLogin?.phone){return this.loginInput(chatId,s,s.historyLogin.phone,{resend:true});}return this.login(chatId,s);}
  if(kind==='home'){
   if(rest[0]==='new')return this.bot.handleStart(chatId,s);
   if(rest[0]==='orders')return this.orders(chatId);
   if(rest[0]==='help')return this.help(chatId);return this.home(chatId);
  }
  if(kind==='orders'||kind==='accountorders')return this.orders(chatId,Math.max(1,Math.min(10000,Number(rest[0])||1)),kind==='accountorders');
  if(kind==='workspace')return this.open(chatId,s,rest[0]);
  if(kind==='order')return this.orderAction(chatId,rest[0],rest[1]);
  if(kind==='support'){
   if(rest[0]==='replies'){const r=await this.bot.clientFor(chatId).supportReplies?.();const replies=(r?.requests||[]).filter(x=>x.response);return this.bot.send(chatId,replies.length?replies.map(x=>`${x.id}\n${x.response}`).join('\n\n'):'لم يصل رد جديد بعد.');}
   await this.event(chatId,'support');return this.support(chatId,s.orderId||null,this.bot.clientFor(chatId));
  }
  if(kind==='draft'){
   if(rest[0]==='save')return this.bot.send(chatId,this.saveDraft(chatId)?'حُفظت نسخة مشفّرة من المسودة لمدة ساعتين. استعدها من الرئيسية.':'الحفظ متاح قبل إنشاء الطلب.');
   if(rest[0]==='delete'){this.deleteDraft(chatId);return this.bot.send(chatId,'حُذفت المسودة المحفوظة.');}
   const r=loadPendingPayments(this.draftPath).find(r=>String(r.chatId)===String(chatId)&&r.expiresAt>Date.now());if(!r)return this.bot.send(chatId,'لا توجد مسودة سارية.');
   s.resetForNewOrder();s.chooseRole(r.creatorRole);Object.assign(s.fields,r.fields,r.ids);s.preferred=r.preferred;return this.bot.beginCreator(chatId,s);
  }
  if(kind==='flow'){
   if(!editable(s)&&!s.creatorRole)return this.home(chatId);if(s.orderId)return this.orders(chatId);
   if(rest[0]==='back'){const before=s.undo?.pop();if(before){Object.assign(s.fields,before.fields);s.pendingChoice=null;s.workspace=null;s.stage=STAGES.COLLECTING;}}
   if(rest[0]==='edit')return this.bot.send(chatId,'اكتب التصحيح بوضوح، مثل «جوال المستلم 05…»، أو افتح المراجعة لتعديل الحقول.',{reply_markup:{inline_keyboard:[[{text:'تعديل الحقول',callback_data:'workspace:review'}],[{text:'متابعة',callback_data:'flow:resume'}]]}});
   return this.bot.promptMissing(chatId,s);
  }
 }
}
module.exports={Experience,nav};
