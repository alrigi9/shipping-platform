'use strict';
(()=>{
 const $=id=>document.getElementById(id),schema=analyticsSchema;let page=1,total=0,loading=false,generation=0,events=[],activeSession=null,player=null;
 const text=(tag,value,className='')=>{const n=document.createElement(tag);n.textContent=value;n.className=className;return n;};
 const date=value=>new Date(value).toLocaleString('ar-SA',{calendar:'gregory',timeZone:'Asia/Riyadh',hour12:false});
 const active=()=>!document.hidden&&!$('adminPanel').classList.contains('hidden')&&!document.querySelector('[data-admin-panel="analytics"]').classList.contains('hidden');
 const query=()=>'?days='+$('analyticsDays').value;
 function showError(error){$('analyticsAdminStatus').textContent=error.message||'تعذر تحديث التحليلات.';}
 function bar(parent,label,count,maximum){const row=text('div','', 'analytics-bar');row.append(text('span',label),text('b',String(count)));const meter=document.createElement('progress');meter.max=Math.max(1,maximum);meter.value=count;meter.setAttribute('aria-label',label);row.append(meter);parent.append(row);}
 async function sessions(){const run=++generation;const r=await adminApi('/api/admin/analytics/sessions'+query()+'&page='+page+'&filter='+$('analyticsFilter').value);if(run!==generation)return;total=r.total;const box=$('analyticsSessions');box.replaceChildren();
  for(const s of r.sessions){const card=text('article','', 'analytics-session');card.append(text('strong','زيارة '+s.id.slice(0,8)),text('p',schema.pages[s.page]+' · '+schema.stages[s.stage]),text('p',schema.devices[s.device]+' · '+schema.browsers[s.browser]+' · '+schema.sources[s.source],'hint'),text('p','آخر نشاط: '+date(s.last_seen),'hint'));
   const badges=text('p',`${Date.now()-s.last_seen<90000?'نشط الآن':'غير نشط الآن'} · أخطاء: ${s.errors} · ${s.recording?'تشمل تسجيل التفاعل':'إحصاءات فقط'}`,'hint');card.append(badges);
   const button=text('button','عرض رحلة الزيارة','secondary');button.type='button';button.addEventListener('click',()=>detail(s.id).catch(showError));card.append(button);box.append(card);}
  if(!r.sessions.length)box.append(text('p','لا توجد زيارات مطابقة. تظهر البيانات بعد موافقة الزوار.','hint'));
  $('analyticsPage').textContent=`صفحة ${page} — ${total} زيارة`;$('analyticsPrev').disabled=page<=1;$('analyticsNext').disabled=page*20>=total;
 }
 async function load(){if(loading)return;loading=true;try{
  const r=await adminApi('/api/admin/analytics'+query());const cards=$('analyticsTotals');cards.replaceChildren();
  for(const [label,value,note]of [['زوار نشطون الآن',r.totals.live,'نشاط خلال آخر 90 ثانية'],['زيارات بموافقة',r.totals.sessions,'الجلسات خلال الفترة المحددة'],['متصفحات مميزة',r.totals.visitors,'ليست عدد أشخاص مؤكدًا'],['وصلوا إلى دفع مؤكد',r.funnel[5],'حسب حالة الدفع في الخادم'],['نسبة إتمام الدفع',r.totals.sessions?(100*r.funnel[5]/r.totals.sessions).toFixed(1)+'%':'—','من الزيارات التي وافقت على التحليل'],['زيارات عائدة',r.totals.returning,'عودة المتصفح ضمن السجل المتاح']]){const card=text('article','','analytics-metric');card.append(text('span',label),text('strong',String(value)),text('small',note));cards.append(card);}
  const funnel=$('analyticsFunnel');funnel.replaceChildren();schema.stages.forEach((label,i)=>bar(funnel,label,r.funnel[i],r.funnel[0]));
  const stopped=$('analyticsStops');stopped.replaceChildren();for(const item of r.stopped)bar(stopped,schema.stages[item.stage],item.count,r.totals.sessions);if(!r.stopped.length)stopped.textContent='لا توجد جلسات متوقفة وفق التعريف الحالي.';
  const daily=$('analyticsDaily');daily.replaceChildren();for(const item of r.daily)bar(daily,item.day,item.sessions,Math.max(...r.daily.map(d=>d.sessions),1));if(!r.daily.length)daily.textContent='لا يوجد سجل زيارات بعد.';
  const groups=$('analyticsGroups');groups.replaceChildren();for(const [key,title,labels]of [['source','مصادر الزيارات',schema.sources],['device','الأجهزة',schema.devices],['browser','المتصفحات',schema.browsers]]){const section=text('section');section.append(text('h4',title));for(const g of r.groups[key])bar(section,labels[g.key],g.count,r.totals.sessions);groups.append(section);}
  const performance=$('analyticsPerformance');performance.replaceChildren();for(const item of r.performance){const card=text('article','','analytics-session');card.append(text('strong',schema.categories[item.category]),text('p',`${item.requests} طلب · ${item.errors} أخطاء · متوسط الاستجابة ${item.averageMs} مللي ثانية`));performance.append(card);}if(!r.performance.length)performance.textContent='لا توجد قياسات استجابة بعد.';
  const insights=$('analyticsInsights');insights.replaceChildren();
  if(r.totals.errors)insights.append(text('p',`رُصد ${r.totals.errors} خطأ أو تعثر في التحقق. افتح فلتر «زيارات بها أخطاء» لمراجعة موضعه.`));
  if(r.totals.slow)insights.append(text('p',`${r.totals.slow} طلبًا استغرق 3 ثوانٍ أو أكثر؛ راجع قياسات العناوين والأسعار والدفع أدناه.`));
  const top=[...r.stopped].sort((a,b)=>b.count-a.count)[0];if(top)insights.append(text('p',`أكثر مرحلة توقفت عندها الزيارات: ${schema.stages[top.stage]} (${top.count} زيارة). توقف النشاط لا يثبت سبب المغادرة.`));
  if(!insights.childNodes.length)insights.textContent='ستظهر مؤشرات قابلة للمراجعة عندما تتوفر بيانات كافية.';
  if(!$('analyticsSettings').contains(document.activeElement)){$('analyticsEnabled').checked=r.config.enabled;$('analyticsReplay').checked=r.config.replay;$('analyticsSample').value=String(r.config.sample);}
  $('analyticsAdminStatus').textContent='آخر تحديث: '+date(r.updatedAt);await sessions();
 }catch(error){showError(error);}finally{loading=false;}}
 function stop(){clearTimeout(player);player=null;$('analyticsPlay').textContent='تشغيل متسارع';}
 function renderEvent(index){const event=events[index],screen=$('analyticsReplayScreen');screen.replaceChildren();if(!event){screen.append(text('p','لا توجد أحداث متاحة لهذه الجلسة. قد تكون دون تسجيل أو انتهت مدة الاحتفاظ.'));return;}
  $('analyticsEventRange').value=String(index);$('analyticsEventLabel').textContent=`${index+1} / ${events.length} · بعد ${Math.round(event.offset/1000)} ثانية · ${schema.pages[event.page]} · ${['click','focus'].includes(event.type)?schema.targets[event.target]:event.type==='scroll'?'تمرير '+Math.round((event.scroll||0)/10)+'%':event.type==='request'?schema.categories[event.category]+' — '+(event.status||'تعذر الاتصال')+' — '+event.duration+' مللي ثانية':event.type==='stage'?schema.stages[event.stage]||'متابعة':event.type==='validation'?'تعثر التحقق من أحد الحقول':'انتقال للصفحة'}`;
  for(const b of event.layout||[]){const block=text('div',schema.zones[b.zone],'analytics-replay-block');Object.assign(block.style,{left:b.x/10+'%',top:b.y/10+'%',width:b.w/10+'%',height:Math.max(5,b.h/10)+'%'});screen.append(block);}
  if(!event.layout?.length)screen.append(text('p',event.page==='chat'?'المحادثة محجوبة؛ يظهر تسلسل المراحل فقط.':'هذه الخطوة لا تحتوي على مخطط مرئي. البيانات الحساسة ومناطق الدفع محجوبة.','analytics-replay-empty'));
  if(event.type==='click'){const cursor=text('span','●','analytics-replay-cursor');cursor.style.left=event.x/10+'%';cursor.style.top=event.y/10+'%';screen.append(cursor);}
 }
 async function detail(id){stop();const r=await adminApi('/api/admin/analytics/sessions/'+id);activeSession=id;events=r.events;$('analyticsSessionDetail').classList.remove('hidden');$('analyticsSessionTitle').textContent='رحلة الزيارة '+id.slice(0,8);
  $('analyticsSessionNote').textContent=`${date(r.session.created_at)} · ${schema.stages[r.session.stage]} · ${r.limited?'بعض الأحداث لم تعد متاحة بسبب الاحتفاظ أو حدود التخزين.':r.session.event_count>=300?'بلغت الجلسة حد 300 حدث.':'الأحداث المتاحة في هذه الزيارة.'}`;
  $('analyticsEventRange').max=String(Math.max(0,events.length-1));$('analyticsEventRange').disabled=!events.length;$('analyticsPlay').disabled=!events.length;renderEvent(0);
  const orders=$('analyticsSessionOrders');orders.replaceChildren();for(const id of r.orders){const link=document.createElement('a');link.href='#/admin';link.className='view-link';link.textContent='الطلب '+id;link.addEventListener('click',event=>{event.preventDefault();adminTab('shipments');$('allOrderQuery').value=id;$('allOrderStatus').value='';$('allOrdersSearch').requestSubmit();});orders.append(link);}
  const history=$('analyticsEventHistory');history.replaceChildren();for(const [i,event]of events.entries()){const button=text('button',Math.round(event.offset/1000)+'ث — '+(['click','focus'].includes(event.type)?schema.targets[event.target]:event.type==='request'?schema.categories[event.category]+': '+(event.status||'تعذر الاتصال'):event.type==='stage'?schema.stages[event.stage]:event.type==='validation'?'تعثر التحقق':schema.pages[event.page]),'view-link');button.type='button';button.addEventListener('click',()=>{stop();renderEvent(i);});history.append(button);}
  $('analyticsSessionDetail').scrollIntoView({block:'start',behavior:'smooth'});
 }
 $('analyticsPlay').addEventListener('click',()=>{if(player){stop();return;}let index=Number($('analyticsEventRange').value);if(index>=events.length-1)index=0;$('analyticsPlay').textContent='إيقاف';const next=()=>{renderEvent(index);if(++index>=events.length){stop();return;}player=setTimeout(next,Math.min(2000,Math.max(250,(events[index].offset-events[index-1].offset)/2)));};next();});
 $('analyticsEventRange').addEventListener('input',()=>{stop();renderEvent(Number($('analyticsEventRange').value));});
 $('analyticsCloseSession').addEventListener('click',()=>{stop();$('analyticsSessionDetail').classList.add('hidden');});
 $('analyticsDeleteSession').addEventListener('click',async()=>{if(!activeSession||!confirm('حذف سجل هذه الزيارة وأحداثها نهائيًا؟'))return;try{await adminApi('/api/admin/analytics/sessions/'+activeSession,{method:'DELETE'});stop();$('analyticsSessionDetail').classList.add('hidden');await load();}catch(e){showError(e);}});
 $('analyticsSettings').addEventListener('submit',async event=>{event.preventDefault();try{await adminApi('/api/admin/analytics/settings',{method:'POST',body:JSON.stringify({enabled:$('analyticsEnabled').checked,replay:$('analyticsReplay').checked,sample:Number($('analyticsSample').value)})});$('analyticsSettingsStatus').textContent='حُفظت الإعدادات. التسجيل يتطلب موافقة الزائر، وتُطبق نسبة العينة على الجلسات الجديدة.';await load();}catch(e){showError(e);}});
 $('analyticsRefresh').addEventListener('click',load);$('analyticsDays').addEventListener('change',()=>{page=1;load();});$('analyticsFilter').addEventListener('change',()=>{page=1;sessions().catch(showError);});$('analyticsPrev').addEventListener('click',()=>{page=Math.max(1,page-1);sessions().catch(showError);});$('analyticsNext').addEventListener('click',()=>{if(page*20<total)page++;sessions().catch(showError);});
 document.querySelector('[data-admin-tab="analytics"]').addEventListener('click',load);
 setInterval(()=>{if(active())load();else stop();},15000);document.addEventListener('visibilitychange',()=>{if(document.hidden)stop();});
})();
