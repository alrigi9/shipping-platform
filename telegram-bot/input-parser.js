'use strict';
const {normalizeDigits, sanitizeFields} = require('./agent');
const {normalizeName} = require('./catalog');

const SIDES = {
  sender: {name:'senderName',phone:'senderPhone',city:'senderCity',district:'senderDistrict',address:'senderAddress'},
  recipient: {name:'recipientName',phone:'recipientPhone',city:'city',district:'district',address:'address'},
};
const PHONE = /(?<!\d)(?:\+?9665\d{8}|05\d{8}|5\d{8})(?!\d)/g;
const question = text => /[؟?]|^(?:هل|كيف|وين|وش|ليش|متى|كم|عطني|اعطني|أعطني|ابي اعرف|أبغى أعرف)(?:\s|$)/.test(text.trim());
const command = text => /^(?:كمل|كمّل|اكمل|أكمل|تمام|نعم|موافق|شكرا|شكرًا|هلا|السلام عليكم|مرحبا|إلغاء|الغاء|ألغي الطلب|الغي الطلب)[.!\s]*$/.test(text.trim());
const clean = text => String(text || '').replace(/^[\s،,:;؛|\-]+|[\s،,:;؛|\-]+$/g,'').trim();
const compact = text => clean(text.replace(/[\n،,;؛|]+/g,' ').replace(/\s+/g,' '));
const phoneValue = text => sanitizeFields({senderPhone:text}).senderPhone;
const shipmentDetails = text => /\d(?:[.,]\d+)?\s*(?:كيلو|كجم|كغ|kg|ريال|sar)|(?:الوزن|وزنها|وزنه|قيمتها|قيمته|المحتويات)/i.test(text);
const cityName = text => ({jiddah:'jeddah',mecca:'makkah',medina:'madinah'}[normalizeName(text)] || normalizeName(text));

function prefixMatch(text, items, city = false) {
  const words=compact(text).split(' '), normalize=city ? cityName : normalizeName;
  for (let count=Math.min(8,words.length);count>0;count--) {
    const prefix=words.slice(0,count).join(' '), wanted=normalize(prefix);
    const matches=(items || []).filter(item=>[item.name,item.name_en].some(name=>name && normalize(name)===wanted));
    if (matches.length) return {name:prefix,rest:words.slice(count).join(' ')};
  }
  return null;
}

