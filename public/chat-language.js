/* Local shipping-language helpers. No network calls or payment execution. */
(function(root,factory){const api=factory();if(typeof module==='object'&&module.exports)module.exports=api;else root.chatLanguage=api;})(typeof window==='undefined'?globalThis:window,function(){
  'use strict';
  const digits=v=>String(v??'').replace(/[٠-٩۰-۹]/g,c=>String(c.charCodeAt(0)-(c>='۰'?1776:1632))).replace(/٫/g,'.').replace(/(\d)[,٬](?=\d{3}(?:\D|$))/g,'$1').replace(/(\d),(?=\d)/g,'$1.');
  const normalize=v=>digits(v).normalize('NFKD').replace(/[\u064B-\u065F\u0670\u0640]/g,'').replace(/[أإآ]/g,'ا').replace(/ى/g,'ي').replace(/ة/g,'ه').toLowerCase().replace(/[,،؛:!?؟_]/g,' ').replace(/\.(?!\d)/g,' ').replace(/\s+/g,' ').trim();
  const groups=[['جدة','جده','Jeddah','Jiddah','Jedda'],['الرياض','Riyadh','Riyad','Ar Riyadh'],['مكة','مكة المكرمة','Makkah','Mecca','Makkah Al Mukarramah'],['المدينة','المدينة المنورة','Madinah','Medina','Al Madinah'],['الدمام','Dammam','Ad Dammam'],['الخبر','Khobar','Al Khobar'],['الظهران','Dhahran','Al Dhahran'],['الطائف','Taif','At Taif'],['تبوك','Tabuk','Tabouk'],['ابها','Abha'],['خميس مشيط','Khamis Mushait','Khamis Mushayt'],['بريدة','Buraydah','Buraidah'],['حائل','Hail','Hail City'],['جازان','جيزان','Jazan','Jizan'],['نجران','Najran'],['الجبيل','Jubail','Al Jubail'],['الاحساء','Al Ahsa','Al Hasa']];
  const aliases=new Map(groups.flatMap(g=>g.map(n=>[normalize(n),normalize(g[0])])));
  function placeKey(value,district=false){let n=normalize(value).replace(/-/g,' ').replace(/\s+/g,' ');if(district)n=n.replace(/^(?:حي|حى|al hayy)\s+/,'').replace(/\s+(?:district|dist)$/,'');return district?n:(aliases.get(n)||n);}
  function distance(a,b){const d=Array.from({length:a.length+1},(_,i)=>Array.from({length:b.length+1},(_,j)=>i===0?j:j===0?i:0));for(let i=1;i<=a.length;i++)for(let j=1;j<=b.length;j++){d[i][j]=Math.min(d[i-1][j]+1,d[i][j-1]+1,d[i-1][j-1]+(a[i-1]===b[j-1]?0:1));if(i>1&&j>1&&a[i-1]===b[j-2]&&a[i-2]===b[j-1])d[i][j]=Math.min(d[i][j],d[i-2][j-2]+1);}return d[a.length][b.length];}
  function names(item){return [item.name_ar,item.name,item.name_en,item.title].filter(Boolean);}
  function rank(items,query,district=false){const q=placeKey(query,district);return items.map((item,index)=>{const keys=[...new Set(names(item).flatMap(n=>[placeKey(n,district),normalize(n)]))];const exact=!!q&&keys.includes(q);let score=!q?1:exact?100:keys.some(k=>k.startsWith(q))?80:keys.some(k=>k.includes(q))?60:0;if(!score&&q.length>=4&&q.length<=60)for(const k of keys){if(Math.abs(k.length-q.length)>2||k.length>60)continue;const d=distance(k,q);if(d<=(q.length>6?2:1))score=Math.max(score,40-d);}return {item,score,exact,index};}).filter(r=>r.score).sort((a,b)=>b.score-a.score||a.index-b.index);}
  function phone(v){let s=digits(v).replace(/[\s()+-]/g,'').replace(/^00966/,'966');s=s.replace(/^(?:966|0)/,'');return /^5\d{8}$/.test(s)?'966'+s:null;}
  function number(v,kind){
    const s=normalize(digits(v));
    const units=kind==='weightKg'?'(?:كغ|kg|كيلو(?:غرام|جرام)?)':kind==='orderTotal'?'(?:ريال(?: سعودي)?|ريالات|sar)':'(?:صندوق|صناديق)';
    const m=s.match(new RegExp('^(\\d+(?:\\.\\d+)?|\\.\\d+)\\s*'+units+'?'+(kind==='weightKg'?'(?:\\s*و\\s*(نص|نصف))?':'')+'$'));
    if(m)return Number(m[1])+(m[2] && kind==='weightKg' ? .5 : 0);
    if(kind==='weightKg'){if(/^(كيلوين|كيلوجرامين)$/.test(s))return 2;if(/^(?:نص|نصف)\s*كيلو$/.test(s))return .5;if(/^ربع\s*كيلو$/.test(s))return .25;if(/^كيلو\s*(?:و\s*)?(?:نص|نصف)$/.test(s))return 1.5;if(/^كيلو(?:غرام)?$/.test(s))return 1;}
    return null;
  }

  const fieldLabels=[['رقم المستلم','recipientPhone'],['جوال المستلم','recipientPhone'],['رقم المرسل','senderPhone'],['جوال المرسل','senderPhone'],['اسم المستلم','recipientName'],['اسم المرسل','senderName'],['مدينة المستلم','city'],['مدينه المستلم','city'],['مدينة المرسل','senderCity'],['حي المستلم','district'],['حي المرسل','senderDistrict'],['عنوان المستلم','address'],['عنوان التوصيل','address'],['عنوان المرسل','senderAddress'],['عنوان الاستلام','senderAddress'],['قيمة المحتويات','orderTotal'],['قيمة الطلب','orderTotal'],['قيمة الشحنة','orderTotal'],['القيمة','orderTotal'],['وزن الشحنة','weightKg'],['الوزن','weightKg'],['وزن','weightKg'],['وصف الشحنة','itemDescription'],['الوصف','itemDescription'],['نوع الشحنة','shipmentType'],['عدد الصناديق','noOfBox']].sort((a,b)=>b[0].length-a[0].length);
  function command(text){const s=normalize(text);if(/^(ارجع|رجوع|السابق|خطوه للخلف|back)$/.test(s))return {type:'back'};if(/^(مساعده|ساعدني|ما فهمت|الدعم|help)$/.test(s))return {type:'help'};if(/^(ملخص|مراجعه|راجع البيانات|review)$/.test(s))return {type:'review'};if(/^(ابدا من جديد|شحنه جديده|الغاء|الغي|امسح|حذف المسوده)$/.test(s))return {type:'reset'};if(/^(تتبع|وين شحنتي|حاله الشحنه|متابعه|tracking)$/.test(s))return {type:'track'};if(/^(تعديل|عدل|غير|تغيير)$/.test(s))return {type:'edit'};
    const m=s.match(/^(?:عدل|تعديل|غير|تغيير|لا)\s+(.+)$/);if(!m)return null;for(const [label,key] of fieldLabels){const l=normalize(label);if(m[1]===l||m[1].startsWith(l+' ')){const rest=m[1].slice(l.length).trim().replace(/^(?:الي|الى|ال|لي|لـ)\s+/,'');return {type:'edit',key,value:rest};}}return {type:'edit'};}
  function extract(text){const raw=digits(text),s=normalize(raw),out={};
    const route=raw.replace(/\s+لل([^\s،,]+)/g,' إلى ال$1').match(/(?:^|\s)من\s+([^،,\n]+?)\s+(?:إلى|الى|to)\s+([^،,\n]+?)(?=\s+(?:وزن|بوزن|حي|قيم|قيمة|والوزن|وزنها)|[،,\n]|$)/i);
    if(route){out.senderCity=route[1].trim();out.city=route[2].trim();}
    const w=raw.match(/(?:[-−]?(?:\d+(?:\.\d+)?|\.\d+)\s*(?:كغ|kg|كيلو(?:غرام|جرام)?)(?:\s*و\s*(?:نص|نصف))?|كيلوين|كيلو\s*(?:و\s*)?(?:نص|نصف)|(?:نص|نصف|ربع)\s*كيلو)/i);if(w)out.weightKg=number(w[0],'weightKg');
    const price=raw.match(/(?:قيمتها|قيمته|قيمة المحتويات|قيمة الطلب|قيمة الشحنة|القيمة|قيمه الطلب)\s*(?:هي|:|=)?\s*(\d+(?:\.\d+)?)/);if(price)out.orderTotal=Number(price[1]);
    const content=raw.match(/(?:ملابس|عطور|كتب|أحذية|احذية|مستندات|قطع غيار|اكسسوارات|إكسسوارات)/);if(content)out.itemDescription=content[0];
    for(const [label,key] of fieldLabels){const m=raw.match(new RegExp('(?:^|[،,;؛\\n])\\s*'+label+'\\s*[:=]\\s*([^،,;؛\\n]+)'));if(m)out[key]=m[1].trim();}
    const type=s.match(/(?:شحنه|شحن|نوعها|نوع الشحنه)\s+(عادي|مبرد|سريع)/);if(type)out.shipmentType={عادي:'normal',مبرد:'cold',سريع:'quick'}[type[1]];
    return out;
  }
  function sensitive(text){const s=digits(text);if(/\b(?:cvc|cvv|pi_secret_|sk_live_|sk_test_)|رقم البطاق[هة]|رمز البطاق[هة]/i.test(s))return true;return (s.match(/(?:\d[ -]?){13,19}/g)||[]).some(v=>{const n=v.replace(/\D/g,'');if(n.length<13||n.length>19||/^(\d)\1+$/.test(n))return false;let sum=0,alternate=false;for(let i=n.length-1;i>=0;i--){let d=+n[i];if(alternate){d*=2;if(d>9)d-=9;}sum+=d;alternate=!alternate;}return sum%10===0;});}
  function question(text){
    const s=normalize(text);
    const asking=/[?؟]/.test(text)||/(?:^|\s)(?:هل|كيف|ليش|ليه|متي|وين|وش|ايش|كم|ممكن|اقدر|why|how|when|where|can i|do you)(?:\s|$)/i.test(s)||/(?:المندوب|مندوب).*(?:يجي|يستلم)|(?:اودي|اوديه|اسلم).*(?:فرع|خزانه)/.test(s);
    if(!asking&&!/^(?:ابي|ابغي|اريد)\s+(?:اعرف|افهم|اسال)/.test(s))return null;
    if(/مندوب|يستلم|استلام|بيتي|البيت|فرع|فروع|خزانه|خزائن|pickup|drop.off/.test(s))return 'pickup';
    if(/تحقق|رمز|جوال|otp/.test(s))return 'verification';
    if(/قيمه|محتويات/.test(s))return 'value';
    if(/سعر|اسعار|تكلف|ريال/.test(s))return 'price';
    if(/شركه|شركات|اختار|اكمل|دفع/.test(s))return 'steps';
    return 'general';
  }
  return {digits,normalize,placeKey,rank,phone,number,command,extract,sensitive,question};
});
