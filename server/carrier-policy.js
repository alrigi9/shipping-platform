'use strict';
// Availability is controlled by saved admin settings and provider IDs, never names.
const pricing=require('./pricing');
const {getSetting,setSetting}=require('./db');
const isAllowedCarrier=pricing.isEnabled;
const onlyAllowedCouriers=list=>(list||[]).filter(isAllowedCarrier);
const NO_ALLOWED_COURIERS_ERROR='لا توجد شركات شحن مفعلة من الإدارة ومتاحة لهذا المسار حاليًا. جرّب مسارًا آخر أو تواصل مع الدعم.';
async function adminCatalog(refresh=false){
  let saved;try{saved=JSON.parse(getSetting('courier_catalog')||'null');}catch{}
  let couriers=Array.isArray(saved?.couriers)?saved.couriers:[],updatedAt=saved?.updatedAt||null,warning='';
  if(refresh||!couriers.length){try{
    const result=await require('./torod').allCouriers();
    if(!result.length)throw new Error('قائمة الشركات فارغة.');
    couriers=[...new Map(result.map(c=>{const id=String(c.id??c.partnerId);if(!/^[a-zA-Z0-9_-]{1,80}$/.test(id)||!c.name)throw new Error('بيانات الشركات غير صالحة.');return [id,{id,partnerId:id,name:String(c.name).trim()}];})).values()];
    updatedAt=new Date().toISOString();setSetting('courier_catalog',JSON.stringify({couriers,updatedAt}));
  }catch{warning='تعذر تحديث قائمة طرود. الإعدادات المحفوظة متاحة؛ أعد المحاولة لاحقًا.';}}
  const rules=pricing.rules();
  for(const id of Object.keys(rules))if(!couriers.some(c=>String(c.id)===id))couriers.push({id,partnerId:id,name:'شركة برقم '+id,missingFromCatalog:true});
  couriers.sort((a,b)=>Number(rules[b.id]?.enabled===true)-Number(rules[a.id]?.enabled===true)||a.name.localeCompare(b.name,'ar'));
  return {couriers,rules,defaults:pricing.defaults(),updatedAt,warning};
}
module.exports={isAllowedCarrier,onlyAllowedCouriers,NO_ALLOWED_COURIERS_ERROR,adminCatalog};
