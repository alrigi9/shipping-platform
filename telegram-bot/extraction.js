'use strict';
// Deterministic extraction for the ShipChat Telegram bot.
//
// The Gemini model is the primary extractor, but it is nondeterministic:
// on a long multi-line message it sometimes returns unparseable JSON or a
// transient error, and the old code then discarded the whole message and
// answered with a generic "ما فهمت رسالتك". These helpers run in code, so
// they always behave the same way:
//
//   * extractFieldsFromText — regex extraction from the customer's raw
//     message (labels, "من X لـ Y", phones, weight, value, type, ...).
//   * extractFromQuestionContext — maps a short bare answer ("أحمد") to
//     the field the bot just asked for (the bot's last question).
//   * parseJsonReply — lenient JSON parsing: repairs the model's most
//     common JSON mistakes and salvages the fields object from a
//     truncated reply instead of dropping everything.
//   * buildMissingQuestion / buildFirstGroupQuestion — the specific
//     "what is still missing, by name" question, built from the real
//     stored fields (never a generic "وضح أكثر").
//   * guardReply — rewrites any reply that claims an order state, a
//     payment link, or a price the server did not return.
//
// This module is pure: it only requires ./session for the field groups
// and labels, and it never calls the network or the model. The agent
// (agent.js) merges its output with the model's fields (model wins) and
// the bot (bot.js) asks for the missing fields from the stored session.

const { FIELD_GROUPS, FIELD_LABELS } = require('./session');

// ---------- digits ----------

// Arabic-Indic (٠-٩) and Persian (۰-۹) digits, and Arabic decimal /
// thousands separators, normalised to plain ASCII digits.
function normalizeDigits(value) {
  return String(value ?? '')
    .replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660))
    .replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x06f0))
    .replace(/٫/g, '.')
    .replace(/٬/g, '');
}

// ---------- lenient JSON parsing ----------

// The outermost balanced {...} object in text, respecting string
// literals and escapes. Returns the object text, or null when there is
// no '{'. When the reply is truncated (unbalanced), returns what we
// have so the repair step can try to close it.
function extractBalancedObject(s) {
  const start = s.indexOf('{');
  if (start < 0) return null;
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = start; i < s.length; i++) {
    const ch = s[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
    } else if (ch === '"') inStr = true;
    else if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return s.slice(start, i + 1);
    }
  }
  return s.slice(start);
}

function tryParseJson(s) {
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
}

// Repairs the model's most common JSON mistakes: unescaped newlines /
// tabs inside strings, trailing commas, and unbalanced braces/quotes
// from a truncated reply.
function repairJson(s) {
  let out = '';
  let inStr = false;
  let esc = false;
  for (const ch of s) {
    if (inStr) {
      if (esc) {
        out += ch;
        esc = false;
      } else if (ch === '\\') {
        out += ch;
        esc = true;
      } else if (ch === '"') {
        out += ch;
        inStr = false;
      } else if (ch === '\n') out += '\\n';
      else if (ch === '\r') out += '\\r';
      else if (ch === '\t') out += '\\t';
      else out += ch;
    } else {
      if (ch === '"') {
        out += ch;
        inStr = true;
      } else out += ch;
    }
  }
  if (inStr) out += '"';
  out = out.replace(/,\s*([}\]])/g, '$1');
  let depth = 0;
  let inS = false;
  let e = false;
  for (const ch of out) {
    if (inS) {
      if (e) e = false;
      else if (ch === '\\') e = true;
      else if (ch === '"') inS = false;
    } else if (ch === '"') inS = true;
    else if (ch === '{' || ch === '[') depth += 1;
    else if (ch === '}' || ch === ']') depth -= 1;
  }
  if (depth > 0) out += '}'.repeat(depth);
  return out;
}

