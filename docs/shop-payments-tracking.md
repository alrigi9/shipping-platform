# Shop payment references and tracking

The shop (`/shope/`) uses its saved warehouse and sender address from the admin Shop settings. Saving the same verified warehouse avoids enumerating the entire Torod address book. Changing warehouses still validates the selection with Torod. Sender data is validated against the city/district catalog and copied into each order.

The shop card form and Apple Pay sheet offer mada only. Other ShipChat channels retain their payment options. Apple Pay rejects a non-mada token before preparing/fulfilling an intent. Provider settlement with a non-mada or unknown network is held for payment review and cannot issue a label. This does not undo an already settled provider payment; there is no automatic refund. The browser network filter is not a provider account-wide restriction.

Shop Payment Intents carry server-generated purchase references: order and attempt IDs, account ID, recipient name/verified phone/address, sender/warehouse, Torod order ID, carrier, total/subtotal/shipping in halalas, currency, weight, quantities, product summary, immutable cart hash, timestamp and an authenticated order URL. Description includes SKU, unit sale prices and quantities. Data comes from the order snapshot, never browser metadata. There are at most 30 metadata keys, each at most 40 characters, and values at most 500 characters. Long summaries are truncated; the full immutable order remains in ShipChat. Costs, profit, card details, OTPs and credentials are excluded. References assist matching a failed/interrupted checkout; they do not replace database backups or delivery confirmation.

The tracking page is `/shope/tracking/`. The admin can set a Torod URL matching `https://torod.co/ar/order/tracking/<identifier>`. This is embedded only on that page, with a direct-open fallback. No customer phone is passed automatically. The page allows only Torod frames; other pages retain their existing CSP. Torod controls authentication and results inside the frame.

Provider references:
- https://docs.moyasar.com/api/metadata
- https://docs.moyasar.com/guides/payment-intents/create-an-intent
- https://docs.moyasar.com/guides/references/form-configuration

Validation uses isolated databases, mocked provider payments/OTP/shipping, and mobile/desktop browser flows. No live charge, SMS or label is required. Native Apple Pay still requires an iPhone check after launch.
