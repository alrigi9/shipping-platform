'use strict';
/* Shipping conversation: local understanding, explicit review, owned-order tracking. */
// Optional short-address step: empty or «تخطي» skips it; a valid 8-char
// code looks the address up and fills the city/district/address answers.
function shortAddressStepValidate(v){ const t=String(v||'').trim(); if(!t||/^(تخطي|تخط|skip)$/i.test(t))return true; return /^[A-Za-z]{4}\d{4}$/.test(t.replace(/[\s-]/g,''))||'اكتب العنوان المختصر (4 أحرف و4 أرقام) أو «تخطي».'; }
const BASE_CHAT_STEPS = [
  { key: 'senderName', q: 'نبدأ بالمرسل: وش اسمه الكامل؟', validate: v => v.trim().length >= 2 && v.trim().length <= 80 && !chatLanguage.question(v) || 'اكتب اسم المرسل فقط؛ الأسئلة نجاوب عليها دون حفظها كاسم.' },
  { key: 'senderPhone', q: 'وش جوال المرسل؟ اكتب 9 أرقام تبدأ بـ5، ومفتاح السعودية ثابت +966.', validate: v => /^5\d{8}$/.test(v.trim()) || 'اكتب 9 أرقام تبدأ بـ5.' },
  { key: 'senderShortAddress', q: 'كيف تبي تدخل عنوان المرسل: عنوان مختصر أو عنوان تفصيلي؟', validate: shortAddressStepValidate },
  { key: 'senderCity', q: 'من أي مدينة تُستلم الشحنة؟', validate: v => v.trim().length >= 2 || 'اكتب مدينة المرسل.' },
  { key: 'senderDistrict', q: 'وش حي المرسل؟', validate: v => v.trim().length >= 2 || 'اكتب حي المرسل.' },
  { key: 'senderAddress', q: 'اكتب عنوان استلام الشحنة: الشارع ورقم المبنى والتفاصيل.', validate: v => v.trim().length >= 5 || 'أكمل عنوان استلام الشحنة.' },
  { key: 'recipientName', q: 'وش اسم المستلم؟', validate: v => v.trim().length >= 2 && v.trim().length <= 80 && !chatLanguage.question(v) || 'اكتب اسم المستلم فقط؛ الأسئلة نجاوب عليها دون حفظها كاسم.' },
  { key: 'recipientPhone', q: 'وش جوال المستلم؟ اكتب 9 أرقام تبدأ بـ5، ومفتاح السعودية ثابت +966.', validate: v => /^5\d{8}$/.test(v.trim()) || 'اكتب 9 أرقام تبدأ بـ5.' },
  { key: 'shortAddress', q: 'كيف تبي تدخل عنوان المستلم: عنوان مختصر أو عنوان تفصيلي؟', validate: shortAddressStepValidate },
  { key: 'city', q: 'وش مدينة المستلم؟', validate: v => v.trim().length >= 2 || 'اكتب مدينة المستلم.' },
  { key: 'district', q: 'وش حي المستلم؟', validate: v => v.trim().length >= 2 || 'اكتب حي المستلم.' },
  { key: 'address', q: 'اكتب عنوان التوصيل: الشارع ورقم المبنى والتفاصيل.', validate: v => v.trim().length >= 5 || 'أكمل عنوان التوصيل.' },
  { key: 'itemDescription', q: 'وش وصف الشحنة؟ (مثال: ملابس)', validate: (v) => v.trim().length >= 3 || 'اكتب وصف الشحنة.' },
  { key: 'orderTotal', q: 'كم قيمة المحتويات داخل الطرد بالريال؟ (ليست رسوم الشحن)', validate: (v) => Number(v) > 0 || 'القيمة يجب أن تكون أكبر من صفر.' },
  { key: 'weightKg', q: 'كم وزن الشحنة بالكيلو؟ (أقصى 30 كغ)', validate: (v) => Number(v) > 0 && Number(v) <= 30 || 'الوزن يجب أن يكون بين 0 و 30 كغ.' },
  // Service type: the customer picks; Torod decides which carriers exist
  // for that type on the route — a type with no carrier from Torod simply
  // shows no couriers for it. Never a free-text answer: chips only.
  { key: 'noOfBox', q: 'كم عدد الصناديق؟', validate: v => /^\d+$/.test(v) && Number(v)>=1 && Number(v)<=100 || 'اكتب عددًا صحيحًا من 1 إلى 100.' },
  { key: 'shipmentType', q: 'وش نوع الشحنة؟', choices: [['normal', 'عادي'], ['cold', 'مبرد'], ['quick', 'سريع']], validate: (v) => ['normal', 'cold', 'quick'].includes(v) || 'اختر نوع الشحنة من الخيارات.' },
];
const SHIPMENT_TYPE_LABELS = { normal: 'عادي', cold: 'مبرد', quick: 'سريع' };
let chatSteps = [...BASE_CHAT_STEPS];
const chatAnswers = {};
let chatStep = 0;
let chatStarted = false;
let chatLocation = null;
let chatLocationSearchTimer;
let chatSubmitting = false;
const chatBox = document.getElementById('chatBox');

function chatMsg(text, who) {
  const d = document.createElement('div');
  d.className = 'msg ' + who;
  d.textContent = text;
  chatBox.appendChild(d);
  chatBox.scrollTop = chatBox.scrollHeight;
  return d;
}
function chatBubble() {
  // Deliberately no innerHTML here: bubbles are empty shells; callers add
  // elements with textContent, so user-supplied data can never run as HTML.
  const d = document.createElement('div');
  d.className = 'msg bot';
  chatBox.appendChild(d);
  chatBox.scrollTop = chatBox.scrollHeight;
  return d;
}
function renderChips(items) {
  const row = document.getElementById('chatChips');
  row.innerHTML = '';
  items.forEach((item) => {
    const b = document.createElement('button');
    b.className = 'chip' + (item.primary ? ' primary-chip' : '');
    b.textContent = item.label;
    b.addEventListener('click', () => { row.innerHTML = ''; item.onClick(); });
    row.appendChild(b);
  });
}

