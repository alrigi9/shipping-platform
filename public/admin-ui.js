'use strict';
// All values from providers and customers are rendered as text or escaped HTML.
const adminState = { page: 1, couriers: [], rules: {}, rates: new Map() };
const money = n => n == null ? '—' : Number(n).toLocaleString('en-US', {minimumFractionDigits:2,maximumFractionDigits:2});
const networkNames = {mada:'مدى',visa:'فيزا',mastercard:'ماستركارد',unknown:'غير معروف'};
function adminTab(name) {
  document.querySelectorAll('[data-admin-panel]').forEach(el=>el.classList.toggle('hidden',el.dataset.adminPanel!==name));
  document.querySelectorAll('[data-admin-tab]').forEach(el=>{el.classList.toggle('active',el.dataset.adminTab===name);el.setAttribute('aria-pressed',String(el.dataset.adminTab===name));});
  hide(document.getElementById('adminChangeBox'));
}
document.querySelectorAll('[data-admin-tab]').forEach(el=>el.addEventListener('click',()=>adminTab(el.dataset.adminTab)));
function cell(row, value, detail) {
  const td=document.createElement('td'); td.textContent=value ?? '—';
  if(detail){const small=document.createElement('small');small.textContent=detail;td.appendChild(small);}
  row.appendChild(td);return td;
}
async function loadAdminShipments() {
  const r=await adminApi('/api/admin/shipments?page='+adminState.page+'&search='+encodeURIComponent(document.getElementById('shipmentSearch').value));
  const totals=document.getElementById('financeTotals');totals.replaceChildren();
  const loss=r.totals.profits!=null&&Number(r.totals.profits)<0;
  for(const [title,value,description,kind] of [
    ['مبيعات الشحن',r.totals.net_sales,'ما دفعه العملاء للشحن، بعد طرح المبالغ التي أُعيدت لهم.',''],
    ['تكلفة شركات الشحن',r.totals.costs,'تكلفة تنفيذ الشحنات لدى شركات الشحن، حسب البيانات المتوفرة.',''],
    ['رسوم ميسر',r.totals.fees,'رسوم معالجة مدفوعات العملاء، حسب البيانات المتوفرة.',''],
    [loss?'الخسارة التقديرية':'الربح التقديري',loss?Math.abs(r.totals.profits):r.totals.profits,loss?'التكلفة والرسوم أعلى من مبيعات الشحن بهذا المبلغ.':'ما يتبقى من المبيعات بعد تكلفة الشحن ورسوم ميسر.',loss?'finance-loss':'finance-profit']
  ]){
    const box=document.createElement('div');box.className='finance-card '+kind;
    box.innerHTML=safeHtml`<span class="small">${title}</span><strong><bdi dir="ltr">${money(value)}</bdi> <small>ر.س</small></strong><p class="hint">${description}</p>`;totals.appendChild(box);
  }
  if(r.totals.unknown){const note=document.createElement('p');note.className='hint';note.textContent=`تنبيه: ${r.totals.unknown} شحنة لم تكتمل بيانات تكلفتها أو رسومها؛ لم تدخل في حساب الربح أو الخسارة أعلاه.`;totals.appendChild(note);}
  const rows=document.getElementById('adminShipmentsRows');rows.replaceChildren();
  for(const s of r.shipments){
    const tr=document.createElement('tr'),f=s.financial;
    cell(tr,s.order_number||s.order_id,shippingFormat.date(s.created_at));cell(tr,s.courier_name,s.tracking_id);cell(tr,s.sender?.name,s.sender?.phone);cell(tr,s.recipient_name,s.recipient_phone);
    cell(tr,money(f?.costSar));cell(tr,money(s.price_sar));cell(tr,money(s.refund_sar));cell(tr,money(s.net_sale_sar));cell(tr,networkNames[f?.network]||f?.network||'غير معروف');
    cell(tr,f?.percent==null?'—':`${f.percent}% + ${money(f.fixed)} ر.س`);
    cell(tr,money(f?.feeSar),f?.feeSource==='provider_estimate'?'تقدير ميسر':f?.feeSource==='configured_estimate'?'حسب الإعدادات':'غير متوفر');
    cell(tr,money(f?.profitSar));const last=cell(tr,s.status);
    if(s.aws_label){const download=document.createElement('button');download.className='view-link';download.textContent='معاينة البوليصة';download.addEventListener('click',adminTask(async()=>{const response=await fetch('/api/admin/shipments/'+encodeURIComponent(s.order_id)+'/label',{headers:adminHeaders()});if(!response.ok){const error=await response.json();throw new Error(error.error||'تعذر تحميل البوليصة.');}const url=URL.createObjectURL(await response.blob()),a=document.createElement('a');a.href=url;a.download='waybill.pdf';a.click();setTimeout(()=>URL.revokeObjectURL(url),60000);}));last.appendChild(download);}
    rows.appendChild(tr);
  }
  if(!r.shipments.length){const tr=document.createElement('tr');cell(tr,'لا توجد شحنات مطابقة.').colSpan=13;rows.appendChild(tr);}
  document.getElementById('shipmentsPage').textContent=`صفحة ${r.page} — ${r.total} شحنة`;
  document.getElementById('shipmentsPrev').disabled=r.page<=1;document.getElementById('shipmentsNext').disabled=r.page*50>=r.total;
  const pending=await adminApi('/api/admin/orders/review'),box=document.getElementById('reviewOrders');box.replaceChildren();
  for(const order of pending.orders){
    const item=document.createElement('div');item.className='ship';
    const heading=document.createElement('strong');heading.textContent=`${order.order_number||order.id} — ${order.status_label||'يحتاج متابعة'}`;item.append(heading);
    const stage=document.createElement('p');stage.textContent='المرحلة: '+(order.stage||'متابعة الطلب');item.append(stage);
    const payment=document.createElement('p');payment.textContent=!order.payment_id?'لم تبدأ مرحلة الدفع لهذا الطلب.':'حالة الدفع: '+({paid:'تم الدفع — لا تدفع مرة أخرى',refunded:'تم الاسترداد',partially_refunded:'استرداد جزئي',failed:'فشلت محاولة الدفع',expired:'انتهت الفاتورة',pending:'بانتظار تأكيد الدفع',unpaid:'لم يتأكد الدفع',authorized:'المبلغ محجوز',duplicate_paid:'دفعات متعددة تحتاج مراجعة',review:'يحتاج مراجعة',mismatch:'المبلغ أو العملة غير مطابق'}[order.payment_status]||'تحتاج تحقق');item.append(payment);
    if(order.last_error){const reason=document.createElement('p');reason.className='error';reason.textContent=order.last_error;item.append(reason);}
    box.appendChild(item);
  }
  if(!pending.orders.length)box.textContent='لا توجد طلبات تحتاج مراجعة حاليًا.';
}
const adminTask=fn=>async event=>{event?.preventDefault();try{await fn();}catch(e){showAdminError(e.message);}};
document.getElementById('adminRefreshShipments').addEventListener('click',adminTask(loadAdminShipments));
document.getElementById('shipmentSearchForm').addEventListener('submit',adminTask(async()=>{adminState.page=1;await loadAdminShipments();}));
document.getElementById('shipmentsPrev').addEventListener('click',adminTask(async()=>{adminState.page=Math.max(1,adminState.page-1);await loadAdminShipments();}));
document.getElementById('shipmentsNext').addEventListener('click',adminTask(async()=>{adminState.page++;await loadAdminShipments();}));
for(const network of ['mada','visa','mastercard']){
  const row=document.createElement('div');row.className='fee-row';
  row.innerHTML=safeHtml`<strong>${networkNames[network]}</strong><div><label for="${network}Percent">النسبة (%)</label><input id="${network}Percent" type="number" min="0" max="100" step="0.01" placeholder="غير محددة"></div><div><label for="${network}Fixed">الثابت (ريال)</label><input id="${network}Fixed" type="number" min="0" max="1000" step="0.01" placeholder="غير محدد"></div>`;
  document.getElementById('feeFields').appendChild(row);
}
async function loadFees(){
  const {fees}=await adminApi('/api/admin/fees');
  for(const network of ['mada','visa','mastercard']){document.getElementById(network+'Percent').value=fees[network]?.percent??'';document.getElementById(network+'Fixed').value=fees[network]?.fixed??'';}
  document.getElementById('feeTaxIncluded').checked=fees.taxIncluded;document.getElementById('feeTaxPercent').value=fees.taxPercent;
  document.getElementById('feeTaxPercent').disabled=fees.taxIncluded;
}
document.getElementById('feeTaxIncluded').addEventListener('change',e=>{document.getElementById('feeTaxPercent').disabled=e.target.checked;});
document.getElementById('feesForm').addEventListener('submit',adminTask(async()=>{
  const body={taxIncluded:document.getElementById('feeTaxIncluded').checked,taxPercent:Number(document.getElementById('feeTaxPercent').value)};
  for(const network of ['mada','visa','mastercard']){
    const percent=document.getElementById(network+'Percent').value,fixed=document.getElementById(network+'Fixed').value;
    if((percent==='')!==(fixed===''))throw new Error('أدخل النسبة والمبلغ الثابت معًا لشبكة '+networkNames[network]);
    body[network]=percent===''?null:{percent:Number(percent),fixed:Number(fixed)};
  }
  await adminApi('/api/admin/fees',{method:'POST',body:JSON.stringify(body)});showAdminOk('تم حفظ رسوم ميسر. تُطبق على عروض الأسعار الجديدة.');
}));
function renderCourierPricing(){
  const box=document.getElementById('courierPricingRows');box.replaceChildren();
  const fallback=adminState.defaults||{type:'percent',value:0};
  const describe=rule=>rule.type==='sale'?`سعر بيع ثابت ${money(rule.value)} ريال`+(rule.weightPricing?` حتى ${rule.weightPricing.includedKg} كغ + ${rule.weightPricing.extraKgSar} ريال لكل كيلو إضافي`:' — حد الوزن غير محدد')+(rule.wasPrice!=null?` (قبل الخصم ${money(rule.wasPrice)} ريال)`:''):rule.type==='fixed'?`تكلفة طرود + ${money(rule.value)} ريال`:`تكلفة طرود + ${money(rule.value)}%`;
  for(const c of adminState.couriers){
    const id=String(c.id),rule=adminState.rules[id],rate=adminState.rates.get(id),card=document.createElement('article');card.className='courier-setting';card.dataset.courierId=id;
    const title=document.createElement('h4');title.textContent=c.name;card.append(title);
    const saved=document.createElement('p');saved.className='saved-rule';
    const updateSaved=()=>{const r=adminState.rules[id];saved.textContent=`المحفوظ: ${r?.enabled===true?'مفعلة':'غير مفعلة'} — ${!r||r.type==='default'?'التسعير الافتراضي: '+describe(fallback):describe(r)}`;};updateSaved();card.append(saved);
    const enabled=document.createElement('input');enabled.type='checkbox';enabled.checked=rule?.enabled===true;enabled.setAttribute('aria-label','إتاحة '+c.name);const toggle=document.createElement('label');toggle.className='check-label';toggle.append(enabled,document.createTextNode(' إتاحة الشركة للعملاء'));card.append(toggle);
    const fields=document.createElement('div');fields.className='courier-fields';
    const method=document.createElement('label');method.textContent='طريقة البيع';const select=document.createElement('select');select.setAttribute('aria-label','طريقة تسعير '+c.name);
    for(const [value,label] of [['default','التسعير الافتراضي'],['percent','زيادة بنسبة %'],['fixed','زيادة بمبلغ ريال'],['sale','سعر بيع ثابت ريال']])select.add(new Option(label,value));select.value=rule?.type||'default';method.append(select);
    const amount=document.createElement('label');amount.textContent='القيمة';const input=document.createElement('input');input.type='number';input.min='0';input.step='0.01';input.value=rule?.value??0;input.setAttribute('aria-label','قيمة تسعير '+c.name);amount.append(input);
    const wasLabel=document.createElement('label');wasLabel.textContent='السعر قبل الخصم (ريال)';const wasInput=document.createElement('input');wasInput.type='number';wasInput.min='0';wasInput.step='0.01';wasInput.value=rule?.wasPrice??'';wasInput.placeholder='اختياري';wasInput.setAttribute('aria-label','السعر قبل الخصم '+c.name);wasLabel.append(wasInput);
    const weightFields=document.createElement('div');weightFields.className='courier-weight-fields';
    const includedLabel=document.createElement('label');includedLabel.textContent='الوزن المشمول في السعر (كغ)';const includedInput=document.createElement('input');includedInput.type='number';includedInput.min='0.1';includedInput.max='30';includedInput.step='0.1';includedInput.value=rule?.weightPricing?.includedKg??'';includedInput.setAttribute('aria-label','الوزن المشمول '+c.name);includedLabel.append(includedInput);
    const extraLabel=document.createElement('label');extraLabel.textContent='رسوم كل كيلو إضافي (ريال)';const extraInput=document.createElement('input');extraInput.type='number';extraInput.min='0';extraInput.max='1000';extraInput.step='0.001';extraInput.value=rule?.weightPricing?.extraKgSar??'';extraInput.setAttribute('aria-label','رسوم الكيلو الإضافي '+c.name);extraLabel.append(extraInput);
    const weightHint=document.createElement('p');weightHint.className='hint';weightHint.textContent='أدخل الرسم النهائي شاملًا أي ضريبة مطلوبة؛ لا تُضاف ضريبة أخرى عليه. يُحسب كسر الكيلو بنسبة وزنه، ويُقرّب إجمالي الزيادة إلى أقرب هللة. في التسعير بهامش، الوزن مشمول في تكلفة طرود ولا يُضاف مرة ثانية.';
    weightFields.append(includedLabel,extraLabel,weightHint);
    fields.append(method,amount,wasLabel);card.append(fields,weightFields);
    const cost=document.createElement('p');cost.className='hint';cost.textContent=rate?'تكلفة طرود للمسار: '+money(rate.rate)+' ريال':'تكلفة طرود: استعلم عن مسار محدد بالأسفل.';card.append(cost);
    const sale=document.createElement('p'),result=document.createElement('p');result.setAttribute('role','status');result.className='small';
    const preview=()=>{
      input.disabled=select.value==='default';wasInput.disabled=select.value!=='sale';wasLabel.style.display=select.value==='sale'?'':'none';weightFields.hidden=select.value!=='sale';includedInput.disabled=extraInput.disabled=select.value!=='sale';
      const effective=select.value==='default'?fallback:{type:select.value,value:Number(input.value)};
      let price=null,surcharge=0;
      if(effective.type==='sale'&&input.value!==''){
        const included=Number(includedInput.value),extra=Number(extraInput.value);
        if(!includedInput.value||included<=0||included>30||extraInput.value===''||!Number.isFinite(extra)||extra<0){sale.textContent='حدد الوزن المشمول ورسوم الكيلو الإضافي لإكمال التسعير.';return;}
        const kg=Number(adminState.rateWeight)||included;
        surcharge=Math.round((Math.max(0,kg-included)*extra+Number.EPSILON)*100)/100;price=effective.value+surcharge;
        sale.textContent=`معاينة ${kg} كغ: أساسي ${money(effective.value)} + وزن إضافي ${money(surcharge)} = ${money(price)} ريال`;
      }else{
        if(rate&&(input.value!==''||select.value==='default'))price=Number(rate.rate)+(effective.type==='percent'?Number(rate.rate)*effective.value/100:effective.value);
        sale.textContent=price!=null&&Number.isFinite(price)?'معاينة سعر البيع: '+money(price)+' ريال — يشمل وزن الاستعلام.':'سعر البيع يُحسب عند توفر تكلفة المسار.';
      }
      const was=Number(wasInput.value)+surcharge;if(effective.type==='sale'&&wasInput.value!==''&&was>price)sale.textContent+=` (قبل الخصم لنفس الوزن ${money(was)} ريال)`;
    };
    const dirty=()=>{preview();result.textContent='تعديلات غير محفوظة.';};select.addEventListener('change',dirty);input.addEventListener('input',dirty);wasInput.addEventListener('input',dirty);includedInput.addEventListener('input',dirty);extraInput.addEventListener('input',dirty);enabled.addEventListener('change',dirty);preview();card.append(sale);
    const save=document.createElement('button');save.className='primary courier-save';save.textContent='حفظ إعدادات '+c.name;
    save.addEventListener('click',async()=>{
      if(select.value!=='default'&&input.value===''){result.textContent='أدخل قيمة التسعير.';return;}
      if(select.value==='sale'&&(includedInput.value===''||Number(includedInput.value)<=0||Number(includedInput.value)>30||extraInput.value===''||Number(extraInput.value)<0||Number(extraInput.value)>1000)){result.textContent='أدخل الوزن المشمول ورسوم الكيلو الإضافي بشكل صحيح.';return;}
      const body={...(select.value==='sale'?{weightPricing:{includedKg:Number(includedInput.value),extraKgSar:Number(extraInput.value)}}:{}),type:select.value,value:Number(input.value),enabled:enabled.checked,wasPrice:select.value==='sale'&&wasInput.value!==''?Number(wasInput.value):null};save.disabled=true;select.disabled=true;input.disabled=true;wasInput.disabled=true;includedInput.disabled=true;extraInput.disabled=true;enabled.disabled=true;result.textContent='جاري الحفظ…';
      try{const r=await adminApi('/api/admin/couriers/'+encodeURIComponent(id)+'/pricing',{method:'POST',body:JSON.stringify(body)});adminState.rules[id]=r.rule;updateSaved();result.textContent='تم حفظ الإعدادات. تُطبق عند تحديث عروض الشحن؛ الدفعات القائمة تحتفظ بسعرها.';}
      catch(e){result.textContent=e.message;}
      finally{save.disabled=false;select.disabled=false;enabled.disabled=false;preview();}
    });card.append(save,result);box.append(card);
  }
  if(!adminState.couriers.length)box.textContent='لا توجد شركات محفوظة. اضغط تحديث قائمة طرود بعد ضبط الربط.';
}
let courierSettingsLoading=null;
function loadCourierSettings(refresh=false){
  if(courierSettingsLoading)return courierSettingsLoading;
  const button=document.getElementById('loadCouriersBtn'),status=document.getElementById('courierSettingsStatus');button.disabled=true;
  courierSettingsLoading=(async()=>{try{
    const catalog=await adminApi('/api/admin/couriers'+(refresh?'?refresh=1':''));adminState.couriers=catalog.couriers;adminState.rules=catalog.rules;adminState.defaults=catalog.defaults;renderCourierPricing();
    const enabled=catalog.couriers.filter(c=>catalog.rules[c.id]?.enabled===true).length;status.textContent=`${enabled} شركات مفعلة من ${catalog.couriers.length}. ${catalog.updatedAt?'آخر تحديث للقائمة: '+shippingFormat.date(catalog.updatedAt)+'. ':''}${catalog.warning||''}`;
  }catch(e){status.textContent='تعذر قراءة الإعدادات. '+e.message;}finally{button.disabled=false;courierSettingsLoading=null;}})();return courierSettingsLoading;
}
document.getElementById('loadCouriersBtn').addEventListener('click',()=>loadCourierSettings(true));
document.addEventListener('pricing-settings-saved',()=>loadCourierSettings());
document.getElementById('loadRateOptionsBtn').addEventListener('click',async()=>{
  const button=document.getElementById('loadRateOptionsBtn'),status=document.getElementById('rateOptionsStatus');button.disabled=true;status.textContent='جاري تحميل العناوين والمدن…';
  try{const results=await Promise.allSettled([adminApi('/api/admin/pickups'),api('/api/cities')]);
    if(results[0].status==='fulfilled'){const pickups=results[0].value.pickups;fillOptions(document.getElementById('ratePickup'),pickups.map(p=>({id:p.warehouse,name:p.name+' — '+(p.city||'')})),pickups.length?'اختر عنوان الاستلام':'لا توجد عناوين استلام مسجلة بعد');}
    if(results[1].status==='fulfilled')fillOptions(document.getElementById('rateCity'),results[1].value.data,'اختر المدينة');
    const failed=results.filter(r=>r.status==='rejected');status.textContent=failed.length?'تعذر تحميل بعض الخيارات. أعد المحاولة. '+failed.map(r=>r.reason.message).join('، '):'تم تحميل الخيارات. اختر المسار وأدخل تفاصيل الشحنة.';
  }finally{button.disabled=false;}
});
document.getElementById('ratesForm').addEventListener('submit',adminTask(async()=>{
  const r=await adminApi('/api/admin/rates',{method:'POST',body:JSON.stringify({warehouse:document.getElementById('ratePickup').value,cityId:Number(document.getElementById('rateCity').value),weight:Number(document.getElementById('rateWeight').value),orderTotal:Number(document.getElementById('rateValue').value),boxes:Number(document.getElementById('rateBoxes').value)})});
  adminState.rateWeight=r.weightKg;adminState.rates=new Map(r.rates.map(rate=>[String(rate.partnerId||rate.id),rate]));renderCourierPricing();
  document.getElementById('ratesStatus').textContent=`عرض سعر للمسار المحدد: ${r.rates.length} شركة متاحة — ${shippingFormat.date(r.quotedAt)}. الشركات الأخرى بلا عرض لهذا المسار.`;
}));
document.addEventListener('admin-loaded',adminTask(async()=>{const results=await Promise.allSettled([loadAdminShipments(),loadFees(),loadLabelBranding(),loadCourierSettings()]);for(const result of results)if(result.status==='rejected')showAdminError(result.reason.message);}));

