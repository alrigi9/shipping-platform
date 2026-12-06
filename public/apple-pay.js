'use strict';

// Called directly by the click handler: begin() must run before any await
// so Safari retains the user gesture. Provider requests happen in callbacks.
function openApplePay({ amount, loadConfig, prepare, completed, isCurrent }) {
  return new Promise((resolve, reject) => {
    if (!Number.isSafeInteger(amount) || amount < 100) throw new Error('مبلغ الدفع غير صالح.');
    const session = new ApplePaySession(5, {
      countryCode: 'SA', currencyCode: 'SAR',
      supportedNetworks: ['mada', 'visa', 'masterCard'],
      merchantCapabilities: ['supports3DS', 'supportsDebit', 'supportsCredit'],
      total: { label: 'ShipChat', amount: (amount / 100).toFixed(2) },
    });
    let ended = false, authorizing = false, configPromise;
    const current = () => !ended && isCurrent();
    const config = () => (configPromise ||= loadConfig());
    const abort = (error) => {
      if (ended) return;
      ended = true;
      try { session.abort(); } catch {}
      if (error) reject(error); else resolve();
    };
    const post = async (path, body) => {
      const response = await fetch('https://api.moyasar.com/v1/' + path, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      });
      const result = await response.json();
      if (!response.ok) throw new Error('تعذر إتمام طلب Apple Pay. تحقق من حالة الدفع قبل إعادة المحاولة.');
      return result;
    };
    session.onvalidatemerchant = async (event) => {
      try {
        const { publishableKey } = await config();
        if (!current()) return abort();
        const merchant = await post('applepay/initiate', {
          validation_url: event.validationURL, display_name: 'ShipChat',
          domain_name: location.hostname, publishable_api_key: publishableKey,
        });
        if (!current()) return abort();
        session.completeMerchantValidation(merchant);
      } catch (error) { abort(error); }
    };
    session.onpaymentauthorized = async (event) => {
      if (authorizing) return;
      if (!current()) return abort();
      authorizing = true;
      try {
        const { publishableKey } = await config();
        if (!current()) return abort();
        const approved = await prepare();
        if (!approved || !current()) return abort();
        const intent = approved.payment_intent;
        const payment = await post('payment_intents/' + encodeURIComponent(intent.id) + '/fulfill', {
          publishable_api_key: publishableKey, client_secret: intent.client_secret,
          source: { type: 'applepay', token: JSON.stringify(event.payment.token) },
        });
        try { session.completePayment({ status: payment.status === 'paid' ? ApplePaySession.STATUS_SUCCESS : ApplePaySession.STATUS_FAILURE }); } catch {}
        // Keep the checkout locked until server-side attachment/verification ends.
        await completed(payment);
        if (payment.status !== 'paid') throw new Error('لم يتأكد نجاح Apple Pay. تحقق من حالة الدفع قبل إعادة المحاولة.');
        ended = true;
        resolve();
      } catch (error) { abort(error); }
    };
    session.oncancel = () => {
      // If authorization is already in flight, wait for its result before
      // allowing another method. Closing the sheet cannot undo a charge.
      if (!authorizing) { ended = true; resolve(); }
    };
    session.begin();
  });
}

if (typeof module !== 'undefined' && module.exports) module.exports = { openApplePay };