const CHAT_LOCATION_FIELDS = {
  senderCity: { id: 'senderCityId', district: 'senderDistrict', districtId: 'senderDistrictId' },
  senderDistrict: { id: 'senderDistrictId', city: 'senderCity', cityId: 'senderCityId' },
  city: { id: 'cityId', district: 'district', districtId: 'districtId' },
  district: { id: 'districtId', city: 'city', cityId: 'cityId' },
};
function clearChatLocation() {
  clearTimeout(chatLocationSearchTimer);
  chatLocation?.panel.remove();
  chatLocation = null;
}
function chatLocationName(item) { return String(item.name_ar || item.name || item.title || item.name_en || ''); }
function chatLocationText(value, district) { return chatLanguage.placeKey(value, district); }
function chatLocationNames(item, district) {
  return [item.name, item.name_ar, item.name_en, item.title].filter(Boolean).map(v => chatLocationText(v, district));
}
function chatLocationActions(location) {
  const field = CHAT_LOCATION_FIELDS[location.key];
  return [
    ...(location.items.length ? [{ label: 'عرض كل الخيارات', onClick: () => renderChatLocations(location, '', 0) }] : []),
    ...(field.city ? [{ label: 'تغيير المدينة', onClick: () => {
      if (chatLocation !== location || chatSubmitting) return;
      delete chatAnswers[location.key]; delete chatAnswers[field.id];
      delete chatAnswers[field.city]; delete chatAnswers[field.cityId];
      chatEditField(field.city);
    } }] : []),
    ...(!location.items.length ? [{ label: 'إعادة تحميل القائمة', onClick: () => loadChatLocations(location.key, location.query) }] : []),
  ];
}
function renderChatLocations(location, query = '', page = 0) {
  if (chatLocation !== location || location.loading) return;
  clearTimeout(chatLocationSearchTimer);
  const district = !!CHAT_LOCATION_FIELDS[location.key].city;
  const term = chatLocationText(query, district);
  const ranked = chatLanguage.rank(location.items, query, district);
  const matches = ranked.map(r => r.item);
  if(query && !matches.length)chatMetric('location_miss');
  location.query = query;
  chatBox.appendChild(location.panel);
  location.panel.replaceChildren();
  const note = document.createElement('p');
  note.className = 'chat-location-note';
  note.textContent = !location.items.length ? 'لا توجد خيارات متاحة حاليًا. أعد تحميل القائمة أو غيّر المدينة.'
    : !matches.length ? `ما لقيت ${district ? 'حيًّا' : 'مدينة'} مطابقًا لـ «${query}». جرّب جزءًا من الاسم، أو اختر من كل الخيارات بالأسفل.`
    : `اختر ${district ? 'الحي' : 'المدينة'} من القائمة، أو اكتب جزءًا من الاسم للبحث.`;
  location.panel.appendChild(note);
  const list = document.createElement('div');
  list.className = 'chat-location-options';
  const start = page * 6;
  matches.slice(start, start + 6).forEach(item => {
    const button = document.createElement('button');
    button.type = 'button'; button.className = 'chip';
    button.textContent = chatLocationName(item);
    button.addEventListener('click', () => chooseChatLocation(location, item));
    list.appendChild(button);
  });
  location.panel.appendChild(list);
  const navigation = document.createElement('div');
  navigation.className = 'chat-location-options';
  for (const [label, next] of [['السابق', page - 1], ['المزيد', page + 1]]) {
    if (next < 0 || next * 6 >= matches.length) continue;
    const button = document.createElement('button');button.type = 'button';button.className = 'chip';button.textContent = label;
    button.addEventListener('click', () => renderChatLocations(location, query, next));navigation.appendChild(button);
  }
  if (matches.length > 6) {
    const count = document.createElement('span');count.className = 'small';count.textContent = `${start + 1}–${Math.min(start + 6, matches.length)} من ${matches.length}`;navigation.appendChild(count);
  }
  location.panel.appendChild(navigation);
  renderChips(chatLocationActions(location));
  chatBox.scrollTop = chatBox.scrollHeight;
}
async function loadChatLocations(key, query = '') {
  if (chatSteps[chatStep]?.key !== key) return;
  clearChatLocation();
  const field = CHAT_LOCATION_FIELDS[key];
  if (field.city && !chatAnswers[field.cityId]) {
    chatStep = chatSteps.findIndex(step => step.key === field.city);chatAsk();return;
  }
  const panel = chatBubble();panel.classList.add('chat-location-picker');
  const location = { key, panel, items: [], loading: true, query };
  chatLocation = location;
  panel.textContent = field.city ? `جاري تحميل أحياء ${chatAnswers[field.city]}…` : 'جاري تحميل المدن…';
  const input = document.getElementById('chatInput');input.disabled = true;input.value = '';
  input.placeholder = field.city ? 'اكتب اسم الحي أو جزءًا منه…' : 'اكتب اسم المدينة أو جزءًا منه…';
  renderChips(chatLocationActions(location).filter(item => item.label === 'تغيير المدينة'));
  try {
    const result = await api(field.city ? '/api/districts?city_id=' + encodeURIComponent(chatAnswers[field.cityId]) : '/api/cities');
    if (chatLocation !== location) return;
    location.items = (result.data || []).filter(item => Number.isSafeInteger(Number(item.id)) && Number(item.id) > 0 && chatLocationName(item));
    location.loading = false;input.disabled = false;
    const pending = query || chatPending[key] || '';
    const exact = chatLanguage.rank(location.items,pending,!!field.city).filter(r=>r.exact);
    if(pending && exact.length===1){chooseChatLocation(location,exact[0].item);return;}
    renderChatLocations(location, pending);
  } catch {
    if (chatLocation !== location) return;
    location.loading = false;input.disabled = false;
    panel.textContent = 'تعذر تحميل القائمة الآن. بياناتك ما زالت موجودة؛ اضغط إعادة المحاولة أو اكتب الاسم للبحث مجددًا.';
    location.failed = true;chatMetric('catalog_error');
    renderChips([{ label: 'إعادة المحاولة', primary: true, onClick: () => loadChatLocations(key, query) }, ...chatLocationActions(location).filter(item => item.label === 'تغيير المدينة')]);
  }
}
function chooseChatLocation(location, item, echo = true) {
  if (chatLocation !== location || location.loading || chatSubmitting || chatSteps[chatStep]?.key !== location.key) return;
  const field = CHAT_LOCATION_FIELDS[location.key];
  chatAnswers[field.id] = Number(item.id);
  if (field.district) { delete chatAnswers[field.district]; delete chatAnswers[field.districtId]; }
  delete chatPending[location.key];
  const name = chatLocationName(item);
  document.getElementById('chatInput').value = '';
  if (echo) chatMsg(name, 'user');
  clearChatLocation();
  chatAnswer(name, true);
}
function searchChatLocation(query) {
  const location = chatLocation;
  if (!location || location.loading) return;
  if (location.failed) { loadChatLocations(location.key, query); return; }
  const district = !!CHAT_LOCATION_FIELDS[location.key].city;
  const exact = chatLanguage.rank(location.items, query, district).filter(r => r.exact).map(r => r.item);
  if (exact.length === 1) chooseChatLocation(location, exact[0], false);
  else renderChatLocations(location, query);
}

