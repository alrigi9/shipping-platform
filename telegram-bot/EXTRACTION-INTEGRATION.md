# Wiring extraction.js into the 3463189 bot — integration guide

## Status

DONE (2026-12-09, coordinator run — user approved processing 3463189):

- `telegram-bot/agent.js` — loads `SYSTEM_PROMPT.md` at startup with
  the embedded fallback; `parseJsonReply` imported from
  `extraction.js`; `respond()` split into `callModel()` (one retry on
  transport/non-OK/empty) + merge of model + deterministic +
  contextual fields with code-built replies and `guardReply`.
- `telegram-bot/test/agent.test.js` — the two regression tests below
  added (long message with broken model; guide-loads test).
- Full suite after wiring: **50/50 passing** (27 original + 8 from
  3463189 + 13 extraction + 2 new agent tests).
- Live-verify the regression message with the loaded guide via the
  Gemini helper (model `gemini-3.5-flash-lite`): PASS — all 12 fields
  extracted, reply asks only for sender district and address.

One deliberate deviation from the steps below: `respond()` runs the
merged fields through `sanitizeFields` (the guide snippet merged raw
strings). The deterministic extractor returns weight/value/boxes as
strings, and the regression tests assert numbers (`weightKg: 2`,
`orderTotal: 200`); sanitizing in `respond()` makes the agent's
contract numeric and consistent with what `bot.js` does anyway.
`bot.js` still sanitizes again — harmless.

Task 2 additions (same run, after the wiring): payment-received
acknowledgement, payment refresh button, OTP resend button, and
pending-payment persistence across restarts (see
`pendingPayments.js`). Suite after those: **61/61 passing**.

Upload to GitHub: `telegram-bot/extraction.js`,
`telegram-bot/test/extraction.test.js`, `telegram-bot/SYSTEM_PROMPT.md`
(new), `telegram-bot/pendingPayments.js` (new),
`telegram-bot/test/pendingPayments.test.js` (new), plus the modified
`telegram-bot/agent.js`, `telegram-bot/bot.js`,
`telegram-bot/session.js`, `telegram-bot/test/agent.test.js`,
`telegram-bot/test/bot.integration.test.js`,
`telegram-bot/test/session.test.js`, `telegram-bot/README.md`, and this
guide. Do not deploy from here; the programmer deploys (pull + restart
the systemd service). The runtime file `pending-payments.json` is
created by the bot on first use — it must NOT be committed.

## 0. Base

Take `telegram-bot/agent.js`, `bot.js`, `session.js`,
`test/agent.test.js`, `test/bot.integration.test.js` exactly as in
commit `3463189`. The other bot files are unchanged from the earlier
upload. Add the three files listed above (they are already in this
folder).

## 1. agent.js — load SYSTEM_PROMPT.md at startup

Replace the inline ``const SYSTEM_PROMPT = `...` `` with a file load
plus a compact embedded fallback. The fallback matters because
`SYSTEM_PROMPT.md` is not on GitHub yet — until it is uploaded, the
deployed bot keeps working on the fallback instead of crashing.

```js
const fs = require('fs');
const path = require('path');

// Compact fallback, used only if SYSTEM_PROMPT.md cannot be read.
// It preserves the exact JSON contract the code parses.
const FALLBACK_SYSTEM_PROMPT = `أنت مساعد شيب شات (ShipChat) في تيلجرام، تتكلم باللهجة السعودية وبأسلوب ودود ومختصر. مهمتك تجميع بيانات شحنة واحدة من العميل.

الحقول المطلوبة (استخرج ما يقوله العميل فقط، ولا تخترع شيئًا):
- senderName: اسم المرسل. senderPhone: جوال المرسل (05xxxxxxxx، عشرة أرقام).
- senderCity: مدينة المرسل. senderDistrict: حي المرسل. senderAddress: عنوان المرسل.
- senderShortCode: العنوان الوطني المختصر للمرسل إن ذكره.
- recipientName: اسم المستلم. recipientPhone: جوال المستلم.
- city: مدينة الوصول. district: حي الوصول. address: عنوان الوصول. shortCode: العنوان الوطني المختصر للمستلم إن ذكره.
- itemDescription: وصف الشحنة. orderTotal: قيمة الشحنة بالريال (رقم فقط). weightKg: وزن الشحنة بالكيلو (رقم فقط).
- noOfBox: عدد الصناديق (الافتراضي 1). shipmentType: نوع الشحنة — normal أو cold أو quick (الافتراضي normal).

