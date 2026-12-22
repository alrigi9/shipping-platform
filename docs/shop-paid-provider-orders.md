# Store orders are created at Torod after payment

New shop checkouts reserve a local order number and inventory only. Shipping availability/cost checks before payment use the orderless warehouse/city/weight quote API. An unpaid recipient-address edit is local when no provider order exists. Legacy orders with a provider ID retain their original provider-address update/recovery behavior.

A fresh, validated Moyasar payment summary must authorize fulfillment before the store inventory is committed and Torod order creation runs under the existing per-order lock. This creates the provider order, not a shipping label: the existing admin preparation/approval gate still controls label issuance.

The shipping marker is persisted before a create request. A lost/ambiguous response is recovered by the reserved numeric reference; it is never followed by another blind create request. A definitive rejection remains paid with inventory sold, raises a shipping issue, and requires an admin retry. Cancellation/refund/review payments cannot trigger creation. Unexpected provider-issued tracking is held for review rather than allowing another label. Existing unpaid Torod orders are not deleted or canceled by deployment.

Payment metadata carries the reserved provider reference before creation, instead of inventing a provider order ID. Local order number, amount and recipient context remain available for reconciliation.

Validation includes local-only checkout/address/intent, failed and abandoned payments, paid creation, duplicate callbacks and concurrent sync, ambiguous-response recovery, definitive refusal/admin retry, legacy recovery, and existing admin label issuance. All external requests in tests are mocked; no real payment or waybill purchase is performed.
