# Deploying the ShipChat Telegram bot

The bot is a separate systemd service. This release also adds Mini App pages,
owner-scoped APIs and admin monitoring; deploy the matching web revision first.
See [the professional channel runbook](telegram-bot/PROFESSIONAL-CHANNEL.md).

## What it needs on the VPS

- Node.js >= 20 (same as the server).
- The ShipChat server running on the same host (default
  `http://127.0.0.1:3000`; override with `SHIPCHAT_BASE_URL`).
- Outbound internet access to `api.telegram.org` and
  `generativelanguage.googleapis.com`.
- Two environment variables (names only — values are injected by the
  owner at deploy, never committed):
  - `TELEGRAM_BOT_TOKEN` — the @Shipchat1bot token from BotFather.
  - `GEMINI_API_KEY` — the Gemini API key from Google AI Studio
    (free tier). Model: `gemini-3.5-flash-lite` (override with
    `GEMINI_MODEL` if needed; `gemini-2.5-flash-lite` is retired).
- Optional tuning: `TELEGRAM_POLL_TIMEOUT` (default 30s),
  `PAYMENT_POLL_INTERVAL_MS` (default 45000),
  `PAYMENT_POLL_MAX_ATTEMPTS` (default 40 = ~30 min),
  `CATALOG_TTL_MS` (default 6h).

## Production service

Use the existing `shipchat-telegram-bot.service`, not a second PM2 listener.
It runs a pinned release under `/opt/shipchat-telegram/releases/<commit>` with an
exclusive flock. `/opt/shipchat-telegram/launch.py` injects the systemd encrypted
credential into memory. Do not put keys on command lines, in Git or PM2 dumps.

After checked main deploys, verify the exact `/api/health` revision. Install the
same bot revision in a new release directory (directories 0755, source 0644),
update `WorkingDirectory`, reload systemd and restart the one existing service.
Preserve the encrypted writable state. Verify active/enabled status, one listener,
stable `NRestarts`, and the service logs. Do not poll getUpdates separately.

Current server configuration:
- `SHIPCHAT_BASE_URL=http://127.0.0.1:18089`
- `SHIPCHAT_PENDING_PAYMENTS_PATH=/var/lib/shipchat-telegram/pending-payments.json`
- `TimeoutStopSec=130` allows in-flight file delivery to drain during restart.
- `StateDirectory=shipchat-telegram`, directory mode 0700; encrypted files 0600.

## How it runs with the server

- The bot is a separate process. It does not share memory with the
  server; it calls the server's public API on localhost
  (`telegram-bot/ENDPOINTS.md` lists every endpoint).
- Each Telegram chat gets its own cookie jar, so each customer owns
  their orders exactly like a website guest (own `shipping` cookie,
  own SMS-OTP session when the server requires it).
- The server's 60-second worker issues waybills automatically once
  Moyasar confirms payment; the bot also triggers a sync while it
  watches an order, so delivery is prompt.
- Logs: the bot logs to stdout (`[bot] ...`). It never logs tokens,
  keys, cookies, or OTP codes.

## Before going live

1. Confirm the server is in live mode with live Torod + Moyasar keys
   (same requirement as the website).
2. Check the bot answers on Telegram: send `/start` to @Shipchat1bot
   and place a test order up to the carrier list. Do not pay a real
   invoice until a small live payment test is approved.
3. Watch the first real orders: the bot only delivers a waybill the
   server reports as issued (`result.trackingId`).

## Operational limits

- Sessions live in memory: a bot restart drops in-flight
  conversations (no order is created until the review step, so only
  typed fields are lost). Customers can explicitly save an encrypted two-hour draft. Confirmed
  orders and payment/label work persist independently of these drafts.
- SMS OTP is per-VPS-IP rate-limited by the server (12 sends/hour
  from the bot's IP, shared across bot customers). Verified sessions
  last 90 days, so returning customers do not re-verify.
- One `getUpdates` consumer at a time: do not run two bot processes
  or poll with another tool while it runs (Telegram answers 409).

## Tests

```sh
node --test telegram-bot/test/
```

Unit + end-to-end tests with stubbed transports. The repository's own
test suite (`test/`) is untouched by this service; run it in CI on
push as usual.
