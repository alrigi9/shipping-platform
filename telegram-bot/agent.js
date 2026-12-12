'use strict';
// Gemini agent: reads the customer's free-text message, extracts shipment
// fields, and writes the next reply in Saudi Arabic. One call does both
// (extraction + reply) so a conversation costs about one request per
// customer message.
//
// Rules the agent must never break (enforced in the prompt AND in code):
// - Prices come from the ShipChat backend only. The agent never states,
//   guesses, or confirms a price.
// - No COD, prepaid only, individuals only.
// - Saudi cities only; the bot resolves names against the server catalog.
// - The agent extracts field VALUES; the bot validates and resolves them.
//
// Extraction is layered: the model is the primary extractor, and the
// deterministic extraction module (extraction.js) fills whatever the
// model missed — so a long multi-line message is never discarded whole
// when the model returns unparseable JSON or a transient error. The
// reply is always built from the real stored fields, never from the
// model's free-form text.
const fs = require('fs');
const path = require('path');
const { FIELD_GROUPS } = require('./session');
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

const GEMINI_API_BASE = 'https://generativelanguage.googleapis.com';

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
7. ردك دائمًا بصيغة JSON فقط، بدون أي نص خارج JSON.
8. اجمع البيانات بالترتيب: اسم المستلم وجواله، ثم مدينته، ثم حيه، ثم عنوانه؛ بعدها المرسل بنفس الترتيب، ثم تفاصيل الشحنة. البرنامج يسأل عن خطوة واحدة ويعرض أزرارها. لا تفترض أن الاسم غير الموصوف يخص المرسل؛ اتبع المجموعة المطلوبة الآن.
9. افهم البيانات المجمعة سواء كانت في سطر واحد أو أسطر متعددة. عند طلب بيانات المستلم، «سالم 0551111111 الملقا شارع الملك خالد» تعني recipientName=سالم وrecipientPhone=0551111111 وdistrict=الملقا وaddress=شارع الملك خالد، ولا تعدّل بيانات المرسل. لا تضع أرقام مزود الشحن في أي حقل.
10. عنوان المرسل التفصيلي (senderAddress) اختياري وليس إلزاميًا: المرسل يسلّم شحنته بنفسه لفرع شركة الشحن، فإذا عُرفت مدينة المرسل وحيّه لا تطلب شارعه أو مبناه أبدًا. وإذا كتب العميل للمستلم اسم حي غير موجود بقائمة المدينة، استخرجه مثل ما كتبه ولا تطلب حيًّا آخر — النظام يكمّل تلقائيًا بالعنوان المكتوب كاملًا.

صيغة الرد (JSON فقط):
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

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function buildContents(history, messageText, currentFields, group, creatorRole) {
  const creator = creatorRole==='broker' ? 'وسيط شحن (حسابه مستقل عن المرسل والمستلم؛ لا تضع بياناته ضمن أي منهما)' : creatorRole==='sender' ? 'المرسل' : creatorRole==='recipient' ? 'المستلم' : 'غير محدد';
  const context = `صاحب الطلب هو: ${creator}. عبارات اسمي وجوالي وعنواني تخص صاحب الطلب، ولا تغيّر جهة استلام الطرد من المرسل.\nالمجموعة المطلوبة الآن: ${group || 'استخرج التعديلات الصريحة فقط'}.\nالبيانات المجمعة حتى الآن (لا تسأل عنها مجددًا): ${JSON.stringify(currentFields)}`;
  const parts = [{ text: `${SYSTEM_PROMPT}\n\n${context}` }];
  for (const turn of history.slice(-10)) {
    parts.push({ text: `${turn.role === 'user' ? 'العميل' : 'المساعد'}: ${turn.text}` });
  }
  parts.push({ text: `العميل: ${messageText}` });
  return [{ role: 'user', parts }];
}

function normalizeDigits(value) {
  return String(value ?? '')
    .replace(/[٠-٩]/g, digit => String(digit.charCodeAt(0) - 0x0660))
    .replace(/[۰-۹]/g, digit => String(digit.charCodeAt(0) - 0x06f0))
    .replace(/٫/g, '.').replace(/٬/g, '');
}