const CHAT_DRAFT_KEY='shippingChatDraftV2';
const chatPending={};
let chatPhase='idle',chatStartedAt=0,chatOwner=null,chatDraftOffer=null,chatLastOrder=null,chatStageSeen='',chatConfigVersion=0;
const chatCompletedOrders=new Set();
const CHAT_TITLES={senderName:'اسم المرسل',senderPhone:'جوال المرسل',senderCity:'مدينة المرسل',senderDistrict:'حي المرسل',senderAddress:'عنوان الاستلام',recipientName:'اسم المستلم',recipientPhone:'جوال المستلم',city:'مدينة المستلم',district:'حي المستلم',address:'عنوان التوصيل',itemDescription:'محتويات الشحنة',orderTotal:'قيمة المحتويات',weightKg:'الوزن بالكيلو',noOfBox:'عدد الصناديق',shipmentType:'نوع الشحنة'};
function chatStage(){if(chatPhase==='complete')return 'done';if(chatPhase==='checkout')return 'checkout';if(['review','submitting'].includes(chatPhase))return 'review';return chatStep<12?'addresses':'details';}
function chatMetric(event){if(!chatStarted&&event!=='restored')return;const stage=chatStage();api('/api/chat/events',{method:'POST',body:JSON.stringify({event,stage,...(event==='completed'?{durationSeconds:Math.max(0,Math.min(7200,Math.round((Date.now()-chatStartedAt)/1000)))}:{})})}).catch(()=>{});}
function chatProgress(){
 const stage=chatStage(),labels={addresses:'العناوين',details:'الشحنة',review:'المراجعة',checkout:'الشركة والدفع',done:'البوليصة'};
 const list=document.getElementById('chatProgress');list.replaceChildren();
 const keys=Object.keys(labels),active=keys.indexOf(stage);
 for(const [index,key]of keys.entries()){const item=document.createElement('li');item.textContent=labels[key];if(index===active)item.setAttribute('aria-current','step');if(index<active)item.className='done';list.append(item);}
 document.getElementById('chatBack').disabled=chatSubmitting||!chatStarted||chatPhase==='checkout'||chatPhase==='complete';
 document.getElementById('chatReview').disabled=chatSubmitting||!chatStarted;
 document.getElementById('chatDraftState').textContent=chatPhase==='idle'?'المسودة مؤقتة في هذا التبويب لمدة ساعتين.':chatPhase==='checkout'||chatPhase==='complete'?'الطلب محفوظ؛ الحالة تُقرأ من السيرفر.':'تُحفظ بيانات الشحنة مؤقتًا في هذا التبويب، دون بيانات دفع.';
 if(chatStarted&&stage!==chatStageSeen){chatStageSeen=stage;chatMetric('stage');}
}
function chatSafeAnswers(source){const safe={};for(const step of BASE_CHAT_STEPS){const value=source?.[step.key];if(value==null||chatLanguage.sensitive(String(value)))continue;const v=chatCoerce(step.key,value);if(v!=null&&step.validate(String(/Phone$/.test(step.key)?v.slice(-9):v))===true)safe[step.key]=v;}
 for(const f of Object.values(CHAT_LOCATION_FIELDS)){if(Number.isSafeInteger(source?.[f.id])&&source[f.id]>0)safe[f.id]=source[f.id];}return safe;}
function chatSaveDraft(){if(!chatOwner||!chatStarted)return;const answers=chatSafeAnswers(chatAnswers),pending={};for(const key of Object.keys(CHAT_LOCATION_FIELDS))if(chatPending[key]&&!chatLanguage.sensitive(chatPending[key]))pending[key]=String(chatPending[key]).slice(0,120);
 try{sessionStorage.setItem(CHAT_DRAFT_KEY,JSON.stringify({version:2,owner:chatOwner,savedAt:Date.now(),startedAt:chatStartedAt,phase:chatPhase,answers,pending,orderId:['checkout','complete'].includes(chatPhase)?chatLastOrder:null}));}catch{}
}
function chatReadDraft(){try{const d=JSON.parse(sessionStorage.getItem(CHAT_DRAFT_KEY)||'null');if(d?.version!==2||d.owner!==chatOwner||!Number.isFinite(d.savedAt)||Date.now()-d.savedAt>7200000||d.savedAt>Date.now()+60000){sessionStorage.removeItem(CHAT_DRAFT_KEY);return null;}return d;}catch{return null;}}
async function chatLoadConfig(){const version=++chatConfigVersion;try{await sessionReady;const r=await api('/api/chat/config');if(version!==chatConfigVersion)return;
 // OTP can change the draft owner while the form is submitting. Retire only
 // private chat state here; shared checkout and its carrier choice belong to
 // the active form flow. Explicit new-shipment actions still reset that flow.
 if(chatOwner&&chatOwner!==r.draftOwner&&!chatSubmitting){sessionStorage.removeItem(CHAT_DRAFT_KEY);chatClear(false,true);for(const node of [...chatBox.children]){if(node.id==='chatSummaryCard')hide(node);else node.remove();}chatGreeting();}
 chatOwner=r.draftOwner;
 if(!chatStarted){chatDraftOffer=chatReadDraft();chatGreeting();}else chatSaveDraft();
 }catch{/* Local conversation remains usable when draft identity is unavailable. */}}
