# Merchant accounts and recipient links

## Isolation and ownership

Addresses and pickup mappings use the verified `customer_accounts.id`. Sender contact phone numbers are not ownership credentials. No provider-wide warehouse catalog is imported or exposed through customer endpoints. A saved address UUID must belong to the session account on every read, change, default selection, order and link creation. Each provider pickup is mapped to one account and an immutable address fingerprint. Identical addresses can be reused by that account; changing an address creates a new mapping, preserving historical shipments. Legacy/guest pickup records are never claimed by phone alone.

Two simultaneous orders reuse the account's pending pickup once it becomes ready. An uncertain provider creation is retained for review, never automatically repeated. Admin monitoring shows the count of unresolved pickups. Reconciliation requires evidence from the provider and explicit operator verification of account ownership; do not bulk-import warehouses.

## Recipient links

A merchant chooses an owned pickup address and immutable parcel details, then creates either an address-only or checkout link. Tokens contain 256 random bits; only their hashes are stored. The token travels in a URL fragment and POST body, not access-log query strings. Links expire after 1–168 hours and can be revoked before an order exists. Rotating an unused link invalidates the old token.

The first submitted recipient is bound to its authenticated account or browser session. One link reserves one order through a transactional idempotency key. The order belongs to the merchant. Checkout recipients receive a narrow order grant, cannot retrieve sender details or the waybill, and cannot select couriers outside the server-stored allowlist. Merchant choices are intersected with the platform’s approved SMSA, RedBox, Aramex and J&T carriers; cached quotes are checked again before starting a new invoice. Existing paid orders remain reconcilable. Address-only recipients do not receive an order grant. The merchant gets the waybill through the existing authenticated proxy.

An address change after creating a link does not rewrite that link's snapshot. Revoke the unused link and create another to use the new address. A recipient who loses the browser session should contact the merchant; possession of a used link alone does not reclaim its order.

## Account experience

Existing 90-day customer sessions and 30-day admin sessions remain. Authentica must be configured, tested and enabled by the owner before new OTP logins work; this release does not enable or send SMS. Saved addresses, session revocation, preferred couriers, order search, in-app notifications, and review-before-create are included. Drafts remain in that browser tab, expire after 24 hours, are tied to the current account, and are cleared on logout. Copying an order fills the form for review, never immediately creates another order.

## Staff and reports

Owner-only administration assigns `support` or `finance` to an existing verified customer account. There is no shared admin password or automatic promotion by phone input. Staff use `#/team`; support can read a limited order/tracking projection, finance additionally downloads the financial CSV. Neither role can read integration credentials or call admin mutation endpoints. Revocation applies on the next request. Staff reads and admin changes are audited without request bodies or secrets.

CSV exports are capped at 10000 shipments, take Gregorian from/to dates in Saudi time, and explicitly label timestamp values UTC. Missing costs/fees remain empty; profit is an estimate. Spreadsheet formula prefixes in untrusted text are neutralized. Existing orders, accounting history, `.env` and credentials are preserved.

## Background monitoring

The existing durable order state, idempotency and per-order leases remain the source of truth. Reconciliation now records a heartbeat and backs off failures up to 6 hours. Delivered or refunded shipments remain eligible for financial reconciliation, because delivery does not resolve a pending refund or cancellation. It never blindly replays an uncertain payment or shipment write. The admin monitoring page shows counts, configured integrations, unresolved pickups and worker health. Notifications are in-app only; no SMS alerts are sent.

## Isolated preview

Run `docker compose -p shipping-preview -f ops/compose.preview.yaml up --build -d` and visit `http://127.0.0.1:29328/__preview/login/a` or `/b` in separate browser profiles. The preview is bound to loopback, has a separate Docker network, uses an ephemeral `/tmp` database and synthetic catalogs/orders, and rejects every external fetch. Its login shortcuts exist only in the separate development image built from `ops/Dockerfile.preview`, never in the production runtime image. Remove with `docker compose -p shipping-preview -f ops/compose.preview.yaml down`. This is for local development; do not expose its port publicly.

## Release and operational limits

GitHub Actions remains the only publishing mechanism. Checks run against an isolated image before production deployment. The backup job and encrypted restore verification are unchanged. Off-server backup storage remains deferred by the owner. No automatic deletion of customer orders, financial history, audit history or credentials is added; a retention schedule should be approved before any personal-data purge is enabled. No real payment, shipment, SMS, account promotion or provider setting is created by the release itself.
