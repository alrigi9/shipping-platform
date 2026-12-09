'use strict';
// Regression tests for the deterministic extraction layer
// (telegram-bot/extraction.js).
//
// These tests need no network, no credentials, and no model: they run
// the code paths that must save a message even when Gemini returns
// unparseable JSON or a transient error. The live failure they cover:
// the user sent one long multi-line message with every field, the model
// failed, and the bot answered "ما قدرت أفهم رسالتك" although nothing
// was actually missing except the sender district and address.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  normalizeDigits,
  parseJsonReply,
  applyAliases,
  extractFieldsFromText,
  extractFromQuestionContext,
  missingRequiredFields,
  buildMissingQuestion,
  buildFirstGroupQuestion,
  guardReply,
} = require('../extraction');

// The exact message that failed live on 2026-12-09 (verbatim).
const REGRESSION_MESSAGE = 'هلا أبغى أشحن طرد من الرياض لجدة\n'
  + 'الطرد ملابس، وزنه 2 كيلو، وقيمته 200 ريال\n'
  + 'المستلم: محمد، جواله 0550000000\n'
  + 'عنوانه: جدة، حي الروضة، شارع الأمير سلطان، عمارة 5\n'
  + 'وأنا المرسل: هشام، جوالي 0539005812\n'
  + 'الشحنة عادية مو مبردة';

test('regression: long multi-line message extracts every field it contains', () => {
  const f = extractFieldsFromText(REGRESSION_MESSAGE);
  assert.equal(f.senderCity, 'الرياض');
  assert.equal(f.city, 'جدة');
  assert.equal(f.district, 'الروضة');
  assert.equal(f.address, 'شارع الأمير سلطان، عمارة 5');
  assert.equal(f.recipientName, 'محمد');
  assert.equal(f.recipientPhone, '0550000000');
  assert.equal(f.senderName, 'هشام');
  assert.equal(f.senderPhone, '0539005812');
  assert.equal(f.itemDescription, 'ملابس');
  assert.equal(f.orderTotal, '200');
  assert.equal(f.weightKg, '2');
  assert.equal(f.shipmentType, 'normal');
  // Genuinely absent from the message (only "من الرياض"): these two
  // must stay empty so the bot asks for exactly them, by name.
  assert.equal(f.senderDistrict, undefined);
  assert.equal(f.senderAddress, undefined);
});

test('missing fields are asked for by name — only the two that are really missing', () => {
  const fields = {
    senderName: 'هشام', senderPhone: '0539005812', senderCity: 'الرياض',
    senderDistrict: '', senderAddress: '',
    recipientName: 'محمد', recipientPhone: '0550000000', city: 'جدة',
    district: 'الروضة', address: 'شارع الأمير سلطان، عمارة 5',
    itemDescription: 'ملابس', orderTotal: 200, weightKg: 2, shipmentType: 'normal',
  };
  assert.deepEqual(missingRequiredFields(fields), ['senderDistrict', 'senderAddress']);
  const q = buildMissingQuestion(missingRequiredFields(fields), fields);
  assert.match(q, /حي المرسل/);
  assert.match(q, /عنوان المرسل/);
  assert.doesNotMatch(q, /المستلم|قيمة الشحنة|الوزن|جوال/);
  assert.doesNotMatch(q, /ما فهمت|وضح أكثر/);
});

test('welcome example: one-line message with cities, districts, weight and value', () => {
  const f = extractFieldsFromText(
    'أبغى أشحن ملابس من الرياض حي النرجس لجدة حي الروضة، الوزن 2 كيلو، وقيمتها 200 ريال',
  );
  assert.equal(f.senderCity, 'الرياض');
  assert.equal(f.senderDistrict, 'النرجس');
  assert.equal(f.city, 'جدة');
  assert.equal(f.district, 'الروضة');
  assert.equal(f.weightKg, '2');
  assert.equal(f.orderTotal, '200');
  assert.equal(f.itemDescription, 'ملابس');
});

test('Arabic-Indic digits are normalized before extraction', () => {
  assert.equal(normalizeDigits('١٠٠ ٥ ۲٫۵'), '100 5 2.5');
  const f = extractFieldsFromText('الوزن ٢ كيلو وقيمتها ٢٠٠ ريال');
  assert.equal(f.weightKg, '2');
  assert.equal(f.orderTotal, '200');
});

test('shipment type: negated cold is normal, cold and quick are detected', () => {
  assert.equal(extractFieldsFromText('الشحنة عادية مو مبردة').shipmentType, 'normal');
  assert.equal(extractFieldsFromText('الشحنة مبردة ثلاجة').shipmentType, 'cold');
  assert.equal(extractFieldsFromText('أبغى شحن سريع مستعجل').shipmentType, 'quick');
});

test('multi-line Arabic amounts: weight and value extract without the model', () => {
  const f = extractFieldsFromText('شنطه\n١٠٠ ريال\n٥ كيلو');
  assert.equal(f.weightKg, '5');
  assert.equal(f.orderTotal, '100');
});