function chatCoerce(key,value){let v=String(value).trim();if(chatLanguage.sensitive(v)||chatLanguage.question(v))return null;if(/Phone$/.test(key))return chatLanguage.phone(v);if(['weightKg','orderTotal','noOfBox'].includes(key))return chatLanguage.number(v,key);if(key==='shipmentType')return ({عادي:'normal',مبرد:'cold',سريع:'quick',normal:'normal',cold:'cold',quick:'quick'})[chatLanguage.normalize(v)]||null;return v;}
function chatHas(key){const step=BASE_CHAT_STEPS.find(s=>s.key===key),v=chatAnswers[key];if(v==null||!step)return false;const field=CHAT_LOCATION_FIELDS[key];if(field&&!chatAnswers[field.id])return false;return step.validate(String(/Phone$/.test(key)?String(v).slice(-9):v))===true;}
function chatInputState(placeholder='اكتب رسالتك أو قل «مساعدة»',disabled=false){const input=document.getElementById('chatInput');input.disabled=disabled;input.placeholder=placeholder;input.inputMode='text';input.maxLength=500;input.dir='auto';input.value='';document.getElementById('chatPhonePrefix').classList.add('hidden');}
function chatRetireActions(){disableStaleChatButtons();clearCardPayment();}
function chatClear(removeDraft=true,preserveCheckout=false){if(preserveCheckout)disableStaleChatButtons();else chatRetireActions();clearChatLocation();for(const k of Object.keys(chatAnswers))delete chatAnswers[k];for(const k of Object.keys(chatPending))delete chatPending[k];chatStarted=false;chatStep=0;chatPhase='idle';chatLastOrder=null;chatStageSeen='';chatDraftOffer=null;chatInputState();if(removeDraft)sessionStorage.removeItem(CHAT_DRAFT_KEY);chatProgress();}
function chatGreeting(){if(chatStarted)return;chatBox.querySelectorAll('[data-chat-welcome]').forEach(n=>n.remove());const note=chatMsg('أهلًا بك في شيب شات. اكتب تفاصيل شحنتك برسالة واحدة، أو نجهّزها خطوة بخطوة. تقدر تقول «ارجع» أو «عدّل الوزن» في أي وقت قبل إنشاء الطلب.','bot');note.dataset.chatWelcome='true';
 renderChips([...(chatDraftOffer?[{label:'استكمال المسودة',primary:true,onClick:chatRestoreDraft},{label:'حذف المسودة',onClick:()=>{chatDraftOffer=null;sessionStorage.removeItem(CHAT_DRAFT_KEY);chatGreeting();}}]:[]),{label:'شحنة جديدة',primary:!chatDraftOffer,onClick:()=>startChatFlow()},{label:'متابعة شحناتي',onClick:()=>showView('shipments')}]);chatProgress();}
function startChatFlow(initial=''){if(chatStarted)return;chatRetireActions();resetFlow();chatStarted=true;chatPhase='collect';chatStartedAt=Date.now();chatAnswers.noOfBox=1;chatMetric('started');chatApplyCompound(initial);chatAdvance();}
function chatApplyCompound(text){if(chatLanguage.question(text))return 0;const extracted=chatLanguage.extract(text),accepted=[];for(const [key,raw]of Object.entries(extracted)){const step=BASE_CHAT_STEPS.find(s=>s.key===key);if(!step)continue;if(CHAT_LOCATION_FIELDS[key]){const f=CHAT_LOCATION_FIELDS[key];if(chatAnswers[key]&&chatLanguage.placeKey(chatAnswers[key],!!f.city)!==chatLanguage.placeKey(raw,!!f.city)){delete chatAnswers[f.id];delete chatAnswers[key];if(f.district){delete chatAnswers[f.district];delete chatAnswers[f.districtId];}delete chatAnswers[key.startsWith('sender')?'senderAddress':'address'];}chatPending[key]=String(raw).slice(0,120);accepted.push(CHAT_TITLES[key]);continue;}const v=chatCoerce(key,raw);if(v!=null&&step.validate(String(/Phone$/.test(key)?String(v).slice(-9):v))===true){chatAnswers[key]=v;accepted.push(CHAT_TITLES[key]);}}
 if(accepted.length)chatMsg('فهمت '+accepted.join('، ')+'. نكمل المعلومات الناقصة، وبعدها تراجعها قبل إنشاء الطلب.','bot');return accepted.length;}
function chatAdvance(){if(chatSubmitting)return;const missing=BASE_CHAT_STEPS.findIndex(s=>!chatHas(s.key));if(missing<0){chatShowReview();return;}chatStep=missing;chatPhase='collect';chatAsk();chatSaveDraft();}
function chatAsk(){window.shipAnalytics?.stage(1);clearChatLocation();const step=BASE_CHAT_STEPS[chatStep];if(!step)return chatShowReview();chatPhase='collect';chatInputState();chatMsg(step.q,'bot');const input=document.getElementById('chatInput');
 if(['senderShortAddress','shortAddress'].includes(step.key)){renderChips([{label:'عنوان مختصر',onClick:()=>chatShortCodePrompt(step)},{label:'عنوان تفصيلي',onClick:()=>{chatMsg('عنوان تفصيلي','user');chatAnswerShortAddress(step,'detailed');}}]);input.placeholder='اختر طريقة إدخال العنوان';}
 else if(step.choices){renderChips(step.choices.map(([value,label])=>({label,onClick:()=>{chatMsg(label,'user');chatAnswer(value);}})));input.placeholder='اختر النوع، أو اكتب «ارجع» أو «مساعدة»';}
 else {renderChips([]);if(/Phone$/.test(step.key)){input.inputMode='tel';input.placeholder='05xxxxxxxx أو +9665xxxxxxxx';}if(['weightKg','orderTotal','noOfBox'].includes(step.key))input.placeholder=step.key==='weightKg'?'مثل: 1.5 أو كيلو ونص':'اكتب العدد أو قل «ارجع»';}
 chatProgress();if(CHAT_LOCATION_FIELDS[step.key])loadChatLocations(step.key,chatPending[step.key]||'');}
async function chatAnswer(raw,locationChosen=false){if(chatSubmitting)return;const step=BASE_CHAT_STEPS[chatStep];if(!step)return;if(step.key==='senderShortAddress'||step.key==='shortAddress')return chatAnswerShortAddress(step,raw);
 if(CHAT_LOCATION_FIELDS[step.key]&&!locationChosen){searchChatLocation(String(raw));return;}
 const v=chatCoerce(step.key,raw),valid=v==null?'أدخل قيمة صحيحة.':step.validate(String(/Phone$/.test(step.key)?String(v).slice(-9):v));if(valid!==true){chatMetric('validation_error');chatMsg(valid+' تقدر تعدّل الإجابة أو تقول «مساعدة».','bot');return;}
 chatAnswers[step.key]=v;delete chatPending[step.key];chatAdvance();}
