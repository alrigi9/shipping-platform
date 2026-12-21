# OTP provider diagnostics

The admin Authentica message history now attaches the last ten provider calls to each OTP attempt. It distinguishes transport errors, unreadable responses, HTTP rejections, JSON business rejections and acceptance. HTTP status is retained even when a response cannot be parsed as JSON. Verification HTTP 422 is presented as an invalid/expired code rather than a service outage.

Only allowlisted diagnostic fields are retained: provider message/code, HTTP status, response MIME type, scrubbed request reference, known transport error code, operation, duration and timestamp. Secret values, phone numbers, OTPs, raw request/response bodies, stack traces and arbitrary headers are not stored in the diagnostic table. Messages are scrubbed and length limited, rendered using textContent, and available only through the existing authenticated admin history route. Diagnostics expire after 90 days or the latest 10,000 records, whichever is reached first; pruning runs when a provider call is recorded.

Calls request application/json explicitly. Existing send idempotency, rate limits and verification requirements remain in force; no automatic SMS retries are introduced. Logging failure does not turn a successful send into a retry. The previous response_unknown records do not contain raw provider responses and cannot be backfilled. A malformed phone number is rejected locally before a provider call. A syntactically valid but disconnected phone cannot be inferred from API acceptance; only explicit provider feedback can establish a delivery failure.

Tests use mocked responses only: 422 validation with sensitive echoed fields, non-JSON 503, network reset, timeout, wrong/expired verification followed by success, HTTP 200 rejection, malformed shape, local phone rejection, and idempotent reuse after an ambiguous send. No real SMS is sent by the test suite.

Provider reference: https://authentica.sa/en/otp-api-send-verify-code/
