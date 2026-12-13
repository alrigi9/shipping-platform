# Store launch review — 2026-12-13

## Customer behavior

- Saudi mobile inputs normalize 05…, 5…, 9665… and +9665… to the same E.164 number before submission. Local invalid-input errors sit beside the field and clear when corrected. Sending is always an explicit button action.
- OTP sending, delivery acknowledgement and verification are separate states. Resend uses the server's resendAt (60 seconds); server limits remain authoritative. Failed/unknown delivery is not presented as successful. Wrong/expired codes use the provider/server's Arabic error beside the OTP field. No reservation occurs just from requesting a code.
- Typed recipient names are preserved; a single name with at least two characters is accepted by existing shared validation. Saved addresses are opt-in and never silently applied. Selecting one preserves an already typed name. Save-address starts unchecked.
- Payment shows recipient name, city, district and street. Customers can edit an unpaid order before starting a payment attempt; the same order ID, total, quantities and reservation deadline remain. SMSA coverage is re-checked. A shipping-cost change for a non-inclusive order is rejected instead of changing the agreed total.
- Address edits use Torod's documented POST order/update (https://docs.torod.co/docs/torod-references/4477f8413842f-update-order). The order lock excludes simultaneous payment/expiry operations. A durable pending target blocks payment until Torod confirms the exact update. Retry repeats that target. No new shipment/label is issued. Existing payment attempts require resolution/support rather than editing data attached to a payment.
- Order status before settlement is «طلبك بانتظار الدفع». Orders remain in My Orders as history; expiry marks the reservation canceled, not deleted. No automatic reminder messages are sent. Revenue remains based on confirmed paid transactions, not created-order counts.
- The existing five-minute hold remains unchanged and configurable in admin. Countdown starts after verification/reservation, not while waiting for SMS. At expiry, form data remains; new payment attempts are blocked. An active/unknown payment retains stock until provider reconciliation determines the result. Expiry itself never charges a payment, cancels a confirmed successful payment or releases stock from a payment still unresolved.
- Delivery estimates are translated from provider durations; no invented fixed delivery promise. Inclusive totals are labelled as products including shipping before VAT.

## Payment scope

Mada cards only, including Mada through Apple Pay, is the owner's explicit decision. No Visa, Mastercard or installment activation is included. Existing server-side payment-network guards remain. The Mada artwork is reused from the bundled Moyasar UI; the vendor card form receives a scoped burgundy submit-button override. Card expiry and CVC terminology are explained in Arabic outside the payment form. No card fields are copied into application state/logs.

## Seller-managed copy

Admin → Store includes legal name, registration/verification number, contact email, product contents, usage, returns, purchase terms and privacy text. Empty fields are hidden; all copy renders as text, never HTML. Existing support phone remains editable. No legal identity, health claim or return promise is fabricated. The owner must fill approved copy before considering content readiness complete.

## Validation scope

Isolated automated tests cover normalized phone variants, Arabic delivery labels, single-name creation, address ownership, unchanged totals/inventory/deadline, unsupported routes, expiry, concurrent edits and ambiguous provider outcomes. Existing payment/stock regression tests remain required. Browser fixtures exercise sending/verification errors, retry, editable name/address, payment review, expiry and optional information on mobile and desktop. External SMS/payment/shipping calls are mocked. Live card, Apple Pay device authorization, bank 3DS and real label issuance remain untested in this change; no real payment or SMS is authorized for these checks.