test('a bare single-word name is accepted after the bot asks for it (no retype request)', () => {
  const history = [
    { role: 'user', text: 'أبغى أشحن شنطة' },
    { role: 'assistant', text: 'تمام، وش اسم المرسل؟' },
  ];
  assert.deepEqual(
    extractFromQuestionContext('أحمد', history, { senderName: '' }),
    { senderName: 'أحمد' },
  );
  // Same, with the bot's own promptMissing wording (one group at a time).
  const history2 = [
    { role: 'assistant', text: 'باقي بيانات المرسل: اسم المرسل، جوال المرسل، مدينة المرسل، حي المرسل، وعنوان المرسل.\nأرسلها هنا، وبعد اكتمال البيانات أعرض لك ملخص التأكيد.' },
  ];
  assert.deepEqual(
    extractFromQuestionContext('أحمد', history2, { senderName: '' }),
    { senderName: 'أحمد' },
  );
  assert.deepEqual(
    extractFromQuestionContext('0550000000', history2, { senderName: 'أحمد', senderPhone: '' }),
    { senderPhone: '0550000000' },
  );
});

test('parseJsonReply repairs trailing commas and unescaped newlines', () => {
  const withComma = parseJsonReply('{"fields": {"weightKg": 2,}, "reply": "تمام", "wantsCancel": false}');
  assert.equal(withComma.fields.weightKg, 2);
  const withNewline = parseJsonReply('{"fields": {"weightKg": 2}, "reply": "سطر أول\nسطر ثاني", "wantsCancel": false}');
  assert.match(withNewline.reply, /سطر أول/);
  assert.match(withNewline.reply, /سطر ثاني/);
});

test('parseJsonReply salvages fields from truncated JSON and accepts a bare fields object', () => {
  const truncated = parseJsonReply('{"fields": {"weightKg": 2, "itemDescription": "ملابس"');
  assert.equal(truncated.fields.weightKg, 2);
  assert.equal(truncated.fields.itemDescription, 'ملابس');
  const bare = parseJsonReply('{"senderName": "هشام", "weightKg": 2}');
  assert.equal(bare.fields.senderName, 'هشام');
  assert.equal(bare.fields.weightKg, 2);
  const prose = parseJsonReply('إليك البيانات: {"fields": {"weightKg": 2}, "reply": "تمام"} شكرًا');
  assert.equal(prose.fields.weightKg, 2);
  assert.equal(parseJsonReply('أهلاً بك!'), null);
  assert.equal(parseJsonReply(''), null);
});

test('old guide field names are translated to the code names; canonical names win', () => {
  assert.deepEqual(
    applyAliases({ fromCity: 'الرياض', toCity: 'جدة', receiverName: 'محمد', itemValue: 200, type: 'normal' }),
    { senderCity: 'الرياض', city: 'جدة', recipientName: 'محمد', orderTotal: 200, shipmentType: 'normal' },
  );
  assert.deepEqual(applyAliases({ fromCity: 'مكة', senderCity: 'الرياض' }), { senderCity: 'الرياض' });
});

test('guardReply rewrites hallucinated order/payment claims', () => {
  const fields = { senderName: 'أحمد', senderCity: 'الرياض' };
  const bad = guardReply(
    'أهلين يا أحمد! تم اعتماد طلبك وتجهيز الشحنة. تلقى الرابط في رسالة نصية من النظام.',
    fields,
  );
  assert.doesNotMatch(bad, /تم اعتماد|تم تجهيز|رسالة نصية|النظام|الرابط في/);
  assert.match(bad, /حي المرسل|عنوان المرسل|جوال المرسل/);
  const good = guardReply('تمام، سجلت الرياض لجدة، 2 كيلو.', fields);
  assert.equal(good, 'تمام، سجلت الرياض لجدة، 2 كيلو.');
});

test('fresh conversation: the greeting asks the first group by name, never "ما فهمت"', () => {
  const q = buildFirstGroupQuestion(missingRequiredFields({}), {});
  assert.match(q, /بيانات المستلم/);
  assert.match(q, /الاسم/);
  assert.doesNotMatch(q, /ما فهمت|وضح أكثر/);
});

test('SYSTEM_PROMPT.md section 12 matches the code field names (no old aliases, no prices)', () => {
  const guide = fs.readFileSync(path.join(__dirname, '..', 'SYSTEM_PROMPT.md'), 'utf8');
  assert.match(guide, /"fields": \{.*"reply":.*"wantsCancel": false\}/s);
  for (const name of ['senderCity', 'senderDistrict', 'senderAddress', 'recipientName', 'recipientPhone', 'orderTotal', 'shipmentType']) {
    assert.ok(guide.includes(name), `guide mentions ${name}`);
  }
  assert.doesNotMatch(guide, /fromCity|toCity|receiverName|itemValue/);
  assert.doesNotMatch(guide, /16\.99|13\.99|9 أرقام/);
});
