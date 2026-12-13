'use strict';

// Called directly by the click handler: begin() must run before any await
// so Safari retains the user gesture. Provider requests happen in callbacks.
function openApplePay({ amount, loadConfig, prepare, completed, isCurrent, supportedNetworks = ['mada', 'visa', 'masterCard'] }) {
  return new Promise((resolve, reject) => {
    if (!Number.isSafeInteger(amount) || amount < 100) throw new Error('مبلغ الدفع غير صالح.');
    const session = new ApplePaySession(5, {
      countryCode: 'SA', currencyCode: 'SAR',
      supportedNetworks,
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
      const merchant = path === 'applepay/initiate';
      const failure = (reason, message, status) => {
        const error = new Error(message);
        error.checkoutReason = reason;
        if (Number.isInteger(status) && status >= 100 && status <= 599) error.providerStatus = status;
        return error;
      };
      let response;
      try {
        response = await fetch('https://api.moyasar.com/v1/' + path, {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
        });
      } catch {
        throw failure(merchant ? 'applepay_merchant_network' : 'applepay_fulfill_network', merchant
          ? 'تعذر الاتصال لتهيئة Apple Pay. جرّب لاحقًا أو استخدم البطاقة.'
          : 'انقطع الاتصال أثناء الدفع. حدّث حالة الطلب من شحناتي قبل إعادة الدفع.');
      }
      let result;
      try { result = await response.json(); } catch {
        throw failure(merchant ? 'applepay_merchant_response' : 'applepay_fulfill_response', merchant
          ? 'تعذر تهيئة Apple Pay. جرّب لاحقًا أو استخدم البطاقة.'
          : 'تعذر قراءة نتيجة Apple Pay. تحقق من حالة الطلب قبل إعادة الدفع.', response.status);
      }
      if (!response.ok) {
        if (!merchant && result?.type === 'intent_not_fulfillable') throw failure('applepay_intent_unavailable',
          'جلسة الدفع غير متاحة: قد تكون مستخدمة أو منتهية. حدّث حالة الطلب من شحناتي قبل إعادة الدفع.', response.status);
        throw failure(merchant ? 'applepay_merchant_rejected' : 'applepay_fulfill_rejected', merchant
          ? 'تعذر تهيئة Apple Pay لدى ميسّر. جرّب لاحقًا أو استخدم البطاقة.'
          : 'تعذر تأكيد نتيجة Apple Pay. حدّث حالة الطلب من شحناتي قبل إعادة الدفع.', response.status);
      }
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
      if(supportedNetworks.length===1&&supportedNetworks[0]==='mada'&&String(event.payment?.token?.paymentMethod?.network||'').toLowerCase()!=='mada')return abort(new Error('الدفع في المتجر متاح ببطاقات مدى فقط. اختر بطاقة مدى في Apple Pay.'));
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