قواعد صارمة:
1. الزبون قد يرسل كل البيانات في رسالة واحدة طويلة متعددة الأسطر — استخرج من كل سطر على حدة ولا تتجاهل أي سطر.
2. لا تقل أبداً "ما فهمت رسالتك" أو "ممكن توضح أكثر" إذا استخرجت أي حقل من الرسالة. اسأل عن الناقص فقط وسمِّه بالاسم.
3. أنت تستخرج البيانات فقط؛ لا تنشئ طلبًا ولا تعتمد شحنة ولا ترسل رابط دفع. لا تقل إن أي إجراء تم؛ البرنامج يعرض التأكيد والشركات والدفع بعد التحقق من الحقول.
4. لا تذكر أي سعر شحن أبدًا ولا تخمنه ولا تؤكده. أسعار الشركات تظهر للعميل لاحقًا من النظام.
5. الدفع مسبق فقط، لا يوجد دفع عند الاستلام (COD). الشحن داخل السعودية فقط.
6. حوّل الأرقام العربية مثل ١٠٠ و٥ إلى أرقام JSON مثل 100 و5. لا تعتبر سؤال العميل اسمًا أو عنوانًا.
7. ردك دائمًا بصيغة JSON فقط، بدون أي نص خارج JSON:
{"fields": {"senderName": "...", "weightKg": 2}, "reply": "نص ردك القصير باللهجة السعودية", "wantsCancel": false}
- ضع في fields فقط الحقول التي ذكرها العميل في هذه الرسالة (أو صححها)، ولا تضع حقلًا لم يذكره.
- wantsCancel يكون true فقط إذا طلب العميل إلغاء الطلب صراحة.
- إذا لم يذكر العميل أي حقل جديد، اجعل fields كائنًا فارغًا {}.
`;

function loadSystemPrompt() {
  try {
    const text = fs.readFileSync(path.join(__dirname, 'SYSTEM_PROMPT.md'), 'utf8');
    if (text && text.trim().length > 100) return text;
  } catch {
    // Missing guide file: fall back to the embedded prompt (same contract).
    console.warn('[agent] SYSTEM_PROMPT.md not readable, using embedded fallback prompt');
  }
  return FALLBACK_SYSTEM_PROMPT;
}

const SYSTEM_PROMPT = loadSystemPrompt();
```

Export `loadSystemPrompt` and `SYSTEM_PROMPT` (they are already exported).
Keep `agent.js`'s own `normalizeDigits` — `extraction.js` has its own
copy only so the module is standalone.

## 2. agent.js — lenient parsing + deterministic extraction

Delete the local `parseJsonReply` and import the strict superset from
`extraction.js` (all existing parse tests still pass, plus repair and
salvage):

```js
const {
  parseJsonReply,
  extractFieldsFromText,
  extractFromQuestionContext,
  applyAliases,
  missingRequiredFields,
  buildMissingQuestion,
  buildFirstGroupQuestion,
  guardReply,
} = require('./extraction');
```

In `respond()`, after the model call, merge model fields with the
deterministic ones (model wins) and build the reply from the real
stored fields:

```js
const model = await this.callModel(messageText, history, currentFields);
const fallback = extractFieldsFromText(messageText);
const contextual = extractFromQuestionContext(messageText, history, currentFields || {});
// Model wins; deterministic extraction fills what the model missed.
const fields = { ...fallback, ...contextual, ...(model ? applyAliases(model.fields) : {}) };
const merged = { ...(currentFields || {}), ...fields };
const missing = missingRequiredFields(merged);
if (model && model.wantsCancel) {
  return { fields, reply: 'تم إلغاء الطلب. أرسل /start متى ما احتجت 🙂', wantsCancel: true };
}
let reply;
if (missing.length === 0) {
  reply = (model && model.reply) ? model.reply : 'البيانات كاملة، بعرضها لك للتأكيد.';
} else if (Object.keys(fields).length === 0
  && missingRequiredFields(currentFields || {}).length === FIELD_GROUPS.flatMap((g) => g.fields).length) {
  // Nothing extracted and nothing known yet: greet and ask the first group by name.
  reply = buildFirstGroupQuestion(missing, merged);
} else {
  reply = buildMissingQuestion(missing, merged);
}
return { fields, reply: guardReply(reply, merged), wantsCancel: false };
```

