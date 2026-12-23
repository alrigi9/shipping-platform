'use strict';
(()=>{
 const el=id=>document.getElementById(id),steps={role:'اختيار الدور',phone:'جوال صاحب الطلب',otp:'رمز التحقق',senderContact:'اسم وجوال المرسل',recipientContact:'اسم وجوال المستلم',senderCity:'مدينة المرسل',senderDistrict:'حي المرسل',senderAddress:'عنوان المرسل',city:'مدينة المستلم',district:'حي المستلم',address:'عنوان المستلم',shipment:'تفاصيل الطرد',itemDescription:'المحتويات',orderTotal:'قيمة المحتويات',weightKg:'الوزن',review:'المراجعة',payment:'الشركات والدفع',done:'البوليصة جاهزة'};
 const reasons={otp_send_failed:'تعذر إرسال الرمز',otp_invalid:'الرمز غير صحيح أو منتهٍ',otp_format:'صيغة رمز غير صحيحة',rate_limited:'حد المحاولات',session_unavailable:'تعذر التحقق من الجلسة',catalog_unavailable:'تعذر تحميل المدن أو الأحياء',order_failed:'تعذر إنشاء الطلب',carriers_failed:'تعذر جلب الشركات',no_carriers:'لا شركات متاحة للمسار',payment_failed:'تعذر تجهيز الدفع',unexpected:'خطأ تقني غير متوقع'};
 let page=1,busy=false;
 function line(parent,text){const p=document.createElement('p');p.textContent=text;parent.append(p);}
 async function load(){
  if(busy)return;busy=true;el('refreshInstagramAdmin').disabled=true;
  const box=el('instagramAdminRows'),summary=el('instagramAdminMetrics');
  try{
   const r=await adminApi('/api/admin/instagram-overview?scope='+el('instagramAdminScope').value+'&page='+page);
   box.replaceChildren();summary.replaceChildren();
   line(summary,`${r.summary.conversations} محادثة · ${r.summary.journeys} رحلة · ${r.summary.completed||0} وصلت لمرحلة البوليصة`);
   line(summary,`إرسالات OTP: ${r.summary.otpSends} · محاولات التحقق بالرمز: ${r.summary.otpAttempts}`);
   for(const j of r.rows){
    const card=document.createElement('article');card.className='account-item';
    line(card,(j.orderNumber||'رحلة '+j.id.slice(0,8))+' · محادثة '+j.conversation_code+' — '+(j.is_test?'اختبار':'عميل')+' — '+({sender:'مرسل',recipient:'مستلم',broker:'وسيط'}[j.role]||'لم يختر الدور'));
    line(card,'آخر خطوة: '+(steps[j.step]||j.step)+(j.inactive?' · لا نشاط منذ 30 دقيقة أو أكثر':''));
    line(card,'آخر خطأ مسجل: '+(reasons[j.reason]||'لا يوجد؛ سبب التوقف غير معروف'));
    line(card,`إرسال الرمز: ${j.otp_sends} · محاولة تحقق: ${j.otp_attempts} · معالجة آخر تفاعل: ${(j.response_ms/1000).toFixed(1)} ثانية`);
    line(card,'آخر تحديث: '+shippingFormat.date(j.updated_at));
    const mark=document.createElement('button');mark.type='button';mark.className='secondary';mark.textContent=j.is_test?'تصنيف كعميل':'هذه محادثة اختبار';
    mark.onclick=async()=>{mark.disabled=true;try{await adminApi('/api/admin/instagram-journeys/'+encodeURIComponent(j.id)+'/test',{method:'POST',body:JSON.stringify({isTest:!j.is_test})});await load();}catch(e){line(card,e.message);mark.disabled=false;}};card.append(mark);
    if(j.order_id){const details=document.createElement('button');details.type='button';details.className='secondary';details.textContent='تفاصيل الطلب';details.onclick=async()=>{details.disabled=true;try{const o=await adminApi('/api/admin/orders/'+encodeURIComponent(j.order_id)+'/details');const view=orderCard(o,true);view.open=true;card.append(view);}catch(e){line(card,e.message);details.disabled=false;}};card.append(details);}
    box.append(card);
   }
   if(!r.rows.length)line(box,'لا توجد رحلات بهذا التصنيف. يبدأ التسجيل من تشغيل التحديث؛ المحادثات القديمة لا تُحتسب بأثر رجعي.');
   el('instagramAdminPage').textContent=`صفحة ${r.page} من ${r.pages} — ${r.total} رحلة`;
   el('instagramAdminPrev').disabled=page<=1;el('instagramAdminNext').disabled=page>=r.pages;
  }catch(e){summary.textContent=e.message;}finally{busy=false;el('refreshInstagramAdmin').disabled=false;}
 }
 el('refreshInstagramAdmin').onclick=load;
 el('instagramAdminScope').onchange=()=>{page=1;load();};
 el('instagramAdminPrev').onclick=()=>{page--;load();};el('instagramAdminNext').onclick=()=>{page++;load();};
 document.addEventListener('admin-loaded',load);document.addEventListener('click',e=>{if(e.target.closest('[data-admin-tab="instagram"]'))load();});
})();
