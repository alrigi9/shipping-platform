'use strict';
const orderLabels={order_creating:'جاري تجهيز الطلب',order_creation_failed:'فشل تجهيز الطلب',order_creation_unknown:'نتيجة التجهيز غير مؤكدة',order_review:'تجهيز يحتاج مراجعة',created:'بانتظار اختيار الشركة والدفع',payment_creating:'جاري إنشاء فاتورة الدفع',awaiting_payment:'بانتظار الدفع',payment_failed:'فشلت محاولة الدفع',payment_expired:'انتهت فاتورة الدفع',payment_review:'الدفع يحتاج مراجعة',paid:'تم الدفع — بانتظار إصدار الشحنة',shipping:'جاري إصدار الشحنة',shipping_failed:'تم الدفع وتعذر إصدار الشحنة',shipping_unknown:'تم الدفع — إصدار الشحنة غير مؤكد',shipping_price_changed:'تم الدفع — تغيرت تكلفة الشحن',shipped:'تم إصدار الشحنة',cancellation_pending:'الإلغاء قيد التحقق',cancelled:'الطلب ملغى',refund_requested:'طلب استرداد / إلغاء',refund_processing:'الاسترداد قيد المعالجة',refund_unknown:'نتيجة الاسترداد غير مؤكدة',partially_refunded:'استرداد جزئي',refunded:'تم الاسترداد'};
const payLabels={unpaid:'غير مدفوع',pending:'قيد الانتظار',initiated:'بانتظار إكمال الدفع',paid:'مدفوع',captured:'تم التحصيل',failed:'فشل',expired:'منتهي',canceled:'ملغى',voided:'أُلغي الحجز',authorized:'محجوز ولم يُحصّل',verified:'تم التحقق دون تحصيل',review:'يحتاج مراجعة',mismatch:'عدم تطابق مبلغ / عملة',duplicate_paid:'أكثر من عملية ناجحة',refunded:'مسترد',partially_refunded:'مسترد جزئيًا',creating:'جاري الإنشاء',unknown:'نتيجة غير مؤكدة',rejected:'رفض مؤكد',processing:'جاري المعالجة',completed:'مكتمل'};
const eventLabels={...orderLabels,invoice_created:'أُنشئت فاتورة',invoice_status:'تحديث الفاتورة',payment_status:'تحديث عملية ميسر',payment_summary:'تحديث حالة الدفع',shipping_error:'تعذر إصدار الشحنة',shipment_status:'تحديث حالة النقل',order_creation_error:'تعذر تجهيز الطلب',payment_creation_error:'تعذر إنشاء الفاتورة',sync_error:'تعذر تحديث الحالة',shipping_quote_error:'تعذر تأكيد تكلفة الشحن',shipping_price_changed:'تغيرت تكلفة الشحن',shipping_cost_confirmed:'اعتماد تكلفة الشحن',cancellation_requested:'سُجل طلب إلغاء',cancellation_error:'تعذر تأكيد الإلغاء',refund_completed:'تأكد الاسترداد',refund_error:'تعذر تأكيد الاسترداد',shipment_cancellation_requested:'طلب إلغاء لدى الناقل',post_shipment_payment:'تغيير الدفع بعد الإصدار'};
const shippingLabels={funding_wait:'بانتظار توفر خدمة الإصدار — لا تدفع مجددًا',not_created:'لم تصدر',issuing:'جاري الإصدار',issued:'صدرت',failed:'فشل الإصدار',unknown:'الإصدار غير مؤكد',unexpected:'إصدار غير متوقع يحتاج مراجعة',price_changed:'تغيرت التكلفة'};
const customerAmount=value=>value==null?'—':Number(value).toLocaleString('en-US',{maximumFractionDigits:2});
function customerTrackingStatus(value){
  const key=String(value||'').trim().toLowerCase().replace(/[_-]+/g,' ').replace(/\s+/g,' ');
  return ({'ready for pickup':'جاهزة للاستلام من المرسل','pending pickup':'بانتظار استلام الناقل','picked up':'استلمها الناقل','in transit':'في الطريق','out for delivery':'خرجت للتوصيل','delivered':'تم التسليم','cancelled':'ملغاة','canceled':'ملغاة','returned':'أُعيدت للمرسل','pending':'قيد التجهيز'})[key]||(/[\u0600-\u06ff]/.test(key)?value:'قيد المتابعة');
}
function dataItem(box,title,value){const div=document.createElement('div'),label=document.createElement('span');label.textContent=title;div.append(label,document.createTextNode(value==null||value===''?'—':String(value)));box.appendChild(div);}
function action(box,label,fn){const b=document.createElement('button');b.className='secondary';b.textContent=label;b.addEventListener('click',async()=>{b.disabled=true;try{await fn();}catch(e){const error=document.createElement('p');error.className='error';error.textContent=e.message;box.parentElement.appendChild(error);}finally{b.disabled=false;}});box.appendChild(b);return b;}
function table(parent,headers,rows){const wrap=document.createElement('div');wrap.className='table-scroll';const t=document.createElement('table');t.className='admin-table';const head=document.createElement('tr');for(const name of headers){const th=document.createElement('th');th.textContent=name;head.appendChild(th);}const thead=document.createElement('thead');thead.appendChild(head);t.appendChild(thead);const body=document.createElement('tbody');for(const values of rows){const tr=document.createElement('tr');for(const value of values)cell(tr,value);body.appendChild(tr);}t.appendChild(body);wrap.appendChild(t);parent.appendChild(wrap);}
function heading(parent,text){const h=document.createElement('h4');h.textContent=text;parent.appendChild(h);}
function adoptOrder(order){Object.assign(state,{orderId:order.id,orderNumber:order.orderNumber,order:order.order,selected:order.selected,paymentId:order.paymentId||order.invoiceId,gateway:'moyasar'});saveFlow();}
async function customerPay(order,renew=false,sameTab=false){
  adoptOrder(order);
  const result=await api('/api/invoices/moyasar',{method:'POST',body:JSON.stringify({orderId:order.id,courierPartnerId:order.selected?.partnerId,renew,previousInvoiceId:order.lifecycle.invoiceId})});
  if(result.alreadyPaid||result.alreadyShipped){if(sameTab)return finishPaymentReturn(await api('/api/orders/'+encodeURIComponent(order.id)));return renderCustomerOrders();}
  if(result.requiresReview||!safeUrl(result.url))throw new Error(result.message||'لا يوجد رابط دفع متاح؛ حدّث حالة الطلب.');
  state.paymentId=result.id;saveFlow();
  if(sameTab){location.assign(safeUrl(result.url));return;}
  const link=document.createElement('a');link.href=safeUrl(result.url);link.target='_blank';link.rel='noopener noreferrer';link.textContent='فتح صفحة دفع الطلب '+order.orderNumber;
  document.getElementById('shipmentsList').prepend(link);window.open(safeUrl(result.url),'_blank','noopener,noreferrer');
}
function orderCard(order,isAdmin=false){
  const info=isAdmin?order:order.lifecycle,d=order.order||{},card=document.createElement('details');card.className='order-card';card.dataset.orderId=order.id;
  const summary=document.createElement('summary'),title=document.createElement('span'),status=document.createElement('span');title.textContent=order.orderNumber||order.id;status.className='order-status';const group=isAdmin&&orderStatusGroups.find(g=>g.states.includes(order.state));status.textContent=group?group.label:(orderLabels[order.state]||order.state);if(group)status.dataset.group=group.id;summary.append(title,status);card.appendChild(summary);
  const grid=document.createElement('div');grid.className='order-data';
  if(isAdmin){
  dataItem(grid,'الحالة التفصيلية',orderLabels[order.state]||order.state);
  dataItem(grid,'حالة الدفع',payLabels[info.paymentState]||info.paymentState);dataItem(grid,'حالة إصدار الشحنة',shippingLabels[info.shippingState]||info.shippingState);
  dataItem(grid,'شركة الشحن',order.selected?.name);dataItem(grid,'سعر البيع (ريال)',money(info.financial?.saleSar??order.selected?.priceSar));
  dataItem(grid,'تكلفة الشحن لدى طرود (ريال)',money(info.financial?.costSar??order.selected?.basePriceSar));
  dataItem(grid,'الربح التقديري (ريال)',money(info.financial?.profitSar));
  dataItem(grid,'رقم فاتورة ميسر',info.invoiceId);dataItem(grid,'رقم الشحنة في المنصة',info.localShipmentId);dataItem(grid,'رقم شحنة الناقل',info.shipmentId);dataItem(grid,'رقم التتبع',info.trackingId);dataItem(grid,'حالة النقل',info.trackingStatus);
  dataItem(grid,'المرسل',d.sender?`${d.sender.name} — ${d.sender.phone}`:'');dataItem(grid,'عنوان الاستلام',d.sender?`${d.sender.city}، ${d.sender.district}، ${d.sender.address}`:'');
  dataItem(grid,'المستلم',`${d.recipientName||''} — ${d.recipientPhone||''}`);dataItem(grid,'عنوان التوصيل',`${d.city||''}، ${d.district||''}، ${d.address||''}`);
  dataItem(grid,'المحتويات',`${d.itemDescription||''} — ${d.weightKg||''} كغ — ${d.noOfBox||1} صندوق`);dataItem(grid,'قيمة المحتويات (ريال)',money(d.orderTotal));dataItem(grid,'آخر تحديث',shippingFormat.date(info.lastSync));
  dataItem(grid,'مرجع طلب مزود الشحن',info.providerOrderId);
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
  if(info.lastError){const err=document.createElement('p');err.className='error';err.textContent=isAdmin?info.lastError:order.result?'تعذر تحديث حالة الشحنة حاليًا. يمكنك استخدام البوليصة المحفوظة والمحاولة لاحقًا.':info.paymentState==='paid'?'تم الدفع. نراجع إصدار البوليصة؛ لا تدفع مرة أخرى.':'تعذر إكمال الطلب. حدّث الحالة أو تواصل معنا مع رقم الطلب.';card.appendChild(err);}
  if(info.cancelRequested){const note=document.createElement('p');note.className='hint';note.textContent='طلب إلغاء / استرداد مسجل. استرداد المال وإلغاء الشحنة لدى الناقل عمليتان منفصلتان.';card.appendChild(note);}
  if(isAdmin){
  heading(card,'الفواتير ومحاولات الإنشاء');table(card,['رقم الفاتورة / المحاولة','الحالة','المبلغ','تنتهي في'],info.invoices.map(i=>[i.invoice_id||i.attempt_id,payLabels[i.status]||i.status,money(i.amount/100),shippingFormat.date(i.expired_at)]));
  heading(card,'عمليات ميسر');
  if(!info.transactions.length){const p=document.createElement('p');p.className='small';p.textContent='لم تُسجل عملية دفع لدى ميسر حتى الآن.';card.appendChild(p);}
  else table(card,['رقم العملية','الفاتورة','الحالة','المبلغ','المسترد','الشبكة','مرجع البنك','الرسالة'],info.transactions.map(t=>[t.id,t.invoice_id,payLabels[t.status]||t.status,money(t.amount/100),money(t.refunded/100),networkNames[t.network]||t.network,t.reference_number||'—',t.message||'—']));
  if(info.refunds.length){heading(card,'طلبات الاسترداد');table(card,['العملية','المبلغ','الحالة','السبب'],info.refunds.map(r=>[r.payment_id,money(r.amount/100),payLabels[r.status]||r.status,r.reason]));}
  }
  const actions=document.createElement('div');actions.className='order-actions';card.appendChild(actions);
  const prefix=isAdmin?'/api/admin/orders/':'/api/orders/',refresh=isAdmin?loadAllAdminOrders:renderCustomerOrders;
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
  if(isAdmin&&info.actions.canCancel)action(actions,info.trackingId?'طلب إلغاء الشحنة':info.paymentState==='paid'?'طلب استرداد وإيقاف الإصدار':'إلغاء / طلب استرداد',async()=>{if(!confirm('تأكيد طلب الإلغاء؟ الطلب المدفوع يحتاج مراجعة الاسترداد، والشحنة الصادرة تحتاج تأكيد الناقل.'))return;await (isAdmin?adminApi:api)(prefix+encodeURIComponent(order.id)+'/cancel',{method:'POST',body:'{}'});await refresh();});
  if(isAdmin){
    if(order.state==='shipping_price_changed')action(actions,'اعتماد تكلفة '+money(info.proposedCost)+' ريال وإصدار الشحنة',async()=>{if(!confirm('تأكيد تحمل تكلفة الشحن '+money(info.proposedCost)+' ريال مع بقاء سعر العميل '+money(order.selected.priceSar)+' ريال؟'))return;await adminApi(prefix+encodeURIComponent(order.id)+'/ship',{method:'POST',body:JSON.stringify({acceptCost:true,expectedCost:info.proposedCost})});await refresh();});
    if(order.state==='payment_creating'){
      const input=document.createElement('input');input.placeholder='رقم فاتورة ميسر لاستعادة محاولة غامضة';input.setAttribute('aria-label',input.placeholder);card.appendChild(input);
      action(actions,'ربط فاتورة بعد التحقق من مرجعها',async()=>{await adminApi(prefix+encodeURIComponent(order.id)+'/attach-invoice',{method:'POST',body:JSON.stringify({invoiceId:input.value.trim()})});await refresh();});
    }
    for(const transaction of info.transactions.filter(t=>['paid','captured'].includes(t.status)&&t.refunded<t.amount)){
      const form=document.createElement('form');form.className='settings-box';const title=document.createElement('h4');title.textContent='استرداد من العملية '+transaction.id;form.appendChild(title);
      const amount=document.createElement('input');amount.type='number';amount.min='0.01';amount.max=String((transaction.amount-transaction.refunded)/100);amount.step='0.01';amount.required=true;amount.placeholder='المبلغ بالريال';amount.setAttribute('aria-label',amount.placeholder);
      const reason=document.createElement('input');reason.required=true;reason.minLength=3;reason.placeholder='سبب الاسترداد';reason.setAttribute('aria-label',reason.placeholder);
      const button=document.createElement('button');button.className='secondary';button.textContent='تأكيد استرداد المبلغ';form.append(amount,reason,button);let requestId=requestKey();
      form.addEventListener('submit',async e=>{e.preventDefault();if(!confirm(`تأكيد استرداد ${amount.value} ريال من العملية ${transaction.id}؟ هذا لا يلغي الشحنة لدى الناقل.`))return;button.disabled=true;try{await adminApi(prefix+encodeURIComponent(order.id)+'/refund',{method:'POST',body:JSON.stringify({requestId,paymentId:transaction.id,amountSar:Number(amount.value),reason:reason.value})});await refresh();}catch(err){showAdminError(err.message);}finally{button.disabled=false;}});card.appendChild(form);
    }
  }
  if(isAdmin){
  heading(card,'سجل الحالات');const history=document.createElement('ol');history.className='order-history';
  for(const e of info.events){const li=document.createElement('li');const detail=e.details;li.textContent=`${shippingFormat.date(e.created_at)} — ${eventLabels[e.type]||e.type}${detail.status?' — '+(payLabels[detail.status]||detail.status):''}${detail.paymentId?' — عملية '+detail.paymentId:''}${detail.invoiceId?' — فاتورة '+detail.invoiceId:''}${detail.message?' — '+detail.message:''}`;history.appendChild(li);}card.appendChild(history);
  }
  return card;
}
let customerOrdersPage=1;
async function renderCustomerOrders(){const box=document.getElementById('shipmentsList'),opened=new Set([...box.querySelectorAll('details[open]')].map(e=>e.dataset.orderId));try{const selected=(new URLSearchParams(location.hash.split('?')[1]||'').get('order')||new URLSearchParams(location.search).get('order'));if(selected){const order=await api('/api/orders/'+encodeURIComponent(selected));const card=orderCard(order);card.open=true;box.replaceChildren(card);return;}const r=await api('/api/orders?page='+customerOrdersPage+'&search='+encodeURIComponent(document.getElementById('customerOrderQuery').value)+'&status='+encodeURIComponent(document.getElementById('customerOrderStatus').value));box.replaceChildren();if(!r.orders.length){box.textContent='لا توجد طلبات أو شحنات بعد.';return;}for(const o of r.orders){const card=orderCard(o);card.open=opened.has(o.id)||(new URLSearchParams(location.hash.split('?')[1]||'').get('order')||new URLSearchParams(location.search).get('order'))===o.id;box.appendChild(card);}const pager=document.createElement('div');pager.className='pagination';action(pager,'السابق',async()=>{customerOrdersPage--;await renderCustomerOrders();}).disabled=r.page<=1;const label=document.createElement('span');label.textContent='صفحة '+r.page+' — '+r.total+' طلب';pager.appendChild(label);action(pager,'التالي',async()=>{customerOrdersPage++;await renderCustomerOrders();}).disabled=r.page*50>=r.total;box.appendChild(pager);}catch(e){box.textContent=e.message;}}
let allOrdersPage=1;
async function loadAllAdminOrders(){
  const box=document.getElementById('allOrdersList'),opened=new Set([...box.querySelectorAll('details[open]')].map(e=>e.dataset.orderId));
  const r=await adminApi('/api/admin/orders?page='+allOrdersPage+'&search='+encodeURIComponent(document.getElementById('allOrderQuery').value)+'&state='+encodeURIComponent(document.getElementById('allOrderStatus').value));box.replaceChildren();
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
