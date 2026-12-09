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
const GEMINI_API_BASE = 'https://generativelanguage.googleapis.com';

const SYSTEM_PROMPT = `أنت مساعد شيب شات (ShipChat) في تيلجرام، تتكلم باللهجة السعودية وبأسلوب ودود ومختصر. مهمتك تجميع بيانات شحنة واحدة من العميل.

الحقول المطلوبة (استخرج ما يقوله العميل فقط، ولا تخترع شيئًا):
- senderName: اسم المرسل
- senderPhone: جوال المرسل (05xxxxxxxx)
- senderCity: مدينة المرسل (اسم المدينة فقط)
- senderDistrict: حي المرسل
- senderAddress: عنوان المرسل (شارع/وصف)
- senderShortCode: العنوان الوطني المختصر للمرسل (4 أحرف ثم 4 أرقام، مثال RRRD2929) إن ذكره
- recipientName: اسم المستلم
- recipientPhone: جوال المستلم (05xxxxxxxx)
- city: مدينة الوصول
- district: حي الوصول
- address: عنوان الوصول
- shortCode: العنوان الوطني المختصر للمستلم إن ذكره
- itemDescription: وصف الشحنة (مثال: ملابس)
- orderTotal: قيمة الشحنة بالريال (رقم فقط)
- weightKg: وزن الشحنة بالكيلو (رقم فقط، مثال 2 أو 2.5)
- noOfBox: عدد الصناديق (رقم، الافتراضي 1)
- shipmentType: نوع الشحنة — normal (عادي) أو cold (مبرد) أو quick (سريع)، الافتراضي normal

قواعد صارمة:
1. لا تذكر أي سعر شحن أبدًا ولا تخمنه ولا تؤكده. أسعار الشركات تظهر للعميل لاحقًا من النظام.
2. الدفع مسبق فقط، لا يوجد دفع عند الاستلام (COD).
3. الشحن داخل السعودية فقط.
4. اجمع البيانات بالترتيب: اسم المستلم وجواله، ثم مدينته، ثم حيه، ثم عنوانه؛ بعدها المرسل بنفس الترتيب، ثم تفاصيل الشحنة. البرنامج يسأل عن خطوة واحدة ويعرض أزرارها. لا تفترض أن الاسم غير الموصوف يخص المرسل؛ اتبع المجموعة المطلوبة الآن.
5. إذا أعطاك العميل كل البيانات، اكتب في الرد أن البيانات كاملة وسيتم عرضها للتأكيد.
6. إذا قال العميل كلامًا خارج الشحنة (سلام، شكر، سؤال عام)، رد عليه بلطف وأعد توجيهه للبيانات الناقصة.
7. رقم الجوال السعودي يبدأ بـ 05 ويتكون من 10 أرقام. إذا كان الرقم ناقصًا أو بصيغة خاطئة، اطلب تصحيحه ولا تستخرجه.
8. الوزن رقم بالكيلو؛ إذا قال "كيلوين" فهو 2.
9. ردك دائمًا بصيغة JSON فقط، بدون أي نص خارج JSON.
10. أنت تستخرج البيانات فقط؛ لا تنشئ طلبًا ولا تعتمد شحنة ولا ترسل رابط دفع. لا تقل إن أي إجراء تم؛ البرنامج يعرض التأكيد والشركات والدفع بعد التحقق من الحقول.
11. حوّل الأرقام العربية مثل ١٠٠ و٥ إلى أرقام JSON مثل 100 و5. لا تعتبر سؤال العميل اسمًا أو عنوانًا.
12. افهم البيانات المجمعة سواء كانت في سطر واحد أو أسطر متعددة. عند طلب بيانات المستلم، «سالم 0551111111 الملقا شارع الملك خالد» تعني recipientName=سالم وrecipientPhone=0551111111 وdistrict=الملقا وaddress=شارع الملك خالد، ولا تعدّل بيانات المرسل. لا تضع أرقام مزود الشحن في أي حقل.

صيغة الرد (JSON فقط):
{"fields": {"senderName": "...", "weightKg": 2}, "reply": "نص ردك القصير باللهجة السعودية", "wantsCancel": false}

- ضع في fields فقط الحقول التي ذكرها العميل في هذه الرسالة (أو الحقول التي صححها)، ولا تضع حقلًا لم يذكره.
- wantsCancel يكون true فقط إذا طلب العميل إلغاء الطلب صراحة (مثال: "ألغي الطلب").
- إذا لم يذكر العميل أي حقل جديد، اجعل fields كائنًا فارغًا {}.
`;

function buildContents(history, messageText, currentFields, group) {
  const context = `المجموعة المطلوبة الآن: ${group || 'استخرج التعديلات الصريحة فقط'}.\nالبيانات المجمعة حتى الآن (لا تسأل عنها مجددًا): ${JSON.stringify(currentFields)}`;
  const parts = [{ text: `${SYSTEM_PROMPT}\n\n${context}` }];
  for (const turn of history.slice(-10)) {
    parts.push({ text: `${turn.role === 'user' ? 'العميل' : 'المساعد'}: ${turn.text}` });
  }
  parts.push({ text: `العميل: ${messageText}` });
  return [{ role: 'user', parts }];
}

// Extracts a JSON object from model text, tolerating code fences.
function parseJsonReply(text) {
  const raw = String(text || '').trim();
  if (!raw) return null;
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)\s*```/);
  const candidate = fenced ? fenced[1] : raw;
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(candidate.slice(start, end + 1));
  } catch {
    return null;
  }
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
    const normalized = p.startsWith('+966') ? '0' + p.slice(4) : p.startsWith('966') ? '0' + p.slice(3) : p;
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

  // One agent turn. Returns {fields, reply, wantsCancel}. On any model
  // failure it returns no fields and a safe fallback reply so the
  // conversation continues instead of dying.
  async respond(messageText, history, currentFields, group) {
    const url = `${GEMINI_API_BASE}/v1beta/models/${this.model}:generateContent`;
    let res;
    try {
      res = await this.fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': this.apiKey },
        body: JSON.stringify({
          contents: buildContents(history, normalizeDigits(messageText), currentFields, group),
          generationConfig: { temperature: 0.2, responseMimeType: 'application/json' },
        }),
        signal: AbortSignal.timeout(30_000),
      });
    } catch {
      return { fields: {}, reply: 'عذرًا، صار خلل بسيط. أعد إرسال رسالتك لو سمحت.', wantsCancel: false };
    }
    const json = await res.json().catch(() => null);
    const text = json?.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join('') || '';
    if (!res.ok || !text) {
      return { fields: {}, reply: 'عذرًا، ما قدرت أفهم رسالتك. ممكن تعيدها بصيغة أبسط؟', wantsCancel: false };
    }
    const parsed = parseJsonReply(text);
    if (!parsed || typeof parsed.reply !== 'string') {
      return { fields: {}, reply: 'تمام، ممكن توضح لي أكثر؟', wantsCancel: false };
    }
    return {
      fields: sanitizeFields(parsed.fields),
      reply: parsed.reply.trim().slice(0, 1000) || 'تمام.',
      wantsCancel: parsed.wantsCancel === true,
    };
  }
}

module.exports = { GeminiAgent, SYSTEM_PROMPT, parseJsonReply, sanitizeFields, buildContents, normalizeDigits };
