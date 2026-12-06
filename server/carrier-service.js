'use strict';
// Interpret provider fields, never carrier names or an independent price list.
const text = value => typeof value === 'string' ? value.trim() : '';
function serviceDetails(quote = {}) {
  const warning = text(quote.warning), pickup = text(quote.pickupStatus).toLowerCase();
  const branch = /\bdrop[ -]?off\b|تسليم.*(?:فرع|فروع)|تسليم.*نقطة/.test(warning.toLowerCase());
  const noRefund = /(?:can[’']?t|cannot|no)\s+(?:cancel|refund).*label.*print/i.test(warning);
  const restrictions = /cannot ship|prohibited|restricted|ممنوع|يحظر|لا يمكن شحن/i.test(warning);
  const method = branch ? 'branch' : pickup === 'yes' ? 'pickup' : pickup === 'no' ? 'no_pickup' : 'unknown';
  const labels = {branch:'تسليم الشحنة للفرع',pickup:'الاستلام من عنوان المرسل',no_pickup:'الاستلام من المرسل غير متاح',unknown:'طريقة تسليم الشحنة غير محددة'};
  const descriptions = {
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
    conflict:branch && pickup === 'yes' ? 'بيانات الاستلام العامة تختلف عن تنبيه الشركة؛ اتبع شرط التسليم للفرع.' : ''};
}
function termsChanged(previous, current) {
  const normalize = value => text(value).replace(/[’]/g,"'").replace(/\s+/g,' ').toLowerCase();
  return normalize(previous.pickupStatus)!==normalize(current.pickupStatus) || normalize(previous.warning)!==normalize(current.warning);
}
module.exports = {serviceDetails, termsChanged};
