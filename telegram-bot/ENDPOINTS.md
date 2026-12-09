# ShipChat Telegram bot — backend endpoints used

Mapped from the fresh clone of https://github.com/alrigi9/shipping-platform
(main, HEAD ff7baf5, read 2026-12-09). The bot talks to the ShipChat
server over HTTP on localhost; it never calls Torod or Moyasar directly
and never computes a price. All prices come from these endpoints.

Base URL: `SHIPCHAT_BASE_URL` (default `http://127.0.0.1:3000`).
Auth: cookie jar, one per Telegram chat. No `Origin` header is sent
(the server only rejects a *mismatched* Origin on POSTs; Node fetch
sends none, so server-to-server calls pass). POSTs send
`Content-Type: application/json` or the server answers 415.

## Session and ownership

- `GET /api/session` — creates the guest owner cookie (`shipping`).
  Call once per chat before anything else; keep the cookie in that
  chat's jar. Ownership of every order is this cookie's owner_hash.
- `GET /api/customer/session` — `{enabled, authenticated, phone}`.
  Also sets the OTP binding cookie. Tells the bot whether SMS
  verification is required at all.
- `POST /api/customer/otp/send` — body `{phone, requestId}`.
  `requestId` must match `[a-zA-Z0-9_-]{16,80}`. Returns
  `{challengeId, phone, status, outcome, expiresAt, resendAt}`.
  Sends a real SMS via Authentica. Limits: 1/min and a configurable per-phone rolling 24-hour limit (default 10).
- `POST /api/customer/otp/verify` — body `{challengeId, otp}` (4-8
  digits). On success sets the `shipping-customer` session cookie.
  `POST /api/orders` refuses with 401 while OTP is enabled and the
  jar has no customer session (`assertSender` only checks that *a*
  session exists, not that its phone matches the sender). The bot verifies
  the selected order creator (sender or recipient), reuses an existing session
  only when its phone matches, and checks the verification response phone.
  Backend order ownership follows this authenticated account; pickup fields
  always describe the sender.

## Catalog

- `GET /api/account/addresses` — authenticated account only; `{ok, addresses}`
  with `id`, `version`, `label`, `name`, `phone`, `cityId`, `districtId`,
  `city`, `district`, `address`, `isDefault`. Used read-only, fetched again
  before selection. Sender selections retain ID/version for backend validation.
  The bot never lists addresses based on an unverified typed phone number.

- `GET /api/cities` — `{ok, data: [{id, cities_id, name, name_en}]}`.
  Saudi-only, deduplicated, priority-sorted. May answer 202
  `{loading: true}` on a cold cache; retry.
- `GET /api/districts?city_id=<id>` — same shape, districts of a city.
- `GET /api/address/lookup?code=<CODE>` — National Address short code
  (4 letters + 4 digits). Returns `{shortAddress, city: {id, name}
  | null, district: {id, name} | null, cityName, districtName,
  address, postalCode, matched, unmatched}`. Unregistered code -> 404.

## Order, carriers, payment, waybill

- `POST /api/orders` — header `Idempotency-Key: <16-80 chars>`.
  Body (all validated server-side): senderName, senderPhone
  (`05xxxxxxxx`), senderCityId, senderDistrictId, senderCity,
  senderDistrict, senderAddress, recipientName, recipientPhone,
  cityId, districtId, city, district, address, itemDescription,
  orderTotal (SAR, > 0), weightKg (0 < w <= 30), noOfBox (int, >= 1),
  shipmentType (`normal` | `cold` | `quick`, default `normal`),
  payment is forced to `Prepaid`. Returns `{ok, orderId, orderNumber,
  state, reused}`. The server creates the Torod order, then the state
  becomes `created` (poll `GET /api/orders/:id` until then;
  `order_creation_failed` is terminal for that attempt).
- `POST /api/couriers` — body `{orderId}`. Requires state `created`.
  Returns `{ok, couriers: [{partnerId, id, name, priceSar,
  regularPriceSar, weightPricing, days, deliveryTime, available,
  service}]}` sorted cheapest first. Prices are the Admin sale prices
  (SMSA/J&T/Aramex 16.99, RedBox 13.99 at the time of writing) — the
  bot displays `priceSar` and `regularPriceSar` only, never the Torod
  cost (`basePriceSar` is stripped by the server). Quotes live 15 min.
