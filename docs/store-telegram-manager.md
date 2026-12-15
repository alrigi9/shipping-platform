# Store manager Telegram notifications

This is separate from customer shipment flows and customer phone verification.
One private Telegram user is bound to the store; shipping-platform-only orders
never enter this outbox. The bot remains the single existing long-poll consumer.

## Setup and ownership

Deploy the backend, provision the service identity, then update/restart the pinned
`shipchat-telegram-bot.service` release. Website deployments do not update it.
The bot derives `HMAC-SHA256(TELEGRAM_BOT_TOKEN, "shipchat-store-manager-v1")` in
memory. Store **only SHA256 of that derived key** using the backend module's
`provision(hash)` operator function. Never print a token, credential file, or
process environment. Token rotation requires reprovisioning the service hash.
The service key is authorized only for store manager claim/delivery/report routes;
it cannot authenticate to the administrative or customer order APIs.

From authenticated Admin → store orders → Telegram notifications, generate a
15-minute single-use link. Open it privately in the intended Telegram account and
press Start. Possession of this link is the authorization to bind that account;
do not forward it. The server requires a trusted bot relay and a private chat
whose user ID matches its sender. It stores the immutable user/chat ID plus the
current display name and username. Username alone never confers authorization.
A new link invalidates the prior one; changing recipient requires disconnecting
first. Disconnect cancels queued delivery and pending links. No customer order or
OTP is needed to bind the manager.

## Delivery and configuration

- Confirmed paid store orders only, with order number, box count, total, and city.
  No phone, street address, payment capability, or admin login token in messages.
- Preparation delays, shipment issuance problems, low-stock threshold transitions.
  Thresholds use the existing store operations settings.
- Daily digest defaults to 09:00 Asia/Riyadh for the previous calendar day.
  `/shop_report` is restricted to the bound manager and summarizes today to date.
  Totals are grouped by first confirmed payment day, not cart creation; refunds
  are the current refunds for those orders. Operational counters are current.
  Budget profit is explicitly approximate before VAT settlement. Missing costs
  are reported; they are never treated as zero profit.
- Admin can disable individual categories, change hour (0–23), pause, or disconnect.
- Binding establishes a paid-event baseline, so old paid orders are not replayed.
  Pending jobs and leases survive process/container restarts. A confirmed send
  is acknowledged with Telegram message ID. Backoff is bounded at one hour;
  blocked bots pause delivery until the operator unblocks and re-enables it.
- Send rate is approximately one job per 1.2 seconds. A burst of 200 events queues
  durably and drains over several minutes instead of disrupting payment handlers.
  Generation runs on the authenticated worker poll, with a 15-second scan window.
- Telegram does not support a sendMessage idempotency key. A crash after Telegram
  accepts a message but before its durable acknowledgement can cause a duplicate.
  The worker retains failed acknowledgements in memory to reduce that window.
- Pausing/disabled categories cancel queued notices for those categories.
  Already in-flight Telegram calls may complete. Store payments/stock/fulfillment
  are never changed by these read-and-notify routes.

## Validation

Isolated tests cover authenticated boundaries, group/sender mismatch rejection,
expired/replayed/replaced claims, 200 paid-store events, shipping/unpaid exclusion,
lease recovery, retries, deduplication, disabled categories, reports/payment dates,
blocked-chat pause, disconnect, and bot acknowledgement recovery. Browser checks
cover link generation, verified identity, settings, disconnect, and 390/1440px.
No live payment, SMS, label purchase, or unsolicited test message is required.
