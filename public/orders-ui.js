'use strict';
const orderLabels={order_creating:'جاري تجهيز الطلب',order_creation_failed:'فشل تجهيز الطلب',order_creation_unknown:'نتيجة التجهيز غير مؤكدة',order_review:'تجهيز يحتاج مراجعة',created:'بانتظار اختيار الشركة والدفع',payment_creating:'جاري إنشاء فاتورة الدفع',awaiting_payment:'بانتظار الدفع',payment_failed:'فشلت محاولة الدفع',payment_expired:'انتهت فاتورة الدفع',payment_review:'الدفع يحتاج مراجعة',paid:'تم الدفع — بانتظار إصدار الشحنة',shipping:'جاري إصدار الشحنة',shipping_failed:'تم الدفع وتعذر إصدار الشحنة',shipping_unknown:'تم الدفع — إصدار الشحنة غير مؤكد',shipping_price_changed:'تم الدفع — تغيرت تكلفة الشحن',shipped:'تم إصدار الشحنة',cancellation_pending:'الإلغاء قيد التحقق',cancelled:'الطلب ملغى',refund_requested:'طلب استرداد / إلغاء',refund_processing:'الاسترداد قيد المعالجة',refund_unknown:'نتيجة الاسترداد غير مؤكدة',partially_refunded:'استرداد جزئي',refunded:'تم الاسترداد'};
const payLabels={unpaid:'غير مدفوع',pending:'قيد الانتظار',initiated:'بانتظار إكمال الدفع',paid:'مدفوع',captured:'تم التحصيل',failed:'فشل',expired:'منتهي',canceled:'ملغى',voided:'أُلغي الحجز',authorized:'محجوز ولم يُحصّل',verified:'تم التحقق دون تحصيل',review:'يحتاج مراجعة',mismatch:'عدم تطابق مبلغ / عملة',duplicate_paid:'أكثر من عملية ناجحة',refunded:'مسترد',partially_refunded:'مسترد جزئيًا',creating:'جاري الإنشاء',unknown:'نتيجة غير مؤكدة',rejected:'رفض مؤكد',processing:'جاري المعالجة',completed:'مكتمل'};
const eventLabels={...orderLabels,shipment_label_updated:'تحديث رابط البوليصة',shop_fulfillment:'تحديث تجهيز طلب المتجر',shop_labels_exported:'تجهيز ملف البوالص للطباعة',shop_label_print_confirmed:'تأكيد حالة طباعة البوليصة',checkout_quotes_ready:'جُلبت عروض الشحن',checkout_quotes_viewed:'ظهرت خيارات الشركات',checkout_courier_selected:'اختار شركة شحن',checkout_payment_clicked:'ضغط زر الدفع',checkout_card_ready:'ظهر نموذج البطاقة',checkout_checkout_error:'تعذر إكمال خطوة في الواجهة',checkout_resumed:'استكمل الطلب',invoice_created:'أُنشئت فاتورة',invoice_status:'تحديث الفاتورة',payment_intent_created:'أُنشئت جلسة دفع مضمّنة',payment_attached:'رُبطت عملية الدفع',payment_status:'تحديث عملية ميسر',payment_summary:'تحديث حالة الدفع',shipping_error:'تعذر إصدار الشحنة',shipment_status:'تحديث حالة النقل',order_creation_error:'تعذر تجهيز الطلب',payment_creation_error:'تعذر إنشاء الفاتورة',sync_error:'تعذر تحديث الحالة',shipping_quote_error:'تعذر تأكيد تكلفة الشحن',shipping_price_changed:'تغيرت تكلفة الشحن',shipping_cost_confirmed:'اعتماد تكلفة الشحن',cancellation_requested:'سُجل طلب إلغاء',cancellation_error:'تعذر تأكيد الإلغاء',refund_completed:'تأكد الاسترداد',refund_error:'تعذر تأكيد الاسترداد',shipment_cancellation_requested:'طلب إلغاء لدى الناقل',post_shipment_payment:'تغيير الدفع بعد الإصدار'};
const shippingLabels={funding_wait:'بانتظار توفر خدمة الإصدار — لا تدفع مجددًا',not_created:'لم تصدر',issuing:'جاري الإصدار',issued:'صدرت',failed:'فشل الإصدار',unknown:'الإصدار غير مؤكد',unexpected:'إصدار غير متوقع يحتاج مراجعة',price_changed:'تغيرت التكلفة'};
const customerAmount=value=>value==null?'—':Number(value).toLocaleString('en-US',{maximumFractionDigits:2});
function customerTrackingStatus(value){
  const key=String(value||'').trim().toLowerCase().replace(/[_-]+/g,' ').replace(/\s+/g,' ');
  return ({'shipped':'تم الشحن','created':'أُنشئت الشحنة','ready for pickup':'جاهزة للاستلام من المرسل','pending pickup':'بانتظار استلام الناقل','picked up':'استلمها الناقل','in transit':'في الطريق','out for delivery':'خرجت للتوصيل','delivered':'تم التسليم','cancelled':'ملغاة','canceled':'ملغاة','returned':'أُعيدت للمرسل','pending':'قيد التجهيز'})[key]||(/[\u0600-\u06ff]/.test(key)?value:'قيد المتابعة');
}
function dataItem(box,title,value){const div=document.createElement('div'),label=document.createElement('span');label.textContent=title;div.append(label,document.createTextNode(value==null||value===''?'—':String(value)));box.appendChild(div);}
function action(box,label,fn){const b=document.createElement('button');b.className='secondary';b.textContent=label;b.addEventListener('click',async()=>{b.disabled=true;try{await fn();}catch(e){const error=document.createElement('p');error.className='error';error.textContent=e.message;box.parentElement.appendChild(error);}finally{b.disabled=false;}});box.appendChild(b);return b;}
function table(parent,headers,rows){const wrap=document.createElement('div');wrap.className='table-scroll';const t=document.createElement('table');t.className='admin-table order-records';const head=document.createElement('tr');for(const name of headers){const th=document.createElement('th');th.textContent=name;head.appendChild(th);}const thead=document.createElement('thead');thead.appendChild(head);t.appendChild(thead);const body=document.createElement('tbody');for(const values of rows){const tr=document.createElement('tr');values.forEach((value,index)=>{const td=cell(tr,value);td.dataset.label=headers[index];});body.appendChild(tr);}t.appendChild(body);wrap.appendChild(t);parent.appendChild(wrap);}
function heading(parent,text){const h=document.createElement('h4');h.textContent=text;parent.appendChild(h);}
// Admin details use progressive disclosure; the underlying events and actions stay intact.
function orderSection(parent,title,open=false){
  const section=document.createElement('details');section.className='order-section';section.open=open;
  const summary=document.createElement('summary');summary.textContent=title;section.append(summary);
  const body=document.createElement('div');body.className='order-section-body';section.append(body);parent.append(section);return body;
}
function orderReference(parent,label,value){
  if(value==null||value==='')return;
  const row=document.createElement('div');row.className='order-reference';const title=document.createElement('span');title.textContent=label;
  const code=document.createElement('bdi');code.dir='ltr';code.textContent=String(value);
  const copy=document.createElement('button');copy.type='button';copy.className='reference-copy';copy.textContent='نسخ';copy.setAttribute('aria-label','نسخ '+label);
  const feedback=document.createElement('span');feedback.className='reference-feedback';feedback.setAttribute('role','status');
  copy.addEventListener('click',async()=>{try{await navigator.clipboard.writeText(String(value));feedback.textContent='تم النسخ';}catch{feedback.textContent='تعذر النسخ؛ يمكنك تحديد الرقم ونسخه.';}});
  row.append(title,code,copy,feedback);parent.append(row);
}
function orderErrorSummary(message){
  const text=String(message||'');
  if(/429|exceeded.*limit|too many requests/i.test(text))return 'وصلت طلبات التحديث إلى الحد المسموح لدى مزود الخدمة. أعد المحاولة لاحقًا.';
  if(/timeout|timed out|مهلة/i.test(text))return 'لم يصل رد من مزود الخدمة خلال المهلة. الحالة تحتاج تحديثًا لاحقًا.';
  if(/صفحات متابعة|pages|pagination/i.test(text))return 'تعذر إكمال قراءة بيانات الطلب من مزود الخدمة.';
  return 'تعذر إكمال التحديث. افتح التفاصيل للاطلاع على رد مزود الخدمة.';
}
function renderOrderHistory(parent,events){
  const section=document.createElement('section');section.className='order-history-section';heading(section,'سجل الحالات');
  const hint=document.createElement('p');hint.className='small';hint.textContent='الأحدث أولًا — التوقيت المحلي للسعودية. هذه أحداث سابقة؛ الحالة الحالية معروضة أعلى الطلب.';section.append(hint);
  const list=document.createElement('ol');list.className='order-timeline';section.append(list);parent.append(section);
  if(!events.length){const empty=document.createElement('p');empty.className='small';empty.textContent='لا توجد أحداث مسجلة بعد.';section.append(empty);return;}
  const labels={carrier:'الشركة',courierId:'معرف الشركة',method:'طريقة الدفع',phase:'الخطوة',providerStatus:'رمز استجابة بوابة الدفع',count:'عدد العروض',status:'الحالة',paymentId:'رقم عملية ميسر',invoiceId:'رقم فاتورة ميسر',requestId:'مرجع الطلب',attemptId:'مرجع المحاولة',shipmentId:'رقم شحنة الناقل',trackingId:'رقم التتبع',localShipmentId:'رقم الشحنة في المنصة',amountSar:'المبلغ بالريال',refundedSar:'المبلغ المسترد بالريال',reason:'السبب',message:'الرسالة الأصلية',previousCost:'التكلفة السابقة',newCost:'التكلفة الجديدة',previousInvoiceId:'الفاتورة السابقة'};
  const checkoutReasons={applepay_merchant_network:'تعذر الاتصال لتهيئة Apple Pay',applepay_fulfill_network:'انقطع الاتصال أثناء إرسال الدفع',applepay_merchant_response:'رد تهيئة Apple Pay غير قابل للقراءة',applepay_fulfill_response:'نتيجة الدفع غير قابلة للقراءة',applepay_intent_unavailable:'جلسة الدفع مستخدمة أو منتهية أو ملغاة',applepay_merchant_rejected:'رفضت البوابة تهيئة Apple Pay',applepay_fulfill_rejected:'لم تقبل البوابة طلب إتمام الدفع'};
  const actors={admin:'الإدارة',customer:'العميل',worker:'المتابعة الآلية',webhook:'إشعار المزود',system:'النظام'};
  let shown=0;
  function addPage(){
    for(const event of events.slice(shown,shown+5)){
      const detail=event.details||{},li=document.createElement('li'),head=document.createElement('div');li.className='order-event';head.className='order-event-head';
      const title=document.createElement('strong');title.textContent=eventLabels[event.type]||'تحديث في سجل الطلب';
      const time=document.createElement('span');time.className='order-event-time';time.dir='ltr';time.textContent=shippingFormat.date(event.created_at);head.append(title,time);li.append(head);
      const error=event.type.endsWith('_error'),success=['paid','shipped','refund_completed','refunded'].includes(event.type);li.dataset.tone=error?'warning':success?'success':'neutral';
      const description=document.createElement('p');description.className='order-event-description';
      if(event.type==='checkout_checkout_error')description.textContent=(checkoutReasons[detail.reason]?checkoutReasons[detail.reason]+'. ':'')+'تعذر إكمال '+({quotes:'عرض الشركات',payment:'فتح أو متابعة الدفع',resume:'استكمال الطلب'}[detail.phase]||'الخطوة')+'. راجع الحالة الحالية قبل إعادة المحاولة.';
      else if(error)description.textContent=orderErrorSummary(detail.message);
      else if(event.type==='refund_completed')description.textContent=detail.amountSar!=null?'تأكد استرداد '+money(detail.amountSar)+' ريال لدى بوابة الدفع.':'تأكد الاسترداد لدى بوابة الدفع.';
      else if(event.type==='post_shipment_payment')description.textContent='تغيرت حالة الدفع بعد إصدار الشحنة. استرداد المبلغ لا يعني إلغاء الشحنة لدى الناقل.';
      else if(detail.status)description.textContent='الحالة المسجلة: '+(payLabels[detail.status]||detail.status);
      else if(detail.reason)description.textContent=String(detail.reason);
      if(description.textContent)li.append(description);
      const extra=orderSection(li,'تفاصيل الحدث');extra.parentElement.classList.add('order-event-details');
      const meta=document.createElement('p');meta.className='small';meta.textContent='المصدر: '+(actors[event.actor]||event.actor||'غير محدد');extra.append(meta);
      if(!eventLabels[event.type]){const type=document.createElement('p');type.textContent='نوع الحدث: '+event.type;extra.append(type);}
      for(const [key,value]of Object.entries(detail)){
        if(value==null||value==='')continue;
        if(/Id$/.test(key)){orderReference(extra,labels[key]||key,value);continue;}
        const row=document.createElement('p');row.className='order-event-value';const label=document.createElement('strong');label.textContent=(labels[key]||key)+': ';
        const content=document.createElement('span');content.dir='auto';content.textContent=typeof value==='object'?JSON.stringify(value):key==='status'?(payLabels[value]||String(value)):String(value);row.append(label,content);extra.append(row);
      }
      list.append(li);
    }
    shown=Math.min(shown+5,events.length);count.textContent=`عرض ${shown} من ${events.length} حدثًا في السجل المتاح`;more.hidden=shown>=events.length;more.textContent='عرض أحداث أقدم ('+Math.min(5,events.length-shown)+')';
  }
  const footer=document.createElement('div');footer.className='order-history-footer';const count=document.createElement('span');count.className='small';count.setAttribute('role','status');const more=document.createElement('button');more.type='button';more.className='secondary';more.addEventListener('click',addPage);footer.append(count,more);section.append(footer);addPage();
}
function adoptOrder(order){Object.assign(state,{orderId:order.id,orderNumber:order.orderNumber,order:order.order,selected:order.selected,paymentId:order.paymentId||order.invoiceId,gateway:'moyasar'});saveFlow();}
// Pay / retry from the orders page: open the form payment step with the
// embedded form — no hosted invoice page, no new tab. Renew info rides
// in state.renew and is consumed by on_initiating.
async function customerPay(order,renew=false,sameTab=false){
  if(paymentStartPending||paymentSubmitting)throw new Error('انتظر انتهاء عملية الدفع الحالية.');
  resetFlow();
  adoptOrder(order);
  const current=(order.lifecycle?.invoices||[]).find(i=>i.invoice_id===(order.lifecycle?.invoiceId||order.paymentId));
  state.paymentKind=current?.kind==='invoice'?'invoice':'intent';
  if(renew)state.renew={renew:true,previousPaymentId:order.lifecycle?.invoiceId||order.paymentId};
  saveFlow();
  showView('form');
  // Present the adopted order's courier + payment step in the form flow,
  // exactly as if its courier card had just been picked.
  document.getElementById('flowServiceDetails').replaceChildren(servicePanel(state.selected));
  show(document.getElementById('flowCard'));
  show(document.getElementById('paySection'));
  document.getElementById('shipBtn').classList.add('hidden');
  applyApplePayState(document.getElementById('flowApayBtn'),document.getElementById('flowApayNote'));
  document.getElementById('flowCard').scrollIntoView({behavior:'smooth'});
}
function orderCard(order,isAdmin=false){
  const info=isAdmin?order:order.lifecycle,d=order.order||{},card=document.createElement('details');card.className='order-card'+(isAdmin?' admin-order-card':'');card.dataset.orderId=order.id;
  const summary=document.createElement('summary'),title=document.createElement('span'),status=document.createElement('span');title.textContent=order.orderNumber||order.id;status.className='order-status';const group=isAdmin&&orderStatusGroups.find(g=>g.states.includes(order.state));status.textContent=group?group.label:(orderLabels[order.state]||order.state);if(group)status.dataset.group=group.id;summary.append(title,status);if(isAdmin){title.className='order-number';title.dir='ltr';const hint=document.createElement('span');hint.className='order-open-hint';hint.textContent='عرض التفاصيل';summary.append(hint);card.addEventListener('toggle',event=>{if(event.target===card)hint.textContent=card.open?'إخفاء التفاصيل':'عرض التفاصيل';});}const preview=document.createElement('span');preview.className='order-list-preview';preview.textContent=[d.recipientName,d.sender?.city||d.senderCity,d.city,order.selected?.name].filter(Boolean).join(' · ');summary.append(preview);card.appendChild(summary);
  if(order.shop&&!isAdmin){const link=document.createElement('a');link.href='/shope/?order='+encodeURIComponent(order.id);link.textContent='متابعة طلب المتجر — '+money(order.shop.total/100)+' ريال';card.append(link);return card;}
  if(order.selected&&!order.shop)appendWeightPrice(card,order.selected);
  const grid=document.createElement('div');grid.className='order-data';
  if(isAdmin){
  grid.classList.add('order-overview');
  dataItem(grid,'حالة الطلب',orderLabels[order.state]||order.state);
  const progress=order.checkoutProgress;
  if(progress){
    dataItem(grid,'آخر خطوة مسجّلة',progress.label);
    dataItem(grid,'وقت الخطوة',progress.at?shippingFormat.date(progress.at):'غير مسجّل للطلبات السابقة');
    dataItem(grid,'الشركة التي اختارها العميل',progress.carrier||'لم يُسجّل اختيار');
    dataItem(grid,'ضغط زر الدفع',progress.paymentClickedAt?shippingFormat.date(progress.paymentClickedAt):'لم يُسجّل');
    dataItem(grid,'محاولات الدفع المنشأة',progress.paymentAttempts);
    dataItem(grid,'عروض الشحن',progress.quoteCount);
    const note=document.createElement('p');note.className='small checkout-evidence';note.textContent='خطوات الواجهة تصف التفاعل المسجّل فقط؛ لا تثبت إتمام الدفع أو سبب مغادرة العميل. قد لا تصل عند انقطاع الاتصال.';grid.append(note);
  }
  dataItem(grid,'الدفع',payLabels[info.paymentState]||info.paymentState);dataItem(grid,'إصدار الشحنة',shippingLabels[info.shippingState]||info.shippingState);
  dataItem(grid,'شركة الشحن',order.selected?.name);dataItem(grid,'حالة النقل',info.trackingStatusAr||(info.trackingStatus?customerTrackingStatus(info.trackingStatus):'—'));
  dataItem(grid,'آخر محاولة تحديث',shippingFormat.date(info.lastSync));if(order.result)dataItem(grid,'آخر تحديث ناجح من الناقل',shippingFormat.date(info.lastShippingSync));
  dataItem(grid,order.shop?'إجمالي طلب المتجر (ريال)':'سعر البيع (ريال)',money(order.shop?order.shop.total/100:info.financial?.saleSar??order.selected?.priceSar));
  dataItem(grid,'تكلفة الشحن (ريال)',money(info.financial?.costSar??order.selected?.basePriceSar));
  if(!order.shop)dataItem(grid,'الربح التقديري (ريال)',money(info.financial?.profitSar));
  }else{
    if(order.result)appendWaybillLinks(card,order.result);
    dataItem(grid,'شركة الشحن',order.selected?.name);
    dataItem(grid,'تكلفة الشحن (ريال)',customerAmount(order.selected?.priceSar));
    dataItem(grid,'حالة الدفع',payLabels[info.paymentState]||'قيد التحقق');
    if(info.trackingId)dataItem(grid,'رقم التتبع',info.trackingId);
    if(info.trackingStatus)dataItem(grid,'حالة الشحنة',customerTrackingStatus(info.trackingStatus));
    dataItem(grid,'المحتويات',`${d.itemDescription||''} — ${customerAmount(d.weightKg)} كغ — ${customerAmount(d.noOfBox||1)} صندوق`);
    dataItem(grid,'قيمة المحتويات (ريال)',customerAmount(d.orderTotal));
  }
  card.appendChild(grid);
  if(info.lastError){const err=document.createElement('p');err.className='error';err.textContent=isAdmin?orderErrorSummary(info.lastError):order.result?'تعذر تحديث حالة الشحنة حاليًا. يمكنك استخدام البوليصة المحفوظة والمحاولة لاحقًا.':info.paymentState==='paid'?'تم الدفع. نراجع إصدار البوليصة؛ لا تدفع مرة أخرى.':'تعذر إكمال الطلب. حدّث الحالة أو تواصل معنا مع رقم الطلب.';card.appendChild(err);if(isAdmin){const details=orderSection(card,'تفاصيل آخر تنبيه');const p=document.createElement('p');p.dir='auto';p.textContent=info.lastError;details.append(p);}}
  if(info.cancelRequested){const note=document.createElement('p');note.className='hint';note.textContent='طلب إلغاء / استرداد مسجل. استرداد المال وإلغاء الشحنة لدى الناقل عمليتان منفصلتان.';card.appendChild(note);}
  if(isAdmin){
  const shipment=orderSection(card,'المرسل والمستلم وتفاصيل الشحنة');const addresses=document.createElement('div');addresses.className='order-data';shipment.append(addresses);
  if(d.creator){dataItem(addresses,'منشئ الطلب',`${({broker:'وسيط شحن',sender:'مرسل',recipient:'مستلم'})[d.creator.role]||'صاحب الحساب'} — ${d.creator.phone||''}`);dataItem(addresses,'حساب منشئ الطلب',d.creator.accountId||'');}
  dataItem(addresses,'المرسل',d.sender?`${d.sender.name} — ${d.sender.phone}`:'');dataItem(addresses,'عنوان الاستلام',d.sender?`${d.sender.city}، ${d.sender.district}، ${d.sender.address}`:'');
  dataItem(addresses,'المستلم',`${d.recipientName||''} — ${d.recipientPhone||''}`);dataItem(addresses,'عنوان التوصيل',`${d.city||''}، ${d.district||''}، ${d.address||''}`);
  dataItem(addresses,'المحتويات',`${d.itemDescription||''} — ${d.weightKg||''} كغ — ${d.noOfBox||1} صندوق`);dataItem(addresses,'قيمة المحتويات (ريال)',money(d.orderTotal));
  const payments=orderSection(card,'الفواتير والمدفوعات والاستردادات');
  heading(payments,'الفواتير ومحاولات الإنشاء');table(payments,['رقم الفاتورة / المحاولة','الحالة','المبلغ (ريال)','تنتهي في'],info.invoices.map(i=>[i.invoice_id||i.attempt_id,payLabels[i.status]||i.status,money(i.amount/100),shippingFormat.date(i.expired_at)]));
  heading(payments,'عمليات ميسر');
  if(!info.transactions.length){const p=document.createElement('p');p.className='small';p.textContent='لم تُسجل عملية دفع لدى ميسر حتى الآن.';payments.appendChild(p);}
  else table(payments,['رقم العملية','الفاتورة','الحالة','المبلغ (ريال)','المسترد (ريال)','الشبكة','مرجع البنك','الرسالة'],info.transactions.map(t=>[t.id,t.invoice_id,payLabels[t.status]||t.status,money(t.amount/100),money(t.refunded/100),networkNames[t.network]||t.network,t.reference_number||'—',t.message||'—']));
  if(info.refunds.length){heading(payments,'طلبات الاسترداد');table(payments,['العملية','المبلغ (ريال)','الحالة','السبب'],info.refunds.map(r=>[r.payment_id,money(r.amount/100),payLabels[r.status]||r.status,r.reason]));}
  const references=orderSection(card,'أرقام التتبع والمراجع');for(const [label,value]of [['رقم التتبع',info.trackingId],['رقم فاتورة ميسر',info.invoiceId],['رقم الشحنة في المنصة',info.localShipmentId],['رقم شحنة الناقل',info.shipmentId],['مرجع طلب مزود الشحن',info.providerOrderId]])orderReference(references,label,value);
  }
  const actions=document.createElement('div');actions.className='order-actions';if(isAdmin)card.insertBefore(actions,grid.nextSibling);else card.appendChild(actions);
  const prefix=isAdmin?'/api/admin/orders/':'/api/orders/',refresh=isAdmin?()=>window.refreshAdminOrder?window.refreshAdminOrder(order.id):loadAllAdminOrders():renderCustomerOrders;
  if(isAdmin&&['created','awaiting_payment','payment_failed','payment_expired'].includes(order.state)){
    action(actions,'نسخ رابط استكمال الطلب',async()=>{
      const link=location.origin+(order.shop?'/shope/?order=':'/#/orders?order=')+encodeURIComponent(order.id);
      try{await navigator.clipboard.writeText(link);}catch{orderReference(card,'رابط الاستكمال',link);}
      const note=document.createElement('p');note.className='small';note.setAttribute('role','status');note.textContent='رابط الاستكمال مخصص لصاحب الطلب؛ يفتحه من جلسته الأصلية أو بعد تسجيل الدخول بحسابه. لم يتم إرساله تلقائيًا.';actions.after(note);
    });
  }
  action(actions,isAdmin?'تحديث الحالة من المزود':'تحديث حالة الطلب',async()=>{await (isAdmin?adminApi:api)(prefix+encodeURIComponent(order.id)+'/sync',{method:'POST',body:'{}'});await refresh();});
  if(info.actions.canShip)action(actions,'إصدار / إعادة محاولة الشحنة بدون دفع جديد',async()=>{
    if(isAdmin)await adminApi(prefix+encodeURIComponent(order.id)+'/ship',{method:'POST',body:'{}'});
    else await api('/api/ship',{method:'POST',body:JSON.stringify({orderId:order.id,paymentId:info.invoiceId,gateway:'moyasar',courierPartnerId:order.selected.partnerId})});await refresh();
  });
  if(isAdmin&&info.actions.canRetryCreation)action(actions,'إعادة تجهيز نفس الطلب',async()=>{await adminApi(prefix+encodeURIComponent(order.id)+'/retry-creation',{method:'POST',body:'{}'});await refresh();});
  if(!isAdmin){
    if(info.actions.canPay)action(actions,info.paymentState==='failed'?'إعادة الدفع على الفاتورة نفسها':'إكمال الدفع',()=>customerPay(order));
    if(info.actions.canRenew)action(actions,'محاولة دفع جديدة لنفس الطلب',()=>customerPay(order,true));
    if(order.state==='created')action(actions,'اختيار الشركة والدفع',()=>window.resumeShippingOrder(order.id));
    if(info.actions.canRetryCreation)action(actions,'إعادة تجهيز نفس الطلب',async()=>{await api(prefix+encodeURIComponent(order.id)+'/retry-creation',{method:'POST',body:'{}'});await refresh();});
    if(!order.recipientOnly)action(actions,'نسخ البيانات لشحنة جديدة',()=>window.fillShippingDraft(d));
  }
  if(isAdmin&&info.actions.canCancel)action(actions,info.trackingId?'طلب إلغاء الشحنة':info.paymentState==='paid'?'طلب استرداد وإيقاف الإصدار':'إلغاء / طلب استرداد',async()=>{if(!confirm('تأكيد طلب الإلغاء؟ الطلب المدفوع يحتاج مراجعة الاسترداد، والشحنة الصادرة تحتاج تأكيد الناقل.'))return;await (isAdmin?adminApi:api)(prefix+encodeURIComponent(order.id)+'/cancel',{method:'POST',body:'{}'});await refresh();}).classList.add('order-cancel-action');
  if(isAdmin){
    if(order.state==='shipping_price_changed')action(actions,'اعتماد تكلفة '+money(info.proposedCost)+' ريال وإصدار الشحنة',async()=>{if(!confirm('تأكيد تحمل تكلفة الشحن '+money(info.proposedCost)+' ريال مع بقاء سعر العميل '+money(order.selected.priceSar)+' ريال؟'))return;await adminApi(prefix+encodeURIComponent(order.id)+'/ship',{method:'POST',body:JSON.stringify({acceptCost:true,expectedCost:info.proposedCost})});await refresh();});
    if(order.state==='payment_creating'){
      const input=document.createElement('input');input.placeholder='رقم فاتورة ميسر لاستعادة محاولة غامضة';input.setAttribute('aria-label',input.placeholder);card.appendChild(input);
      action(actions,'ربط فاتورة بعد التحقق من مرجعها',async()=>{await adminApi(prefix+encodeURIComponent(order.id)+'/attach-invoice',{method:'POST',body:JSON.stringify({invoiceId:input.value.trim()})});await refresh();});
    }
    for(const transaction of info.transactions.filter(t=>['paid','captured'].includes(t.status)&&t.refunded<t.amount)){
      const form=document.createElement('form');form.className='settings-box';const title=document.createElement('h4');title.textContent='استرداد مبلغ — المتاح '+money((transaction.amount-transaction.refunded)/100)+' ريال';form.appendChild(title);orderReference(form,'رقم عملية ميسر',transaction.id);
      const amount=document.createElement('input');amount.type='number';amount.min='0.01';amount.max=String((transaction.amount-transaction.refunded)/100);amount.step='0.01';amount.required=true;amount.placeholder='المبلغ بالريال';amount.setAttribute('aria-label',amount.placeholder);
      const reason=document.createElement('input');reason.required=true;reason.minLength=3;reason.placeholder='سبب الاسترداد';reason.setAttribute('aria-label',reason.placeholder);
      const button=document.createElement('button');button.className='secondary';button.textContent='تأكيد استرداد المبلغ';form.append(amount,reason,button);let requestId=requestKey();
      form.addEventListener('submit',async e=>{e.preventDefault();if(!confirm(`تأكيد استرداد ${amount.value} ريال من العملية ${transaction.id}؟ هذا لا يلغي الشحنة لدى الناقل.`))return;button.disabled=true;try{await adminApi(prefix+encodeURIComponent(order.id)+'/refund',{method:'POST',body:JSON.stringify({requestId,paymentId:transaction.id,amountSar:Number(amount.value),reason:reason.value})});await refresh();}catch(err){showAdminError(err.message);}finally{button.disabled=false;}});orderSection(card,'طلب استرداد مبلغ من ميسر').appendChild(form);
    }
  }
  if(isAdmin)renderOrderHistory(card,info.events||[]);
  return card;
}
let customerOrdersPage=1;
async function renderCustomerOrders(){const box=document.getElementById('shipmentsList'),opened=new Set([...box.querySelectorAll('.order-card[open]')].map(e=>e.dataset.orderId));try{const selected=(new URLSearchParams(location.hash.split('?')[1]||'').get('order')||new URLSearchParams(location.search).get('order'));if(selected){const order=await api('/api/orders/'+encodeURIComponent(selected));const card=orderCard(order);card.open=true;box.replaceChildren(card);return;}const r=await api('/api/orders?page='+customerOrdersPage+'&search='+encodeURIComponent(document.getElementById('customerOrderQuery').value)+'&status='+encodeURIComponent(document.getElementById('customerOrderStatus').value));box.replaceChildren();if(!r.orders.length){box.replaceChildren();const empty=document.createElement('div');empty.className='empty-state';const title=document.createElement('h3');title.textContent='لا توجد شحنات مطابقة';const note=document.createElement('p');note.textContent='ابدأ شحنة جديدة، أو عدّل البحث لعرض طلباتك.';const link=document.createElement('a');link.href='#/new';link.className='primary';link.textContent='إنشاء شحنة';empty.append(title,note,link);box.append(empty);return;}for(const o of r.orders){const card=orderCard(o);card.open=opened.has(o.id)||(new URLSearchParams(location.hash.split('?')[1]||'').get('order')||new URLSearchParams(location.search).get('order'))===o.id;box.appendChild(card);}const pager=document.createElement('div');pager.className='pagination';action(pager,'السابق',async()=>{customerOrdersPage--;await renderCustomerOrders();}).disabled=r.page<=1;const label=document.createElement('span');label.textContent='صفحة '+r.page+' — '+r.total+' طلب';pager.appendChild(label);action(pager,'التالي',async()=>{customerOrdersPage++;await renderCustomerOrders();}).disabled=r.page*50>=r.total;box.appendChild(pager);}catch(e){box.textContent=e.message;const hint=document.createElement('p');hint.textContent='إذا وصلك رابط استكمال، سجّل الدخول بحساب صاحب الطلب أو افتحه في المتصفح الذي أنشأت منه الطلب.';box.append(hint);action(box,'تسجيل الدخول',()=>window.openCustomerLogin());}}
let allOrdersPage=1;
async function loadAllAdminOrders(){
  const box=document.getElementById('allOrdersList'),opened=new Set([...box.querySelectorAll('.order-card[open]')].map(e=>e.dataset.orderId));
  const r=await adminApi('/api/admin/orders?source=shipping&page='+allOrdersPage+'&search='+encodeURIComponent(document.getElementById('allOrderQuery').value)+'&state='+encodeURIComponent(document.getElementById('allOrderStatus').value));box.replaceChildren();
  for(const order of r.orders){const card=orderCard(order,true);card.open=opened.has(order.id);box.appendChild(card);}if(!r.orders.length)box.textContent='لا توجد طلبات مطابقة.';
  document.getElementById('allOrdersPage').textContent=`صفحة ${r.page} — ${r.total} طلب`;
  document.getElementById('allOrdersPrev').disabled=r.page<=1;document.getElementById('allOrdersNext').disabled=r.page*25>=r.total;
}
for(const group of orderStatusGroups)document.getElementById('allOrderStatus').add(new Option(group.label,'group:'+group.id));
document.getElementById('allOrdersSearch').addEventListener('submit',adminTask(async()=>{allOrdersPage=1;await loadAllAdminOrders();}));
document.getElementById('refreshAllOrders').addEventListener('click',adminTask(loadAllAdminOrders));
document.getElementById('allOrdersPrev').addEventListener('click',adminTask(async()=>{allOrdersPage=Math.max(1,allOrdersPage-1);await loadAllAdminOrders();}));
document.getElementById('allOrdersNext').addEventListener('click',adminTask(async()=>{allOrdersPage++;await loadAllAdminOrders();}));
async function loadWebhookSettings(){const r=await adminApi('/api/admin/webhooks');document.getElementById('moyasarWebhookUrl').value=r.moyasarUrl;document.getElementById('shippingWebhookUrl').value=r.shippingUrl;document.getElementById('webhookVerification').textContent=r.verification?'رمز التحقق في ميسر: '+r.verification.code:r.configured?'السر مضبوط. فعّل الإشعارات في حساب ميسر.':'أنشئ السر ثم أضفه مع الرابط في حساب ميسر.';}
document.getElementById('webhookSecretBtn').addEventListener('click',adminTask(async()=>{if(!confirm('إنشاء سر جديد؟ ستحتاج تحديثه في ميسر حتى تصل الإشعارات.'))return;const r=await adminApi('/api/admin/webhooks/moyasar-secret',{method:'POST',body:'{}'});const input=document.getElementById('webhookSecretValue');input.type='text';input.value=r.secret;showAdminOk('انسخ السر إلى ميسر. لا ترسله للعميل.');}));
document.getElementById('refreshWebhooksBtn').addEventListener('click',adminTask(loadWebhookSettings));
document.addEventListener('admin-loaded',adminTask(async()=>{const results=await Promise.allSettled([loadAllAdminOrders(),loadWebhookSettings()]);for(const r of results)if(r.status==='rejected')showAdminError(r.reason.message);}));
// Refresh visible order status on return from the payment tab; never trust URL status parameters.
window.addEventListener('focus',()=>{if(!document.getElementById('view-shipments').classList.contains('hidden'))renderCustomerOrders();});

