'use strict';
(()=>{
 const el=id=>document.getElementById(id),labels={started:'بدء الشحنة',role:'اختيار الدور',contact:'الاسم والجوال',address:'العنوان',details:'تفاصيل الطرد',review:'المراجعة',otp:'طلب التحقق',verified:'نجاح التحقق',companies:'الشركات',payment:'فتح الدفع',support:'المساعدة',abandoned:'مسودة متروكة'};
 function line(box,text){const p=document.createElement('p');p.textContent=text;box.append(p);}
 function rate(n,d){return d?Math.round(n/d*100)+'٪ ('+n+' من '+d+')':'لا توجد محاولات كافية';}
 async function load(){
  const metrics=el('telegramAdminMetrics'),queue=el('telegramAdminQueue'),funnel=el('telegramAdminFunnel'),button=el('refreshTelegramAdmin');button.disabled=true;
  try{const r=await adminApi('/api/admin/telegram-overview');metrics.replaceChildren();queue.replaceChildren();funnel.replaceChildren();const stages=Object.fromEntries(r.funnel.map(x=>[x.stage,x.count])),o=r.outcomes;
   line(metrics,`بدأت ${r.journeys} رحلة — ${o.paid||0} مدفوعة — ${o.issued||0} بوليصة صدرت — ${o.sent||0} أُرسلت إلى تيلجرام.`);
   line(metrics,'نجاح التحقق: '+rate(stages.verified||0,stages.otp||0));line(metrics,'طلبات مدفوعة من الطلبات المتابَعة: '+rate(o.paid||0,o.orders||0));
   line(metrics,'متوسط الدفع إلى الإصدار: '+(r.timing.issueSeconds==null?'لا توجد عينة مكتملة':Math.round(r.timing.issueSeconds)+' ثانية')+' — الإصدار إلى إرسال الملف: '+(r.timing.sendSeconds==null?'لا توجد عينة مكتملة':Math.round(r.timing.sendSeconds)+' ثانية'));
   for(const j of r.attention){const card=document.createElement('article');card.className='account-item';line(card,j.orderNumber+' — '+(j.status==='blocked'?'تيلجرام رفض الإرسال؛ قد تكون المحادثة محظورة':j.sent_at?'تحديث المتابعة يحتاج مراجعة':j.ready_at?'البوليصة جاهزة ولم يتأكد إرسالها':'تم الدفع؛ نتابع الإصدار'));line(card,'محاولات إرسال الملف: '+j.attempts+' — آخر تحديث: '+shippingFormat.date(j.updated_at));const retry=document.createElement('button');retry.className='secondary';retry.textContent='إعادة محاولة المتابعة والإرسال';retry.onclick=async()=>{retry.disabled=true;try{await adminApi('/api/admin/telegram-delivery/'+encodeURIComponent(j.order_id)+'/retry',{method:'POST',body:'{}'});line(card,'سُجل الطلب؛ يلتقطه البوت خلال دقيقة عند عمل الخدمة.');}catch(e){line(card,e.message);retry.disabled=false;}};const details=document.createElement('button');details.className='secondary';details.textContent='تفاصيل الطلب';details.onclick=async()=>{details.disabled=true;try{const order=await adminApi('/api/admin/orders/'+encodeURIComponent(j.order_id)+'/details');const view=orderCard(order,true);view.open=true;card.append(view);}catch(e){line(card,e.message);details.disabled=false;}};card.append(retry,details);queue.append(card);}
   if(!r.attention.length)line(queue,'لا توجد طلبات تحتاج إعادة إرسال أو متابعة حالياً.');
   for(const [stage,label]of Object.entries(labels))if(stages[stage])line(funnel,label+': '+stages[stage]);
   line(funnel,'التوقف أدناه يعني عدم وجود تقدم لمدة 30 دقيقة؛ لا يثبت سبب المغادرة.');for(const x of r.stopped)line(funnel,(labels[x.stage]||x.stage)+': '+x.count+' متوقفة');
  }catch(e){metrics.textContent=e.message;}finally{button.disabled=false;}
 }
 el('refreshTelegramAdmin').addEventListener('click',load);document.addEventListener('admin-loaded',load);document.addEventListener('click',e=>{if(e.target.closest('[data-admin-tab="telegram"]'))load();});
})();
