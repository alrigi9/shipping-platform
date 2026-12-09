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
  stale-button protection and back/edit navigation.
- `input-parser.js` — contextual contact-row parsing for single-line and
  multiline input; names/phones/places are collected together, with catalog
  matching for district boundaries. Clear rows do not require a model call.
- `session.js` — per-chat conversation state machine.
- `agent.js` — Gemini agent (field extraction + Saudi-Arabic replies).
- `extraction.js` — deterministic extraction, lenient JSON parsing,
  missing-field questions, reply guard (backs up the model).
- `SYSTEM_PROMPT.md` — the full agent guide, loaded by `agent.js` at
  startup (embedded fallback if the file is missing).
- `pendingPayments.js` — durable record of payments being watched, so
  a restart does not strand a paid customer; the bot resumes the watch
  on start. Runtime file `pending-payments.json` (mode 0600, created
  on first use) must NOT be committed.
- `config.js` — environment configuration (secrets from env only).
- `ENDPOINTS.md` — every ShipChat endpoint the bot calls, mapped from
  the server code.
- `SERVER-FINDINGS.md` — server-side findings for the programmer
  (payment-confirmation path review).

## Behaviour notes

- Payment: once the server moves an order out of `awaiting_payment`
  without a tracking ID yet, the bot tells the customer once that the
  payment was received and the waybill is being issued. After the
  watch expires, a "🔄 تحديث حالة الدفع" button re-syncs and restarts
  the watch — the bot never goes silent on a paid order.
- OTP: the verification message and the wrong-code message both carry
  a "🔄 إعادة إرسال الرمز" button (server limits: 1/min, 3/day).
- Replies during collection are built from the real stored fields,
  never from the model's free-form text; the model only extracts.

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

## Guided collection

A new `/start` clears the in-memory draft and asks for the recipient name and
phone. The next steps are recipient city, district and street address, then
sender name/phone, city, district and street address. Shipment contents, weight
and contents value follow, then review and confirmation.

Only the current location step exposes its button. City selection opens that
city's districts. `/locations` resumes the current step; old global location
buttons cannot jump past missing contact fields. Review has an explicit edit
menu. Saved-address shortcuts are retired, including buttons in older messages:
they do not read, apply, create or update account addresses. Existing account
addresses and orders are not deleted by starting a fresh conversation.

Search text goes directly to the API-backed catalog cache, without Gemini.
Even a single exact name match requires selection. Changing the city clears
its previous district; paging/back preserve other fields. Each rendered picker
has a fresh nonce, so older list selections cannot change the current choice.
Lists show up to eight results with search and pagination, without a large total
result/page count.

Clear names, phones, contact rows and numeric shipment replies are parsed
locally. Single-line and multiline contact rows remain supported; future place
names wait until preceding contact fields are complete. Ambiguous free text
continues through model extraction. Questions are never used as field values
by the local parser.

The bot sends one short prompt for the current step. Verification expectations
appear at review. Order creation, OTP, carrier prices, payment and waybill
processing keep the backend's existing controls and require private chats.