// Salvages the fields object (and reply / wantsCancel when present)
// from a JSON blob that will not parse as a whole.
function salvageParts(objText) {
  const fieldsAt = objText.search(/"fields"\s*:/);
  if (fieldsAt < 0) return null;
  const braceAt = objText.indexOf('{', fieldsAt + 8);
  if (braceAt < 0) return null;
  const fieldsText = extractBalancedObject(objText.slice(braceAt));
  const fields = fieldsText
    ? tryParseJson(fieldsText) || tryParseJson(repairJson(fieldsText))
    : null;
  if (!fields || typeof fields !== 'object' || Array.isArray(fields)) return null;
  let reply = '';
  const replyMatch = objText.match(/"reply"\s*:\s*"((?:\\.|[^"\\])*)"/);
  if (replyMatch) {
    try {
      reply = JSON.parse(`"${replyMatch[1]}"`);
    } catch {
      reply = replyMatch[1];
    }
  }
  const cancelMatch = objText.match(/"wantsCancel"\s*:\s*(true|false)/);
  return { fields, reply, wantsCancel: cancelMatch ? cancelMatch[1] === 'true' : false };
}

// Field names the agent understands (canonical names, plus the old
// guide names the model may still use — see FIELD_ALIASES).
const FIELD_ALIASES = {
  fromCity: 'senderCity',
  fromDistrict: 'senderDistrict',
  fromAddress: 'senderAddress',
  toCity: 'city',
  toDistrict: 'district',
  toAddress: 'address',
  receiverName: 'recipientName',
  receiverPhone: 'recipientPhone',
  itemValue: 'orderTotal',
  type: 'shipmentType',
};

const KNOWN_FIELD_NAMES = new Set([
  'senderName', 'senderPhone', 'senderCity', 'senderDistrict', 'senderAddress', 'senderShortCode',
  'recipientName', 'recipientPhone', 'city', 'district', 'address', 'shortCode',
  'itemDescription', 'orderTotal', 'weightKg', 'noOfBox', 'shipmentType',
  ...Object.keys(FIELD_ALIASES),
]);

function hasKnownField(obj) {
  return Object.keys(obj).some((k) => KNOWN_FIELD_NAMES.has(k));
}

// Translates old guide field names to the code's names. Canonical names
// always win: an alias only fills a field the message did not already
// give under its canonical name.
function applyAliases(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  for (const [alias, canonical] of Object.entries(FIELD_ALIASES)) {
    if (raw[alias] !== undefined && raw[canonical] === undefined) out[canonical] = raw[alias];
  }
  for (const [key, value] of Object.entries(raw)) {
    if (!FIELD_ALIASES[key]) out[key] = value;
  }
  return out;
}

