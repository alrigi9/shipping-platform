# ShipChat Telegram bot

Order-taking bot for ShipChat on Telegram. A customer chats in free
Arabic, the Gemini agent collects the shipment fields, the bot shows the
carrier list with the server's sale prices, sends a Moyasar payment
link, and delivers the Torod waybill PDF + tracking number in the chat.

## Layout

- `bot.js` — polling loop, dispatcher, order/payment flow, callbacks.
- `telegram.js` — Telegram Bot API client (getUpdates, sendMessage,
  sendDocument, callbacks).
- `shipchat.js` — ShipChat server client with a per-chat cookie jar.
- `catalog.js` — Saudi city/district cache + Arabic name matching.
- `session.js` — per-chat conversation state machine.
- `agent.js` — Gemini agent (field extraction + Saudi-Arabic replies).
- `config.js` — environment configuration (secrets from env only).
- `ENDPOINTS.md` — every ShipChat endpoint the bot calls, mapped from
  the server code.

## Run

```sh
TELEGRAM_BOT_TOKEN=<bot token> \
GEMINI_API_KEY=<Gemini API key> \
SHIPCHAT_BASE_URL=http://127.0.0.1:3000 \
node bot.js
```

See `../DEPLOY.md` for the VPS setup.

## Test

```sh
node --test test/
```

Tests use `node:test` and stubbed transports (Telegram, Gemini,
ShipChat backend). No network, no credentials.