// Field-level validation of what the model extracted. Anything invalid is
// dropped (never stored) so the bot asks the customer again instead of
// sending bad data to the server.
function sanitizeFields(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  const str = (v, max = 200) => (typeof v === 'string' && v.trim().length > 0 && v.trim().length <= max ? v.trim() : undefined);
  const phone = (v) => {
    const p = normalizeDigits(v).replace(/[\s-]/g, '');
    // A bare 9-digit mobile (5xxxxxxxx, no leading 0 / country code — the
    // shape store order exports use) is the same number with the 0 dropped.
    const normalized = p.startsWith('+966') ? '0' + p.slice(4) : p.startsWith('966') ? '0' + p.slice(3) : /^5\d{8}$/.test(p) ? '0' + p : p;
    return /^05\d{8}$/.test(normalized) ? normalized : undefined;
  };
  const num = (v, min, max) => {
    if (v == null || typeof v === 'boolean' || (typeof v !== 'number' && typeof v !== 'string')) return undefined;
    const n = typeof v === 'string' ? Number(normalizeDigits(v).replace(/,/g, '.')) : v;
    return Number.isFinite(n) && n >= min && n <= max ? n : undefined;
  };
  const shortCode = (v) => {
    const c = normalizeDigits(v).trim().toUpperCase().replace(/[\s-]/g, '');
    return /^[A-Z]{4}\d{4}$/.test(c) ? c : undefined;
  };

  const set = (key, value) => { if (value !== undefined) out[key] = value; };
  set('senderName', str(raw.senderName));
  set('senderPhone', phone(raw.senderPhone));
  set('senderCity', str(raw.senderCity, 80));
  set('senderDistrict', str(raw.senderDistrict, 80));
  set('senderAddress', str(raw.senderAddress, 500));
  set('senderShortCode', shortCode(raw.senderShortCode));
  set('recipientName', str(raw.recipientName));
  set('recipientPhone', phone(raw.recipientPhone));
  set('city', str(raw.city, 80));
  set('district', str(raw.district, 80));
  set('address', str(raw.address, 500));
  set('shortCode', shortCode(raw.shortCode));
  set('itemDescription', str(raw.itemDescription));
  set('orderTotal', num(raw.orderTotal, 1, 1_000_000));
  set('weightKg', num(raw.weightKg, 0.1, 30));
  if (raw.noOfBox !== undefined) {
    const n = num(raw.noOfBox, 1, 100);
    if (n !== undefined && Number.isInteger(n)) out.noOfBox = n;
  }
  if (['normal', 'cold', 'quick'].includes(raw.shipmentType)) out.shipmentType = raw.shipmentType;
  return out;
}

class GeminiAgent {
  constructor(apiKey, model, fetchImpl = fetch) {
    if (!apiKey) throw new Error('Gemini API key is required.');
    this.apiKey = apiKey;
    this.model = model;
    this.fetch = fetchImpl;
  }

  // One model call with a single retry (~500 ms) on transport error,
  // non-OK response, or empty text. A parse failure is not retried —
  // the deterministic fallback covers extraction. Returns the parsed
  // model reply ({fields, reply, wantsCancel}) or null when the model
  // is unreachable.
  async callModel(messageText, history, currentFields, group, creatorRole) {
    const url = `${GEMINI_API_BASE}/v1beta/models/${this.model}:generateContent`;
    for (let attempt = 0; attempt < 2; attempt++) {
      let res;
      try {
        res = await this.fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-goog-api-key': this.apiKey },
          body: JSON.stringify({
            contents: buildContents(history, normalizeDigits(messageText), currentFields, group, creatorRole),
            generationConfig: { temperature: 0.2, responseMimeType: 'application/json' },
          }),
          signal: AbortSignal.timeout(30_000),
        });
      } catch {
        if (attempt === 0) { await sleep(500); continue; }
        return null;
      }
      const json = await res.json().catch(() => null);
      const text = json?.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join('') || '';
      if (!res.ok || !text) {
        if (attempt === 0) { await sleep(500); continue; }
        return null;
      }
      const parsed = parseJsonReply(text);
      if (!parsed || typeof parsed.reply !== 'string') {
        return { fields: {}, reply: '', wantsCancel: false };
      }
      return {
        fields: sanitizeFields(applyAliases(parsed.fields)),
        reply: parsed.reply.trim().slice(0, 1000),
        wantsCancel: parsed.wantsCancel === true,
      };
    }
    return null;
  }

  // One agent turn. Returns {fields, reply, wantsCancel}. The model is
  // the primary extractor; the deterministic extraction fills whatever
  // it missed (model wins on conflict), and the reply is built from the
  // real stored fields — so the conversation continues with a specific
  // missing-field question even when the model is down or its reply is
  // unparseable.
  async respond(messageText, history, currentFields, group, creatorRole) {
    const model = await this.callModel(messageText, history, currentFields, group, creatorRole);
    const extractionText=creatorRole==='recipient' ? messageText.replace(/اسمي/g,'اسم المستلم').replace(/و?جوالي/g,'جوال المستلم').replace(/و?عنواني/g,'عنوان المستلم') : messageText;
    const fallback = extractFieldsFromText(extractionText);
    const contextual = extractFromQuestionContext(messageText, history, currentFields || {});
    // Model wins; deterministic extraction fills what the model missed.
    // sanitizeFields converts the deterministic string values (weight,
    // value, boxes) to numbers and drops anything invalid.
    const fields = sanitizeFields({ ...fallback, ...contextual, ...(model ? applyAliases(model.fields) : {}) });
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
  }
}

module.exports = { GeminiAgent, SYSTEM_PROMPT, parseJsonReply, sanitizeFields, buildContents, normalizeDigits, loadSystemPrompt };
