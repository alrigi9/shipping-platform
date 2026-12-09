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
- `location-picker.js` — API-backed location search, eight-result pages,
  stale-button protection, back/edit navigation and verified saved addresses.
- `input-parser.js` — contextual contact-row parsing for single-line and
  multiline input; names/phones/places are collected together, with catalog
  matching for district boundaries. Clear rows do not require a model call.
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
node --test test/*.test.js
```

Tests use `node:test` and stubbed transports (Telegram, Gemini,
ShipChat backend). No network, no credentials.

## Location and saved-address buttons

`/start`, `/locations`, and collection prompts offer sender/recipient city,
district, and saved-address buttons. Search text goes directly to the backend
catalog cache, without Gemini. Even a single exact name match needs a button
selection. Changing the city clears its previous district; paging/back do not
discard the other shipment fields. Every rendered picker has a fresh nonce,
so buttons from older lists cannot change the current selection.

Saved addresses are read from the customer's authenticated API session. A
guest explicitly signs in with SMS OTP before seeing them. This sign-in only
opens the address list; it never creates an order. A chosen address is fetched
again before applying it, without changing the stored address. Bot checkout
and account details are available in private chats only. SMS, order creation
and payment otherwise retain the backend's existing controls.

Collection prompts only ask for the missing fields in one short message.
Verification expectations are shown once in the review, not after each reply.
A contact row pasted during location search returns to collection instead of
searching for the entire row as a city or district name. Ambiguous prose and
mixed shipment details continue through model extraction with explicit context.
