# ShipChat Telegram bot

Order-taking bot for ShipChat on Telegram. A customer chats in free
Arabic, the Gemini agent collects the shipment fields, the bot shows the
carrier list with the server's sale prices, opens embedded Moyasar payment
in a Telegram Mini App, and delivers the Torod waybill PDF + tracking number in the chat.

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
  on start. Runtime state is encrypted with AES-256-GCM using the injected
  bot credential, written mode 0600, and must NOT be committed.
- `config.js` — environment configuration (secrets from env only).
- `ENDPOINTS.md` — every ShipChat endpoint the bot calls, mapped from
  the server code.
- `SERVER-FINDINGS.md` — server-side findings for the programmer
  (payment-confirmation path review).

## Behaviour notes

- Payment: only a server-confirmed paid state permits the bot to acknowledge
  payment before a tracking ID exists. Review, cancellation, refund and
  order-creation errors must never be presented as payment received. The per-order worker keeps watching independently of the conversation, with
  persistent upload receipts and retries. “طلباتي” opens the same order card.
- OTP: the verification message and the wrong-code message both carry
  a "🔄 إعادة إرسال الرمز" button (server limits: 1/min; configurable per-phone rolling 24-hour limit, default 10).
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

`/start` opens home without clearing a draft. `/new` or “شحنة جديدة” starts a new draft and offers “I am the sender” / “I am the recipient”.
The selected creator supplies their name/phone, city, district and street address
first (the sender's street address is optional — see Address rules below);
the other participant follows in the same order. Shipment contents,
weight and contents value precede review and confirmation. Old role buttons
cannot switch a live draft or carry into another order.

OTP goes to the selected creator's phone. A remembered account is reused only
when its normalized phone matches that creator. After verification the bot
checks the authenticated phone before order creation. The backend owns the order
under that authenticated account. Sender fields always remain pickup details,
recipient fields remain delivery details; choosing recipient never swaps them.
No saved-address writes or verification bypass are introduced.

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

Address rules (owner decisions, 2026-12-12): the sender drops the shipment at
the carrier branch himself, so the sender's district alone is his address — a
detailed sender street address is optional, is never asked for once the
district is known, and the district name is sent as the sender address when no
detailed address was given. A recipient district name that matches no catalog
district of the city does not stop the flow at the district picker: the bot
continues with a valid default district of the city as the district ID while
keeping the customer's written district name and full address text exactly as
written. A matching district name still gets the normal picker confirmation,
and no district text at all still gets the normal district prompt.

The bot sends one short prompt for the current step. Verification expectations
appear at review. Order creation, OTP, carrier prices, payment and waybill
processing keep the backend's existing controls and require private chats.

## Embedded payment

After creating the existing Moyasar invoice, the bot requests an owner-authorized
payment-only link and uses an inline `web_app` button. The Mini App at
`/telegram-checkout/:id` mounts the self-hosted Moyasar form with `invoice_id`;
it does not create a second invoice or transfer the account cookie. The amount,
carrier and handoff come from the stored quote/invoice. The bot's existing
server-verified payment watcher continues delivering the waybill.

Capabilities expire within 30 minutes or the invoice expiry, whichever is earlier.
Only their hashes are stored server-side. The token travels in the URL fragment,
then per-checkout sessionStorage; it is removed from the visible URL and is never
included in Moyasar's callback URL. The page does not load analytics or session
recording. It sends card details only through Moyasar's library to Moyasar.

The form is mounted once; repeated submissions are guarded. `/check` refreshes
payment status server-side, including amount/currency validation. Browser return
parameters never mark an order paid. Expired/replaced links and pending/settled
payments cannot produce another payable form. Checks alone do not issue labels.

Apple Pay is offered when the webview reports support. The external-browser
button opens the same scoped checkout on ShipChat (and the same invoice). If
embedded-link creation fails, the bot retains the existing hosted invoice as
an explicitly labeled browser fallback. A real iPhone/payment and bank 3DS
challenge still require an authorized live-device test; simulated browser checks
cannot prove those provider/device interactions.

References: [Telegram Mini Apps](https://core.telegram.org/bots/webapps),
[Moyasar invoice form](https://docs.moyasar.com/guides/references/form-configuration).

## Persistent payment watch on the VPS

Set `SHIPCHAT_PENDING_PAYMENTS_PATH` to a service-owned writable state directory,
separate from the read-only release. The systemd deployment uses:

```ini
StateDirectory=shipchat-telegram
StateDirectoryMode=0700
Environment=SHIPCHAT_PENDING_PAYMENTS_PATH=/var/lib/shipchat-telegram/pending-payments.json
```

The already encrypted runtime bot credential is injected in memory by the
launcher; no additional plaintext key file is created. Pending records include
the scoped checkout link and session cookies needed for server polling, encrypted
at rest. The encryption key is derived from the bot credential. Before rotation, migrate
all encrypted state files using the old credential; an unreadable state file
now stops startup instead of silently abandoning pending orders. Backend orders and payment
records remain authoritative. Collection drafts live in memory unless the user explicitly saves a two-hour
encrypted snapshot. See `PROFESSIONAL-CHANNEL.md` for operations and retention.
