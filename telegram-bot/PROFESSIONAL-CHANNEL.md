# Professional Telegram shipping channel

## Customer flow

- `/start`: home; new shipment, quote calculator, my orders, help, current draft.
- “طلباتي برقم جوالي” verifies the account phone by SMS without creating an
  order or overwriting the active draft. Its separate cookie jar cannot reassign
  a previous shipment; existing job credentials refresh only after owned-order
  reads from the newly verified account.
- `/new`: choose sender or recipient. Collect that person's name/phone first,
  then city/district/street, the other participant, contents, weight and value.
  Shared contact is only input convenience, never proof of phone ownership.
- Short progress labels, back/edits and contextual questions preserve the step.
  Compound contact rows continue to work. No automatic saved-address writes.
- Location search, editable review, carrier comparison and quote calculation
  run in a Telegram Mini App. The reply keyboard `web_app` launch is intentional:
  Telegram `sendData` is supported there. Inline payment uses the existing
  payment-specific capability and does not use `sendData`. Keyboard launches have
  empty `initData`; it is not required or treated as authentication here.
- Catalog IDs and district membership are rechecked by the bot. A nonce binds
  returned data to the chat's current role, step, order and workspace expiry.
  Returned names/prices/payment states are never authoritative.
- Calculator choice is a preference. The final order's server quote is shown
  again for confirmation, including handoff and applicable extra-weight fees.
- Payment stays on the existing invoice. The existing backend validates payment
  and issues the shipment. Bot actions cannot declare payment successful.

## Delivery and recovery

`delivery.js` keeps a durable job per order, independently of conversation reset,
new orders or service restarts. Each job snapshots its own authorized cookie jar;
switching the active creator does not reassign an old order. Two delivery workers
run at most concurrently. Polling within a Telegram chat remains sequential;
up to four chats in a fetched batch are processed concurrently.

Persist the job before exposing payment. Persist an upload attempt before sending
and the Telegram `message_id` before reporting success to the backend. Failed
uploads back off and retry. A missing receipt cannot mark the conversation done.
A failed monitoring report does not resend an already acknowledged document.
Explicit “download label” intentionally sends another copy of the owned PDF.

Telegram acceptance confirms **API delivery, not reading**. Exactly-once delivery
cannot be guaranteed if Telegram accepted a file but the HTTP acknowledgement was
lost before it reached the server; that ambiguous failure may produce a repeat
on retry. Receipt-confirmed uploads are not repeated automatically.

Graceful shutdown stops new polling and waits up to 125 seconds for active
updates/delivery to finish; configure systemd `TimeoutStopSec=130`.

The order card is edited in place when possible. My orders survives a conversation
reset; existing server orders can be reopened. Unpaid created orders can return
to carrier selection, and eligible expired invoices can be renewed explicitly.
No automatic renewed charge or refund is introduced. A delayed backend paid/label
state reopens an expired watch. Telegram-blocked chats require manual refresh or
an admin retry; starting a draft never cancels a physical shipment.

Provider tracking changes are read from the backend's existing reconciliation
worker; repeated identical states do not notify. Label downloads remain owned.
Support tickets use the existing admin support queue. Their responses are polled
with the original owner's session, delivered to the originating private chat and
receipt-tracked independently of the current draft.

## State, retention and privacy

The service's encrypted systemd credential stays outside Git. State is AES-256-GCM
at rest, with atomic rename, fsync and 0600 files under the service's 0700 directory.
`pending-payments.json` contains per-order jobs and receipts; `.support` contains
support references/response hashes and owner cookies. Active work survives the old
two-hour limit. Closed records are retained up to 90 days. The `.drafts` file holds
only explicitly saved two-hour snapshots; it excludes OTP, history and cookies.
Expired snapshots are removed by the minute maintenance task while the bot runs.
Do not rotate the bot credential without migrating encrypted state with the old
key. Unreadable runtime state fails startup instead of replacing it with an empty
queue. Preserve these encrypted files in server-only backups.

Workspace payloads are encrypted on the web server, scoped to one purpose,
expire in 30 minutes and expose no account session. Capability hashes, not bearer
tokens, are stored. Expired rows are inaccessible and are cleaned on subsequent
workspace creation. Pages have no analytics/replay or transcript collection.
Journey analytics contain random journey IDs, stage names, timestamps and order
references only, retained 90 days. They never store field values or card data.

## Administration

Admin → Telegram shows seven-day journeys, verification milestones,
tracked/paid/issued/sent counts, elapsed payment-to-issue and issue-to-send times,
and the priority queue for paid-but-unsent or failed deliveries. Times use backend
lifecycle events where present and first observation for legacy orders. Delivery
counts describe reported Telegram API acknowledgements, never user reading.
Stops mean no milestone update for 30 minutes, not a proven reason for abandonment.
The “retry” action queues a request, picked up within a minute while the bot is
running. It does not itself create a shipment, take payment or refund money.
Support replies remain under Admin → Chat; the bot forwards updates automatically.

## Deployment / acceptance

