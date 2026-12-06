'use strict';
const { db, getSetting, setSetting, getAllSettings } = require('./db');
const round = n => Math.round((n + Number.EPSILON) * 100) / 100;
const parse = (key, fallback) => { try { return JSON.parse(getSetting(key) || 'null') || fallback; } catch { return fallback; } };
function number(value, max=100000) {
  if (value === '' || value == null || !Number.isFinite(Number(value)) || Number(value)<0 || Number(value)>max) throw new Error('أدخل قيمة رقمية صحيحة وغير سالبة.');
  return Number(value);
}
function rules() { return parse('courier_pricing', {}); }
function defaults() { const s=getAllSettings();return {type:s.margin_type||'percent',value:Number(s.margin_value||0)}; }
function isEnabled(c) { return rules()[String(c?.partnerId??c?.id)]?.enabled===true; }
function invalidateQuotes() { db.prepare("UPDATE customer_orders SET quote_expires=0 WHERE state='created' AND selected_quote IS NULL").run(); }
function fees() { return parse('moyasar_fees', { mada: null, visa: null, mastercard: null, taxIncluded: true, taxPercent: 0 }); }
function saveFees(body) {
  const result={ taxIncluded: body.taxIncluded === true, taxPercent: number(body.taxPercent,100) };
  for (const network of ['mada','visa','mastercard']) result[network] = body[network] == null ? null : { percent: number(body[network].percent,100), fixed: number(body[network].fixed,1000) };
  setSetting('moyasar_fees', JSON.stringify(result));return result;
}
function saveRule(id, body) {
  if (!/^[a-zA-Z0-9_-]{1,80}$/.test(id)) throw new Error('معرف شركة الشحن غير صالح.');
  if (!['default','percent','fixed','sale'].includes(body.type)) throw new Error('اختر طريقة تسعير صحيحة.');
  if(body.enabled!==undefined&&typeof body.enabled!=='boolean')throw new Error('حالة إتاحة الشركة غير صالحة.');
  const value=body.type==='default'?0:number(body.value,body.type==='percent'?1000:100000);
  if(body.type==='sale'&&value<=0)throw new Error('سعر البيع يجب أن يكون أكبر من صفر.');
  return db.transaction(()=>{const r=rules();r[id]={type:body.type,value,enabled:body.enabled??r[id]?.enabled??true};setSetting('courier_pricing',JSON.stringify(r));invalidateQuotes();return r[id];})();
}
function applyPricing(couriers) {
  const s=getAllSettings(), configured=rules();
  const feePolicy=fees();
  const list=couriers.filter(c=>configured[String(c.partnerId??c.id)]?.enabled===true).map(c=>{
    const saved=configured[String(c.partnerId??c.id)];
    const rule=saved.type==='default'?defaults():saved;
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
module.exports={round,rules,defaults,isEnabled,invalidateQuotes,fees,saveFees,saveRule,applyPricing,financials,saveFinancials};
