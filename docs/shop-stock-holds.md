# Store inventory reservations

The storefront reserves selected quantities after a successful phone verification. A customer with an existing verified session starts a reservation by pressing «متابعة الطلب». Browsing, choosing quantities and requesting an OTP do not reserve inventory.

## Reservation lifecycle

- The default duration is five minutes. Admin → Store → Settings can set 1–30 minutes; this affects new reservations only.
- One active reservation is allowed per customer account, including reservations already attached to unpaid orders.
- A reload, duplicate request or quantity change keeps the original deadline. A quantity change is atomic: failure restores the previous basket and inventory.
- An immediate SQLite transaction conditionally deducts available units. The partial unique index prevents multiple active holds for one account.
- Checkout attaches the same hold and deadline to the order without deducting units again. Address and price validation still run before the order is accepted.
- Draft holds return inventory once after expiry. Cleanup runs every 15 seconds and also on catalog/hold requests.
- Order holds are released only after payment reconciliation. Unused intents must be canceled and confirmed terminal. In-flight, consumed or unreachable intents retain their inventory until resolved; five minutes is a local reservation deadline, not the provider's intent lifetime.
- Confirmed payment changes the reserved units to sold. The payment webhook/reconciliation remains authoritative; a browser timer cannot mark a payment paid or release inventory.
- Existing orders retain their original deadlines and can be resumed even if they predate the hold table.

The browser displays a countdown based on server time, retains address/cart details in its session draft, and offers «تحقق من التوفر والمتابعة» after expiry. No automatic renewal occurs. A pending payment shows a status check instead of creating another reservation.

## Inventory visibility

Public catalog responses expose availability labels only, not stock, sales or reservation counts. The owner can see their own held quantities. Admin shows available, reserved, sold and the subset awaiting payment reconciliation. Admin product stock is **available to sell**, not the total including reservations. Version checks prevent stale admin edits from overwriting concurrent inventory changes.

## Verification

Automated coverage includes 100 concurrent verified buyers competing for ten units, atomic rollback of an unavailable quantity increase, stable deadlines, exact-once release, account isolation, configurable duration, transfer without double deduction, uncertain cancellation and late confirmed payment. Browser fixtures cover the OTP-to-hold flow, existing verified sessions, reloads, expiry, address recovery, canceled unused intents, simulated payment and admin inventory at 390px WebKit and 1440px Chromium. External payment/SMS/shipping services are mocked; no live transaction is required by these checks.
