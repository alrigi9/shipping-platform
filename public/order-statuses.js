'use strict';
// Shared presentation groups; detailed lifecycle states remain unchanged.
(function(root){
  const groups=[
    {id:'preparing',label:'قيد التجهيز',states:['order_creating','paid','shipping']},
    {id:'awaiting_payment',label:'بانتظار الدفع',states:['created','payment_creating','awaiting_payment']},
    {id:'issued',label:'تم إصدار الشحنة',states:['shipped']},
    {id:'attention',label:'يحتاج متابعة',states:['order_creation_failed','order_creation_unknown','order_review','payment_failed','payment_expired','payment_review','shipping_failed','shipping_unknown','shipping_price_changed','cancellation_pending','refund_unknown']},
    {id:'cancelled',label:'ملغي',states:['cancelled']},
    {id:'refund',label:'استرداد',states:['refund_requested','refund_processing','partially_refunded','refunded']}
  ];
  if(typeof module==='object'&&module.exports)module.exports=groups;
  else root.orderStatusGroups=groups;
})(typeof globalThis==='object'?globalThis:this);