async function loadLabelBranding(){const r=await adminApi('/api/admin/label-branding');document.getElementById('labelBrandingConfirmed').checked=r.confirmed;}
document.getElementById('saveLabelBranding').addEventListener('click',adminTask(async()=>{await adminApi('/api/admin/label-branding',{method:'POST',body:JSON.stringify({confirmed:document.getElementById('labelBrandingConfirmed').checked})});showAdminOk('تم حفظ إعداد البوليصة.');}));

const walletMoney=n=>Number(n).toLocaleString('en-US',{minimumFractionDigits:2,maximumFractionDigits:2});
let walletLoading=false;
async function loadAdminWallet(){
  if(walletLoading)return;walletLoading=true;
  const card=document.getElementById('adminWallet'),button=document.getElementById('walletBtn'),status=document.getElementById('walletStatus');
  button.disabled=true;status.textContent='جاري جلب الرصيد…';document.getElementById('walletPending').classList.add('hidden');
  try{
    const {wallet:w,mode}=await adminApi('/api/admin/wallet');
    document.getElementById('walletBalance').textContent=walletMoney(w.balanceSar);
    document.getElementById('walletAvailable').textContent=walletMoney(w.availableSar)+' ر.س';
    document.getElementById('walletIssuedCost').textContent=w.issuedCostSar==null?'—':walletMoney(w.issuedCostSar)+' ر.س';
    const missing=document.getElementById('walletIssuedMissing');missing.textContent=w.issuedCostMissing?'لا يشمل '+w.issuedCostMissing+' بوليصة لم تتوفر تكلفتها بعد.':'';missing.classList.toggle('hidden',!w.issuedCostMissing);
    document.getElementById('walletMode').textContent=mode==='test'?'وضع الاختبار — هذا رصيد تجريبي':'وضع التشغيل الفعلي';
    document.getElementById('walletChecked').textContent='آخر تحديث للرصيد: '+shippingFormat.date(w.checkedAt);
    card.dataset.state=w.newOrdersAllowed?'ready':'low';
    status.textContent=w.newOrdersAllowed?'يمكن للعملاء إنشاء طلبات جديدة.':'الطلبات الجديدة متوقفة لأن المتاح أقل من 30 ريال. اشحن محفظتك لدى طرود ثم حدّث الرصيد.';
    if(w.reservedSar>0){const pending=document.getElementById('walletPending');pending.textContent='طلبات قيد المعالجة أو مراجعة الخصم: '+money(w.reservedSar)+' ريال. يقلل النظام المتاح مؤقتًا بهذه القيمة حتى تتضح حالة هذه الطلبات. هذا ليس خصمًا جديدًا لدى طرود.';pending.classList.remove('hidden');}
  }catch(e){card.dataset.state='error';status.textContent='لم نستطع جلب الرصيد الآن. الأرقام الظاهرة قد تكون قديمة؛ اضغط «تحديث الرصيد» للمحاولة مجددًا. يتحقق النظام من الرصيد قبل السماح بأي دفعة جديدة.';}
  finally{walletLoading=false;button.disabled=false;}
}
document.getElementById('walletBtn').addEventListener('click',loadAdminWallet);
document.addEventListener('admin-loaded',loadAdminWallet);
setInterval(()=>{if(!document.getElementById('adminPanel').classList.contains('hidden')&&document.body.classList.contains('admin-mode')&&!document.hidden)loadAdminWallet();},60000);

