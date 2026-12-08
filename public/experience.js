'use strict';
(()=>{
 const el=id=>document.getElementById(id),form=el('webForm'),sections=[...form.querySelectorAll(':scope > .shipment-section')];
 const make=(tag,cls,text)=>{const n=document.createElement(tag);if(cls)n.className=cls;if(text)n.textContent=text;return n;};
 let step=0,quoteMode=false;
 const footer=make('div','wizard-actions'),back=make('button','secondary','رجوع'),next=make('button','primary','التالي: المستلم'),submit=form.querySelector('[type=submit]');back.type=next.type='button';submit.textContent='مراجعة وعرض الشركات';footer.append(back,next,submit);form.append(footer);
 const workspace=make('div','shipment-workspace'),content=form.closest('.card'),aside=make('aside','shipment-summary');aside.setAttribute('aria-label','ملخص الشحنة');
 content.before(workspace);workspace.append(content,aside);aside.innerHTML='<h3>ملخص الشحنة</h3><div class="route-stop"><small>من</small><strong id="summarySender">عنوان المرسل</strong><span id="summarySenderPlace">لم يُحدد بعد</span></div><div class="route-stop"><small>إلى</small><strong id="summaryRecipient">عنوان المستلم</strong><span id="summaryRecipientPlace">لم يُحدد بعد</span></div><p id="summaryParcel"></p><p id="summaryCourier"></p><div class="summary-next"><strong>الخطوة التالية</strong><p id="summaryNext"></p></div><p class="hint">السعر النهائي يظهر بعد اختيار المسار والشركة. الدفع عبر ميسر.</p>';
 function snapshot(){const d=Object.fromEntries(new FormData(form));for(const [key,id]of Object.entries({senderCity:'senderCitySearch',senderDistrict:'senderDistrictSearch',city:'citySearch',district:'districtSearch'}))d[key]=el(id).value;d.senderPhone=nationalMobile(d.senderPhone);d.recipientPhone=nationalMobile(d.recipientPhone);return d;}
 function summary(){const d=snapshot();el('summarySender').textContent=d.senderName||'عنوان المرسل';el('summaryRecipient').textContent=d.recipientName||'عنوان المستلم';el('summarySenderPlace').textContent=[d.senderCity,d.senderDistrict].filter(Boolean).join('، ')||'لم يُحدد بعد';el('summaryRecipientPlace').textContent=[d.city,d.district].filter(Boolean).join('، ')||'لم يُحدد بعد';el('summaryParcel').textContent=(d.weightKg||'—')+' كغ · '+(d.noOfBox||'—')+' صندوق';el('summaryCourier').textContent=state.selected?state.selected.name+' — '+state.selected.priceSar+' ريال':'';}
 function render(focus=false){
  sections.forEach((s,i)=>s.classList.toggle('wizard-hidden',quoteMode||i!==step));footer.classList.toggle('hidden',quoteMode);back.disabled=step===0;next.classList.toggle('hidden',step===2);submit.classList.toggle('hidden',step!==2);next.textContent=step===0?'التالي: المستلم':'التالي: تفاصيل الشحنة';
  el('wizardMessage').textContent=quoteMode?'راجع الشركة وطريقة التسليم قبل الدفع.':['العناوين · بيانات المرسل','العناوين · بيانات المستلم','راجع الوزن والمحتويات قبل عرض الشركات'][step];
  if(quoteMode)hide(el('draftNotice'));
  const active=quoteMode?(state.selected?3:2):step===2?1:0;[...el('shipmentSteps').children].forEach((li,i)=>{if(i===active)li.setAttribute('aria-current','step');else li.removeAttribute('aria-current');li.classList.toggle('complete',i<active);});
  el('summaryNext').textContent=quoteMode?'اختر الخدمة المناسبة لك، وراجع المبلغ قبل الدفع.':step===0?'أدخل بيانات الاستلام، ثم نكمل عنوان المستلم.':step===1?'أكمل عنوان التوصيل، ثم تفاصيل الشحنة.':'راجع البيانات؛ لن يُخصم مبلغ عند عرض الشركات.';summary();
  if(focus){const legend=sections[step].querySelector('legend');legend.tabIndex=-1;legend.focus({preventScroll:true});sections[step].scrollIntoView({behavior:'smooth',block:'start'});}
 }
 const valid=()=>{if(step<2&&!window.validateAddressEntry(step===0?'sender':'recipient'))return false;return [...sections[step].querySelectorAll('input,select,textarea')].filter(n=>n.willValidate).every(n=>n.reportValidity());};
 next.addEventListener('click',()=>{if(valid()){step++;render(true);}});back.addEventListener('click',()=>{step=Math.max(0,step-1);render(true);});
 form.addEventListener('invalid',e=>{const index=sections.findIndex(s=>s.contains(e.target));if(index>=0&&index!==step){step=index;quoteMode=false;render();}},true);
 form.addEventListener('keydown',e=>{if(e.key==='Enter'&&step<2&&e.target.matches('input')&&!e.target.closest('.city-search,.short-address-row')){e.preventDefault();next.click();}});
 form.addEventListener('input',summary);form.addEventListener('change',summary);document.addEventListener('address-lookup-applied',summary);
 const flow=el('flowCard');content.append(flow);const edit=make('button','secondary','تعديل بيانات الشحنة');edit.type='button';flow.prepend(edit);
 edit.addEventListener('click',()=>{if(paymentStartPending||paymentSubmitting)return;if(state.paymentId&&!confirm('بدأ الدفع لهذا الطلب. تعديل البيانات ينشئ طلبًا آخر، ولا يلغي الطلب الحالي. متابعة؟'))return;resetSelection();quoteMode=false;step=0;render(true);});
 new MutationObserver(()=>{const active=!flow.classList.contains('hidden')&&!el('view-form').classList.contains('hidden');if(active!==quoteMode){quoteMode=active;render();}else if(active)render();}).observe(flow,{attributes:true,attributeFilter:['class']});
 new MutationObserver(()=>{if(quoteMode)render();}).observe(el('paySection'),{attributes:true,attributeFilter:['class']});
 window.refreshShipmentWorkspace=()=>{quoteMode=false;step=0;render();};
 document.addEventListener('customer-view',event=>{const name=event.detail.name;if(name==='form'&&flow.parentElement!==content)content.append(flow);else if(name!=='form'&&flow.parentElement===content)el('view-checkout').after(flow);document.body.classList.toggle('customer-form-active',name==='form');document.querySelectorAll('#customerNav a').forEach(a=>{if(a.hash===customerRoutes[name])a.setAttribute('aria-current','page');else a.removeAttribute('aria-current');});if(name==='form'){quoteMode=!flow.classList.contains('hidden');render();}});
 function toChat(){
  if(paymentStartPending||paymentSubmitting||chatSubmitting)return;
  if(state.orderId){openChat();chatLastOrder=state.orderId;chatPhase='checkout';chatTrack();return;}
  const data=snapshot();if(data.senderName||data.recipientName){chatClear();chatStarted=true;chatStartedAt=Date.now();chatPhase='collect';for(const step of BASE_CHAT_STEPS){const v=data[step.key];if(v!=null&&v!==''&&step.validate(String(v))===true)chatAnswers[step.key]=v;}for(const key of ['senderCityId','senderDistrictId','cityId','districtId'])if(Number(data[key])>0)chatAnswers[key]=Number(data[key]);
   if(data.senderCityId)chatAnswers.senderShortAddress='';if(data.cityId)chatAnswers.shortAddress='';openChat();chatAdvance();
  }else openChat();
 }
 el('startWithChat').addEventListener('click',toChat);el('startWithForm').addEventListener('click',()=>{closeChat();render(true);});
 const formLink=document.querySelector('.chat-links a[href="#/new"]');formLink.addEventListener('click',async e=>{e.preventDefault();if(chatSubmitting||paymentStartPending||paymentSubmitting)return;if(chatStarted&&!['checkout','complete'].includes(chatPhase)){try{await window.fillShippingDraft(chatAnswers);window.refreshShipmentWorkspace();}catch(err){el('webError').textContent=err.message;show(el('webError'));}}else showView('form');});
 function nav(){document.querySelectorAll('#customerNav a').forEach(a=>{if(a.hash===(location.hash.split('?')[0]||'#/new'))a.setAttribute('aria-current','page');else a.removeAttribute('aria-current');});}nav();addEventListener('hashchange',nav);
 // Fill missing label associations without changing submitted fields.
 form.querySelectorAll('label:not([for])').forEach((label,i)=>{const input=label.nextElementSibling;if(input?.matches('input,select,textarea')){input.id||='shipmentInput'+i;label.htmlFor=input.id;}});
 async function publicOffer(){if(el('promo-strip').dataset.rendered==='true')return;try{const {offer}=await api('/api/experience/content');const box=el('promoContent');box.replaceChildren();if(!offer.enabled){hide(el('promo-strip'));return;}const strong=make('strong','',offer.title);box.append(strong);for(const c of offer.couriers)box.append(make('span','',c.name+' — '+c.priceSar.toFixed(2)+' ريال'+(c.includedKg?' حتى '+c.includedKg+' كغ':'')));const details=make('details'),title=make('summary','','شروط العرض');details.append(title,make('p','',offer.terms));box.append(details);if(!sessionStorage.getItem('shipPromoDismissed'))show(el('promo-strip'));}catch{hide(el('promo-strip'));}}
 publicOffer();el('promo-close').addEventListener('click',()=>{hide(el('promo-strip'));try{sessionStorage.setItem('shipPromoDismissed','1');}catch{}});
 // Non-blocking first-visit consent; optional details retain all privacy information.
 const privacy=el('analyticsConsent'),paragraphs=[...privacy.querySelectorAll(':scope > p')],details=make('details','privacy-details');details.append(make('summary','','كيف تُستخدم البيانات؟'));paragraphs.forEach(p=>details.append(p));privacy.querySelector('h3').after(make('p','privacy-intro','اختر ما يناسبك. يمكنك استخدام الموقع بدون تتبع.'),details);
 document.body.classList.toggle('customer-form-active',!el('view-form').classList.contains('hidden'));
 render();
})();
