'use strict';
(()=>{
 const panel=document.querySelector('[data-admin-panel=customers]');if(!panel)return;
 const section=document.createElement('section');section.className='settings-box customer-ranking';section.setAttribute('aria-labelledby','rankingTitle');
 section.innerHTML=`<h3 id="rankingTitle">العملاء الأكثر شحنًا</h3>
 <p class="hint">حسب حساب منشئ الطلب، بما فيه وسيط الشحن. نحسب البوالص الصادرة ذات الدفع المؤكد فقط. الاسترداد الكامل مستبعد، والجزئي يُخصم من إجمالي المشتريات. الفترة حسب تاريخ إصدار البوليصة بتوقيت السعودية.</p>
 <form id="rankingFilters" class="ranking-filters"><div><label for="rankingPeriod">الفترة</label><select id="rankingPeriod"><option value="all">كل الفترات</option><option value="today">اليوم</option><option value="month">هذا الشهر</option><option value="custom">فترة محددة</option></select></div>
 <div id="rankingDates" class="ranking-dates" hidden><div><label for="rankingFrom">من تاريخ</label><input id="rankingFrom" type="date"></div><div><label for="rankingTo">إلى تاريخ</label><input id="rankingTo" type="date"></div></div>
 <button class="secondary" type="submit">عرض الترتيب</button></form>
 <p id="rankingStatus" role="status" aria-live="polite"></p><div id="rankingTotals" class="ranking-totals"></div>
 <div id="rankingResults"></div><div id="rankingPager" class="pagination" hidden><button type="button" id="rankingPrev" class="secondary">السابق</button><span id="rankingPage"></span><button type="button" id="rankingNext" class="secondary">التالي</button></div>`;
 panel.querySelector('h2').after(section);
 const el=id=>document.getElementById(id),money=n=>Number(n).toFixed(2)+' ريال';let page=1,ticket=0;
 function render(data){
  el('rankingTotals').textContent=`${data.totals.customers} عميل · ${data.totals.waybills} بوليصة · ${money(data.totals.netSalesSar)} إجمالي المشتريات بعد الاسترداد`;
  const box=el('rankingResults');box.replaceChildren();
  if(!data.customers.length){const empty=document.createElement('p');empty.className='empty-state';empty.textContent='لا توجد بوالص مدفوعة وصادرة لحسابات العملاء خلال هذه الفترة.';box.append(empty);}
  for(const c of data.customers){
   const card=document.createElement('article');card.className='ranking-customer';
   const head=document.createElement('div');head.className='ranking-identity';
   const rank=document.createElement('span');rank.className='ranking-position';rank.textContent='#'+c.rank;
   const identity=document.createElement('div'),phone=document.createElement('bdi');phone.dir='ltr';phone.textContent=c.phone;identity.append(phone);
   if(c.name){const name=document.createElement('p');name.textContent=c.name;identity.append(name);}head.append(rank,identity);card.append(head);
   const stats=document.createElement('dl');
   for(const [label,value]of [['البوالص',String(c.waybills)],['المشتريات بعد الاسترداد',money(c.netSalesSar)],['آخر إصدار في الفترة',shippingFormat.date(c.lastShipmentAt)]]){const group=document.createElement('div'),dt=document.createElement('dt'),dd=document.createElement('dd');dt.textContent=label;dd.textContent=value;group.append(dt,dd);stats.append(group);}card.append(stats);
   const link=document.createElement('a');link.href='#/admin?tab=shipments&order='+encodeURIComponent(c.lastOrderId);link.textContent='عرض آخر طلب';link.className='ranking-order';card.append(link);box.append(card);
  }
  el('rankingPager').hidden=data.total<=data.pageSize;
  el('rankingPage').textContent=`صفحة ${data.page} من ${Math.max(1,Math.ceil(data.total/data.pageSize))}`;
  el('rankingPrev').disabled=data.page<=1;el('rankingNext').disabled=data.page*data.pageSize>=data.total;
 }
 async function load(){
  const current=++ticket;section.setAttribute('aria-busy','true');el('rankingStatus').textContent='جاري تحميل الترتيب…';el('rankingResults').replaceChildren();el('rankingTotals').textContent='';el('rankingPager').hidden=true;
  const q=new URLSearchParams({period:el('rankingPeriod').value,page});if(q.get('period')==='custom'){q.set('from',el('rankingFrom').value);q.set('to',el('rankingTo').value);}
  try{const data=await adminApi('/api/admin/customer-ranking?'+q);if(current!==ticket)return;render(data);el('rankingStatus').textContent='آخر تحديث: '+shippingFormat.date(Date.now());}
  catch(e){if(current===ticket)el('rankingStatus').textContent=e.message||'تعذر تحميل الترتيب. حاول مجددًا.';}
  finally{if(current===ticket)section.setAttribute('aria-busy','false');}
 }
 el('rankingPeriod').addEventListener('change',()=>{const custom=el('rankingPeriod').value==='custom';el('rankingDates').hidden=!custom;el('rankingFrom').required=el('rankingTo').required=custom;page=1;if(!custom)load();else{ticket++;section.setAttribute('aria-busy','false');el('rankingResults').replaceChildren();el('rankingTotals').textContent='';el('rankingPager').hidden=true;el('rankingStatus').textContent='حدد الفترة ثم اضغط عرض الترتيب.';}});
 el('rankingFilters').addEventListener('submit',e=>{e.preventDefault();page=1;load();});
 el('rankingPrev').addEventListener('click',()=>{page=Math.max(1,page-1);load();});el('rankingNext').addEventListener('click',()=>{page++;load();});
 document.addEventListener('admin-loaded',load);
 document.addEventListener('click',e=>{if(e.target.closest('[data-admin-tab=customers]'))load();});
})();