In `callModel`, add one retry (~500 ms) on transport error, non-OK
response, or empty text. On a parse failure return
`{ fields: {}, reply: '', wantsCancel: false }` without retrying — the
deterministic fallback covers extraction.

Note: `bot.js` (3463189) ignores the model's reply and builds its own
via `promptMissing`; `respond()`'s reply is kept for the agent tests
and as defence in depth.

## 3. bot.js — no change needed

`handleCollecting` already calls `agent.respond` and `promptMissing`
(specific missing fields from stored state). The deterministic
extraction flows through `respond()`. The `send()` history recording
(3463189) is what lets `extractFromQuestionContext` see the bot's last
question — that is what fixes the bare single-word name ("أحمد") case.

## 4. Tests to add (test/agent.test.js)

```js
// The exact message that failed live on 2026-12-09 (verbatim).
const REGRESSION_MESSAGE = 'هلا أبغى أشحن طرد من الرياض لجدة\n'
  + 'الطرد ملابس، وزنه 2 كيلو، وقيمته 200 ريال\n'
  + 'المستلم: محمد، جواله 0550000000\n'
  + 'عنوانه: جدة، حي الروضة، شارع الأمير سلطان، عمارة 5\n'
  + 'وأنا المرسل: هشام، جوالي 0539005812\n'
  + 'الشحنة عادية مو مبردة';

test('regression: long multi-line message extracts all fields even when the model reply is unparseable', async () => {
  const brokenFetch = async () => ({
    ok: true,
    json: async () => ({
      candidates: [{ content: { parts: [{ text: 'عذراً، لم أفهم رسالتك.' }] } }],
    }),
  });
  const agent = new GeminiAgent('test-key', 'gemini-3.5-flash-lite', brokenFetch);
  const res = await agent.respond(REGRESSION_MESSAGE, [], {});
  assert.equal(res.fields.senderName, 'هشام');
  assert.equal(res.fields.senderPhone, '0539005812');
  assert.equal(res.fields.senderCity, 'الرياض');
  assert.equal(res.fields.recipientName, 'محمد');
  assert.equal(res.fields.recipientPhone, '0550000000');
  assert.equal(res.fields.city, 'جدة');
  assert.equal(res.fields.district, 'الروضة');
  assert.equal(res.fields.address, 'شارع الأمير سلطان، عمارة 5');
  assert.equal(res.fields.itemDescription, 'ملابس');
  assert.equal(res.fields.orderTotal, 200);
  assert.equal(res.fields.weightKg, 2);
  assert.equal(res.fields.shipmentType, 'normal');
  assert.equal(res.fields.senderDistrict, undefined);
  assert.equal(res.fields.senderAddress, undefined);
  assert.match(res.reply, /حي المرسل/);
  assert.match(res.reply, /عنوان المرسل/);
  assert.doesNotMatch(res.reply, /ما فهمت|وضح أكثر|تعيدها/);
  assert.equal(res.wantsCancel, false);
});

test('the agent loads SYSTEM_PROMPT.md and never answers a complete message with "ما فهمت"', async () => {
  const { loadSystemPrompt } = require('../agent');
  const guide = loadSystemPrompt();
  assert.match(guide, /شيب شات/);
  assert.match(guide, /لا تقل أبداً "ما فهمت رسالتك"/);
  const brokenFetch = async () => ({
    ok: true,
    json: async () => ({ candidates: [{ content: { parts: [{ text: 'not json at all' }] } }] }),
  });
  const agent = new GeminiAgent('test-key', 'gemini-3.5-flash-lite', brokenFetch);
  const res = await agent.respond(REGRESSION_MESSAGE, [], {});
  assert.ok(Object.keys(res.fields).length >= 10, 'most fields extracted without the model');
  assert.doesNotMatch(res.reply, /ما فهمت|وضح أكثر/);
});
```

## 5. Verify

- Run the full suite with the glob form (the directory form fails on
  this Node version — it tries to load the directory as a module):
  `node --test telegram-bot/test/*.test.js`
  Expected when wired: 50 tests passing — 27 original + 8 from 3463189
  + 13 extraction + 2 new agent tests. (After the Task 2 additions the
  suite is 61 tests; see the Status section above.)
- Upload to GitHub: `telegram-bot/extraction.js`,
  `telegram-bot/test/extraction.test.js`, `telegram-bot/SYSTEM_PROMPT.md`
  (new), plus the modified `telegram-bot/agent.js` and
  `telegram-bot/test/agent.test.js`. Do not deploy from here; the
  programmer deploys.
