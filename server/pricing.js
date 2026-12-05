'use strict';
const { db, getSetting, setSetting, getAllSettings } = require('./db');
const round = n => Math.round((n + Number.EPSILON) * 100) / 100;
const parse = (key, fallback) => { try { return JSON.parse(getSetting(key) || 'null') || fallback; } catch { return fallback; } };
function number(value, max=100000) {
  if (value === '' || value == null || !Number.isFinite(Number(value)) || Number(value)<0 || Number(value)>max) throw new Error('أدخل قيمة رقمية صحيحة وغير سالبة.');
  return Number(value);
}
function rules() { return parse('courier_pricing', {}); }
function fees() { return parse('moyasar_fees', { mada: null, visa: null, mastercard: null, taxIncluded: true, taxPercent: 0 }); }
function saveFees(body) {
  const result={ taxIncluded: body.taxIncluded === true, taxPercent: number(body.taxPercent,100) };
  for (const network of ['mada','visa','mastercard']) result[network] = body[network] == null ? null : { percent: number(body[network].percent,100), fixed: number(body[network].fixed,1000) };
  setSetting('moyasar_fees', JSON.stringify(result));return result;
}
function saveRule(id, body) {
  if (!/^[a-zA-Z0-9_-]{1,80}$/.test(id)) throw new Error('معرف شركة الشحن غير صالح.');
  if (!['percent','fixed','sale'].includes(body.type)) throw new Error('اختر طريقة تسعير صحيحة.');
  const value=number(body.value,body.type==='percent'?1000:100000);
  const r=rules();r[id]={type:body.type,value,enabled:body.enabled!==false};setSetting('courier_pricing',JSON.stringify(r));return r[id];
}
function applyPricing(couriers) {
  const s=getAllSettings(), configured=rules(), disabled=new Set(JSON.parse(s.disabled_couriers||'[]'));
  const feePolicy=fees();
  const list=couriers.filter(c=>!disabled.has(c.name) && !disabled.has(c.providerName) && configured[String(c.partnerId||c.id)]?.enabled!==false).map(c=>{
    const rule=configured[String(c.partnerId||c.id)] || {type:s.margin_type||'percent',value:Number(s.margin_value||0)};
    const cost=Number(c.rate);
    if (!Number.isFinite(cost) || cost<0) throw new Error('رد سعر شركة الشحن غير صالح.');
    const sale=rule.type==='sale'?rule.value:cost+(rule.type==='percent'?cost*rule.value/100:rule.value);
    return {...c,basePriceSar:round(cost),priceSar:round(sale),pricingRule:rule,feePolicy};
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
module.exports={round,rules,fees,saveFees,saveRule,applyPricing,financials,saveFinancials};
