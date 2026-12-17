# ShipChat Partner API — Integration Guide

هلا فيك في شيب شات 👋 — this guide is everything your app needs to let
your users order ShipChat waybills (بوليصات شحن) without leaving your
app. Your server talks to our API, your users pick a carrier and pay,
and the waybill (PDF + tracking number) is issued automatically the
moment payment is confirmed.

- **Base URL:** `https://shipchat.app/api/partner/v1`
- **Format:** JSON over HTTPS. Send `Content-Type: application/json`
  on every POST.
- **Prepaid only:** ShipChat has no cash-on-delivery. Every waybill is
  paid online first, then issued.

---

## 1. Authentication

Every request carries your partner API key in a header:

```http
X-API-Key: scp_YOUR_API_KEY
```

(or equivalently `Authorization: Bearer scp_YOUR_API_KEY`).

- The key is issued to you once by ShipChat. Store it in your secret
  manager — it is never shown again, and it identifies your account:
  **you only ever see your own orders.**
- Your account is pre-verified. There is **no OTP or per-order
  verification** for your users; the key *is* the verification.
- Keys can be disabled or rotated by ShipChat at any time; a rotated
  key invalidates the previous one immediately.
- Rate limit: 300 requests/minute per partner.

## 2. The end-to-end sequence

```
1. GET  /cities  +  GET /districts?cityId=…     (cache these)
2. POST /orders                                  → order in state "created"
3. POST /orders/{id}/carriers                    → carriers, cheapest first
4. POST /orders/{id}/payment  {courierPartnerId} → payment URL (Moyasar)
5. Send your user to the payment URL to pay
6. POST /orders/{id}/sync   (poll every ~30–60s) → state "shipped"
7. GET  /orders/{id}                             → tracking number
   GET  /orders/{id}/label                       → waybill PDF
```

The waybill is issued **only after the payment gateway confirms the
payment** — never on order creation. If the user abandons payment,
the order simply stays unpaid; do not create a second order for the
same shipment, reuse the same one.

## 3. Endpoints

### GET /cities
Saudi cities available for shipping.

```json
{ "ok": true, "data": [ { "id": 3, "name": "الرياض", "nameEn": "Riyadh" } ] }
```

### GET /districts?cityId={cityId}
Districts of one city. `cityId` must be an id from `/cities`.

```json
{ "ok": true, "data": [ { "id": 1, "name": "العمل", "nameEn": "Al Amal" } ] }
```

### GET /address/lookup?code={code}
Resolve a Saudi National Address short code (4 letters + 4 digits,
e.g. `RRRD2929`) to its registered city, district and street address.
An unregistered code returns `404 SHORT_CODE_NOT_FOUND`.

```json
{ "ok": true, "shortAddress": "RRRD2929",
  "city": { "id": 3, "name": "الرياض" }, "district": { "id": 1, "name": "العمل" },
  "address": "2929 …", "postalCode": "12345", "matched": true }
```

### POST /orders
Create an order. Send an `Idempotency-Key` header (16–80 chars:
letters, digits, `-`, `_`) with a unique value per shipment —
retrying with the same key and the same body returns the same order
instead of creating a duplicate; the same key with a different body
is rejected with `409 CONFLICT`. If you omit the header, the server
generates one for you (retries are then *not* idempotent).

```json
{
  "sender":    { "name": "Hesham", "phone": "0539005812", "cityId": 3, "districtId": 1 },
  "recipient": { "name": "Mohammed", "phone": "0550000000", "cityId": 2108, "districtId": 50,
                 "address": "Prince Sultan St, Building 5" },
  "itemDescription": "Clothes",
  "orderTotal": 200,
  "weightKg": 2,
  "noOfBox": 1,
  "shipmentType": "normal"
}
```

Field rules:

| Field | Rules |
|---|---|
| `sender.name`, `recipient.name` | 2–200 characters |
| `sender.phone`, `recipient.phone` | Saudi mobile: `05xxxxxxxx`, `9665xxxxxxxx`, `+9665xxxxxxxx`, or bare `5xxxxxxxx` |
| `sender.cityId` / `recipient.cityId` | id from `/cities` |
| `sender.districtId` / `recipient.districtId` | id from `/districts` for that city |
| `sender.address` | **Optional.** The sender drops the parcel at the carrier branch, so if omitted the sender district itself is used as the sender address. |
| `recipient.address` | Required (5–500 characters), unless `recipient.shortCode` resolves it |
| `sender.shortCode` / `recipient.shortCode` | Optional National Address short code; when it resolves, it fills city, district and street address |
| `itemDescription` | 3–200 characters |
| `orderTotal` | Shipment value in SAR, > 0 |
| `weightKg` | > 0, up to 30 |
| `noOfBox` | Integer 1–100, default 1 |
| `shipmentType` | `normal` (default), `cold`, or `quick`. Cold/quick have no carrier on some routes. |

Response (`201 Created`, or `200` on an idempotent replay):

```json
{ "ok": true, "reused": false,
  "order": { "id": "sh0000000123", "orderNumber": "sh0000000123",
             "state": "created", "stage": "awaiting_carrier_selection",
             "sender": { "…" }, "recipient": { "…" },
             "priceSar": null, "selectedCarrier": null,
             "labelUrl": null, "createdAt": "2026-12-17 09:00:00" } }
```

