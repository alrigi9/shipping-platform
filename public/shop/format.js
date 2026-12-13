(function(root,factory){const api=factory();if(typeof module==='object'&&module.exports)module.exports=api;else root.ShopFormat=api;})(typeof window==='undefined'?globalThis:window,()=>{
 const digits=v=>String(v??'').replace(/[٠-٩]/g,c=>c.charCodeAt(0)-1632).replace(/[۰-۹]/g,c=>c.charCodeAt(0)-1776);
 function phone(v){const p=digits(v).replace(/[\s()-]/g,'');return /^(?:0|\+?966)?5\d{8}$/.test(p)?'+966'+p.replace(/^(?:0|\+?966)/,''):null;}
 function delivery(time,days){const s=digits(time).trim();let value=s.match(/^(\d+)(?:\s*[-–]\s*(\d+))?\s*(?:business\s*|working\s*)?days?$/i);if(!value&&Number.isFinite(Number(days))&&Number(days)>0)value=[null,String(days)];if(value){const a=Number(value[1]),b=value[2];return 'مدة التوصيل المتوقعة: '+(b?a+'–'+b+' أيام عمل':a===1?'يوم عمل واحد':a===2?'يومان':a<=10?a+' أيام عمل':a+' يوم عمل');}return /[\u0600-\u06ff]/.test(s)&&!/[a-z]/i.test(s)?'مدة التوصيل المتوقعة: '+s:'مدة التوصيل المتوقعة: تُحدّد عند تجهيز الطلب';}
 return {digits,phone,delivery};
});
