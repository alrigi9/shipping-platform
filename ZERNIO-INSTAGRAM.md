# ShipChat Instagram channel (via Zernio)

Status: **built and tested, not deployed.** Replies are OFF by default
(controlled test mode). Nothing in this change touches the Telegram
bot's behaviour; the Instagram channel is a separate service that
reuses the same bot brain.

## What was built

The Telegram bot's brain (`telegram-bot/bot.js`) is transport-agnostic:
it talks to a client shaped like `telegram.js` and consumes
Telegram-shaped updates. The Instagram channel plugs into that seam —
no brain changes were needed.

| File | Role |
| --- | --- |
| `telegram-bot/zernio.js` | Minimal Zernio API v1 client: send message, send document (multipart PDF upload), typing indicator, webhook signature verification (HMAC-SHA256). |
| `telegram-bot/zernio-instagram.js` | Transport with the Bot's client interface. Converts `message.received` events into Telegram-shaped updates (conversation id = chat id, one session per thread) and translates Telegram reply markup into Meta shapes on the way out. |
| `telegram-bot/zernio-webhook.js` | HTTP receiver for Zernio webhooks: raw-body signature check (fails closed with no secret), event-id dedupe, 5-second JSON acks, test-mode gate. |
| `telegram-bot/instagram-config.js` | Env-only configuration, same conventions as `config.js`. |
| `telegram-bot/instagram-bot.js` | Service entry point: wires the Zernio transport + webhook server into `Bot` and starts it. |
| `telegram-bot/test/zernio-instagram.test.js` | 22 tests: client requests, signature, event/markup conversion, transport, webhook contract, test mode, and an end-to-end first-DM run through the real `Bot`. |

Markup translation notes:

- Inline buttons become Meta postback `buttons` (≤3, text ≤640 chars)
  or `quickReplies` (≤13). Longer menus (city/district pickers) fall
  back to a numbered text list; a reply with the number or the exact
  label is mapped back to the same callback data.
- Payment `url` / `web_app` buttons become Meta `url` buttons.
- Reply-keyboard buttons re-deliver their label as a plain message;
  `request_contact` buttons are dropped — Instagram has no contact
  sharing, so phone numbers are typed as text (the brain already
  accepts that).
- Instagram cannot edit a sent DM, so the delivery queue's card
  updates arrive as fresh messages (its existing non-403 fallback).
- The waybill PDF is uploaded through the same Zernio send endpoint as
  a multipart `attachment` (Instagram accepts PDF up to 25 MB).
- Instagram waybill delivery sends the PDF attachment, then one compact
  summary card with a scoped ShipChat view/download button. If the card
  fails, only the card is retried; an accepted PDF is not sent again.
  Broker cards include a customer-sharing action with no purchase price.
  Telegram keeps its existing editable-card sequence.
- Payment links use the neutral `/checkout/<id>` path on this channel
  (`capabilities.neutralCheckout`): the identical checkout page and
  capability as `/telegram-checkout/<id>`, which remains the path the
  Telegram bot hands out.

## Environment variables (server)

| Variable | Required | Notes |
| --- | --- | --- |
| `ZERNIO_API_KEY` | yes | Zernio dashboard → API keys. Bearer token for sends. Never in chat or git. |
| `ZERNIO_WEBHOOK_SECRET` | yes | A strong secret **you choose**; must match the webhook registration in Zernio exactly. The endpoint refuses deliveries while unset. |
| `GEMINI_API_KEY` | yes | Same key the Telegram bot service uses. |
| `ZERNIO_INSTAGRAM_ACCOUNT_ID` | recommended | `6b2b0040945203b2d2776d6a` (Instagram @2.1j). Filters out other accounts' events and lets payment-watch deliveries resume after restarts. |
| `INSTAGRAM_REPLIES_ENABLED` | no | **Default OFF.** `1` (or `true`/`yes`) enables live replies. This is the single go-live flip. |
| `SHIPCHAT_BASE_URL` | no | Default `http://127.0.0.1:3000` (same host as production). |
| `INSTAGRAM_BOT_PORT` / `INSTAGRAM_BOT_HOST` | no | Default `3100` / `127.0.0.1` (behind the reverse proxy). |
| `ZERNIO_WEBHOOK_PATH` | no | Default `/webhooks/zernio/instagram`. |
| `GEMINI_MODEL`, `PAYMENT_POLL_INTERVAL_MS`, `PAYMENT_POLL_MAX_ATTEMPTS`, `CATALOG_TTL_MS` | no | Same names/defaults as the Telegram service. |
| `INSTAGRAM_PENDING_PAYMENTS_PATH` | no | Default `telegram-bot/pending-payments-instagram.json` — deliberately separate from the Telegram service's file. |

