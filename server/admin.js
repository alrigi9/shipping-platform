'use strict';
/**
 * Admin auth + config management.
 * Admin is NOT linked from any public page; it lives only on the hidden
 * route #/admin. First visit creates the owner password (PBKDF2, salted,
 * server-side only). Sessions last 12h. All /api/admin/* routes except
 * status/setup/login require a valid session token (header x-admin-token).
 */
const crypto = require('crypto');
const pbkdf2 = require('util').promisify(crypto.pbkdf2);
const { db, getSetting, setSetting, getAllSettings } = require('./db');
const torod = require('./torod');
const gw = require('./gateways');

const SESSION_TTL_MS = 12 * 60 * 60 * 1000;

async function hashPassword(password, salt) {
  if (typeof password !== 'string' || password.length > 1024) throw new Error('كلمة المرور غير صالحة.');
  return (await pbkdf2(password, salt, 100_000, 64, 'sha512')).toString('hex');
}

function hasPassword() {
  return !!db.prepare('SELECT 1 FROM admin_auth WHERE id = 1').get();
}

async function setupPassword(password) {
  if (hasPassword()) throw new Error('كلمة مرور الأدمن موجودة أصلاً — سجل دخولك لتغييرها.');
  if (!password || password.length < 6) throw new Error('كلمة المرور يجب أن تكون 6 أحرف على الأقل.');
  const salt = crypto.randomBytes(16).toString('hex');
  db.prepare('INSERT INTO admin_auth (id, password_hash, salt) VALUES (1, ?, ?)').run(await hashPassword(password, salt), salt);
  return createSession();
}

function createSession() {
  const token = crypto.randomBytes(32).toString('hex');
  const expires = new Date(Date.now() + SESSION_TTL_MS).toISOString();
  db.prepare('INSERT INTO admin_sessions (token, expires_at) VALUES (?, ?)').run(token, expires);
  return token;
}

async function verifyPassword(password) {
  const row = db.prepare('SELECT * FROM admin_auth WHERE id = 1').get();
  if (!row) return false;
  const hash = await hashPassword(password, row.salt);
  return crypto.timingSafeEqual(Buffer.from(hash), Buffer.from(row.password_hash));
}

async function login(password) {
  if (!hasPassword()) throw new Error('لم يتم إنشاء كلمة مرور الأدمن بعد — أنشئها أولاً.');
  if (!(await verifyPassword(password))) throw new Error('كلمة المرور غير صحيحة.');
  return createSession();
}

function logout(token) {
  if (token) db.prepare('DELETE FROM admin_sessions WHERE token = ?').run(token);
}

function requireSession(req, res, next) {
  const token = req.headers['x-admin-token'];
  if (!token) return res.status(401).json({ ok: false, error: 'انتهت الجلسة أو غير صالحة — سجل دخول الأدمن.' });
  const row = db.prepare('SELECT * FROM admin_sessions WHERE token = ?').get(token);
  if (!row || new Date(row.expires_at) <= new Date()) {
    if (row) db.prepare('DELETE FROM admin_sessions WHERE token = ?').run(token);
    return res.status(401).json({ ok: false, error: 'انتهت الجلسة أو غير صالحة — سجل دخول الأدمن.' });
  }
  req.adminToken = token;
  next();
}

async function changePassword(current, nextPw) {
  if (!(await verifyPassword(current))) throw new Error('كلمة المرور الحالية غير صحيحة.');
  if (!nextPw || nextPw.length < 6) throw new Error('كلمة المرور الجديدة يجب أن تكون 6 أحرف على الأقل.');
  const salt = crypto.randomBytes(16).toString('hex');
  db.prepare("UPDATE admin_auth SET password_hash = ?, salt = ?, updated_at = datetime('now') WHERE id = 1")
    .run(await hashPassword(nextPw, salt), salt);
  db.prepare('DELETE FROM admin_sessions').run();
}

// ---------- masked config views (never return a complete credential) ----------
const maskLastFour=value=>value?'••••••'+(String(value).length>4?String(value).slice(-4):''):null;
function torodView() {
  const { row, clientId, clientSecret } = torod.getConfig();
  return {
    configured: !!(clientId && clientSecret),
    verified: !!row?.verified,
    maskedClientId: maskLastFour(clientId),
    maskedClientSecret: maskLastFour(clientSecret),
    mode: gw.APP_MODE,
    baseUrl: torod.BASE,
  };
}
function moyasarView() {
  const c = gw.moyasarConfig();
  return {
    configured: !!(c.publishableKey && c.secretKey),
    verified: c.verified,
    maskedPublishableKey: maskLastFour(c.publishableKey),
    maskedSecretKey: maskLastFour(c.secretKey),
    mode: gw.APP_MODE,
  };
}
// ---------- Torod keys: save (verified or unverified) ----------
async function saveTorodKeys(clientId, clientSecret, { verify = true } = {}) {
  if (!clientId || !clientSecret) throw new Error('أدخل Client ID و Client Secret.');
  if (verify) {
    // Verify by fetching a token with the NEW keys (temporarily, without saving first).
    const prev = db.prepare('SELECT * FROM torod_config WHERE id = 1').get();
    db.prepare(
      `INSERT INTO torod_config (id, client_id, client_secret, token, token_expires_at)
       VALUES (1, ?, ?, NULL, NULL) ON CONFLICT(id) DO UPDATE SET client_id = excluded.client_id, client_secret = excluded.client_secret, token = NULL, token_expires_at = NULL`
    ).run(clientId, clientSecret);
    try {
      await torod.getToken(true);
      db.prepare('UPDATE torod_config SET verified = 1, updated_at = datetime(\'now\') WHERE id = 1').run();
      return { ok: true, verified: true };
    } catch (e) {
      // Restore previous keys so a typo does not lock the admin out.
      if (prev?.client_id) {
        db.prepare('UPDATE torod_config SET client_id = ?, client_secret = ?, token = ?, token_expires_at = ? WHERE id = 1')
          .run(prev.client_id, prev.client_secret, prev.token, prev.token_expires_at);
      } else {
        db.prepare('DELETE FROM torod_config WHERE id = 1').run();
      }
      throw e;
    }
  }
  db.prepare(
    `INSERT INTO torod_config (id, client_id, client_secret, verified, updated_at)
     VALUES (1, ?, ?, 0, datetime('now'))
     ON CONFLICT(id) DO UPDATE SET client_id = excluded.client_id, client_secret = excluded.client_secret, verified = 0, updated_at = datetime('now')`
  ).run(clientId, clientSecret);
  return { ok: true, verified: false };
}