- `POST /api/invoices/moyasar` — body `{orderId, courierPartnerId}`.
  Creates a hosted Moyasar invoice. Returns `{id, url, status,
  amountFormat, invoiceId, canRetry}` — the embedded form reuses this invoice;
  `url` is retained as a browser fallback. Invoice expires after 30 min.
  `{alreadyPaid: true}` / `{alreadyShipped: true}` when applicable.
- `POST /api/orders/:id/sync` — refreshes payment state from Moyasar
  and, when paid, issues the shipment (`fulfill: true`). The bot polls
  this after sending the payment link.
- `GET /api/orders/:id` — full order view. When shipped,
  `result: {orderNumber, trackingId, status, priceSar, awsLabel:
  "/api/orders/:id/label", trackingUrl: ""}`.
- `GET /api/orders/:id/label` — downloads the waybill PDF
  (`Content-Type: application/pdf`). The bot downloads it with the
  chat's cookie and uploads it to Telegram via `sendDocument`
  (multipart); Telegram cannot fetch the URL itself (it needs the
  cookie).
- `POST /api/orders/:id/retry-creation` — retry a failed Torod order
  creation (state must be `order_creation_failed`).

## Rate limits (per client IP)

- `/api/orders`, `/api/couriers`, `/api/invoices`, `/api/payments`,
  `/api/ship`, `/api/address`, `/api/quote`: 60/min.
- `/api/cities`, `/api/districts`: 120/min.
- OTP send 12/hour, OTP verify 30/hour.
- A 429 answers `{ok: false, error: "..."}` with a `Retry-After`
  header; the bot backs off and retries once.

## What the bot does NOT use

- No Torod calls, no Moyasar calls, no Admin API, no webhooks.
- No `POST /api/ship` (the server worker issues the waybill
  automatically once payment is confirmed; the bot only polls).
- No `POST /api/payments/moyasar/intent`: the Telegram Mini App embeds the
  existing invoice using Moyasar `invoice_id`, without creating a second invoice.
- The website's structured chat (`public/shipping-chat.js`) is
  frontend-only; the bot has its own conversation flow, mirroring the
  same fields and validation.

## Embedded checkout (payment-only capability)

- `POST /api/orders/:id/telegram-checkout` — authenticated owning session;
  body `{invoiceId}` must match the current invoice. Returns `{url,expiresAt}`.
  The URL fragment carries a random limited-scope token, never the session cookie.
- `GET /api/telegram-checkout/:id` — bearer capability, minimal payment summary;
  no customer names, phones, street addresses, account access or label access.
- `POST /api/telegram-checkout/:id/check` — same capability, empty JSON body;
  refreshes the invoice from Moyasar under the existing order lock, throttles
  duplicate checks and returns the verified state. Does not create an invoice,
  charge a card, change a courier, cancel/refund or issue a shipment.
- `GET /telegram-checkout/:id` — no-store Mini App shell. 3DS returns to this
  route; the per-checkout token is restored from sessionStorage. Closing the
  Mini App returns to the bot; its normal watcher handles fulfillment.

## Professional channel additions

- `POST /api/telegram/workspaces`: purpose-scoped location/review/company/calculator window; owner check for company quotes.
- `GET /api/telegram/workspaces/:id`: short-lived bearer capability; encrypted payload, no account authorization.
- `POST /api/telegram/journey`: owned journey milestones; accepts no field values or transcript.
- `POST /api/orders/:id/telegram-delivery`: owner-scoped operational report; cannot change payment/shipping state.
- `GET /api/telegram/delivery/:id`: owner-scoped status/retry control, separate from checkout request quota.
- `GET /api/orders?page=…`: account/guest order history.
- `GET /api/chat/support/:id`: owner-scoped ticket response, including older tickets.
- `GET /api/admin/telegram-overview` and `POST /api/admin/telegram-delivery/:id/retry`: existing admin authentication required.

The website's existing quote, catalogs, invoice, checkout, sync and label APIs
remain authoritative. Telegram `sendData` responses are validated against current
conversation nonce/role/step/order and current catalog/quote data.
