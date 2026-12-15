# Store volume readiness — 200 simultaneous buyers

## Inventory invariants

Available stock is decremented atomically when a verified buyer reserves a cart, not when someone browses or requests an OTP. Each account has one active reservation. Checkout attaches that reservation; payment converts reserved units to sold without a second subtraction. Duplicate requests/payment notifications cannot create duplicate orders or decrement stock twice. Draft expiry restores units once. Uncertain in-flight payment keeps its reservation until reconciled.

`تسجيل دفعة شراء` adds the available quantity and its historical purchase cost in one transaction. A repeated receipt ID cannot duplicate either. Manual stock correction is separate from a purchase receipt and the recovery target. The storefront refreshes availability every 30 seconds and on returning to the tab without resetting the selected quantity. Server checks remain authoritative when availability changes between refreshes.

## Operation workflow

Store orders default to paid. Summary counters distinguish new paid orders, preparing, ready, labels awaiting print confirmation and confirmed printing. Filters include all those preparation states, product, order amount, payment, label availability, printing, and 20/50 rows per page. An idle visible list refreshes each minute; active selections/operations and filter editing are not replaced by automatic refresh.

Select up to 50 orders per batch. Preparation does not issue a label. Explicit issuance retains payment and order-lock guards. PDF generation downloads existing labels with four bounded concurrent downloads, preserves selection order, rejects incomplete output, and limits the batch to 25 MiB / 250 pages. A successful PDF build is recorded separately from physical printing. After printing, the operator must choose `تأكيد تمت الطباعة فعليًا`; a browser cannot prove printer output. The print record stores actor/time, label fingerprint and version. Reprints retain confirmation; changed labels require new confirmation. Corrections back to unprinted are audited.

## Burst controls

Verified store requests have a per-account limit (60/minute) and aggregate cap (6000/minute), behind a broader IP/global entry guard. This avoids treating 200 verified buyers behind one NAT as one buyer while retaining abuse limits. OTP limits are unchanged.

Wallet checks use a bounded FIFO instead of making all concurrent callers compete for a short lock. Overlapping non-committing preflight checks share a result. Every actual payment-capacity reservation and shipping commitment still obtains a fresh provider balance under the wallet lock. There are no cached authorizations for spending.

Identical read-only shipping quotes share a 15-second result keyed by the full request and provider identity. Concurrent token refreshes are coalesced. Outbound Torod requests have a four-request concurrency bound and a 300-request waiting bound. Mutating requests are never automatically retried by this queue. Torod Retry-After/cooldown remains respected.

Issued shipments with saved labels use `GET shipments/list?page=…`, matched by tracking and provider order IDs, instead of scanning unpaid order pages. Provider `tracking_view_status` and its Arabic label are used. Worker/bulk refreshes share page reads for 120 seconds; a direct detail refresh remains fresh. Missing labels and ambiguous creation keep the existing guarded recovery path. Last successful shipping poll is displayed separately from the last attempted sync.

Provider reference: https://docs.torod.co/docs/torod-references/38ecfaf0f050a-torod-merchant (Shipments → Shipments List). The documented ten-row pagination and tracking fields were compared with a read-only production response. No shipment was issued for that inspection.

## Validation and limits

`test/shop-volume.test.js` executes 200 authenticated clients concurrently through HTTP reservations, quotes, order creation, retry, payment-intent creation, simulated confirmed payment and duplicate confirmation. All 200 units become sold, none remain negative or reserved, and 20 additional attempts fail. It then registers a 50-unit receipt twice, accepts exactly 50 of another 200 buyers, and tests exact-once expiry. Mixed 1/2/3-unit carts exhaust exactly 200 units. It tests 50-page PDF output, print confirmation/filtering, reprints, changed labels, unauthorized access and incomplete-download failure.

The suite uses isolated SQLite databases and mocked OTP/payment/shipping providers. A 25 ms wallet-response delay exercises contention. Separate tests exercise 200 shared quote reads, bounded outbound concurrency and shared tracking pages. Browser fixtures check 390/1440 px, the print/download distinction, page sizing and zero-stock/restock refresh.

These results validate application concurrency and correctness. They do not certify the live TPS quota or latency of Torod, Moyasar or SMS. Native Apple Pay and real settlement are outside this test. No real payment, SMS or shipping charge is made. Provider throttling may delay completion; it must not create overselling or make an uncertain payment appear successful.

## Recorded run — 2026-12-15

The full isolated suite passed 366/366 tests. A separate run of the four volume/operations tests in a network-disabled container with a 384 MiB memory limit passed 4/4, exit code 0, with no OOM termination. Its 200 simulated paid orders ended at available 0 / reserved 0 / sold 200; duplicate confirmations left these unchanged. Browser checks passed at 390 and 1440 pixels with no overflow or console errors. These measurements include mocked provider latency, not production-provider throughput.

OTP onboarding is exercised separately with 220 distinct simulated connections, including 200 simultaneous verifications and account reads behind one NAT after verification. The customer-route aggregate guard allows 1000 send attempts/hour and 2000 verification attempts/hour; configured daily SMS budget, 10-per-phone daily limit, minute resend cooldown and per-IP abuse limits still apply. The production daily budget was found at 100 and is raised to 500 for this launch; it remains editable in admin. This is a cap, not a purchase or a promise of provider delivery. Shared-IP SMS abuse limits intentionally remain in effect before verification.