function clearTorodKeys() {
  db.prepare('DELETE FROM torod_config WHERE id = 1').run();
}

// ---------- Moyasar keys ----------
async function saveMoyasarKeys(publishableKey, secretKey, { verify = true } = {}) {
  if (!publishableKey || !secretKey) throw new Error('أدخل مفتاحي ميسر (pk_ و sk_).');
  gw.assertTestKey('Moyasar', publishableKey);
  gw.assertTestKey('Moyasar', secretKey);
  if (verify) {
    const prev = db.prepare('SELECT * FROM moyasar_config WHERE id = 1').get();
    db.prepare(
      `INSERT INTO moyasar_config (id, publishable_key, secret_key) VALUES (1, ?, ?)
       ON CONFLICT(id) DO UPDATE SET publishable_key = excluded.publishable_key, secret_key = excluded.secret_key`
    ).run(publishableKey, secretKey);
    try {
      await gw.getMoyasarInvoice('00000000-0000-0000-0000-000000000000').catch((e) => {
        // A 404 for a non-existent invoice proves the key authenticates; any
        // other error (401/403) is a real failure. Re-throw unless 404.
        if (e.status !== 404) throw e;
      });
      db.prepare('UPDATE moyasar_config SET verified = 1, updated_at = datetime(\'now\') WHERE id = 1').run();
      return { ok: true, verified: true };
    } catch (e) {
      if (prev?.publishable_key) {
        db.prepare('UPDATE moyasar_config SET publishable_key = ?, secret_key = ? WHERE id = 1').run(prev.publishable_key, prev.secret_key);
      } else {
        db.prepare('DELETE FROM moyasar_config WHERE id = 1').run();
      }
      throw e;
    }
  }
  db.prepare(
    `INSERT INTO moyasar_config (id, publishable_key, secret_key, verified, updated_at)
     VALUES (1, ?, ?, 0, datetime('now'))
     ON CONFLICT(id) DO UPDATE SET publishable_key = excluded.publishable_key, secret_key = excluded.secret_key, verified = 0, updated_at = datetime('now')`
  ).run(publishableKey, secretKey);
  return { ok: true, verified: false };
}

function clearMoyasarKeys() {
  db.prepare('DELETE FROM moyasar_config WHERE id = 1').run();
}

// ---------- settings ----------
function getSettingsView() {
  const s = getAllSettings();
  return {
    marginType: s.margin_type || 'percent',
    marginValue: Number(s.margin_value || 0),
    codFeeSar: Number(s.cod_fee_sar || 0),
    defaultSort: s.default_sort || 'cheapest',
    disabledCouriers: JSON.parse(s.disabled_couriers || '[]'),
  };
}
function saveSettingsView(body) {
  if (body.marginType !== undefined && !['percent','fixed'].includes(body.marginType)) throw new Error('نوع الهامش غير صالح.');
  if (body.marginValue !== undefined && (body.marginValue === '' || !Number.isFinite(Number(body.marginValue)) || Number(body.marginValue)<0 || Number(body.marginValue)>100000)) throw new Error('الهامش غير صالح.');
  if (body.defaultSort !== undefined && !['cheapest','fastest'].includes(body.defaultSort)) throw new Error('الترتيب غير صالح.');
  if (body.disabledCouriers !== undefined && (!Array.isArray(body.disabledCouriers) || body.disabledCouriers.length>200 || body.disabledCouriers.some(v=>typeof v!=='string'||v.length>100))) throw new Error('قائمة الشركات غير صالحة.');
  if (body.marginType !== undefined) setSetting('margin_type', body.marginType);
  if (body.marginValue !== undefined) setSetting('margin_value', Number(body.marginValue));
  if (body.defaultSort !== undefined) setSetting('default_sort', body.defaultSort);
  if (body.disabledCouriers !== undefined) setSetting('disabled_couriers', JSON.stringify(body.disabledCouriers));
  return getSettingsView();
}

module.exports = {
  hasPassword,
  setupPassword,
  login,
  logout,
  requireSession,
  changePassword,
  torodView,
  moyasarView,
  saveTorodKeys,
  clearTorodKeys,
  saveMoyasarKeys,
  clearMoyasarKeys,
  getSettingsView,
  saveSettingsView,
};
