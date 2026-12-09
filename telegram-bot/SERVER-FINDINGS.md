# ShipChat server review — payment-confirmation path (read-only)

- **Repo reviewed:** `alrigi9/shipping-platform`, `main` at **HEAD `7e6fecc`** ("Add API-backed Telegram location and saved-address pickers (#12)"). Note: the task brief said HEAD was `3463189`; one newer commit (`#12`) has landed since. Nothing in `#12` touches the payment path.
- **Incident:** 2026-12-09 ~16:42–16:51 +03, order **sh0000000028**, SMSA, 16.99 SAR, real Mada card via hosted Moyasar invoice. Bank deducted the money. The ShipChat return page showed **"تعذر تأكيد الدفع الآن"** ("قد يتأخر الرد أو ينقطع الاتصال… لا تدفع مرة أخرى قبل التحقق") with a "تحديث حالة الدفع" button; no waybill in Telegram at first; after manual refresh (and the bot's 45 s watcher) the waybill arrived ~16:51.
- **Method:** read-only fetch of public repo files (GitHub API / raw). No server code edited, run, pushed or deployed; no secrets used. No live server/DB access — anything about the deployed server's config or this order's DB rows is marked **unverified** below.

## Where the incident message comes from (established)

`public/payment-return.js` — the *only* place that exact text exists:

```js
// payment-return.js L52-58, L135-143
async function request(path,options={}){
  const controller=new AbortController(),timeout=setTimeout(()=>controller.abort(),20000);
  try{return await api(path,{...options,signal:controller.signal});}finally{clearTimeout(timeout);}
}
...
}catch{
  display('تعذر تأكيد الدفع الآن','قد يتأخر الرد أو ينقطع الاتصال. هذا لا يعني فشل الدفع؛ لا تدفع مرة أخرى قبل التحقق.');
}
...
if(window.paymentReturnActive)button('تحديث حالة الدفع',check);
```

`check()` (L60-147) does up to 3× `POST /api/orders/:id/sync`; on a sync throw it does `GET /api/orders/:id` and only recovers if `lifecycle.paymentState==='paid'` — otherwise it rethrows into the catch above. So the screen means: **a sync call threw (or timed out) AND a plain order read did not yet show `paid`**. It does *not* mean Moyasar said the payment failed. Money was safe; confirmation/fulfilment was what stalled.

---

## Finding 1 (TOP) — Browser aborts sync after 20 s; server sync can take far longer

- **File/function:** `public/payment-return.js` `request()` / `check()`; `server/lifecycle.js` `sync()` → `syncInternal()`; `server/gateways.js` `moyasarFetch()`; `server/torod.js` `torodRaw()`.
- **Failing path:** one `POST /api/orders/:id/sync` runs, sequentially: Moyasar invoice GET → Torod `courierPartners` re-quote → Torod wallet-balance read (`wallet.issue` → `read()`) → Torod `order/ship/process` → wallet-balance read again. Every provider call has its own 20 s timeout:
  ```js
  // gateways.js L59-62 — moyasarFetch
  const res = await fetch(`https://api.moyasar.com/v1${path}`, {
    method, signal: AbortSignal.timeout(20000), ...
  // torod.js L51 — torodRaw, same pattern
  const opts = { method, headers, signal: AbortSignal.timeout(20000) };
  ```
  There is no overall deadline on sync, so worst case is ~100 s+ (plus a Torod token refresh, also 20 s). The browser gives up at 20 s (`AbortSignal` in `request()`), shows "تعذر تأكيد الدفع الآن", while the server keeps working in the background — which is exactly why a later refresh/watcher tick then finds the order paid/shipped with no code change.
- **User impact:** every slow-but-successful payment looks like a failure on first return. The user is told not to pay again but is given no proof the money is safe and no automatic recovery on that page beyond pressing refresh.
- **Fix (a2030i):** decouple confirmation from fulfilment. Make `POST /api/orders/:id/sync` return fast: do the Moyasar read, persist `paymentState=paid`, return 200 — and fulfil (Torod ship) asynchronously (worker `tick()` already exists for this). At minimum: raise the return-page timeout to 90–120 s AND make `check()` poll `GET /api/orders/:id` (cheap read) instead of awaiting a full fulfilment sync; add a server-side overall deadline to sync so it never outruns the client.

## Finding 2 — Three sync callers race on one order lock; losers get 409, shown as payment failure

- **File/function:** `server/lifecycle.js` `locked()`; `server/checkout.js` `POST /api/orders/:id/sync`; `telegram-bot/bot.js` `startPaymentWatch()` / `checkPayment()`; `server/lifecycle.js` `tick()` / `startWorker()`.
- **Failing path:** at payment-return time three independent sync callers can run at once — the browser return page (up to 3 attempts, 5 s apart), the Telegram bot watcher (every 45 s, `config.js` L63: `paymentPollIntervalMs: 45_000`), and the server worker (every 60 s, `index.js` L39 `startWorker()`). The lock fails immediately with no wait or queue:
  ```js
  // lifecycle.js L46-50 — locked()
  const ok=db.prepare('INSERT INTO order_locks(order_id,token,expires) VALUES(?,?,?) ON CONFLICT(order_id) DO UPDATE SET token=excluded.token,expires=excluded.expires WHERE order_locks.expires<?').run(id,token,now+10*60_000,now);
  if(!ok.changes)fail('الطلب قيد المعالجة؛ انتظر قليلًا ثم حدّث حالته.');
  ```
  A 409 from sync goes through the same `payment-return.js` catch as a real failure → "تعذر تأكيد الدفع الآن" — even when the winning sync is actively fulfilling the order at that moment. The bot's `requestWithRetry` (`shipchat.js` L178-198) retries only 429, not 409; the browser retries nothing.
- **User impact:** the more recovery mechanisms run (bot watcher + worker + browser), the more likely the user sees a failure screen. First sync holds the lock for the whole slow Moyasar+Torod sequence (Finding 1), so collisions are likely, not rare.
- **Fix:** make `sync()` wait briefly for the lock (poll `order_locks` up to ~10 s) instead of failing instantly, or return 200 with the current order state plus a `retry` hint when locked; make `payment-return.js` treat 409 as "still processing — retry in a few seconds", never as an error screen; consider single-flight: only the worker fulfils, clients only read.

## Finding 3 — After a failed/ambiguous ship attempt, no customer/worker sync ever retries shipping

- **File/function:** `server/lifecycle.js` `syncInternal()` (fulfil branch) and `issueShipment()`.
- **Failing path:**
  ```js
  // lifecycle.js — syncInternal, fulfil branch
  }else if(fulfill&&(row.state==='paid'||(row.state==='shipping_failed'&&meta(row).shipping_state==='funding_wait'))&&summary?.canShip&&!meta(row).cancel_requested)await issueShipment(row,summary,actor);
  ```
  `issueShipment()` failure sets `shipping_failed` (definitive, e.g. Torod 4xx) or `shipping_unknown` (transient, e.g. timeout — no `definitiveRejection`):
  ```js
  // lifecycle.js — issueShipment catch
  state(row.id,e.definitiveRejection?'shipping_failed':'shipping_unknown',actor);
  ```
  On the next sync, state `shipping_failed` (non-funding-wait) / `shipping_unknown` / `shipping` never satisfies the fulfil condition. The `shipping`/`shipping_unknown` branch only recovers if `recoverOrder()` finds a tracking ID at Torod — if the ship call never executed (timeout before Torod processed it, 429, re-quote failure), nothing happens and the order sits paid-but-unshipped forever. Only `POST /api/admin/orders/:id/ship` (`life.ship()`, whose `issueShipment` gate accepts `shipping_failed`) retries — i.e. manual admin action. The worker `tick()` calls the same `sync(...,{fulfill:true})`, so it cannot rescue these orders either.
- **User impact:** a single transient Torod blip during fulfilment strands a paid order indefinitely; the customer sees "paid" with no waybill until an admin manually ships it. This is the most likely reason the waybill needed a manual refresh + watcher rather than arriving on its own — and the next transient failure may not self-heal at all.
- **Fix:** in `syncInternal`, when `summary.canShip` and state is `shipping_failed` / `shipping_unknown` / `shipping_price_changed` (and `recoverOrder()` found no tracking), retry `issueShipment()` with a bounded attempt counter stored in `checkout_meta` (e.g. max 3, then park in `payment_review`/admin list). Keep the price-change gate (`shipping_price_changed` still needs admin approval, not silent re-ship).

## Finding 4 — Sync is all-or-nothing: one failed read aborts payment confirmation *and* fulfilment

- **File/function:** `server/lifecycle.js` `sync()` and `refreshPayments()`; `server/checkout.js` `POST /api/orders/:id/sync`.
- **Failing path:**
  ```js
  // lifecycle.js — sync()
  async function sync(id,actor='customer',options={}){return locked(id,async()=>{try{return await syncInternal(id,actor,options);}catch(e){meta(rowFor(id));error(id,'sync_error',e,actor);...throw e;}});}
  // lifecycle.js — refreshPayments()
  for(const attempt of attempts){
    ...
    const p=await gw.getMoyasarInvoice(attempt.invoice_id);   // any one throws → whole sync throws
    ...
    result=recordInvoice(row,p,actor);                         // any validation fail() → whole sync throws
  }
  ```
  `refreshPayments()` loops over **all** invoice attempts sequentially and any single Moyasar fetch failure or `recordInvoice` validation failure (`fail('تعذر مطابقة فاتورة الدفع…')`, partial-capture check, amount mismatch) aborts the entire sync — including fulfilment of the current, paid invoice. `sync()` then rethrows, so the client learns nothing (no partial `paymentState`), and `checkout_meta.payment_state` is never updated to `paid` even if Moyasar had already confirmed it.
- **User impact:** a stale/expired earlier attempt, or one flaky Moyasar read, blocks confirmation of a good payment. Same visible symptom as Findings 1–2 ("تعذر تأكيد الدفع الآن").
- **Fix:** in `refreshPayments()`, fetch only the current attempt (`row.payment_id`) for the confirm decision; tolerate failures of non-current attempts (log, continue). Split sync into two steps: (a) confirm payment and persist state, always return 200 with the state; (b) fulfil only if (a) succeeded. Never throw away a confirmed `paid` state because fulfilment failed — return `{ok:true, paymentState:'paid', shippingState:'failed'}` instead of an error.

## Finding 5 — Moyasar reads have no retry; a single timeout / 5xx / Cloudflare 403 kills confirmation

- **File/function:** `server/gateways.js` `moyasarFetch()`; `server/torod.js` `torodRaw()` (contrast).
- **Failing path:**
  ```js
  // gateways.js L55-62 — single attempt, no retry loop
  async function moyasarFetch(path, { method = 'GET', body,secretKeyOverride } = {}) {
    ...
    const res = await fetch(`https://api.moyasar.com/v1${path}`, { method, signal: AbortSignal.timeout(20000), ... });
  ```
  The file's own header warns Moyasar sits behind Cloudflare and has returned 403 to bare server calls before (the browser-like `User-Agent` is the workaround, L5-8). A transient timeout, 5xx, or a renewed Cloudflare challenge throws once and — via Finding 4 — fails the whole sync. Torod at least retries once on 401 token expiry (`authed()`, `torod.js`); Moyasar has no equivalent.
- **User impact:** confirmation depends on a single 20 s Moyasar GET succeeding at the exact moment the customer returns from payment.
- **Fix:** retry Moyasar **GETs** 2–3× with backoff (e.g. 1 s, 3 s) on timeout / 5xx / 429 / Cloudflare 403; never retry POSTs (create/cancel/refund) without idempotency. Log Cloudflare-403 distinctly so it is diagnosable (see Logging section).

## Finding 6 — Moyasar webhook exists but is not verifiably the live/primary path

- **File/function:** `server/lifecycle-routes.js` `publicRoutes()` `POST /api/webhooks/moyasar`; `server/app.js` L144-145 (mounted under `/api/webhooks` with its own rate limit).
- **Evidence:**
  ```js
  // lifecycle-routes.js — webhook handler
  app.post('/api/webhooks/moyasar',asyncH(async(req,res)=>{
    if(!same(getSetting('moyasar_webhook_secret'),req.body?.secret_token))return res.status(401).json({ok:false,error:'Unauthorized'});
    ...
    if(typeof req.body.live!=='boolean'||req.body.live!==(gw.APP_MODE==='live'))return res.status(400).json({ok:false,error:'Mode mismatch'});
    ...
    try{await life.sync(row.order_id,'moyasar_webhook',{fulfill:true});}catch(e){if(e.status===409)return res.status(503).json({ok:false,error:'Retry later'});throw e;}
    res.json({ok:true});
  }));
  ```
  The webhook is correctly designed (payload is only a hint; fulfilment re-reads Moyasar with the secret key). But it only works if (a) the owner generated a secret via `POST /api/admin/webhooks/moyasar-secret` **and** (b) registered `https://shipchat.app/api/webhooks/moyasar` + that secret in the Moyasar dashboard. Neither can be verified from repo code. If the secret is unset, `same(undefined, ...)` is false → every webhook gets 401. There is also no durable queue: a 409 returns 503 (Moyasar retry behaviour unverified) and any other sync error throws (Express error handler → 4xx/5xx). The incident itself — waybill arriving only after a manual refresh — is consistent with the webhook not firing or failing, but that is **not proof**; it could equally have failed the same way as the browser sync (Findings 1–5).
- **User impact:** without a working webhook, *all* fulfilment depends on client polling (browser return page, bot watcher for 30 min max, worker tick). If the customer closes the payment tab and the bot watcher expires, only the worker remains (see Finding 8).
- **Fix:** verify on the server: `GET /api/admin/webhooks` → `configured` must be true; check the Moyasar dashboard webhook list for the URL + live mode; check the DB for `order_events` with `actor='moyasar_webhook'` for sh0000000028. If it is not configured, register it; if it is, treat its failure as a bug, not a fallback. Add a small durable retry (persist webhook deliveries, retry 409s) rather than relying on Moyasar's retry.

## Finding 7 — `completeShipment` can strand an already-shipped Torod order

- **File/function:** `server/lifecycle.js` `completeShipment()`; `syncInternal()` shipping-recovery branch.
- **Failing path:**
  ```js
  // lifecycle.js — completeShipment()
  const settled=db.prepare("SELECT id FROM payment_transactions WHERE order_id=? AND invoice_id=? AND status IN ('paid','captured') AND refunded=0").all(row.id,row.payment_id);
  if(settled.length!==1)fail('عملية التحصيل غير محسومة.');
  ```
  This runs *after* `torod.shipOrder()` succeeded inside `issueShipment()`. If Moyasar's `payments` array was still empty/lagging at read time, or a duplicate paid transaction exists, `completeShipment` throws after Torod already shipped. The recovery branch re-runs the same check on every later sync:
  ```js
  // lifecycle.js — syncInternal, shipping/shipping_unknown branch
  if(found?.tracking_id&&summary?.canShip)completeShipment(row,{...},actor);
  ```
  …so every subsequent sync throws the same error and the order keeps its Torod tracking without ever producing a local waybill/`result`.
- **User impact:** paid + shipped at Torod, but the customer never gets a waybill in Telegram/website; every refresh errors.
- **Fix:** make completion resilient: complete from the invoice `paid` state + Torod tracking, not from an exact count of `payment_transactions` rows (e.g. accept ≥1 settled transaction, pick the one matching amount; if 0 rows but invoice status is `paid`, re-read Moyasar once, then complete with a logged warning and flag for admin review). Never let a post-ship bookkeeping check throw away a completed shipment — persist the tracking first, reconcile money second.

## Finding 8 — Worker backoff grows to 6 h, and the bot watcher gives up after 30 min

- **File/function:** `server/lifecycle.js` `tick()`; `telegram-bot/config.js` L57-65; `telegram-bot/bot.js` `checkPayment()`.
- **Failing path:**
  ```js
  // lifecycle.js — tick() failure backoff
  db.prepare('INSERT INTO sync_schedule VALUES(?,?,?) ON CONFLICT(order_id) DO UPDATE SET failures=excluded.failures,next_at=excluded.next_at').run(row.id,failures,Date.now()+(e.provider==='torod'&&e.status===429?60000:Math.min(6*3600000,60000*2**failures)));
  // config.js — bot watcher budget: 45s x 40 = 30 min, matching invoice expiry
  paymentPollIntervalMs: optionalInt('PAYMENT_POLL_INTERVAL_MS', 45_000),
  paymentPollMaxAttempts: optionalInt('PAYMENT_POLL_MAX_ATTEMPTS', 40),
  ```
  After repeated sync failures the worker's next attempt for that order backs off exponentially to 6 hours. The bot watcher stops after 40 polls and only tells the user the payment is "still being confirmed". So a paid-but-unshipped order can sit for hours with nobody polling it, unless the user presses refresh or an admin notices it in `GET /api/admin/orders/review` (which does list `shipping_failed`/`shipping_unknown` — good — but nothing alerts on it).
- **User impact:** slow, silent recovery for the exact failure mode in Findings 3/7.
- **Fix:** cap worker backoff for paid-but-unshipped orders at ~5 min (keep the long backoff for unpaid/unknown orders); add an admin alert (or at least a prominent review-queue badge) when an order stays `paid` without `result` for >10 min.

## Smaller notes (verified, lower impact)

- **Rate limit on sync:** `server/app.js` L34 `limit(60, 60_000, 600)` applies to `/api/orders` (per-IP 60/min, global total 600/min). The bot's `requestWithRetry` retries 429 once; the browser return page does not retry 429 at all — a 429 on sync shows the same "تعذر تأكيد الدفع الآن" screen. Unlikely to be the cause for a single order, but under load it will be. Fix: exempt or raise the limit for `POST /api/orders/:id/sync`, and treat 429 as retryable in `payment-return.js`.
- **Torod 429 cooldown is global:** `server/torod.js` `torodRaw()` L54 + `server/torod-requests.js` `rateLimited()` set a single-scope cooldown (`BASE` + clientId hash) that blocks *all* Torod calls — including recovery reads and wallet checks — for 60 s+ after one 429. A 429 during fulfilment therefore also blocks the recovery path. Fix: scope the cooldown per endpoint group (writes vs. reads) or let `findOrder` reads bypass it.
- **Wallet lock is global and short:** `server/wallet.js` `locked()` waits at most 5 s for the wallet lock, which is held for the whole `shipOrder` call. A second concurrent paid order gets `walletBlocked` (409) → `shipping_failed` + `funding_wait` — this one *is* retried by sync (the only retry case in Finding 3), so it self-heals, but it adds contention. No change needed beyond Findings 1–2.
- **`GET /api/invoices/moyasar/:id` syncs without fulfilment** (`server/checkout.js` L213-217: `life.sync(row.id,'customer')` — no `{fulfill:true}`). Not on the incident path (the return page uses `/sync`), but any client relying on that endpoint to finish an order will confirm payment without ever shipping. Fix: pass `{fulfill:true}` there too, or document it as read-only.
- **Attach is a no-op for hosted invoices — verified harmless:** `public/payment-return.js` L74-82 calls `POST /api/payments/moyasar/:id/attach` with Moyasar's returned `?id=`; `lifecycle.js` `attachPayment()` requires an *intent* attempt and 409s for invoice orders, which the page silently ignores before syncing. No fix needed.

## Unverified — needs the programmer to check on the server (cannot tell from code)

- **Was the webhook configured/live for sh0000000028?** Check `GET /api/admin/webhooks` (`configured`), the Moyasar dashboard webhook list, and `order_events` rows with `actor='moyasar_webhook'` for this order.
- **What was sh0000000028's weight?** `issueShipment()` re-quotes via Torod `courierPartners` before shipping; Torod's quote path is known to reject ≥5 kg in some flows. If this order was ≥5 kg, the pre-ship re-quote is a prime suspect for the first failure. Check the order's `weightKg` and the `shipping_quote_error`/`shipping_error` event for it.
- **Which call failed first?** See Logging section — the DB timeline should answer this; the raw provider response cannot be recovered.

## Logging — can the programmer inspect this incident (sh0000000028)?

**Partially yes — the timeline and Moyasar's stored state are in the DB; the raw provider responses are not.**

What *is* persisted (all queryable in `/app/data/app.db` on the server, or via `GET /api/admin/orders/:id/details` → `life.details()`):

| Source | What it shows for sh0000000028 |
|---|---|
| `order_events` (`lifecycle.js` `event()`) | Full timeline: `invoice_status`, `payment_status`, `payment_summary`, `sync_error`, `shipping_error`, `shipping_quote_error`, `shipped` — with `actor` (`customer`, `moyasar_webhook`, `worker`, bot watcher = `customer`) and `created_at`. This is the first place to look. |
| `checkout_meta.last_error` + `last_sync` | Last cleaned error message (≤500 chars) and last sync time. |
| `payment_transactions`, `payments`, `invoice_attempts` | Every Moyasar payment/transaction the server stored (status, amount, refunded, `source.message`, reference number) — enough to confirm Moyasar said `paid` and when. |
| `shipments` row | Tracking ID / label URL once issued. |
| `GET /api/admin/orders/review` | Lists the order while it is in `shipping_failed` / `shipping_unknown` / `payment_review` etc. |

What is **not** logged anywhere (verified by grep — no provider-response logging in `gateways.js`, `torod.js`, or `lifecycle.js`):

- Raw Moyasar/Torod HTTP request/response bodies, status codes (beyond what is embedded in the error message), or timings. `moyasarFetch`/`torodRaw` return parsed JSON without logging it.
- Server stdout has only one redacted line per failed request: `app.js` error handler `console.error('[error]', redact(err.message))`, and `lifecycle.js` `error()` stores `clean(e.message)` (URLs and the word "Torod" redacted, sliced to 500 chars). `sync_error` events are also deduplicated within 10 min if the message repeats.
- So the programmer can establish *which step* failed and *when* (from `order_events`), and that Moyasar recorded the payment (from `payment_transactions`), but **cannot** recover the exact Moyasar/Torod response body that failed first — e.g. whether it was a timeout, a 429, or a Cloudflare 403 — unless server stdout/container logs captured the `[error]` line at that minute.

**Fix for observability:** log (server-side only, never to the client) a structured one-liner per provider call — provider, endpoint, HTTP status, duration ms, order id — with bodies redacted via existing `security.redact()`; and persist the failing call's status + truncated body in `order_events` for `sync_error`/`shipping_error` (the `details` JSON already supports arbitrary fields). That turns the next incident from reconstruction into a lookup.

**How to pull the sh0000000028 timeline (programmer, on the server):**

```sql
SELECT id FROM customer_orders WHERE json_extract(details,'$.orderNumber')='sh0000000028';
-- then, with that id:
SELECT type, actor, details, created_at FROM order_events WHERE order_id='<id>' ORDER BY id;
SELECT * FROM checkout_meta WHERE order_id='<id>';
SELECT * FROM payment_transactions WHERE order_id='<id>';
SELECT * FROM invoice_attempts WHERE order_id='<id>';
```