async function loadFactor(){const r=await adminApi('/api/admin/security');document.getElementById('adminFactorStatus').textContent=r.mfaEnabled?'التحقق الإضافي مفعّل.':'التحقق الإضافي غير مفعّل — اربط تطبيقك قبل الإطلاق.';document.getElementById('adminFactorSetup').classList.toggle('hidden',r.mfaEnabled);}
document.addEventListener('admin-loaded',adminTask(loadFactor));
document.getElementById('factorBegin').addEventListener('click',adminTask(async()=>{const password=document.getElementById('factorPassword');const r=await adminApi('/api/admin/security/enroll',{method:'POST',body:JSON.stringify({password:password.value})});password.value='';document.getElementById('factorSecret').value=r.secret;show(document.getElementById('factorPending'));}));
document.getElementById('factorActivate').addEventListener('click',adminTask(async()=>{const r=await adminApi('/api/admin/security/activate',{method:'POST',body:JSON.stringify({otp:document.getElementById('factorOtp').value.trim()})});document.getElementById('factorSecret').value='';document.getElementById('factorOtp').value='';hide(document.getElementById('factorPending'));document.getElementById('factorCodes').value=r.recoveryCodes.join('\n');show(document.getElementById('factorRecovery'));await loadFactor();}));
document.getElementById('factorSaved').addEventListener('click',()=>{document.getElementById('factorCodes').value='';hide(document.getElementById('factorRecovery'));});