function chatShortCodePrompt(step){
 if(chatSubmitting||BASE_CHAT_STEPS[chatStep]!==step)return;
 chatMsg('اكتب العنوان المختصر (4 أحرف و4 أرقام)، مثل RRRD2929.','bot');chatInputState('اكتب العنوان المختصر');
 renderChips([{label:'إدخال عنوان تفصيلي بدلًا من ذلك',onClick:()=>chatAnswerShortAddress(step,'detailed')}]);document.getElementById('chatInput').focus();
}
async function chatAnswerShortAddress(step,raw){
  if(chatSubmitting||BASE_CHAT_STEPS[chatStep]!==step)return;
  const text=String(raw||'').trim();
  if(/^(short|مختصر|عنوان مختصر)$/i.test(text)){chatShortCodePrompt(step);return;}
  if(!text||/^(detailed|تفصيلي|عنوان تفصيلي|تخطي|تخط|skip)$/i.test(text)){chatAnswers[step.key]='';chatAdvance();return;}
  const valid=step.validate(text);if(valid!==true){chatMetric('validation_error');chatMsg(valid+' تقدر تعدّل الإجابة أو تقول «مساعدة».','bot');return;}
  const code=text.replace(/[\s-]/g,'').toUpperCase();chatAnswers[step.key]=code;
  const sender=step.key==='senderShortAddress';
  const cityKey=sender?'senderCity':'city',districtKey=sender?'senderDistrict':'district',addressKey=sender?'senderAddress':'address';
  const cityIdKey=sender?'senderCityId':'cityId',districtIdKey=sender?'senderDistrictId':'districtId';
  chatMsg('جاري جلب العنوان من طرود…','bot');
  chatSubmitting=true;chatInputState('جاري جلب العنوان…',true);renderChips([]);
  try{
    const r=await api('/api/address/lookup?code='+encodeURIComponent(code));
    for(const key of [cityKey,cityIdKey,districtKey,districtIdKey,addressKey]){delete chatAnswers[key];delete chatPending[key];}
    if(r.city){chatAnswers[cityKey]=r.city.name;chatAnswers[cityIdKey]=r.city.id;}
    if(r.district){chatAnswers[districtKey]=r.district.name;chatAnswers[districtIdKey]=r.district.id;}
    if(r.address)chatAnswers[addressKey]=r.address;
    chatMsg(r.matched?'تم جلب العنوان: '+[r.city?.name,r.district?.name].filter(Boolean).join('، ')+' — راجعه في المراجعة.':'جبت العنوان، بس المدينة أو الحي ما تطابقت مع القائمة — اخترها من الخيارات الجاية.','bot');
  }catch(e){chatMsg(e.message+' — نكمل بالعنوان التفصيلي، وبياناتك المدخلة محفوظة.','bot');}
  finally{chatSubmitting=false;chatInputState();}
  chatAdvance();
}
function chatEditField(key){if(chatSubmitting||paymentStartPending||paymentSubmitting){chatMsg('انتظر حتى تنتهي العملية الحالية.','bot');return;}if(['checkout','complete'].includes(chatPhase)){chatMsg('هذا الطلب أُنشئ بالفعل. تقدر تتابع حالته، أو تبدأ شحنة جديدة بعد مراجعة البيانات.','bot');renderChips([{label:'متابعة الطلب',onClick:chatTrack},{label:'شحنة مشابهة',onClick:()=>chatConfirmReset(true)}]);return;}
 const index=BASE_CHAT_STEPS.findIndex(s=>s.key===key);if(index<0)return;delete chatAnswers[key];delete chatPending[key];const f=CHAT_LOCATION_FIELDS[key];if(f){delete chatAnswers[f.id];if(f.district){delete chatAnswers[f.district];delete chatAnswers[f.districtId];delete chatAnswers[key==='senderCity'?'senderAddress':'address'];}else delete chatAnswers[key==='senderDistrict'?'senderAddress':'address'];}
 chatStep=index;chatAsk();chatSaveDraft();}
function chatBack(){if(!chatStarted||chatSubmitting)return;const index=chatPhase==='review'?BASE_CHAT_STEPS.length:chatStep;for(let i=index-1;i>=0;i--)if(chatHas(BASE_CHAT_STEPS[i].key)){chatEditField(BASE_CHAT_STEPS[i].key);return;}chatMsg('أنت في أول خطوة. تقدر تكمل أو تبدأ من جديد.','bot');}
function chatDisplay(key){const v=chatAnswers[key];return v==null?'لم يُدخل بعد':key==='shipmentType'?SHIPMENT_TYPE_LABELS[v]:String(v);}
function chatShowReview(){if(!chatStarted)return;if(['checkout','complete'].includes(chatPhase)){chatTrack();return;}if(chatSubmitting)return;clearChatLocation();chatPhase='review';chatInputState('راجع البيانات، أو اكتب مثلًا: عدّل الوزن إلى كيلوين');
 chatBox.querySelectorAll('.chat-review-card').forEach(n=>n.remove());const card=chatBubble();card.classList.add('chat-review-card');const title=document.createElement('h3');title.textContent='راجع بيانات الشحنة';card.append(title);
 for(const [heading,keys]of [['المرسل',['senderName','senderPhone','senderCity','senderDistrict','senderAddress']],['المستلم',['recipientName','recipientPhone','city','district','address']],['الشحنة',['itemDescription','orderTotal','weightKg','noOfBox','shipmentType']]]){const group=document.createElement('section');const h=document.createElement('h4');h.textContent=heading;group.append(h);for(const key of keys){const row=document.createElement('div');row.className='chat-review-row';const text=document.createElement('span');text.textContent=CHAT_TITLES[key]+': '+chatDisplay(key);const edit=document.createElement('button');edit.type='button';edit.className='chip';edit.textContent='تعديل';edit.setAttribute('aria-label','تعديل '+CHAT_TITLES[key]);edit.addEventListener('click',()=>chatEditField(key));row.append(text,edit);group.append(row);}card.append(group);}
 const complete=BASE_CHAT_STEPS.every(s=>chatHas(s.key));renderChips([{label:complete?(window.customerAccount?.enabled&&!window.customerAccount?.authenticated?'تأكيد البيانات والتحقق من الجوال':'تأكيد وعرض شركات الشحن'):'إكمال البيانات الناقصة',primary:true,onClick:complete?submitChatShipment:chatAdvance}]);chatProgress();chatSaveDraft();chatMetric('reviewed');chatBox.scrollTop=chatBox.scrollHeight;}