## Go-live: one-account live test, in order

1. **Deploy the code** with the normal repo deploy, then create a
   second systemd service next to `shipchat-telegram-bot.service`
   (same release directory), running:
   `node telegram-bot/instagram-bot.js`
   Do not add it to the web image; like the Telegram bot it is a
   standalone process.
2. **Set the env vars** above on the server (API key and webhook
   secret via the usual secret handling — never in chat). Leave
   `INSTAGRAM_REPLIES_ENABLED` unset. Start the service; the log must
   say `replies disabled — test mode`.
3. **Publish the webhook path** through the existing reverse proxy:
   `https://shipchat.app/webhooks/zernio/instagram` →
   `http://127.0.0.1:3100/webhooks/zernio/instagram`.
4. **Register the webhook in Zernio** (dashboard → Webhooks, or
   `POST https://zernio.com/api/v1/webhooks/settings` with the API
   key):
   - URL: `https://shipchat.app/webhooks/zernio/instagram`
   - Events: `message.received` (only this one)
   - Secret: exactly the `ZERNIO_WEBHOOK_SECRET` from step 2
   Then send Zernio's test event (`POST /v1/webhooks/test`); it must
   answer 2xx.
5. **Smoke-test in test mode:** DM @2.1j from another Instagram
   account. The service log shows
   `[zernio-webhook] test mode: message.received logged, replies disabled`
   and **no reply arrives**. That is the proof the pipe works without
   any customer-facing behaviour.
6. **The single flip:** set `INSTAGRAM_REPLIES_ENABLED=1` in the
   service env and restart `shipchat-instagram-bot`. DM the account
   again and run a full order: role → details → OTP → carrier →
   payment link → waybill PDF in the DM.

## Known limits to watch during the live test

- **Meta's 24-hour window:** automated replies are only accepted
  within 24 hours of the customer's last message (the 7-day
  `HUMAN_AGENT` tag is for human-typed replies; Meta forbids it on
  automated messages, so the bot does not use it). Normal orders
  finish in minutes; a waybill delayed past 24 hours after the
  customer's last message can be rejected by Meta.
- **Message Requests:** a first DM from someone the account has not
  accepted can sit in Meta's Message Requests folder; Meta delivers
  some at once and holds others until the account replies once in the
  Instagram app. If a test DM never reaches the log, check Requests.
- **Standby threads:** if another app (e.g. the Instagram app's own
  routing) owns a thread, inbound events arrive with
  `metadata.standby: true` and are skipped, and sends would answer
  `409 not_thread_owner`. Make Zernio the default app in the
  account's conversation-routing settings if this appears.
- **Button-tap payload field:** taps are read from
  `metadata.postbackPayload` (Zernio's documented receiving field);
  the converter also accepts `interactiveId`/`payload` variants.
  Confirm on the first live tap that role/carrier buttons round-trip;
  if a tap arrives as plain text instead, the brain re-prompts rather
  than failing.
- **Zernio API v1** is supported until 7 March 2027; a v2 migration
  will be needed before then (new features ship on v2 only).
- Sessions live in memory, same as the Telegram service: a restart
  drops in-flight conversations; durable payment watches resume from
  `pending-payments-instagram.json`.

## Tests

`telegram-bot/test/zernio-instagram.test.js` — 24 tests, all passing.
Full repo suite (`node --test test/*.test.js telegram-bot/test/*.test.js`,
the CI selection): 445 passing, 0 failing.

## Conversation experience and reporting (December 2026)

- Empty automatic phone/link template events are ignored. Actual text,
  postbacks, photos and voice messages retain their existing handling.
- A route such as `شحنة من جدة للرياض` at the city step resolves both
  names against the live catalogue. Ambiguous cities still require a choice.
- Suggested profile names are cleaned and explicitly accepted by the user;
  short Instagram labels preserve the original callback actions.
- Recipient address validation remains unchanged.
- Admin → قناة انستقرام shows current journey steps, OTP send/verification
  counts and normalized failures. Inactivity after 30 minutes is labelled
  as inactivity, never inferred to be a technical error.
- Test classification applies to the entire conversation and is editable
  only by admins. Customer totals exclude classified tests by default.
- Reporting starts at deployment; historical chats are not backfilled.
  Snapshots contain no message body, phone or OTP. Conversation identifiers
  are hashed, snapshots are retained for 90 days, and the report covers the
  last seven days. Metrics failures never interrupt checkout.
- The web release containing `server/instagram-journeys.js` must be deployed
  before restarting the Instagram service. The Telegram service need not
  be restarted for this release.
