'use strict';
const {db}=require('./db'),data=require('./shop-data'),{fail}=data;
const life=()=>require('./lifecycle');
const {scope,settledSql}=require('./shop-order-scope');
const labels=require('./shop-labels'),alerts=require('./shop-alerts');
const stages={pending:'بانتظار التجهيز',preparing:'قيد التجهيز',ready:'تم التجهيز — جاهز للشحن',on_hold:'معلّق'};
const statusSql=`CASE WHEN o.result IS NOT NULL THEN 'issued' WHEN m.payment_state IN ('refunded','partially_refunded') THEN 'refunded' WHEN s.inventory_state='released' OR o.state='cancelled' THEN 'cancelled' WHEN m.payment_state IN ('review','duplicate_paid','mismatch','authorized') OR o.state IN ('shipping_failed','shipping_unknown','shipping_price_changed','order_creation_unknown','order_creation_failed','refund_unknown','refund_processing','refund_requested') THEN 'review' WHEN f.stage='on_hold' THEN 'on_hold' WHEN m.payment_state='paid' THEN CASE WHEN f.stage IN ('preparing','ready') THEN f.stage ELSE 'paid' END ELSE 'awaiting_payment' END`;
const statusLabels={issued:'صدرت البوليصة',refunded:'استرداد كلي / جزئي',cancelled:'ملغى',review:'يحتاج مراجعة',on_hold:'معلّق',preparing:'قيد التجهيز',ready:'تم التجهيز — جاهز للشحن',paid:'مدفوع — بانتظار التجهيز',awaiting_payment:'بانتظار الدفع'};
function workflow(id){return db.prepare('SELECT stage,version,note,updated_at AS updatedAt FROM shop_fulfillment WHERE order_id=?').get(id)||{stage:'pending',version:0,note:'',updatedAt:null};}
function description(id){const f=workflow(id),status=db.prepare(`SELECT ${statusSql} AS status FROM shop_orders s JOIN customer_orders o ON o.id=s.order_id LEFT JOIN checkout_meta m ON m.order_id=o.id LEFT JOIN shop_fulfillment f ON f.order_id=o.id WHERE o.id=?`).get(id)?.status;return {...f,printing:labels.state(id),label:stages[f.stage],status,statusLabel:statusLabels[status],labelAvailable:!!db.prepare("SELECT 1 FROM shipments WHERE order_id=? AND length(aws_label)>0").get(id)};}
function moneyFilter(value){if(value==null||value==='')return null;if(!/^\d{1,9}(\.\d{1,2})?$/.test(String(value)))fail('قيمة الطلب يجب أن تكون بالريال وبمنزلتين عشريتين كحد أقصى.');const [whole,fraction='']=String(value).split('.');return Number(whole)*100+Number(fraction.padEnd(2,'0'));}
function list(query){
 const page=Number(query.page||1);if(!Number.isSafeInteger(page)||page<1||page>100000)fail('رقم الصفحة غير صحيح.');
 const search=String(query.search||'').trim().slice(0,100),product=String(query.product||'').trim().slice(0,120),min=moneyFilter(query.minTotal),max=moneyFilter(query.maxTotal);
 if(min!=null&&max!=null&&min>max)fail('أقل قيمة لا يمكن أن تتجاوز أعلى قيمة.');
 const pageSize=Number(query.pageSize||20);if(![20,50].includes(pageSize))fail('اختر 20 أو 50 طلبًا للصفحة.');
 const clauses=['1=1'],args=[],orderScope=scope(query.orderScope);
 if(orderScope!=='all')clauses.push((orderScope==='unpaid'?'NOT ':'')+settledSql);
 if(search){clauses.push("(instr(o.id,?)>0 OR instr(COALESCE(json_extract(o.details,'$.recipientName'),''),?)>0 OR instr(COALESCE(json_extract(o.details,'$.recipientPhone'),''),?)>0 OR instr(COALESCE(json_extract(o.result,'$.trackingId'),''),?)>0)");args.push(search,search,search,search);}
 if(product){clauses.push("EXISTS(SELECT 1 FROM json_each(s.items) i WHERE instr(lower(json_extract(i.value,'$.name')),lower(?))>0 OR instr(lower(json_extract(i.value,'$.id')),lower(?))>0)");args.push(product,product);}
 if(min!=null){clauses.push('s.total>=?');args.push(min);}if(max!=null){clauses.push('s.total<=?');args.push(max);}
 if(query.boxCount!=null&&query.boxCount!==''){const count=String(query.boxCount);if(!/^[1-9][0-9]{0,5}$/.test(count)||Number(count)>100000)fail('أدخل عدد بوكسات صحيحًا من 1 إلى 100000.');clauses.push("(SELECT COALESCE(sum(json_extract(q.value,'$.quantity')),0) FROM json_each(s.items) q)=?");args.push(Number(count));}
 if(query.preparation){if(!Object.hasOwn(stages,query.preparation))fail('حالة التجهيز غير صحيحة.');clauses.push("COALESCE(f.stage,'pending')=?");args.push(query.preparation);}
 if(query.attention){if(!['delayed','shipping','new'].includes(query.attention))fail('نوع التنبيه غير صحيح.');clauses.push(alerts.activeSql);clauses.push(query.attention==='delayed'?alerts.delayedSql():query.attention==='shipping'?alerts.issueSql:"COALESCE(f.stage,'pending')='pending'");}
 if(query.status){if(!Object.hasOwn(statusLabels,query.status))fail('حالة الطلب غير صحيحة.');clauses.push(`(${statusSql})=?`);args.push(query.status);}
 if(query.payment){if(!['paid','pending','failed','refunded','partially_refunded','review','authorized','duplicate_paid','mismatch'].includes(query.payment))fail('حالة الدفع غير صحيحة.');if(query.payment==='pending')clauses.push("COALESCE(m.payment_state,'unpaid') IN ('pending','unpaid')");else{clauses.push('m.payment_state=?');args.push(query.payment);}}
 if(query.printing){if(!['printed','unprinted','exported'].includes(query.printing))fail('حالة الطباعة غير صحيحة.');clauses.push("EXISTS(SELECT 1 FROM shipments sl WHERE sl.order_id=o.id AND length(sl.aws_label)>0)");clauses.push((query.printing==='printed'?'':'NOT ')+labels.printedSql);if(query.printing==='exported')clauses.push(labels.exportedSql);}
 if(query.label==='yes')clauses.push("EXISTS(SELECT 1 FROM shipments sh WHERE sh.order_id=o.id AND length(sh.aws_label)>0)");
 const sort=query.sort||'newest';if(!['oldest','newest'].includes(sort))fail('ترتيب الطلبات غير صحيح.');const direction=sort==='oldest'?'ASC':'DESC';
 const from=' FROM shop_orders s JOIN customer_orders o ON o.id=s.order_id LEFT JOIN checkout_meta m ON m.order_id=o.id LEFT JOIN shop_fulfillment f ON f.order_id=o.id WHERE '+clauses.join(' AND ');
 return {page,pageSize,summary:summary(),total:db.prepare('SELECT count(*) n'+from).get(...args).n,boxes:db.prepare("SELECT COALESCE(sum((SELECT sum(json_extract(q.value,'$.quantity')) FROM json_each(s.items) q)),0) n"+from).get(...args).n,ids:db.prepare('SELECT o.id'+from+' ORDER BY s.created_at '+direction+',o.id '+direction+' LIMIT ? OFFSET ?').all(...args,pageSize,(page-1)*pageSize).map(r=>r.id)};
}
function summary(){const rows=db.prepare(`SELECT o.id,COALESCE(f.stage,'pending') stage,CASE WHEN ${alerts.activeSql} THEN 1 ELSE 0 END active FROM shop_orders s JOIN customer_orders o ON o.id=s.order_id LEFT JOIN checkout_meta m ON m.order_id=o.id LEFT JOIN shop_fulfillment f ON f.order_id=o.id WHERE ${settledSql}`).all();const result={paid:rows.length,new:0,preparing:0,ready:0,unprinted:0,printed:0};for(const row of rows){if(row.active){if(row.stage==='pending')result.new++;if(row.stage==='preparing')result.preparing++;if(row.stage==='ready')result.ready++;}const p=labels.state(row.id);if(p.available)result[p.printedAt?'printed':'unprinted']++;}return result;}
function ids(value){if(!Array.isArray(value)||!value.length||value.length>50||value.some(id=>typeof id!=='string'||!id||id.length>100)||new Set(value).size!==value.length)fail('حدد من طلب واحد إلى 50 طلبًا مختلفًا.');for(const id of value)if(!data.order(id))fail('أحد الطلبات غير موجود في المتجر.',404);return value;}
async function setStage(id,stage,version,note='',actor='admin'){
 if(!Object.hasOwn(stages,stage))fail('حالة التجهيز غير صحيحة.');
 return life().locked(id,async()=>db.transaction(()=>{
  const row=life().rowFor(id),s=data.order(id),current=workflow(id),m=life().meta(row);
  if(!s)fail('طلب المتجر غير موجود.',404);
  if(['shipping','shipping_unknown'].includes(row.state))fail('إصدار الشحنة قيد المعالجة؛ انتظر حسمه قبل تعديل التجهيز.',409);
  if(s.inventory_state==='released'||m.cancel_requested||['cancelled','refund_requested','refund_processing','refund_unknown','refunded','partially_refunded'].includes(row.state)||['refunded','partially_refunded'].includes(m.payment_state))fail('الطلب ملغى أو قيد الاسترداد.',409);
  if(stage!=='on_hold'&&m.payment_state!=='paid')fail('التجهيز يحتاج دفعًا مؤكدًا.',409);
  if(!Number.isSafeInteger(version)||version!==current.version)fail('تغيّرت حالة الطلب؛ حدّث القائمة قبل التعديل.',409);
  const clean=String(note||'').trim().slice(0,300);
  if(current.stage===stage&&current.note===clean)return description(id);
  db.prepare('INSERT INTO shop_fulfillment(order_id,stage,version,note,updated_at) VALUES(?,?,1,?,CURRENT_TIMESTAMP) ON CONFLICT(order_id) DO UPDATE SET stage=excluded.stage,version=version+1,note=excluded.note,updated_at=CURRENT_TIMESTAMP').run(id,stage,clean);
  if(!row.result)db.prepare('UPDATE shop_orders SET approved=0 WHERE order_id=?').run(id);
  life().event(id,'shop_fulfillment',actor,{from:current.stage,to:stage,message:stages[stage]+(clean?' — '+clean:'')});return description(id);
 }).immediate());
}
async function issue(id,version){
 if(!data.order(id))fail('طلب المتجر غير موجود.',404);
 if(life().rowFor(id).result)return;
 await life().sync(id,'admin');
 await life().locked(id,async()=>{
  const row=life().rowFor(id),f=workflow(id),m=life().meta(row);
  if(row.result)return;
  if(version!=null&&version!==f.version)fail('تغيّرت حالة الطلب؛ حدّث القائمة.',409);
  if(f.stage==='on_hold')fail('الطلب معلّق؛ أعده للتجهيز قبل إصدار البوليصة.',409);
  if(m.payment_state!=='paid'||m.cancel_requested)fail('انتظر تأكيد الدفع وحسم الإلغاء أولًا.',409);
  db.prepare('UPDATE shop_orders SET approved=1 WHERE order_id=?').run(id);
 });
 await life().ship(id,'admin');
}
async function bulk(body,actor='admin'){
 const selected=ids(body.ids),action=body.action;if(!['preparing','ready','on_hold','pending','sync','issue','printed','unprinted'].includes(action))fail('الإجراء غير متاح.');
 const results=[];for(const id of selected){try{if(action==='printed'||action==='unprinted')labels.confirm(id,{...body.printing?.[id],printed:action==='printed'},actor);else if(action==='sync')await life().sync(id,'admin',{sharedTracking:true});else if(action==='issue')await issue(id,body.versions?.[id]);else await setStage(id,action,body.versions?.[id],body.note,actor);results.push({id,ok:true,operation:description(id)});}catch(e){results.push({id,ok:false,error:life().clean(e.message)});}}
 return results;
}
let printing=false;
async function print(value,actor='admin',{withVersions=false}={}){
 const selected=ids(value);if(printing)fail('يجري تجهيز ملف بوالص؛ حاول بعد انتهائه.',409);
 const rows=selected.map(id=>({id,...db.prepare('SELECT aws_label FROM shipments WHERE order_id=?').get(id)}));
 const missing=rows.filter(r=>!r.aws_label);if(missing.length)fail('لا توجد بوليصة جاهزة للطلبات: '+missing.map(r=>r.id).join('، '),409);
 printing=true;try{
 const {PDFDocument,PDFName}=require('pdf-lib'),merged=await PDFDocument.create();let bytes=0;
 for(let start=0;start<rows.length;start+=4){const batch=rows.slice(start,start+4),files=await Promise.allSettled(batch.map(r=>require('./label').download(r.aws_label)));for(let index=0;index<batch.length;index++){const r=batch[index];try{
  if(files[index].status==='rejected')throw files[index].reason;const file=files[index].value;bytes+=file.length;if(bytes>25*1024*1024)fail('حجم المجموعة كبير؛ اختر طلبات أقل.');
  const pdf=await PDFDocument.load(file);if(!pdf.getPageCount()||pdf.getPageCount()>10||merged.getPageCount()+pdf.getPageCount()>250)fail('عدد صفحات المجموعة كبير.');
  const pages=await merged.copyPages(pdf,pdf.getPageIndices());for(const page of pages){page.node.delete(PDFName.of('Annots'));page.node.delete(PDFName.of('AA'));merged.addPage(page);}
 }catch(e){fail('تعذر تجهيز بوليصة '+r.id+'. لم يُصدر ملف ناقص؛ جرّب تحميل بوليصته منفردة.',422);}}}
 merged.setTitle('ShipChat waybills');merged.setSubject(selected.join(', '));const result=Buffer.from(await merged.save());
 labels.exported(rows,actor);return withVersions?{pdf:result,versions:Object.fromEntries(rows.map(r=>[r.id,labels.state(r.id).version]))}:result;
 }finally{printing=false;}
}
module.exports={list,description,workflow,setStage,issue,bulk,print};