function chatOrder(){return {senderName:chatAnswers.senderName,senderPhone:chatAnswers.senderPhone,senderCity:chatAnswers.senderCity,senderDistrict:chatAnswers.senderDistrict,senderCityId:chatAnswers.senderCityId,senderDistrictId:chatAnswers.senderDistrictId,senderAddress:chatAnswers.senderAddress,recipientName:chatAnswers.recipientName,recipientPhone:chatAnswers.recipientPhone,city:chatAnswers.city,cityId:chatAnswers.cityId,district:chatAnswers.district,districtId:chatAnswers.districtId,address:chatAnswers.address,itemDescription:chatAnswers.itemDescription,orderTotal:Number(chatAnswers.orderTotal),weightKg:Number(chatAnswers.weightKg),shipmentType:chatAnswers.shipmentType,noOfBox:Number(chatAnswers.noOfBox),payment:'Prepaid'};}
async function submitChatShipment(){if(chatSubmitting||chatPhase!=='review')return;if(!BASE_CHAT_STEPS.every(s=>chatHas(s.key)))return chatAdvance();chatSubmitting=true;chatPhase='submitting';chatProgress();chatInputState('جاري تجهيز طلبك…',true);renderChips([]);chatBox.querySelectorAll('.chat-review-card button').forEach(b=>b.disabled=true);
 try{await createOrderAndShowCouriers(chatOrder(),document.getElementById('chatError'),true);if(state.orderId&&state.couriers.length){chatPhase='checkout';chatLastOrder=state.orderId;chatMetric('submitted');chatInputState('اختر الشركة، أو اكتب «متابعة» أو «مساعدة»');chatCheckoutActions();}
 else{chatPhase='review';chatMsg('بياناتك ما زالت موجودة. يمكنك إعادة المحاولة دون إدخالها مجددًا.','bot');renderChips([{label:'إعادة المحاولة',primary:true,onClick:submitChatShipment},{label:'مساعدة',onClick:chatHelp}]);chatInputState('اضغط إعادة المحاولة أو اكتب «مساعدة»');}}
 catch{chatPhase='review';chatMsg('تعذر إكمال الخطوة الآن. راجع بياناتك وأعد المحاولة.','bot');renderChips([{label:'مراجعة البيانات',onClick:chatShowReview}]);chatInputState();}
 finally{chatSubmitting=false;chatProgress();chatSaveDraft();}}
function chatCheckoutActions(){renderChips([{label:'تحديث حالة الطلب',onClick:chatTrack},{label:'مساعدة',onClick:chatHelp}]);}
function chatConfirmReset(copy=false){if(chatSubmitting||paymentStartPending||paymentSubmitting){chatMsg('انتظر انتهاء العملية الحالية قبل بدء شحنة أخرى.','bot');return;}const saved=copy?chatSafeAnswers(chatAnswers):null;chatMsg(copy?'إنشاء شحنة جديدة بهذه البيانات؟ ستراجعها قبل إنشاء الطلب، ولن يُلغى أي طلب سابق.':'بدء محادثة جديدة وحذف المسودة الحالية؟ الطلبات السابقة تبقى في شحناتي.','bot');renderChips([{label:'نعم، ابدأ شحنة جديدة',primary:true,onClick:()=>{chatMetric('abandoned');chatClear();resetFlow();if(saved){chatStarted=true;chatStartedAt=Date.now();chatPhase='collect';Object.assign(chatAnswers,saved);for(const [key,f]of Object.entries(CHAT_LOCATION_FIELDS)){chatPending[key]=saved[key]||'';delete chatAnswers[key];delete chatAnswers[f.id];}chatMetric('started');chatAdvance();}else startChatFlow();}},{label:'العودة للمحادثة',onClick:()=>{if(!chatStarted)chatGreeting();else if(['checkout','complete'].includes(chatPhase))chatCheckoutActions();else chatAdvance();}}]);}
function startNewShipment(){if(chatStarted)chatConfirmReset();else startChatFlow();}
async function chatRestoreDraft(){const d=chatDraftOffer||chatReadDraft();if(!d)return chatGreeting();chatDraftOffer=null;chatStarted=true;chatStartedAt=Math.min(Date.now(),Number(d.startedAt)||Date.now());Object.assign(chatAnswers,chatSafeAnswers(d.answers));for(const key of Object.keys(CHAT_LOCATION_FIELDS)){const v=d.pending?.[key];if(typeof v==='string'&&v.length<=120&&!chatLanguage.sensitive(v))chatPending[key]=v;}chatMetric('restored');
 if(typeof d.orderId==='string'&&d.orderId.length<=120&&['checkout','complete'].includes(d.phase)){chatLastOrder=d.orderId;chatPhase=d.phase;if(chatPhase==='complete')chatCompletedOrders.add(chatLastOrder);chatInputState();chatProgress();await chatTrack();return;}
 // Catalog IDs are revalidated after a reload; typed aliases stay as pending names.
 for(const [key,f]of Object.entries(CHAT_LOCATION_FIELDS)){if(chatAnswers[key])chatPending[key]=chatAnswers[key];delete chatAnswers[key];delete chatAnswers[f.id];}chatMsg('استعدت المسودة. نتحقق من العناوين المحفوظة، ثم تكمل من البيانات الناقصة.','bot');chatAdvance();}