// Only unambiguous contact rows and single requested fields are handled
// locally. Catalog names are values, never guessed provider IDs.
function extractContact(text, current, group, {cities=[],districts=[]} = {}) {
  const side=SIDES[group];
  const raw=normalizeDigits(text).trim();
  const empty={fields:{},complete:false,group};
  if (!side || !raw || question(raw) || command(raw)) return empty;
  if (/(?:المرسل|المستلم)/.test(raw) && /المرسل/.test(raw) && /المستلم/.test(raw)) return empty;
  const explicitOther=group==='sender' ? /المستلم/ : /المرسل/;
  if (explicitOther.test(raw)) return empty;
  const singlePhone=phoneValue(raw);
  if (singlePhone) return {fields:{[side.phone]:singlePhone},complete:true,group};
  const matches=[...raw.matchAll(PHONE)];
  const fields={};
  if (matches.length===1) {
    const match=matches[0], before=clean(raw.slice(0,match.index)).replace(/^(?:اسم\s+(?:المرسل|المستلم)|(?:المرسل|المستلم)|اسمي|الاسم)\s*[:：]?\s*/, '').replace(/\s*(?:رقم\s+الجوال|رقم\s+جواله|رقم\s+جوالي|الجوال|جوالها|جواله|جوالي|جوال)\s*[:：]?\s*$/, '').trim();
    const safeName=before && before.length<=100 && before.split(/\s+/).length<=6 && /^[\p{L}\p{M}\s.'’-]+$/u.test(before) && !/(?:أبغى|ابي|أريد|اشحن|أشحن|شارع|طريق)/.test(before);
    // Do not reinterpret arbitrary prose around a phone as a contact row.
    if (before && !safeName) return empty;
    if (safeName) fields[side.name]=before;
    fields[side.phone]=phoneValue(match[0]);
    let tail=compact(raw.slice(match.index+match[0].length)).replace(/^(?:و?عنواني|و?عنوانه|و?عنوانها|العنوان|عنوان المرسل|عنوان المستلم)\s*[:：]?\s*/, '');
    // In a selected city, a matching local district takes precedence over
    // an identically named town elsewhere in the national catalog.
    const districtInCurrentCity=prefixMatch(tail,districts);
    const city=districtInCurrentCity ? null : prefixMatch(tail,cities,true);
    if (city) {fields[side.city]=city.name;tail=city.rest;}
    const district=prefixMatch(tail,districts);
    if (district) {fields[side.district]=district.name;tail=district.rest;}
    if (tail && !shipmentDetails(tail) && (district || (current[side.district] && !fields[side.city]))) {
      fields[side.address]=tail;
      tail='';
    }
    return {fields:sanitizeFields(fields),complete:!tail,group};
  }
  if (matches.length>1) return empty;
  const relevant=[side.name,side.phone,side.city,side.district,side.address];
  const missing=relevant.filter(key=>!current[key]);
  if (missing.length===1 && missing[0]===side.address && raw.length>=5 && raw.length<=500 && !/^\d+$/.test(raw) && !shipmentDetails(raw)) {
    return {fields:{[side.address]:raw},complete:true,group};
  }
  // A district + street can also be sent together while its picker is open.
  const district=prefixMatch(raw,districts);
  if (district) {
    fields[side.district]=district.name;
    if (shipmentDetails(district.rest)) return {fields:sanitizeFields(fields),complete:false,group};
    if (district.rest) fields[side.address]=district.rest;
    return {fields:sanitizeFields(fields),complete:true,group};
  }
  return empty;
}

async function parseContact(text, session, catalog, groupOverride) {
  const group=groupOverride || session.nextMissingGroup()?.key;
  const side=SIDES[group];
  const raw=normalizeDigits(text).trim();
  if (question(raw) || command(raw)) return {fields:{},complete:!/(?:إلغاء|الغاء|ألغي|الغي)/.test(raw),group};
  const step=session.nextStep()?.key;
  if (['weightKg','orderTotal'].includes(step)) {
    const unit=step==='weightKg' ? /\s*(?:كيلو(?:غرام)?|كجم|كغ|kg)\s*$/i : /\s*(?:ريال|sar)\s*$/i;
    const value=raw.replace(unit,'').trim();
    if (/^[\d.,]+$/.test(value)) return {fields:sanitizeFields({[step]:value}),complete:true,group};
  }
  if (step==='itemDescription' && raw.length<=100 && /^[\p{L}\p{M}\s.'’-]+$/u.test(raw) && !shipmentDetails(raw)) {
    return {fields:{itemDescription:raw},complete:true,group};
  }
  if (!side) return {fields:{},complete:false,group};
  let cities=[],districts=[];
  // Cache reads only; a catalog outage must not discard a clear name/phone.
  try { cities=await catalog.loadCities(); } catch {}
  if (step?.endsWith('Contact') && !session.fields[side.name] && raw.length<=100 && raw.split(/\s+/).length<=6 && /^[\p{L}\p{M}\s.'’-]+$/u.test(raw) && !/(?:المرسل|المستلم|مدينة|حي |شارع|طريق|عنوان|أبغى|ابي|أريد|اشحن|أشحن)/.test(raw) && !prefixMatch(raw,cities,true)) {
    return {fields:{[side.name]:raw.replace(/^(?:أنا\s+)?اسمي\s+/, '')},complete:true,group};
  }
  let cityId=session.fields[`${side.city}Id`];
  if (cityId) {try {districts=await catalog.loadDistricts(cityId);} catch {}}
  const initial=extractContact(text,session.fields,group,{cities,districts});
  if (initial.fields[side.city]) {
    const candidates=cities.filter(c=>[c.name,c.name_en].some(name=>name && cityName(name)===cityName(initial.fields[side.city])));
    cityId=candidates.length===1 ? candidates[0].id : null;
  }
  if (initial.fields[side.city]) {
    districts=[];
    if (cityId) {try {districts=await catalog.loadDistricts(cityId);} catch {}}
  }
  return extractContact(text,session.fields,group,{cities,districts});
}

function isCompoundContact(text) {
  const raw=normalizeDigits(text);
  return /(?:\+?9665|05)\d{8}/.test(raw) || /(?<!\d)5\d{8}(?!\d)/.test(raw) || /\n/.test(raw) || /\s(?:شارع|طريق|مبنى)\s/.test(raw);
}
module.exports={parseContact,extractContact,isCompoundContact,SIDES};
