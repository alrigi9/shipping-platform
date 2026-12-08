'use strict';
const { db, getSetting, setSetting, getAllSettings } = require('./db');
const quoteCache = require('./quote-cache');
const round = n => Math.round((n + Number.EPSILON) * 100) / 100;
const parse = (key, fallback) => { try { return JSON.parse(getSetting(key) || 'null') || fallback; } catch { return fallback; } };
function number(value, max=100000) {
  if (value === '' || value == null || !Number.isFinite(Number(value)) || Number(value)<0 || Number(value)>max) throw new Error('أدخل قيمة رقمية صحيحة وغير سالبة.');
  return Number(value);
}
function rules() { return parse('courier_pricing', {}); }
function defaults() { const s=getAllSettings();return {type:s.margin_type||'percent',value:Number(s.margin_value||0)}; }
function isEnabled(c) { return rules()[String(c?.partnerId??c?.id)]?.enabled===true; }
function invalidateQuotes() { db.prepare("UPDATE customer_orders SET quote_expires=0 WHERE state='created' AND selected_quote IS NULL").run(); quoteCache.clear(); }
const LEGACY_SALE_WAS_PRICE = 21;
// RedBox (partner 69) is the exception: the owner confirmed its
// pre-discount price was 16.99, lowered to 13.99 with the offer
// (2026-12-07), so its was-price is 16.99, not 21.
// One-time backfill for sale rules created before the was-price field
// existed. Their pre-discount list price was 21 SAR (confirmed by the
// owner: the price was 21 before he set it to 16.99). Runs at server boot.
// Rules saved afterwards without a was price keep none, so a wrong
// strikethrough is never invented for a new rule.
const LEGACY_SALE_WAS_PRICE_BY_PARTNER = { '69': 16.99 };
function migrateSaleWasPrices() {
  const r = rules();
  let changed = false;
  for (const id of Object.keys(r)) {
    const rule = r[id];
    if (!rule || rule.type !== 'sale') continue;
    const was = LEGACY_SALE_WAS_PRICE_BY_PARTNER[String(id)] ?? LEGACY_SALE_WAS_PRICE;
    if (rule.wasPrice === undefined) { rule.wasPrice = was; changed = true; }
    // Correct the first seed, which gave RedBox 21 as well: no was-price
    // ever came from the owner (the Admin field did not exist yet), so a
    // RedBox was-price of 21 can only be that seed — fix it to 16.99.
    else if (String(id) === '69' && Number(rule.wasPrice) === LEGACY_SALE_WAS_PRICE) { rule.wasPrice = was; changed = true; }
  }
  if (changed) setSetting('courier_pricing', JSON.stringify(r));
  return changed;
}
function fees() { return parse('moyasar_fees', { mada: null, visa: null, mastercard: null, taxIncluded: true, taxPercent: 0 }); }
function saveFees(body) {
  const result={ taxIncluded: body.taxIncluded === true, taxPercent: number(body.taxPercent,100) };
  for (const network of ['mada','visa','mastercard']) result[network] = body[network] == null ? null : { percent: number(body[network].percent,100), fixed: number(body[network].fixed,1000) };
  setSetting('moyasar_fees', JSON.stringify(result));return result;
}
function weightRule(value) {
  if(value===null)return null;
  if(!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).some(k=>!['includedKg','extraKgSar'].includes(k)))throw new Error('أدخل الوزن المشمول ورسوم الكيلو الإضافي.');
  for(const key of ['includedKg','extraKgSar'])if(!['number','string'].includes(typeof value[key])||String(value[key]).trim()==='')throw new Error('أدخل قيم الوزن والرسوم بشكل صحيح.');
  const includedKg=number(value.includedKg,30),extraKgSar=number(value.extraKgSar,1000);
  if(includedKg<=0||Math.abs(extraKgSar*1000-Math.round(extraKgSar*1000))>1e-7)throw new Error('الوزن المشمول أكبر من صفر، ورسوم الكيلو حتى ثلاث خانات عشرية.');
  return {includedKg,extraKgSar};
}
function saveRule(id, body) {
  if (!/^[a-zA-Z0-9_-]{1,80}$/.test(id)) throw new Error('معرف شركة الشحن غير صالح.');
  if (!['default','percent','fixed','sale'].includes(body.type)) throw new Error('اختر طريقة تسعير صحيحة.');
  if(body.enabled!==undefined&&typeof body.enabled!=='boolean')throw new Error('حالة إتاحة الشركة غير صالحة.');
  const value=body.type==='default'?0:number(body.value,body.type==='percent'?1000:100000);
  if(body.type==='sale'&&value<=0)throw new Error('سعر البيع يجب أن يكون أكبر من صفر.');
  let wasPrice=null;
  if(body.type==='sale'&&body.wasPrice!==undefined&&body.wasPrice!==null&&body.wasPrice!==''){
    wasPrice=number(body.wasPrice,100000);
    if(wasPrice<=0)throw new Error('السعر قبل الخصم يجب أن يكون أكبر من صفر.');
  }
  const weightPricing=body.weightPricing===undefined?rules()[id]?.weightPricing:weightRule(body.weightPricing);
  return db.transaction(()=>{const r=rules();const rule={type:body.type,value,enabled:body.enabled??r[id]?.enabled??true};if(wasPrice!=null)rule.wasPrice=wasPrice;if(weightPricing)rule.weightPricing=weightPricing;r[id]=rule;setSetting('courier_pricing',JSON.stringify(r));invalidateQuotes();return r[id];})();
}
function applyPricing(couriers, {weightKg}={}) {
  const s=getAllSettings(), configured=rules();
  const feePolicy=fees();
  const list=couriers.filter(c=>configured[String(c.partnerId??c.id)]?.enabled===true).map(c=>{
    const saved=configured[String(c.partnerId??c.id)];
    const rule=saved.type==='default'?defaults():saved;
    const cost=Number(c.rate);
    if (!Number.isFinite(cost) || cost<0) throw new Error('رد سعر شركة الشحن غير صالح.');
    let surchargeSar=0,breakdown=null;
    // Provider-cost-plus pricing already includes the submitted weight. Add the
    // independent weight tariff only to a fixed selling price, never twice.
    if(rule.type==='sale'&&saved.weightPricing){
      const w=weightRule(saved.weightPricing);
      if(!Number.isFinite(weightKg)||weightKg<=0||weightKg>30)throw new Error('وزن الشحنة مطلوب لحساب السعر النهائي.');
      const extraKg=Math.max(0,Math.round((weightKg-w.includedKg)*1e6)/1e6);
      surchargeSar=round(extraKg*w.extraKgSar);
      breakdown={weightKg,includedKg:w.includedKg,extraKg,extraKgSar:w.extraKgSar,surchargeSar,baseSaleSar:round(rule.value)};
    }
    const sale=rule.type==='sale'?rule.value+surchargeSar:cost+(rule.type==='percent'?cost*rule.value/100:rule.value);
    const out={...c,basePriceSar:round(cost),priceSar:round(sale),pricingRule:rule,feePolicy,...(breakdown?{weightPricing:breakdown}:{})};
    // The struck-through "was" price comes from the Admin was-price, never
    // from the Torod cost (basePriceSar): the cost can be below the sale
    // price, which would otherwise hide the discount entirely.
    if(rule.type==='sale'&&Number.isFinite(Number(rule.wasPrice))&&Number(rule.wasPrice)>Number(rule.value))out.regularPriceSar=round(Number(rule.wasPrice)+surchargeSar);
    return out;
  });
  list.sort((a,b)=>s.default_sort==='fastest'?(a.days??99)-(b.days??99)||a.priceSar-b.priceSar:a.priceSar-b.priceSar);return list;
}
function financials(q, invoice) {
  const payments=(invoice?.raw?.payments||[]).filter(p=>['paid','captured'].includes(String(p.status).toLowerCase()));
  const payment=payments.length===1?payments[0]:null;
  const network=String(payment?.source?.company||'').toLowerCase().replace(/^master$/,'mastercard');
  const policy=q.feePolicy||fees(), rule=policy[network];
  let fee=null,source='unknown';
  if (payment && Number.isInteger(payment.fee) && payment.fee>=0) { fee=payment.fee/100;source='provider_estimate'; }
  else if(rule) { fee=round((q.priceSar*rule.percent/100+rule.fixed)*(policy.taxIncluded?1:1+policy.taxPercent/100));source='configured_estimate'; }
  const cost=Number(q.basePriceSar);
  return {costSar:cost,saleSar:q.priceSar,feeSar:fee,profitSar:fee==null?null:round(q.priceSar-cost-fee),feeSource:source,network:network||'unknown',percent:rule?.percent??null,fixed:rule?.fixed??null,taxIncluded:policy.taxIncluded,taxPercent:policy.taxPercent};
}
function saveFinancials(orderId, f) { db.prepare('INSERT INTO shipment_financials(order_id,details) VALUES(?,?)').run(orderId,JSON.stringify(f)); }
module.exports={round,rules,defaults,isEnabled,invalidateQuotes,fees,saveFees,saveRule,migrateSaleWasPrices,applyPricing,financials,saveFinancials};