document.getElementById('customerOrderSearch').addEventListener('submit',e=>{e.preventDefault();customerOrdersPage=1;history.replaceState(null,'',location.pathname+'#/orders');renderCustomerOrders();});

// Discover saved server orders, including after a tab is closed. No addresses in localStorage.
let pendingNoticeRequest=0;
async function refreshPendingNotice(){
  const ticket=++pendingNoticeRequest,box=document.getElementById('pendingOrderNotice');
  box.replaceChildren();hide(box);
  if(location.hash.startsWith('#/admin')||window.paymentReturnActive)return;
  try{
    await sessionReady;
    const r=await api('/api/orders?status=payment');
    if(ticket!==pendingNoticeRequest)return;
    const order=r.orders.find(o=>!o.recipientOnly&&!o.lifecycle?.cancelRequested&&(o.state==='created'||o.lifecycle?.actions?.canPay||o.lifecycle?.actions?.canRenew));
    if(!order)return;
    const title=document.createElement('h3');title.textContent='عندك طلب غير مكتمل';
    const note=document.createElement('p');note.textContent='طلب '+(order.orderNumber||order.id)+' محفوظ. '+(order.state==='created'?'كمّله بدون إعادة البيانات؛ نحدّث أسعار الشحن قبل اختيار الشركة.':'راجع حالة الدفع وأكمل الطلب من تفاصيله.');
    const actions=document.createElement('div');actions.className='order-actions';
    box.append(title,note,actions);
    action(actions,'كمّل طلبك',async()=>{await window.resumeShippingOrder(order.id);hide(box);}).className='primary';
    const link=document.createElement('a');link.href='#/orders';link.textContent='عرض جميع طلباتي';actions.append(link);show(box);
  }catch{ /* The form remains usable if discovery is unavailable. */ }
}
document.addEventListener('DOMContentLoaded',refreshPendingNotice,{once:true});
document.addEventListener('customer-session',()=>{refreshPendingNotice();if(!document.getElementById('view-shipments').classList.contains('hidden'))renderCustomerOrders();});
document.addEventListener('customer-view',e=>{if(e.detail?.name==='form')refreshPendingNotice();});
