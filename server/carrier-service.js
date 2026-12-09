'use strict';
// Interpret provider fields, never carrier names or an independent price list.
const text = value => typeof value === 'string' ? value.trim() : '';
function serviceDetails(quote = {}) {
  const warning = text(quote.warning), pickup = text(quote.pickupStatus).toLowerCase();
  const branch = /\bdrop[ -]?off\b|تسليم.*(?:فرع|فروع)|تسليم.*نقطة/.test(warning.toLowerCase());
  const locker = /(?:drop[ -]?off|deposit|تسليم|إيداع|ايداع).*(?:locker|خزانة|خزانه|خزائن)/i.test(warning);
  const point = /(?:drop[ -]?off|تسليم).*(?:service point|drop[ -]?off point|collection point|نقطة|نقطه)/i.test(warning);
  const noRefund = /(?:can[’']?t|cannot|no)\s+(?:cancel|refund).*label.*print/i.test(warning);
  const restrictions = /cannot ship|prohibited|restricted|ممنوع|يحظر|لا يمكن شحن/i.test(warning);
  const method = locker ? 'locker' : point ? 'point' : branch ? 'branch' : pickup === 'yes' ? 'pickup' : pickup === 'no' ? 'no_pickup' : 'unknown';
  const labels = {locker:'تسليم الشحنة للخزانة',point:'تسليم الشحنة لنقطة تسليم',branch:'تسليم الشحنة للفرع',pickup:'الاستلام من عنوان المرسل',no_pickup:'الاستلام من المرسل غير متاح',unknown:'طريقة تسليم الشحنة غير محددة'};
  const descriptions = {
    locker:'يلزمك إيداع الشحنة في الخزانة وفق تعليمات الشركة لهذا العرض.',
    point:'يلزمك تسليم الشحنة في نقطة التسليم المحددة من الشركة لهذا العرض.',
    branch:'يلزمك تسليم الشحنة إلى فرع الشركة حسب تنبيهها لهذا العرض.',
    pickup:'بحسب بيانات الشركة لهذا العرض، الاستلام من عنوان المرسل متاح. موعد الاستلام تحدده الشركة.',
    no_pickup:'تحقق من نقطة تسليم الشحنة مع الشركة قبل الدفع.',
    unknown:'لم يحدد المزود طريقة تسليم الشحنة لهذا العرض؛ تحقق مع الدعم قبل الدفع.',
  };
  const notices = [];
  if (noRefund) notices.push('بحسب شروط الشركة: لا يمكن إلغاء الشحنة أو استرداد قيمتها بعد طباعة البوليصة.');
  if (restrictions) notices.push('توجد قيود على محتويات الشحنة؛ راجع نص تنبيه الشركة قبل الدفع.');
  if (warning && !noRefund && !branch && !restrictions) notices.push('للشركة تنبيه خاص بهذا العرض؛ اقرأه قبل الدفع.');
  return {method,label:labels[method],description:descriptions[method],notices,warning,
    conflict:(branch||locker||point) && pickup === 'yes' ? 'بيانات الاستلام العامة تختلف عن تنبيه الشركة؛ اتبع شرط '+labels[method]+'.' : ''};
}
function termsChanged(previous, current) {
  const normalize = value => text(value).replace(/[’]/g,"'").replace(/\s+/g,' ').toLowerCase();
  return normalize(previous.pickupStatus)!==normalize(current.pickupStatus) || normalize(previous.warning)!==normalize(current.warning);
}
module.exports = {serviceDetails, termsChanged};
