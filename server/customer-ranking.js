'use strict';
const {db}=require('./db');
const fail=message=>{throw Object.assign(new Error(message),{status:400});};
function range(query,now=Date.now()){
  const period=query.period||'all';
  if(!['all','today','month','custom'].includes(period))fail('اختر فترة صحيحة.');
  const today=new Date(now+3*3600000).toISOString().slice(0,10);
  let from='',to='';
  if(period==='today')from=to=today;
  if(period==='month'){from=today.slice(0,7)+'-01';to=today;}
  if(period==='custom'){
    from=query.from;to=query.to;
    for(const value of [from,to]){
      if(typeof value!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(value))fail('حدد بداية الفترة ونهايتها.');
      const ms=Date.parse(value+'T00:00:00Z');
      if(!Number.isFinite(ms)||new Date(ms).toISOString().slice(0,10)!==value||value<'1900-01-01'||value>'9998-12-31')fail('اختر تاريخًا ميلاديًا صحيحًا.');
    }
    if(from>to)fail('تاريخ البداية يجب أن يسبق النهاية.');
  }
  const utc=(day,extra=0)=>new Date(Date.parse(day+'T00:00:00+03:00')+extra).toISOString().replace('T',' ').slice(0,19);
  return {period,from,to,start:from?utc(from):'0001-01-01',end:to?utc(to,86400000):'9999-12-31'};
}
// Attribute to the verified order owner, never the sender/recipient's contact
// fields. One issued order and its settlement count once, even after retries.
const cohort=`WITH issued AS (
 SELECT order_id,min(created_at) issued_at FROM shipments GROUP BY order_id
), eligible AS (
 SELECT a.id account_id,a.phone,coalesce(profile.name,'') name,o.id order_id,s.issued_at,
        p.amount-coalesce(p.refunded,0) net_halalas,
        row_number() OVER (PARTITION BY a.id ORDER BY s.issued_at DESC,o.id DESC) recency
 FROM issued s JOIN customer_orders o ON o.id=s.order_id
 JOIN customer_accounts a ON a.owner_hash=o.owner_hash
 LEFT JOIN account_profiles profile ON profile.account_id=a.id
 JOIN payment_transactions p ON p.id=json_extract(o.result,'$.paymentTransactionId') AND p.order_id=o.id AND p.invoice_id=o.payment_id
 WHERE NOT EXISTS(SELECT 1 FROM shop_orders so WHERE so.order_id=o.id) AND s.issued_at>=? AND s.issued_at<? AND p.currency='SAR'
 AND p.status IN ('paid','captured') AND p.amount>0 AND coalesce(p.refunded,0)>=0 AND coalesce(p.refunded,0)<p.amount
), ranked AS (
 SELECT account_id,phone,name,count(*) waybills,sum(net_halalas) net_halalas,
        max(issued_at) lastShipmentAt,max(CASE WHEN recency=1 THEN order_id END) lastOrderId
 FROM eligible GROUP BY account_id
)`;
function ranking(query={},now=Date.now()){
  const filter=range(query,now),page=Number(query.page||1),pageSize=20;
  if(!Number.isSafeInteger(page)||page<1||page>100000)fail('رقم الصفحة غير صالح.');
  const args=[filter.start,filter.end];
  const totals=db.prepare(cohort+' SELECT count(*) customers,coalesce(sum(waybills),0) waybills,coalesce(sum(net_halalas),0) netHalalas FROM ranked').get(...args);
  const rows=db.prepare(cohort+' SELECT * FROM ranked ORDER BY waybills DESC,net_halalas DESC,lastShipmentAt DESC,account_id LIMIT ? OFFSET ?').all(...args,pageSize,(page-1)*pageSize);
  return {ok:true,period:filter.period,from:filter.from,to:filter.to,timezone:'Asia/Riyadh',page,pageSize,total:totals.customers,
    totals:{customers:totals.customers,waybills:totals.waybills,netSalesSar:totals.netHalalas/100},
    customers:rows.map((r,i)=>({rank:(page-1)*pageSize+i+1,phone:r.phone,name:r.name,waybills:r.waybills,netSalesSar:r.net_halalas/100,lastShipmentAt:r.lastShipmentAt,lastOrderId:r.lastOrderId}))};
}
module.exports={ranking,range};