function chatHelp(){chatMetric('validation_error');const step=BASE_CHAT_STEPS[chatStep];chatMsg(chatPhase==='checkout'||chatPhase==='complete'?'يمكنك تحديث حالة الطلب من السيرفر أو فتح طلب مساعدة للإدارة. لا ترسل أي بيانات بطاقة في المحادثة.':`نحن عند ${CHAT_TITLES[step?.key]||'تجهيز الشحنة'}. تقدر تكتب «ارجع»، «مراجعة»، أو «عدّل الوزن إلى كيلوين». المدن والأحياء تُختار من قائمة مزود الشحن.`,'bot');renderChips([{label:'أكمل المحادثة',onClick:()=>{if(!chatStarted)chatGreeting();else if(['checkout','complete'].includes(chatPhase))chatCheckoutActions();else chatAdvance();}},{label:'طلب مساعدة',onClick:()=>renderChips([['address','العنوان'],['payment','الدفع'],['shipment','الشحن'],['other','أخرى']].map(([category,label])=>({label,onClick:()=>chatRequestHelp(category)})))},{label:'متابعة طلبات المساعدة',onClick:chatSupportStatus}]);}
let chatHelpRequest=null;
async function chatRequestHelp(category){const request=chatHelpRequest?.category===category?chatHelpRequest:{category,id:requestKey()};chatHelpRequest=request;try{await sessionReady;const r=await api('/api/chat/support',{method:'POST',body:JSON.stringify({requestId:request.id,category,stage:chatStage(),...(chatLastOrder?{orderId:chatLastOrder}:{})})});chatMsg('تم تسجيل طلب المساعدة '+r.id+'. يمكنك متابعة رد الإدارة من «متابعة طلبات المساعدة».','bot');chatHelpRequest=null;renderChips([{label:'متابعة طلبات المساعدة',onClick:chatSupportStatus},{label:'العودة للمحادثة',onClick:chatHelp}]);}catch{chatMsg('تعذر تسجيل طلب المساعدة. يمكنك إعادة المحاولة.','bot');renderChips([{label:'إعادة المحاولة',onClick:()=>chatRequestHelp(category)},{label:'العودة',onClick:chatHelp}]);}}
async function chatSupportStatus(){try{const r=await api('/api/chat/support');if(!r.requests.length)chatMsg('لا توجد طلبات مساعدة في جلستك الحالية.','bot');for(const ticket of r.requests)chatMsg(`${ticket.id} — ${ticket.status==='resolved'?'تمت المعالجة':'بانتظار المراجعة'}${ticket.response?'\n'+ticket.response:''}`,'bot');}catch{chatMsg('تعذر تحديث طلبات المساعدة الآن. حاول مرة أخرى.','bot');}renderChips([{label:'العودة للمحادثة',onClick:chatHelp}]);}
let chatTracking=false;
async function chatTrack(){if(chatTracking)return;if(!chatLastOrder){showView('shipments');return;}chatTracking=true;try{let r=await api('/api/orders/'+encodeURIComponent(chatLastOrder));try{await api('/api/orders/'+encodeURIComponent(chatLastOrder)+'/sync',{method:'POST',body:'{}'});r=await api('/api/orders/'+encodeURIComponent(chatLastOrder));}catch{/* Show the last server-confirmed state with its timestamp. */}
 if(r.result)chatShipmentCompleted(r.id);
 chatBox.querySelectorAll('.chat-tracking-card').forEach(n=>n.remove());const box=chatBubble();box.classList.add('chat-tracking-card');const info=r.lifecycle||{};const p=document.createElement('p');p.textContent=`الطلب ${r.orderNumber||r.id}\nالدفع: ${typeof payLabels!=='undefined'?(payLabels[info.paymentState]||'قيد التحقق'):'قيد التحقق'}\nالشحن: ${typeof customerTrackingStatus==='function'?customerTrackingStatus(info.trackingStatus||r.result?.status):'قيد المتابعة'}${info.trackingId?'\nرقم التتبع: '+info.trackingId:''}${info.lastSync?'\nآخر تحديث: '+shippingFormat.date(info.lastSync):''}`;box.append(p);if(r.result)appendWaybillLinks(box,r.result);
 const actions=[{label:'تحديث الحالة',onClick:chatTrack},{label:'شحنة مشابهة',onClick:()=>chatCopyOrder(r)},{label:'مساعدة',onClick:chatHelp}];if(r.state==='created')actions.unshift({label:'اختيار شركة الشحن',primary:true,onClick:()=>chatResumeOrder(r)});else if(info.actions?.canPay||info.actions?.canRenew)actions.unshift({label:'متابعة الدفع',primary:true,onClick:()=>customerPay(r,!!info.actions.canRenew)});else if(info.actions?.canShip)actions.unshift({label:'التحقق وإصدار البوليصة',primary:true,onClick:async()=>{adoptOrder(r);await verifyAndShip('chat');}});renderChips(actions);chatInputState('اكتب «متابعة» لتحديث الحالة أو «مساعدة»');chatProgress();}
 catch{chatMsg('تعذر جلب حالة الطلب. تأكد من تسجيل الدخول بنفس الحساب وحاول مجددًا.','bot');renderChips([{label:'إعادة المحاولة',onClick:chatTrack},{label:'شحناتي',onClick:()=>showView('shipments')},{label:'مساعدة',onClick:chatHelp}]);}finally{chatTracking=false;}}
