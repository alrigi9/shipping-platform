'use strict';
(()=>{
 const schema=window.analyticsSchema,CONSENT='shipAnalyticsConsentV1',VISITOR='shipAnalyticsVisitorV1',SESSION='shipAnalyticsSessionV1';
 const timeout=()=>typeof AbortSignal.timeout==='function'?AbortSignal.timeout(5000):undefined;
 const uid=()=>Array.from(crypto.getRandomValues(new Uint8Array(16)),n=>n.toString(16).padStart(2,'0')).join('');
 const read=(storage,key)=>{try{return JSON.parse(storage.getItem(key)||'null');}catch{return null;}};
 const write=(storage,key,value)=>{try{value===null?storage.removeItem(key):storage.setItem(key,JSON.stringify(value));}catch{}};
 let preference=read(localStorage,CONSENT),session=read(sessionStorage,SESSION),config=null,queue=[],creating=null,sending=false,lastActivity=Date.now(),lastPage='',lastScroll=0,stopped=false,epoch=0,highestStage=-1;
 // Keep only the active checkout reference in memory. Nothing is sent before
 // consent; a failed link can retry without blocking checkout or duplicating it.
 let activeOrder=null;const linkedOrders=new Set(),linkingOrders=new Set(),linkRetries=new Map();
 if(session?.expiresAt<Date.now()||!['basic','replay'].includes(preference?.mode))session=null;
 const blocked=()=>document.body.classList.contains('admin-mode')||location.hash.startsWith('#/admin')||location.hash.startsWith('#/team')||window.paymentReturnActive||navigator.globalPrivacyControl===true;
 const allowed=()=>!blocked()&&!stopped&&config?.enabled&&['basic','replay'].includes(preference?.mode);
 const privateScreen=()=>!!document.querySelector('#customerOtpDialog[open],#shipmentReview[open],.mysr-host')||!document.getElementById('paySection')?.classList.contains('hidden')||!!document.querySelector('.chat-payment-actions');
 const page=()=>{if(!document.getElementById('view-chat').classList.contains('hidden'))return 'chat';if(location.hash.startsWith('#/receive/'))return 'receive';if(location.hash.startsWith('#/orders'))return 'orders';if(location.hash.startsWith('#/account'))return 'account';if(location.hash.startsWith('#/checkout'))return 'checkout';return 'form';};
 const size=n=>Math.max(0,Math.min(1000,Math.round(n)));
 const boxes=()=>{if(privateScreen()||!['form','checkout'].includes(page()))return [];const regions={sender:'.sender-section',recipient:'.recipient-section',parcel:'.parcel-section',couriers:'#courierList',payment:'#paySection'};return Object.entries(regions).flatMap(([zone,selector])=>{const el=document.querySelector(selector);if(!el||!el.getClientRects().length)return [];const b=el.getBoundingClientRect();if(b.bottom<=0||b.top>=innerHeight)return [];return [{zone,x:size(b.left/innerWidth*1000),y:size(b.top/innerHeight*1000),w:size(b.width/innerWidth*1000),h:size((Math.min(innerHeight,b.bottom)-Math.max(0,b.top))/innerHeight*1000)}];});};
 const source=()=>{try{const host=new URL(document.referrer).hostname.replace(/^www\./,'');if(host===location.hostname)return 'direct';for(const [key,domains]of Object.entries({google:['google.com','google.com.sa'],bing:['bing.com'],instagram:['instagram.com'],facebook:['facebook.com','fb.com'],tiktok:['tiktok.com'],snapchat:['snapchat.com'],x:['t.co','x.com','twitter.com']}))if(domains.some(d=>host===d||host.endsWith('.'+d)))return key;return 'referral';}catch{return 'direct';}};
 const browser=()=>{const ua=navigator.userAgent;return /Edg\//.test(ua)?'edge':/Firefox|FxiOS/.test(ua)?'firefox':/Chrome|CriOS/.test(ua)?'chrome':/Safari/.test(ua)?'safari':'other';};
 async function ensure(){
  if(!allowed())return null;if(session&&session.expiresAt>Date.now())return session;if(creating)return creating;
  const generation=epoch;let visitor=read(localStorage,VISITOR);if(!visitor||visitor.until<Date.now()){visitor={id:uid(),until:Date.now()+30*86400000};write(localStorage,VISITOR,visitor);}
  creating=(async()=>{try{const r=await fetch('/api/analytics/sessions',{method:'POST',signal:timeout(),headers:{'Content-Type':'application/json'},body:JSON.stringify({visitor:visitor.id,consent:preference.mode,device:/iPad|Tablet|Android(?!.*Mobile)/i.test(navigator.userAgent)||navigator.maxTouchPoints>1&&/Macintosh/.test(navigator.userAgent)?'tablet':/Mobi|iPhone/i.test(navigator.userAgent)?'mobile':'desktop',browser:browser(),source:source()})});if(!r.ok){stopped=true;return null;}const next=await r.json();
   if(generation!==epoch||!allowed()){await erase(next);return null;}session=next;write(sessionStorage,SESSION,session);return session;
  }catch{return null;}finally{creating=null;}})();return creating;
 }
 function track(type,data={}){
  if(!allowed()||!session||queue.length>=60||session.remaining===0)return;
  if(type==='stage'){if(data.stage<=highestStage)return;highestStage=data.stage;}
  if(['click','focus','scroll'].includes(type)&&(!session.recording||privateScreen()))return;
  const event={id:uid(),type,page:page(),offset:Math.min(12*3600000,Math.max(0,Date.now()-session.createdAt)),...data};
  if(session.recording&&!privateScreen()&&['page','click','focus','scroll'].includes(type))event.layout=boxes();queue.push(event);
 }
 async function flush(keepalive=false){
  if(sending||!allowed()||!session||document.hidden&&!keepalive||Date.now()-lastActivity>300000&&!queue.length)return;
  const current=session,generation=epoch,batch=queue.splice(0,30);sending=true;
  try{const r=await fetch('/api/analytics/sessions/'+current.id+'/events',{method:'POST',signal:timeout(),headers:{'Content-Type':'application/json',Authorization:'Bearer '+current.token},body:JSON.stringify({events:batch,page:page()}),keepalive});
   if(generation!==epoch)return;
   if(r.ok){const b=await r.json();current.remaining=b.remaining;current.recording=b.recording;write(sessionStorage,SESSION,current);}
   else if([404,410].includes(r.status)){session=null;write(sessionStorage,SESSION,null);stopped=true;queue=[];}
   else if(r.status>=500||r.status===429)queue=batch.concat(queue).slice(0,60);
  }catch{if(generation===epoch)queue=batch.concat(queue).slice(0,60);}finally{sending=false;}
 }
 async function linkOrder(){
  if(!allowed()||!session||!activeOrder)return;
  const current=session,order=activeOrder,generation=epoch,key=current.id+':'+order.id;
  if(order.stage>0)track('stage',{stage:order.stage});
  if(linkedOrders.has(key)||linkingOrders.has(key)||(linkRetries.get(key)||0)>Date.now())return;
  linkingOrders.add(key);
  try{const r=await fetch('/api/analytics/sessions/'+current.id+'/order',{method:'POST',signal:timeout(),headers:{'Content-Type':'application/json',Authorization:'Bearer '+current.token},body:JSON.stringify({orderId:order.id})});
   if(generation!==epoch||!allowed())return;
   if(r.ok){linkedOrders.add(key);linkRetries.delete(key);}
   else if([400,403,404].includes(r.status))linkRetries.set(key,Infinity);
   else linkRetries.set(key,Date.now()+15000);
  }catch{if(generation===epoch)linkRetries.set(key,Date.now()+15000);}finally{linkingOrders.delete(key);}
 }
 async function navigate(){if(blocked()){queue=[];lastPage='';if(dialog.open)dialog.close();return;}if(!await ensure())return;const next=page();if(next!==lastPage){lastPage=next;track('page');}await linkOrder();}
 async function erase(s){if(!s)return true;try{const r=await fetch('/api/analytics/sessions/'+s.id,{method:'DELETE',signal:timeout(),headers:{Authorization:'Bearer '+s.token}});return r.ok||r.status===404;}catch{return false;}}
 async function eraseVisitor(visitor){if(!visitor)return true;try{const r=await fetch('/api/analytics/erase',{method:'POST',signal:timeout(),headers:{'Content-Type':'application/json'},body:JSON.stringify({visitor})});return r.ok;}catch{return false;}}
 const dialog=document.getElementById('analyticsConsent'),message=document.getElementById('analyticsPrivacyMessage');
 function openPreferences(){if(blocked())return;dialog.classList.add('privacy-expanded');if(dialog.open)dialog.close();dialog.showModal();}
 async function choose(mode){
  epoch++;const old=session,visitor=read(localStorage,VISITOR)?.id;session=null;queue=[];lastPage='';highestStage=-1;stopped=false;write(sessionStorage,SESSION,null);
  preference={mode,at:Date.now()};write(localStorage,CONSENT,preference);dialog.close();
  if(mode==='none'||old){const erased=await eraseVisitor(visitor);if(!erased){message.textContent='أوقفنا التتبع، وتعذر حذف السجل السابق الآن. أعد محاولة الحذف من إعدادات الخصوصية.';write(localStorage,'shipAnalyticsDeletePending',{visitor});}else if(visitor)write(localStorage,'shipAnalyticsDeletePending',null);}
  if(mode==='none')write(localStorage,VISITOR,null);dialog.close();if(mode!=='none')await navigate();
 }
 document.querySelectorAll('[data-analytics-consent]').forEach(b=>b.addEventListener('click',()=>choose(b.dataset.analyticsConsent)));
 document.getElementById('analyticsPrivacy').addEventListener('click',openPreferences);
 dialog.addEventListener('cancel',event=>{event.preventDefault();choose('none');});
 document.getElementById('analyticsDelete').addEventListener('click',async()=>{await choose('none');const pending=read(localStorage,'shipAnalyticsDeletePending');if(pending&&await eraseVisitor(pending.visitor)){write(localStorage,'shipAnalyticsDeletePending',null);message.textContent='تم إيقاف التتبع وحذف بيانات الزيارات المرتبطة بهذا المتصفح.';}else if(!pending)message.textContent='تم إيقاف التتبع وحذف بيانات الزيارات المرتبطة بهذا المتصفح.';});
 const targetId={senderShortFetch:'short_sender',shortFetch:'short_recipient',saveSender:'save_address',refreshCouriers:'refresh_quotes',chatLauncher:'open_chat',chatClose:'close_chat',chatExpand:'expand_chat',confirmShipmentReview:'create_order',refreshShipments:'tracking'};
 document.addEventListener('click',event=>{
  lastActivity=Date.now();const target=event.target.closest('button,input,a,.courier');
  if(target&&allowed()&&session){
   // Payment controls contribute only a coarse stage. No clicks, layout or fields are recorded there.
   if(target.matches('.apay-btn,.pay-card-btn'))track('stage',{stage:4});
   else if(!privateScreen()){
    const key=targetId[target.id]||(target.matches('.courier,.courier-btn')?'courier':target.name?.endsWith('AddressMode')?'address_mode':target.hasAttribute('data-address-manual')?'manual_address':null);
    if(key){track('click',{target:key,x:size(event.clientX/innerWidth*1000),y:size(event.clientY/innerHeight*1000)});if(key==='courier')track('stage',{stage:3});}
   }
  }setTimeout(navigate,0);
 },true);
 document.addEventListener('focusin',event=>{lastActivity=Date.now();if(event.target.closest('.sender-section,.recipient-section'))track('stage',{stage:1});const fields={senderName:'sender_name',senderPhone:'sender_phone',senderCitySearch:'sender_city',senderDistrictSearch:'sender_district',senderAddress:'sender_address',recipientName:'recipient_name',recipientPhone:'recipient_phone',citySearch:'recipient_city',districtSearch:'recipient_district',recipientAddress:'recipient_address',weightKg:'weight',orderTotal:'value',noOfBox:'boxes'};const target=fields[event.target.id||event.target.name];if(target)track('focus',{target});});
 let lastValidation=0;document.addEventListener('invalid',event=>{if(Date.now()-lastValidation<2000||privateScreen()||!event.target.closest('#webForm'))return;lastValidation=Date.now();track('validation',{category:'addresses'});},true);
 addEventListener('scroll',()=>{lastActivity=Date.now();if(Date.now()-lastScroll<2000)return;lastScroll=Date.now();track('scroll',{scroll:size(scrollY/Math.max(1,document.documentElement.scrollHeight-innerHeight)*1000)});},{passive:true});
 addEventListener('hashchange',navigate);addEventListener('popstate',navigate);addEventListener('pagehide',()=>flush(true));document.addEventListener('visibilitychange',()=>{if(document.hidden)flush(true);else navigate();});
 addEventListener('storage',event=>{if(event.key===CONSENT){preference=read(localStorage,CONSENT);if(preference?.mode==='none'){epoch++;queue=[];session=null;write(sessionStorage,SESSION,null);}else navigate();}});
 window.shipAnalytics={
  stage:stage=>{if(Number.isInteger(stage)&&stage>=0&&stage<=4)track('stage',{stage});},
  request:(category,duration,status)=>{if(Object.hasOwn(schema.categories,category))track('request',{category,duration:Math.max(0,Math.min(120000,Math.round(duration))),status});},
  order:async(orderId,stage=0)=>{if(typeof orderId!=='string'||!orderId||orderId.length>80)return;const nextStage=Number.isInteger(stage)&&stage>=0&&stage<=4?stage:0;activeOrder={id:orderId,stage:activeOrder?.id===orderId?Math.max(activeOrder.stage,nextStage):nextStage};if(!await ensure())return;await linkOrder();},
  clearOrder:()=>{activeOrder=null;},navigate
 };
 async function loadConfig(){try{const pending=read(localStorage,'shipAnalyticsDeletePending');if(pending&&await eraseVisitor(pending.visitor))write(localStorage,'shipAnalyticsDeletePending',null);const r=await fetch('/api/analytics/config',{signal:timeout()});if(!r.ok)return;config=await r.json();if(!config.enabled){queue=[];return;}if(!config.replay&&session){session.recording=false;queue=queue.filter(e=>!['click','focus','scroll'].includes(e.type)).map(({layout,x,y,...e})=>e);}
  if(!blocked()){document.getElementById('analyticsPrivacy').classList.remove('hidden');if(!preference){if(!dialog.open)dialog.show();}else await navigate();}
 }catch{}}
 setInterval(()=>{if(!document.hidden){navigate();flush();}},15000);setInterval(loadConfig,60000);loadConfig();
})();