// Parses the model's reply. Accepts: a code-fenced or bare JSON object,
// a repaired object (trailing commas, raw newlines, truncation), a
// salvaged fields object, or a bare object of field names with no
// "fields" wrapper. Returns {fields, reply, wantsCancel}, or null when
// the text holds no JSON at all.
function parseJsonReply(text) {
  const raw = String(text || '').trim();
  if (!raw) return null;
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)\s*```/);
  const candidate = fenced ? fenced[1].trim() : raw;
  const objText = extractBalancedObject(candidate);
  if (!objText) return null;
  const parsed = tryParseJson(objText) || tryParseJson(repairJson(objText));
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    if (parsed.fields && typeof parsed.fields === 'object' && !Array.isArray(parsed.fields)) return parsed;
    if (hasKnownField(parsed)) return { fields: parsed, reply: '', wantsCancel: false };
    if (typeof parsed.reply === 'string') {
      return { fields: {}, reply: parsed.reply, wantsCancel: parsed.wantsCancel === true };
    }
    return parsed;
  }
  return salvageParts(objText);
}

// ---------- deterministic extraction ----------

const NAME_STOP_WORDS = new Set([
  'في', 'من', 'إلى', 'الى', 'ل', 'جوال', 'جواله', 'جوالها', 'جوالي', 'عنوان', 'عنوانه', 'عنوانها', 'عنواني',
  'حي', 'شارع', 'مدينة', 'المدينة', 'الوزن', 'وزنه', 'وزنها', 'قيمة', 'قيمته', 'قيمتها', 'الشحنة', 'الطرد',
  'كيلو', 'كغ', 'ريال', 'عادي', 'عادية', 'مبرد', 'مبردة', 'سريع', 'سريعة', 'أبغى', 'ابغى', 'أبي', 'ابي',
  'بدي', 'أريد', 'اريد', 'ممكن', 'وش', 'وين', 'كيف', 'هل', 'لو', 'إذا', 'اذا', 'أنا', 'انا', 'هذا', 'هذه',
]);

// Words that are never a city name (labels, question words, address words).
const CITY_STOP_WORDS = new Set([
  'شارع', 'حي', 'مدينة', 'المدينة', 'عمارة', 'مبنى', 'بيت', 'مكتب',
  'وين', 'وش', 'كيف', 'متى', 'أي', 'اي', 'وينه', 'المرسل', 'المستلم', 'الوصول',
]);

// Captures a 1-2 word name starting at `at` in `s`: stops at
// punctuation, digits, or a stop word. Returns '' when nothing
// name-like follows.
function captureName(s, at) {
  const rest = s.slice(at).trimStart();
  if (!rest) return '';
  const words = rest.split(/[\s،,]+/).filter(Boolean);
  const taken = [];
  for (const w of words) {
    if (taken.length >= 2) break;
    if (/^\d/.test(w) || NAME_STOP_WORDS.has(w)) break;
    if (/[():]/.test(w)) break;
    taken.push(w);
  }
  return taken.join(' ');
}

function isCityWord(w) {
  return !!w && !CITY_STOP_WORDS.has(w) && !/^\d/.test(w) && !w.startsWith('ل');
}

// Deterministic field extraction from the customer's raw message.
// Returns raw values (strings for numbers); the agent's sanitizeFields
// validates and converts them. Never throws on odd input.
function extractFieldsFromText(text) {
  const out = {};
  const raw = String(text || '');
  const t = normalizeDigits(raw);
  if (!t.trim()) return out;
  const lines = t.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);

  const sideOfLine = (line) => {
    if (/(المستلم|عنوانه|الوصول|للمستلم|عنوان المستلم)/.test(line)) return 'recipient';
    if (/(المرسل|عنواني|جوالي|أنا المرسل|عنوان المرسل)/.test(line)) return 'sender';
    return null;
  };

  // --- cities: "من X لـ Y" (with an optional "حي ..." in between) ---
  let destIndex = -1;
  const route = /من\s+([^\s،,\n]+)\s+(?:حي\s+[^\s،,\n]+\s+)?(?:إلى|الى|ل)([^\s،,\n]+)/.exec(t);
  if (route && isCityWord(route[1]) && isCityWord(route[2])) {
    out.senderCity = route[1];
    out.city = route[2];
    destIndex = t.indexOf(route[2], route.index);
  }
  if (!out.senderCity) {
    const fromOnly = /من\s+([^\s،,\n]+)/.exec(t);
    if (fromOnly && isCityWord(fromOnly[1])) out.senderCity = fromOnly[1];
  }
  if (!out.city) {
    const toOnly = /إلى\s+([^\s،,\n]+)/.exec(t);
    if (toOnly && isCityWord(toOnly[1])) out.city = toOnly[1];
    if (!out.city) {
      // Attached "لجدة" (no space): guarded so "للمستلم" cannot match.
      const lam = /(?:^|[\s،,])ل([^\s،,\n]{2,})/.exec(t);
      if (lam && isCityWord(lam[1])) out.city = lam[1];
    }
  }
  // Labeled cities, and the city at the start of an address line.
  const senderCityLabel = /مدينة المرسل\s*:?\s*([^\s،,\n]+)/.exec(t);
  if (senderCityLabel && isCityWord(senderCityLabel[1]) && !out.senderCity) {
    out.senderCity = senderCityLabel[1];
  }
  const destCityLabel = /مدينة (?:المستلم|الوصول)\s*:?\s*([^\s،,\n]+)/.exec(t);
  if (destCityLabel && isCityWord(destCityLabel[1]) && !out.city) out.city = destCityLabel[1];
  for (const line of lines) {
    const side = sideOfLine(line);
    if (!side) continue;
    const addrCity = /عنوان(?:ه|ها|ي)?\s*:?\s*([^\s،,\n]+)/.exec(line);
    if (addrCity && isCityWord(addrCity[1])) {
      if (side === 'recipient' && !out.city) out.city = addrCity[1];
      if (side === 'sender' && !out.senderCity) out.senderCity = addrCity[1];
    }
    const fi = /في\s+([^\s،,\n]+)/.exec(line);
    if (fi && isCityWord(fi[1])) {
      if (side === 'recipient' && !out.city) out.city = fi[1];
      if (side === 'sender' && !out.senderCity) out.senderCity = fi[1];
    }
  }

  // --- districts: "حي X", attributed by line side, then by position
  // relative to the destination city, then by the city on the same line.
  const DISTRICT_STOP = new Set(['المرسل', 'المستلم', 'الوصول']);
  const districtRe = /(?:^|\s)حي\s+([^\s،,\n]+)/g;
  let dm;
  while ((dm = districtRe.exec(t)) !== null) {
    const name = dm[1];
    if (DISTRICT_STOP.has(name)) continue;
    const line = lines.find((l) => l.includes(`حي ${name}`)) || '';
    let side = sideOfLine(line);
    if (!side && destIndex >= 0) side = dm.index < destIndex ? 'sender' : 'recipient';
    if (!side) {
      if (out.senderCity && line.includes(out.senderCity)) side = 'sender';
      else if (out.city && line.includes(out.city)) side = 'recipient';
    }
    if (side === 'sender' && !out.senderDistrict) out.senderDistrict = name;
    if (side === 'recipient' && !out.district) out.district = name;
  }

  // --- street addresses: "شارع ..." to end of line, trailing phone cut.
  const streetRe = /(?:^|\s)شارع\s+(.+)$/gm;
  let sm;
  while ((sm = streetRe.exec(t)) !== null) {
    let rest = sm[1].trim().replace(/[,،\s]+$/, '');
    rest = rest.replace(/\s+جوال.*$/, '').replace(/\s+(?:\+?966|0)?5\d{8}.*$/, '').trim();
    if (!rest) continue;
    const line = lines.find((l) => l.includes(`شارع ${rest.split('،')[0]}`)) || '';
    let side = sideOfLine(line);
    if (!side && destIndex >= 0) side = sm.index < destIndex ? 'sender' : 'recipient';
    if (!side) {
      if (out.senderCity && line.includes(out.senderCity)) side = 'sender';
      else if (out.city && line.includes(out.city)) side = 'recipient';
    }
    const value = `شارع ${rest}`;
    if (side === 'sender' && !out.senderAddress) out.senderAddress = value;
    if (side === 'recipient' && !out.address) out.address = value;
  }

  // --- phones, attributed by the side of their line ---
  const phoneRe = /(?:\+?966|0)?5\d{8}\b/g;
  let pm;
  while ((pm = phoneRe.exec(t)) !== null) {
    const line = lines.find((l) => l.includes(pm[0])) || '';
    const side = sideOfLine(line);
    if (side === 'sender' && !out.senderPhone) out.senderPhone = pm[0];
    if (side === 'recipient' && !out.recipientPhone) out.recipientPhone = pm[0];
  }

  // --- names ---
  const recipName = /(?:اسم\s+)?المستلم\s*:?\s*/.exec(t);
  if (recipName) {
    const name = captureName(t, recipName.index + recipName[0].length);
    if (name) out.recipientName = name;
  }
  const senderName = /(?:أنا\s+)?(?:اسم\s+)?المرسل\s*:?\s*/.exec(t);
  if (senderName) {
    const name = captureName(t, senderName.index + senderName[0].length);
    if (name) out.senderName = name;
  }
  const myName = /اسمي\s+/.exec(t);
  if (myName && !out.senderName) {
    const name = captureName(t, myName.index + myName[0].length);
    if (name) out.senderName = name;
  }
  if (!out.senderName) {
    const ana = /أنا\s+/.exec(t);
    if (ana) {
      const name = captureName(t, ana.index + ana[0].length);
      const after = t.slice(ana.index + ana[0].length + name.length).trim();
      if (name && (/^(من|في|حي|جوال|جوالي|عنوان|عنواني)\b/.test(after) || after === '')) {
        out.senderName = name;
      }
    }
  }

  // --- weight / value / item / type / short code / boxes ---
  const weight = /(\d+(?:[.,]\d+)?)\s*(?:كيلو|كغ|كجم|kg)/i.exec(t);
  if (weight) out.weightKg = weight[1];
  else if (/كيلوين/.test(t)) out.weightKg = '2';
  const value = /(\d+(?:[.,]\d+)?)\s*(?:ريال|رس|ر\.س)/.exec(t);
  if (value) out.orderTotal = value[1];
  const item = /(?:الطرد|الشحنة)\s+(?!من\b|إلى|الى|عادي|مبرد|سريع)([^\n،,]{2,40})/.exec(t)
    || /(?:أشحن|اشحن)\s+([^\s،,\n]{2,30})/.exec(t);
  if (item) {
    const v = item[1].trim();
    if (v && !/^(طرد|شحنة|طلب|طلبي)$/.test(v)
      && !/(كيلو|ريال|جوال|المرسل|المستلم|عنوان|حي|شارع|مدينة)/.test(v)) {
      out.itemDescription = v;
    }
  }
  const hasCold = /ثلاجة|تحتاج تبريد|تبريد/.test(t) || /مبرد(ة)?/.test(t);
  const coldNegated = /(مو|مش|ليس|ليست|غير|ما\s+هو)\s+مبرد(ة)?/.test(t);
  const hasQuick = /سريع(ة)?|مستعجل(ة)?/.test(t);
  const quickNegated = /(مو|مش|ليس|ليست|غير)\s+(سريع(ة)?|مستعجل(ة)?)/.test(t);
  if ((hasCold && !coldNegated) || /ثلاجة|تحتاج تبريد/.test(t)) out.shipmentType = 'cold';
  else if (hasQuick && !quickNegated) out.shipmentType = 'quick';
  else if (/عادي(ة)?/.test(t) || coldNegated || quickNegated) out.shipmentType = 'normal';
  const codeRe = /\b([A-Za-z]{4}\d{4})\b/g;
  let cm;
  while ((cm = codeRe.exec(t)) !== null) {
    const line = lines.find((l) => l.includes(cm[0])) || '';
    const side = sideOfLine(line);
    if (side === 'sender' && !out.senderShortCode) out.senderShortCode = cm[0].toUpperCase();
    if (side === 'recipient' && !out.shortCode) out.shortCode = cm[0].toUpperCase();
  }
  const boxes = /(\d+)\s*(?:صندوق|صناديق|كرتون|كرتونة|كراتين)/.exec(t);
  if (boxes) out.noOfBox = boxes[1];

  return out;
}

// ---------- contextual extraction ----------

// When the customer answers a short question with a bare value ("أحمد"
// after "وش اسم المرسل؟"), the value has no label in the message itself.
// Use the bot's last question to know which field it fills. The
// patterns match the bot's own wording (promptMissing: "باقي بيانات
// المرسل: اسم المرسل، جوال المرسل، ...").
const QUESTION_FIELDS = [
  [/اسم المرسل/, 'senderName'],
  [/اسم المستلم/, 'recipientName'],
  [/جوال المرسل/, 'senderPhone'],
  [/جوال المستلم/, 'recipientPhone'],
  [/مدينة المرسل/, 'senderCity'],
  [/مدينة الوصول/, 'city'],
  [/حي المرسل/, 'senderDistrict'],
  [/حي الوصول/, 'district'],
  [/عنوان المرسل/, 'senderAddress'],
  [/عنوان الوصول/, 'address'],
  [/الوزن/, 'weightKg'],
  [/قيمة الشحنة/, 'orderTotal'],
  [/وصف الشحنة/, 'itemDescription'],
  [/نوع الشحنة/, 'shipmentType'],
];

function lastAssistantText(history) {
  const turns = Array.isArray(history) ? history : [];
  for (let i = turns.length - 1; i >= 0; i--) {
    if (turns[i] && turns[i].role === 'assistant' && turns[i].text) return String(turns[i].text);
  }
  return '';
}

function questionField(question, currentFields) {
  for (const [re, field] of QUESTION_FIELDS) {
    if (!re.test(question)) continue;
    const current = currentFields ? currentFields[field] : undefined;
    if (current !== '' && current !== null && current !== undefined) continue;
    return field;
  }
  return null;
}

function isMissing(currentFields, field) {
  if (!currentFields) return true;
  const v = currentFields[field];
  return v === '' || v === null || v === undefined;
}

// Maps a short bare answer to the field the bot's last question asked
// for. Applies only to short single-line messages, and only when the
// target field is still missing — so a full message is never
// mis-attributed. Returns {} when nothing applies.
function extractFromQuestionContext(messageText, history, currentFields) {
  const out = {};
  const text = normalizeDigits(String(messageText || '')).trim();
  if (!text || text.length > 60 || text.includes('\n')) return out;
  const question = lastAssistantText(history);
  if (!question) return out;

  // A bare phone number answers whichever phone the question asked for.
  const phone = text.match(/(?:\+?966|0)?5\d{8}/);
  if (phone) {
    let field = 'senderPhone';
    if (/المستلم/.test(question) && !/المرسل/.test(question)) field = 'recipientPhone';
    else if (/المستلم/.test(question) && questionField(question, currentFields) === 'recipientPhone') field = 'recipientPhone';
    if (isMissing(currentFields, field)) out[field] = phone[0];
    return out;
  }

  // A bare number answers a weight / value question.
  const num = text.match(/^(\d+(?:[.,]\d+)?)\s*(كيلو|كغ|كجم|kg|ريال|رس)?$/i);
  if (num) {
    const field = /الوزن/.test(question) ? 'weightKg' : /قيمة/.test(question) ? 'orderTotal' : null;
    if (field && isMissing(currentFields, field)) out[field] = num[1];
    return out;
  }

  // A bare word answers a name / city / district / address / item / type question.
  const field = questionField(question, currentFields);
  if (!field) return out;
  if (field === 'shipmentType') {
    if (/مبرد/.test(text)) out[field] = 'cold';
    else if (/سريع|مستعجل/.test(text)) out[field] = 'quick';
    else if (/عادي/.test(text)) out[field] = 'normal';
    return out;
  }
  // Strip a label the customer may repeat ("اسمي أحمد", "مدينة الرياض").
  let value = text;
  if (field === 'senderName' || field === 'recipientName') value = value.replace(/^(اسمي|أنا)\s+/, '');
  if (field === 'senderCity' || field === 'city') value = value.replace(/^(مدينة|في)\s+/, '');
  if (field === 'senderDistrict' || field === 'district') value = value.replace(/^(حي|الحي)\s+/, '');
  value = value.trim();
  if (!value) return out;
  // Names, cities and districts have no digits and no other shipment words.
  if (field !== 'senderAddress' && field !== 'address' && field !== 'itemDescription') {
    if (/[0-9]/.test(value)) return out;
    if (/(كيلو|ريال|جوال|المرسل|المستلم|عنوان|شارع|حي)/.test(value)) return out;
  }
  out[field] = value;
  return out;
}

// ---------- missing-field questions ----------

function missingRequiredFields(fields) {
  const f = fields || {};
  const missing = [];
  for (const group of FIELD_GROUPS) {
    for (const field of group.fields) {
      // Branch drop-off (owner rule, 2026-12-12): a known sender
      // district doubles as the sender address — never ask for the
      // sender's street/building once his district is known.
      if (field === 'senderAddress' && f.senderDistrict) continue;
      const v = f[field];
      if (v === '' || v === null || v === undefined) missing.push(field);
    }
  }
  return missing;
}

function joinArabicLabels(labels) {
  if (labels.length === 1) return labels[0];
  if (labels.length === 2) return `${labels[0]} و${labels[1]}`;
  return `${labels.slice(0, -1).join('، ')}، و${labels[labels.length - 1]}`;
}

const SHORT_LABELS = {
  senderName: 'الاسم', senderPhone: 'الجوال', senderCity: 'المدينة', senderDistrict: 'الحي', senderAddress: 'العنوان',
  recipientName: 'الاسم', recipientPhone: 'الجوال', city: 'المدينة', district: 'الحي', address: 'العنوان',
  itemDescription: 'وصف الشحنة', orderTotal: 'قيمة الشحنة', weightKg: 'الوزن',
};

// The specific "what is still missing, by name" question, built from the
// real stored fields. Names every missing field, grouped the way the
// form asks, with the city attached to the sender/recipient group when
// known — never a generic "وضح أكثر" or "ما فهمت رسالتك".
function buildMissingQuestion(missing, fields) {
  const f = fields || {};
  const clauses = [];
  for (const group of FIELD_GROUPS) {
    const inGroup = group.fields.filter((x) => missing.includes(x));
    if (!inGroup.length) continue;
    let clause = `${group.label}: ${joinArabicLabels(inGroup.map((x) => FIELD_LABELS[x]))}`;
    if (group.key === 'sender' && f.senderCity) clause += ` (في ${f.senderCity})`;
    if (group.key === 'recipient' && f.city) clause += ` (في ${f.city})`;
    clauses.push(clause);
  }
  if (!clauses.length) return 'البيانات كاملة، بعرضها لك للتأكيد.';
  return `تمام، حفظت اللي أرسلته 👍 باقي: ${clauses.join('؛ ')}. عطني إياها عشان نكمل.`;
}

// The greeting question for a fresh conversation: asks the first group
// by its short labels instead of a generic "وش تبي تشحن؟".
function buildFirstGroupQuestion(missing, fields) {
  for (const group of FIELD_GROUPS) {
    const inGroup = group.fields.filter((x) => missing.includes(x));
    if (!inGroup.length) continue;
    return `هلا فيك! عشان نبدأ طلبك، عطني ${group.label}: ${joinArabicLabels(inGroup.map((x) => SHORT_LABELS[x]))} 🙂`;
  }
  return 'البيانات كاملة، بعرضها لك للتأكيد.';
}

// ---------- reply guard ----------

// Phrases a reply must never contain: claims about order state, payment
// links, or prices that only the server may report. If the reply
// contains one, it is replaced with a grounded message built from the
// session fields, so a hallucinated confirmation or link can never
// reach the customer. (The bot also never sends the model's free-form
// reply at all — this is defence in depth for the agent's own output.)
const FORBIDDEN_REPLY_PATTERNS = [
  /تم (اعتماد|تأكيد|تاكيد|قبول|تجهيز|إنشاء|إصدار|اصدار)/,
  /الطلب جاهز/,
  /طلبك جاهز/,
  /الشحنة جاهزة/,
  /بوليصتك (جاهزة|صدرت|تم)/,
  /جاهز(ة)? (للنظام|عندنا|في النظام|لدى النظام)/,
  /صدرت (البوليصة|بوليصتك)/,
  /رقم التتبع/,
  /النظام/,
  /رسالة نصية/,
  /الرابط في/,
  /بيوصلك رابط/,
  /رابط (الدفع|الفاتورة|الطلب|طلبك)/,
  /16\.99/,
  /13\.99/,
];

function guardReply(reply, fields) {
  const text = String(reply || '');
  if (!FORBIDDEN_REPLY_PATTERNS.some((re) => re.test(text))) return text;
  const missing = missingRequiredFields(fields || {});
  if (missing.length) return buildMissingQuestion(missing, fields || {});
  return 'تمام، نكمل البيانات.';
}

module.exports = {
  normalizeDigits,
  parseJsonReply,
  FIELD_ALIASES,
  applyAliases,
  extractFieldsFromText,
  extractFromQuestionContext,
  missingRequiredFields,
  buildMissingQuestion,
  buildFirstGroupQuestion,
  guardReply,
};