async function chatResumeOrder(order){try{adoptOrder(order);const r=await api('/api/couriers',{method:'POST',body:JSON.stringify({orderId:order.id,payment:'Prepaid'})});state.couriers=r.couriers;chatPhase='checkout';chatShowCouriers();chatCheckoutActions();}catch(e){chatMsg(e.message,'bot');chatCheckoutActions();}chatProgress();}
function chatCopyOrder(order){const d=order.order||{},sender=d.sender||{};for(const key of Object.keys(chatAnswers))delete chatAnswers[key];Object.assign(chatAnswers,chatSafeAnswers({...d,senderName:sender.name||d.senderName,senderPhone:sender.phone||d.senderPhone,senderCity:sender.city||d.senderCity,senderDistrict:sender.district||d.senderDistrict,senderAddress:sender.address||d.senderAddress,senderCityId:sender.cityId||d.senderCityId,senderDistrictId:sender.districtId||d.senderDistrictId}));chatConfirmReset(true);}
function chatAdoptOrder(order){
  chatRetireActions();clearChatLocation();chatStarted=true;chatPhase=order.result?'complete':'checkout';chatLastOrder=order.id;chatStartedAt=Date.now();
  for(const k of Object.keys(chatAnswers))delete chatAnswers[k];for(const k of Object.keys(chatPending))delete chatPending[k];
  const d=order.order||{},s=d.sender||{};Object.assign(chatAnswers,chatSafeAnswers({...d,senderName:s.name||d.senderName,senderPhone:s.phone||d.senderPhone,senderCity:s.city||d.senderCity,senderDistrict:s.district||d.senderDistrict,senderAddress:s.address||d.senderAddress,senderCityId:s.cityId||d.senderCityId,senderDistrictId:s.districtId||d.senderDistrictId}));
  if(order.result)chatCompletedOrders.add(order.id);chatInputState('اختر طريقة الدفع، أو اكتب «متابعة» أو «مساعدة»');chatProgress();chatSaveDraft();
}
function chatShipmentCompleted(orderId){chatLastOrder=orderId||chatLastOrder;chatPhase='complete';if(!chatCompletedOrders.has(chatLastOrder)){chatCompletedOrders.add(chatLastOrder);chatMetric('completed');}chatProgress();chatSaveDraft();renderChips([{label:'متابعة الشحنة',primary:true,onClick:chatTrack},{label:'شحنة مشابهة',onClick:()=>chatConfirmReset(true)},{label:'شحنة جديدة',onClick:()=>chatConfirmReset(false)}]);}
function chatAnswerQuestion(intent){
 const courier=state.selected||window.getCalculatorChoice?.(),service=courier?courierService(courier):null;
 const answers={
  pickup:service?'بالنسبة إلى '+courier.name+': '+service.label+'. '+service.description+' راجع شروط الشركة الظاهرة في بطاقة العرض.':'طريقة التسليم تختلف حسب العرض: قد يستلم المندوب من عنوانك، أو تسلّم الطرد للفرع أو نقطة تسليم. الحاسبة توضح طريقة كل شركة حسب بياناتها؛ لا نفترض الاستلام من البيت. مدة التوصيل ليست موعد حضور المندوب.',
  verification:'تقدر تقارن الأسعار وتختار شركة مبدئيًا بدون رمز. عند تأكيد بيانات الشحنة قد نطلب التحقق من جوالك إذا لم تكن مسجل الدخول، ثم تؤكد الشركة والسعر قبل الدفع.',
  value:'قيمة المحتويات هي قيمة الأغراض داخل الطرد. اكتب قيمتها بنفسك؛ ليست رسوم الشحن ولا مبلغًا نحصّله من المستلم.',
  price:'الحاسبة تعرض السعر حسب المدينتين والوزن. اختر شركة مبدئيًا، ثم نحدّث السعر وفق بيانات الشحنة قبل الدفع، بما فيه رسوم الوزن الإضافي إن وجدت.',
  steps:'تقدر تختار شركة مبدئيًا من الحاسبة الآن. بعدها أكمل البيانات وراجعها، ثم تحقق من جوالك عند الحاجة وأكد الشركة والسعر قبل الدفع.',
  general:'فهمت أن هذه رسالة سؤال، ولن أحفظها ضمن بيانات الشحنة. أقدر أوضح طريقة تسليم الطرد، اختيار الشركة، التحقق من الجوال أو قيمة المحتويات. تقدر أيضًا تكمل بالنموذج.'
 };
 chatMsg(answers[intent]||answers.general,'bot');
 if(chatStarted&&chatPhase==='collect')chatMsg('ما زلنا عند نفس الخطوة: '+BASE_CHAT_STEPS[chatStep].q,'bot');
 else if(!chatStarted)renderChips([{label:'أكمل بالنموذج',primary:true,onClick:()=>{closeChat();showView('form');document.getElementById('webForm').scrollIntoView({behavior:'smooth'});}},{label:'شحنة بالمحادثة',onClick:()=>startChatFlow()}]);
}
async function chatSend(){const input=document.getElementById('chatInput');if(input.disabled||chatSubmitting)return;const text=input.value.trim();if(!text)return;input.value='';if(chatLanguage.sensitive(text)){chatMsg('لا ترسل بيانات البطاقة هنا. الدفع يكون فقط داخل نموذج ميسر أو نافذة Apple Pay.','bot');return;}chatMsg(text,'user');const question=chatLanguage.question(text);if(question)return chatAnswerQuestion(question);const command=chatLanguage.command(text);
 if(command){if(command.type==='help')return chatHelp();if(command.type==='track')return chatTrack();if(command.type==='reset')return chatConfirmReset();if(command.type==='back')return chatBack();if(command.type==='review')return chatShowReview();if(command.type==='edit'){if(!command.key)return chatShowReview();const locked=['checkout','complete'].includes(chatPhase);chatEditField(command.key);if(command.value&&!locked){if(CHAT_LOCATION_FIELDS[command.key])chatPending[command.key]=command.value;else await chatAnswer(command.value);}return;}}
 if(!chatStarted){startChatFlow(text);return;}if(['checkout','complete'].includes(chatPhase)){chatMsg('اختر إجراءً للطلب، أو اكتب «متابعة» أو «مساعدة».','bot');chatCheckoutActions();return;}
 const parsed=chatLanguage.extract(text);if(Object.keys(parsed).length>=2){chatApplyCompound(text);chatAdvance();return;}if(chatPhase==='review'){chatMsg('يمكنك الضغط على تعديل بجانب أي معلومة، أو كتابة «عدّل الوزن إلى كيلوين».','bot');return;}await chatAnswer(text);}
document.addEventListener('DOMContentLoaded',()=>{
 document.getElementById('chatSend').addEventListener('click',chatSend);document.getElementById('chatInput').addEventListener('keydown',e=>{if(e.key==='Enter'&&!e.isComposing){e.preventDefault();chatSend();}});
 document.getElementById('chatInput').addEventListener('input',event=>{clearTimeout(chatLocationSearchTimer);const location=chatLocation,query=event.target.value;if(!location||location.loading||location.failed||chatLanguage.sensitive(query))return;chatLocationSearchTimer=setTimeout(()=>renderChatLocations(location,query),150);});
 document.getElementById('chatBack').addEventListener('click',chatBack);document.getElementById('chatReview').addEventListener('click',chatShowReview);document.getElementById('chatHelp').addEventListener('click',chatHelp);document.getElementById('chatDiscard').addEventListener('click',()=>chatConfirmReset(false));
 chatGreeting();chatLoadConfig();document.addEventListener('customer-session',chatLoadConfig);
});
