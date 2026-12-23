'use strict';
// Keep Instagram's short labels meaningful rather than chopping a sentence.
function title(button){
 const data=button.callback_data||'',text=String(button.text||'');
 if(data==='confirm')return 'تأكيد الشحنة';
 if(data.startsWith('address:')||text==='مستودعاتي وعناويني')return 'عناويني';
 if(data==='workspace:location')return 'بحث المدن والأحياء';
 if(data==='workspace:companies')return 'تفاصيل الشركات';
 if(data==='flow:resume')return 'متابعة الشحنة';
 if(data==='draft:restore')return 'استعادة المسودة';
 if(data==='draft:save')return 'حفظ المسودة';
 if(data==='name:'+data.split(':')[1]+':use')return 'استخدم هذا الاسم';
 return Array.from(text).slice(0,20).join('');
}
function suggestedName(value){
 // Clean display decorations, but never silently select a shipping identity.
 return String(value||'').split(/[|｜\n]/)[0].replace(/[^\p{L}\p{M}\s.'’\-]/gu,' ').replace(/\s+/g,' ').trim().slice(0,80);
}
module.exports={title,suggestedName};