### POST /orders/{id}/carriers
Carrier quotes for the order — **only carriers enabled by ShipChat
Admin, at the Admin sale prices, cheapest first.** Quotes are stored
on the order for 15 minutes; the payment step binds to them.

```json
{ "ok": true, "couriers": [
  { "partnerId": 7, "id": 7, "name": "SMSA", "priceSar": 16.99,
    "regularPriceSar": 21, "days": 3, "deliveryTime": "3 days",
    "available": true, "service": { "…" } } ] }
```

If no enabled carrier serves the route you get `422 NO_CARRIERS`.

### POST /orders/{id}/payment
Body: `{ "courierPartnerId": 7 }` — the `partnerId` of the carrier
your user chose. Creates a Moyasar payment invoice and returns its
hosted payment URL (valid 30 minutes). Send your user to this URL;
after paying, Moyasar returns them to ShipChat — your signal is the
order state, via `/sync`.

```json
{ "ok": true,
  "payment": { "invoiceId": "…", "url": "https://checkout.moyasar.com/invoices/…",
               "status": "initiated", "amountFormat": "16.99 SAR", "canRetry": true },
  "order": { "state": "awaiting_payment", "…" } }
```

Calling it again for the same order returns the same live invoice
(or `{ "alreadyPaid": true }` / `{ "alreadyShipped": true }` when
applicable) — it never double-charges.

### POST /orders/{id}/sync
Refresh the order from the payment gateway and, when payment is
confirmed, issue the waybill. Poll this every 30–60 seconds after
sending the user to pay, until `order.state` becomes `shipped` (or a
failure state). Response: `{ "ok": true, "order": { … } }`.

### GET /orders/{id}
Full order view: parties, shipment fields, `state`/`stage`,
`payment.state`, `shipping.trackingId` and `shipping.status` once
issued, `selectedCarrier`, `priceSar`, and `labelUrl` once the
waybill exists.

### GET /orders?page=1
Your orders only, newest first, 50 per page:
`{ "ok": true, "page": 1, "total": 3, "orders": [ … ] }`.

### GET /orders/{id}/label
The waybill PDF (`Content-Type: application/pdf`) once issued.
Before issuance: `404 LABEL_NOT_READY`.

## 4. Order states

`state` is the platform state; `stage` is the simplified partner
view of it.

| stage | meaning |
|---|---|
| `creating` | order is being created with the carrier network |
| `creation_failed` | creation was rejected; create a new order |
| `awaiting_carrier_selection` | ready — fetch carriers |
| `awaiting_payment` | payment invoice created / payment pending |
| `payment_failed` / `payment_expired` | payment attempt ended; call `/payment` again on the same order for a fresh invoice |
| `processing` | paid — waybill issuance in progress |
| `shipped` | waybill issued; tracking number and label available |
| `review` | anything else — the order needs ShipChat support; show the order number to the user |

## 5. Errors

Every error has the same shape:

```json
{ "ok": false, "error": { "code": "VALIDATION_ERROR",
                          "message": "recipient.phone must be a Saudi mobile…",
                          "field": "recipient.phone" } }
```

`field` is present on validation errors and names the exact input to
fix (dot path, e.g. `sender.cityId`).

| HTTP | code | meaning |
|---|---|---|
| 400 | `VALIDATION_ERROR` | bad input; `error.field` names it |
| 401 | `UNAUTHORIZED` | no API key sent |
| 401 | `INVALID_API_KEY` | key not recognized |
| 401 | `PARTNER_DISABLED` | partner account disabled — contact ShipChat |
| 404 | `NOT_FOUND` | order does not exist **or belongs to another partner** |
| 404 | `SHORT_CODE_NOT_FOUND` | short address code not registered |
| 404 | `LABEL_NOT_READY` | waybill not issued yet |
| 409 | `CONFLICT` | e.g. idempotency key reused with different data |
| 409 | `ORDER_NOT_READY` | carriers/payment requested before the order is ready |
| 422 | `NO_CARRIERS` | no enabled carrier serves this route |
| 429 | `RATE_LIMITED` | slow down; respect `Retry-After` |
| 502 | `PROVIDER_ERROR` | shipping/payment provider hiccup; retry later |
| 503 | `SERVICE_UNAVAILABLE` | platform not ready; retry later |

## 6. Test mode

While ShipChat runs in test mode, your key works against the test
environment end to end — catalog, order creation, carrier quotes and
payment invoices are all real API calls with test payment
credentials, so you can integrate and rehearse the full flow
(create → carriers → payment page → sync → label) without real
money. The same key format and endpoints are used in live mode.

## 7. Notes & roadmap

- All prices in responses are final customer prices in SAR. Never
  cache carrier prices across orders — always read them from the
  carriers call for that order.
- City/district catalogs change rarely; cache them for a few hours.
- **Coming later (not in v1):** a prepaid partner wallet (top up a
  balance, waybills deduct per order, no per-order payment page).
  V1 uses the per-order payment link described above.
