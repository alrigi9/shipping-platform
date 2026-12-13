'use strict';
(function(root){
 // Display an inclusive price without adding VAT again. Values are halalas.
 function breakdown(subtotal,shipping,rate){
  if(!Number.isSafeInteger(subtotal)||subtotal<0||!Number.isSafeInteger(shipping)||shipping<0||!Number.isSafeInteger(rate)||rate<0||rate>10000)return null;
  const total=subtotal+shipping;if(!Number.isSafeInteger(total))return null;
  const divisor=10000n+BigInt(rate),vat=n=>Number((BigInt(n)*BigInt(rate)+divisor/2n)/divisor);
  const tax=vat(total),shippingTax=vat(shipping);
  return {subtotalBeforeTax:subtotal-(tax-shippingTax),shippingBeforeTax:shipping-shippingTax,tax,total,vatRateBps:rate};
 }
 const api={breakdown};if(typeof module==='object'&&module.exports)module.exports=api;else root.ShopPricing=api;
})(typeof window==='object'?window:globalThis);
