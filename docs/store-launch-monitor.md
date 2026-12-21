# Store launch monitoring

The store page reports anonymous per-tab stages and a bounded error flag. It never
reads or sends names, phones, addresses, OTPs, card values, arbitrary URLs, or error
messages. Browser Do Not Track / Global Privacy Control disables this client
telemetry. Counts are observed tab sessions, not unique people or proof of payment.
A 45-second heartbeat supports a 90-second active-session window. The server also
aggregates request category/status/duration for store APIs and store-tagged OTP
requests, without raw request bodies. Synthetic monitor calls are excluded.
Retention: visits 30 days, request aggregates 7 days; daily visit sample cap 10,000.

Admin → store orders shows the last hour's traffic and stages, confirmed order
states, and browser/server errors. Payment and inventory facts come from existing
server records. Existing historical shipping analytics are not retroactively
interpreted as store visits.

## Persistent checks

`shipchat-store-watch.timer` runs every 60 seconds, independently of the application
and customer Telegram bot. Deploy `ops/shop-watch.py` to
`/opt/shipchat-store-watch/shop-watch.py`, install the service/timer as
`shipchat-store-watch.service` and `shipchat-store-watch.timer`, then enable/start.
It uses the existing systemd encrypted bot credential; no plaintext token is saved.
The script reads the live DB in SQLite read-only mode. It does not create purchases,
reserve stock, send OTPs, issue labels, charge, refund, or change order states.

Checks: public HTTPS page/health/catalog (retry failed check once), readiness,
server 5xx, repeated rate limiting/slow responses, browser errors across 3 sessions,
low disk space at 92%, unavailable inventory, paid shipping failures, and payment
uncertainty persisting >15 minutes past reservation expiry. Failures are grouped,
new incidents alert at the next check, repeats are limited to 30 minutes, and
recovery is reported. Current snapshot and delivery state persist under
`/var/lib/shipchat-store-watch/state.json` with mode 0600.

Delivery only goes to the private manager explicitly bound through the existing
admin one-use link. Both manager enabled and operations category must be enabled.
No binding means no messages, not an invented destination. Failed delivery is not
marked sent. Existing paid-new-order notifications and daily reports continue.

This is a same-server monitor. If the entire host or its outbound network fails,
it cannot deliver until connectivity recovers; off-host monitoring is needed for
that case. Inspection/delivery latency includes the ~60-second interval and network
latency, not a guarantee of instantaneous detection.

## Validation

397 application/bot tests and independent Python monitor tests pass. Browser
checks at 390/1440px cover anonymous stages, simulated OTP response/network failure,
no field-value capture, admin counters and no layout overflow. Fixtures block real
external calls. No real SMS, payment, refund or label purchase used for testing.
