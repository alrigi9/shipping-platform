'use strict';
(()=>{
 const $=id=>document.getElementById(id),id=location.pathname.split('/').pop();
 const token=new URLSearchParams(location.hash.slice(1)).get('access');
 let blobUrl=null,busy=false;
 function status(text,error=false){$('status').textContent=text;$('status').classList.toggle('error',error);}
 async function get(suffix){
  const res=await fetch('/api/waybills/'+encodeURIComponent(id)+suffix,{headers:{Authorization:'Bearer '+token},cache:'no-store',credentials:'omit'});
  if(!res.ok){const body=await res.json().catch(()=>({}));throw Object.assign(new Error(body.error||'تعذر تحميل البوليصة. حاول مرة أخرى.'),{status:res.status});}
  return res;
 }
 async function load(){
  if(busy)return;busy=true;$('retry').hidden=true;$('actions').hidden=true;$('hint').hidden=true;
  if(blobUrl){URL.revokeObjectURL(blobUrl);blobUrl=null;}
  status('جارٍ تحميل البوليصة…');
  try{
   if(!/^[a-f0-9]{32}$/.test(id)||!token||!/^[a-f0-9]{64}$/.test(token))throw Object.assign(new Error('افتح البوليصة من زر العرض في محادثة البوت.'),{status:401});
   const info=await (await get('')).json();
   $('order').textContent=info.orderNumber;$('carrier').textContent=info.carrier;$('tracking').textContent=info.trackingId;$('details').hidden=false;
   const res=await get('/pdf');
   if(!res.headers.get('content-type')?.startsWith('application/pdf'))throw new Error('ملف البوليصة غير جاهز. حاول مرة أخرى.');
   const bytes=await res.arrayBuffer();
   if(new TextDecoder().decode(bytes.slice(0,5))!=='%PDF-')throw new Error('تعذر قراءة ملف البوليصة. حاول مرة أخرى.');
   blobUrl=URL.createObjectURL(new Blob([bytes],{type:'application/pdf'}));
   $('view').href=blobUrl;$('download').href=blobUrl;$('download').download='waybill-'+String(info.orderNumber).replace(/[^a-zA-Z0-9_-]/g,'')+'.pdf';
   $('actions').hidden=false;$('hint').hidden=false;status('بوليصتك جاهزة.');
  }catch(e){status(e.message||'تعذر الاتصال. حاول مرة أخرى.',true);$('retry').hidden=[401,403,404,409,410].includes(e.status);}
  finally{busy=false;}
 }
 $('retry').addEventListener('click',load);load();
})();
