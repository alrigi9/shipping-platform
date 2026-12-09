# Deploying the ShipChat Telegram bot

The bot is a new, additive service in this repository
(`telegram-bot/`). It does not change the website, the admin panel, or
any existing server file. It talks to the running ShipChat server over
HTTP on localhost and to Telegram / Gemini over the internet.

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

## Run it (pm2, alongside the existing server)

```sh
cd /path/to/shipping-platform
npm install   # no new dependencies: the bot uses only Node built-ins
pm2 start telegram-bot/bot.js --name shipchat-telegram-bot \
  --env TELEGRAM_BOT_TOKEN=<token> \
  --env GEMINI_API_KEY=<key>
pm2 save
```

Or with plain environment variables:

```sh
TELEGRAM_BOT_TOKEN=<token> GEMINI_API_KEY=<key> \
  SHIPCHAT_BASE_URL=http://127.0.0.1:3000 \
  node telegram-bot/bot.js
```

The bot polls Telegram (`getUpdates`, long polling). No public URL,
webhook, or domain is needed for it to work. A webhook can replace
polling later; polling is the tested path.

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

## Known limits (v1)

- Sessions live in memory: a bot restart drops in-flight
  conversations (no order is created until the review step, so only
  typed fields are lost). Persisting sessions to the server DB is a
  follow-up, not required for launch.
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
