'use strict';
const crypto=require('node:crypto');
const {db}=require('./db');
const text=v=>Array.from(String(v??'')).slice(0,500).join('');
// Merchant references only: no card data, OTP, secrets, costs or profit.
// These values are locked onto the intent before it reaches the browser.
function build(row,shop){
 const d=JSON.parse(row.details),items=JSON.parse(shop.items),sender=d.sender||{},q=JSON.parse(row.selected_quote||'{}');
 const account=db.prepare('SELECT phone FROM customer_accounts WHERE id=?').get(shop.account_id);
 const origin=(process.env.PUBLIC_ORIGIN||'https://shipchat.app').replace(/\/$/,'');
 const providerId=db.prepare('SELECT provider_order_id FROM checkout_meta WHERE order_id=?').get(row.id)?.provider_order_id;
 const metadata={channel:'shipchat_shop',schema:'shop-v1',order_number:row.id,account_id:shop.account_id,buyer_name:d.recipientName,buyer_phone:account?.phone||d.recipientPhone,delivery_city:d.city,delivery_district:d.district,delivery_address:d.address,sender_name:sender.name,sender_phone:sender.phone,sender_city:sender.city,sender_district:sender.district,sender_address:sender.address,warehouse:row.warehouse,carrier:q.name||'SMSA',provider_order_reference:providerId?undefined:require('./torod').numericReference(row.id),provider_order_id:providerId,total_halalas:shop.total,subtotal_halalas:shop.subtotal,shipping_halalas:shop.shipping,currency:'SAR',weight_grams:items.reduce((n,i)=>n+i.weight*i.quantity,0),bundle_quantity:items.reduce((n,i)=>n+i.quantity,0),items:items.map(i=>i.name+' × '+i.quantity).join(' | '),cart_hash:crypto.createHash('sha256').update(shop.items).digest('hex'),order_created_at:row.created_at,order_url:origin+'/shope/?order='+encodeURIComponent(row.id)};
 const description=['ShipChat Shop | '+row.id,...items.map(i=>`${i.name} | SKU ${i.id} | qty ${i.quantity} | unit ${(i.price/100).toFixed(2)} SAR`),`Total ${(shop.total/100).toFixed(2)} SAR | SMSA`].join('\n').slice(0,8000);
 return {description,metadata:Object.fromEntries(Object.entries(metadata).filter(([,v])=>v!=null).map(([k,v])=>[k,text(v)]))};
}
module.exports={build};
