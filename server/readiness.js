'use strict';
// Credential presence alone must not open live checkout before verification.
function liveReady() {
  const gw = require('./gateways');
  if (gw.APP_MODE !== 'live') return false;
  const torod = require('./torod').getConfig();
  const payment = gw.moyasarConfig();
  return !!(torod.clientId && torod.clientSecret && torod.row?.verified
    && payment.verified && payment.publishableKey.startsWith('pk_live_')
    && payment.secretKey.startsWith('sk_live_'));
}
module.exports = { liveReady };
