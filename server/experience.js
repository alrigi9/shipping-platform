'use strict';
const {db,getSetting,setSetting}=require('./db');
const fail=message=>{throw Object.assign(new Error(message),{status:400});};
const read=(key,fallback)=>{try{return JSON.parse(getSetting(key)||'null')||fallback;}catch{return fallback;}};
function content(){return read('experience_content',{enabled:false,title:'عروض الشحن',terms:'تخضع الخدمة لتوفر الشركة على مسار الشحنة ووزنها.',courierIds:[],startsAt:null,endsAt:null,updatedAt:null});}
function offer(value=content(),now=Date.now()){
 const rules=require('./pricing').rules(),catalog=read('courier_catalog',{}).couriers||[];
 const available=value.enabled&&(!value.startsAt||now>=value.startsAt)&&(!value.endsAt||now<value.endsAt);
 const couriers=available?value.courierIds.flatMap(id=>{const rule=rules[id],c=catalog.find(c=>String(c.id??c.partnerId)===id);return rule?.enabled&&rule.type==='sale'&&Number.isFinite(rule.value)&&rule.value>0&&c?[{id,name:c.name,priceSar:rule.value,includedKg:rule.weightPricing?.includedKg}]:[];}):[];
 return {enabled:couriers.length>0,title:value.title,terms:value.terms,couriers,startsAt:value.startsAt,endsAt:value.endsAt,updatedAt:value.updatedAt};
}
function save(body){
 if(!body||typeof body!=='object'||Object.keys(body).some(k=>!['enabled','title','terms','courierIds','startsAt','endsAt'].includes(k)))fail('بيانات العرض غير صالحة.');
 if(typeof body.enabled!=='boolean'||typeof body.title!=='string'||body.title.trim().length<3||body.title.length>90||typeof body.terms!=='string'||body.terms.length>400)fail('أدخل عنوانًا وشروطًا مختصرة للعرض.');
 if(!Array.isArray(body.courierIds)||body.courierIds.length>30||body.courierIds.some(id=>typeof id!=='string'||!/^[\w-]{1,80}$/.test(id)))fail('اختر شركات العرض.');
 for(const k of ['startsAt','endsAt'])if(body[k]!==null&&(!Number.isSafeInteger(body[k])||body[k]<0||body[k]>8640000000000000))fail('تاريخ العرض غير صالح.');
 if(body.endsAt&&body.startsAt&&body.endsAt<=body.startsAt)fail('نهاية العرض يجب أن تكون بعد بدايته.');
 const value={...body,title:body.title.trim(),terms:body.terms.trim(),courierIds:[...new Set(body.courierIds)],updatedAt:Date.now()};
 if(value.enabled&&!offer({...value,startsAt:null,endsAt:null}).couriers.length)fail('فعّل شركة واحدة على الأقل وحدد سعر بيع ثابتًا لها في الشركات والتسعير.');
 setSetting('experience_content',JSON.stringify(value));return value;
}
function adminRoutes(app){
 app.get('/api/admin/experience/content',(req,res)=>res.json({ok:true,content:content(),preview:offer(),couriers:read('courier_catalog',{}).couriers||[],rules:require('./pricing').rules()}));
 app.post('/api/admin/experience/content',(req,res)=>res.json({ok:true,content:save(req.body),preview:offer()}));
 app.get('/api/admin/experience/customers',(req,res)=>{
  const search=String(req.query.search||'').trim().slice(0,100),page=Math.max(1,Math.min(10000,Math.floor(Number(req.query.page)||1)));
  const where="FROM customer_accounts a LEFT JOIN account_profiles p ON p.account_id=a.id WHERE (?='' OR instr(a.phone,?)>0 OR instr(COALESCE(p.name,''),?)>0)",args=[search,search,search];
  const customers=db.prepare(`SELECT a.id,a.phone,COALESCE(p.name,'') name,COALESCE(p.kind,'individual') kind,(SELECT count(*) FROM customer_addresses d WHERE d.account_id=a.id AND d.archived=0) addresses,(SELECT count(*) FROM customer_orders o WHERE o.owner_hash=a.owner_hash) orders ${where} ORDER BY a.rowid DESC LIMIT 20 OFFSET ?`).all(...args,(page-1)*20);
  res.json({ok:true,customers,page,total:db.prepare('SELECT count(*) n '+where).get(...args).n});
 });
 app.get('/api/admin/experience/customers/:id',(req,res)=>{
  const a=db.prepare('SELECT id,phone,owner_hash FROM customer_accounts WHERE id=?').get(req.params.id);if(!a)return res.status(404).json({ok:false,error:'الحساب غير موجود.'});
  const addresses=db.prepare('SELECT label,payload,is_default FROM customer_addresses WHERE account_id=? AND archived=0 ORDER BY is_default DESC,updated_at DESC').all(a.id).map(row=>({label:row.label,isDefault:!!row.is_default,address:JSON.parse(row.payload)}));
  const orders=db.prepare('SELECT id,state,created_at FROM customer_orders WHERE owner_hash=? ORDER BY created_at DESC LIMIT 20').all(a.owner_hash);
  res.json({ok:true,addresses,orders});
 });
}
module.exports={content,offer,save,adminRoutes};