1. Run `bash ops/check-image.sh <new-image> "$PWD"` with isolated fixtures.
2. Publish checked web code, confirm its exact `/api/health` revision.
3. Install the same bot source revision, retain encrypted state, restart the one
   existing systemd service. Confirm active/enabled, one listener and stable restarts.
4. Check private-chat home, role choice, the Mini App and existing order recovery.
   Live OTP/payment/bank challenge/label issuance require separate authorization.

Rollback of the website is additive-schema compatible. Do not downgrade the bot
across the per-order state migration after new traffic without preserving and
reconciling every job/receipt; the old per-chat worker cannot represent them all.
Browser QA uses Playwright WebKit/Chromium with a stub Telegram bridge and provider
fixtures. This validates UI and callback contracts, not a physical iPhone/Telegram
client's Apple Pay or bank authentication. No live transaction is needed for CI.

Telegram contracts: [keyboard Mini Apps and sendData](https://core.telegram.org/bots/webapps#keyboard-button-mini-apps), [WebAppInitData](https://core.telegram.org/bots/webapps#webappinitdata).

### Remembered verification and SMS budgets

The admin SMS settings expose `phoneDailyLimit` (default 10, editable 1–100)
separately from the platform-wide daily budget. Both use rolling 24-hour windows;
the one-minute send cooldown and other abuse limits remain enforced.

Verified Telegram accounts store only server-issued customer session cookies and
the server expiry in the encrypted `.accounts` companion state file (0600).
They survive shipment reset and bot restart. OTP codes and shipment fields are
not stored there. Checkout and account login always recheck server validity;
expired/revoked sessions or a different creator phone require verification.
The existing server session lifetime is 90 days; remembering it does not extend
that expiry. Include `.accounts` in encrypted state backups and token rotations.

### Saved warehouses and contact sharing

After selecting sender/recipient, the keyboard offers saved warehouses/addresses
before any manual entry. Current-party prompts also include a shipment-bound
saved-address button. Reads use the verified customer's `/api/account/addresses`;
unauthenticated users verify before seeing the list. Selecting re-reads ownership
and version, fills only the requested party, and never updates the saved address.
Retired global buttons remain inert. Telegram contact first/last names fill only
a missing name in the current contact step; existing names are preserved.

Verified returning customers are now offered their account's default address
immediately after role selection: use it, choose another, or enter a new address.
No fields are applied until confirmation; the existing ownership/version reread
still runs when selected. Unauthenticated sessions never fetch private addresses.
If manual entry is needed, the current Telegram user's first/last name is offered
as an editable suggestion, never treated as a verified legal name or phone.
Suggestions remain in conversation memory and are cleared with a new shipment.

### Shipping broker role

The “أنا وسيط شحن” role verifies the broker's own account before collecting
the actual sender and recipient. Its phone is independent of shipment fields;
shared contacts, saved addresses and model extraction cannot replace it. A
valid remembered account skips a new OTP, while expired/revoked sessions must
verify again. The broker's Telegram profile name is not suggested as the sender.

The website offers the same role and an editable broker-phone verification
dialog. The API requires an authenticated account for broker orders even when
optional customer verification is disabled. Order ownership remains tied to
the authenticated account; creator role, account ID and phone are recorded
from the server session and shown in admin details. Actual sender and recipient
contacts still go to the shipping provider. Existing payment tracking delivers
the label to the ordering chat/account. Role metadata does not change checkout
idempotency or grant access to another customer's orders.

### Reusing a shared phone

A private user's own Telegram contact (matching chat ID, sender ID and contact
user ID) is retained as an encrypted suggestion in the `.contacts` companion
file for up to 90 days. Other people's contacts are never remembered as the
customer's identity. A new shipment offers the verified account phone, or the
previously shared phone, after the customer confirms their name. Explicit
confirmation fills only the customer's selected sender/recipient role; broker
shipping contacts remain independent. “رقم آخر” dismisses the suggestion and
removes the stored shared contact. Sharing/reusing a phone never authenticates
the account or skips the existing SMS verification gate.

The suggestion survives `/new` and service restarts. Old buttons are bound to
the prior shipment and cannot overwrite current data. Include `.contacts` in
encrypted state backups and credential rotation; it contains no OTP or session
cookies. Previously shared but unverified numbers were not retained before
this change, so those users must share once again after upgrading.

### Contact flow polish

When a Telegram profile name and remembered phone are available, show one
identity card with use/edit actions. Applying it fills only the customer's
selected sender/recipient contact and never authenticates the account. Existing
saved default addresses still take precedence. Manual edits and stale actions
cannot overwrite completed contact fields.

Remembered phone suggestions are also available when a broker, order-history
login or saved-address lookup requires fresh verification. Previously verified
phones remain encrypted suggestions after a session expires; the user must
explicitly request SMS and successfully verify before accessing the account.
New login attempts and cancelled flows invalidate their old buttons.

The contact-sharing keyboard is limited to the customer's own contact step
and account-phone entry. It is removed when leaving these steps, and an own
contact sent while entering another party is rejected with a targeted prompt.
Start a new shipment to clear any old keyboard. Stage labels now name the
actual participant (“المرحلة ١: بيانات المرسل”), with the current question
below, rather than displaying an ambiguous fraction at every field.
