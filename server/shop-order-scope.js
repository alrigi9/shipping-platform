'use strict';
const {fail}=require('./shop-data');
function scope(value='all'){
 if(!['paid','unpaid','all'].includes(value))fail('اختر الطلبات المدفوعة أو غير المدفوعة أو الكل.');
 return value;
}
// A refund still belongs to a previously paid order; a failed attempt does not.
const settledSql="EXISTS(SELECT 1 FROM payment_transactions sp WHERE sp.order_id=o.id AND sp.status IN ('paid','captured','refunded') AND sp.currency='SAR')";
module.exports={scope,settledSql};
