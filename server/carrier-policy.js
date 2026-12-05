'use strict';
// Customer-facing courier allowlist (owner request): only these 4 carriers
// are ever shown or sold to customers — SMSA, RedBox, Aramex, J&T.
// Matching is case-insensitive on the normalized name (lowercase, spaces
// and hyphens removed; Arabic letters normalized so أ/إ/آ → ا). Both the
// display name and the provider name are checked, because Torod may return
// an Arabic title. "J&T" is matched literally, so the different carrier
// "J&D" is NEVER matched. The admin disabled-couriers setting and the
// per-courier pricing rules in pricing.applyPricing() still apply on top
// of this allowlist (they run before it in the fresh-quotes path).
const ALLOWED_CARRIER_NAMES = ['smsa', 'سمسا', 'redbox', 'ريدبوكس', 'aramex', 'ارامكس', 'j&t', 'جياندتي', 'جيتي'];
function normalizeCarrierName(v) {
  return String(v || '').toLowerCase().replace(/[\s\-]/g, '').replace(/[أإآ]/g, 'ا').replace(/ة/g, 'ه').replace(/ى/g, 'ي').replace(/[\u064B-\u065F\u0670\u0640]/g, '');
}
function isAllowedCarrier(c) {
  const names = [normalizeCarrierName(c?.name), normalizeCarrierName(c?.providerName), normalizeCarrierName(c?.title)];
  return ALLOWED_CARRIER_NAMES.some(a => names.some(n => n.includes(a)));
}
function onlyAllowedCouriers(list) { return (list || []).filter(isAllowedCarrier); }
const NO_ALLOWED_COURIERS_ERROR = 'لا توجد شركات شحن متاحة حالياً من الشركات المعتمدة (SMSA، RedBox، Aramex، J&T) لهذا العنوان. جرّب عنواناً آخر أو تواصل مع الدعم.';
module.exports={isAllowedCarrier,onlyAllowedCouriers,NO_ALLOWED_COURIERS_ERROR};
