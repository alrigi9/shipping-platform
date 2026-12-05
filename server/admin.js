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

// ---------- masked config views (never return a secret) ----------
function torodView() {
  const { row, clientId } = torod.getConfig();
  return {
    configured: !!(clientId && (row?.client_secret || process.env.TOROD_CLIENT_SECRET)),
    verified: !!row?.verified,
    maskedClientId: clientId ? torod.mask(clientId) : null,
    baseUrl: torod.BASE,
  };
}
function moyasarView() {
  const c = gw.moyasarConfig();
  return {
    configured: !!(c.publishableKey && c.secretKey),
    verified: c.verified,
    maskedPublishableKey: c.publishableKey ? c.publishableKey.slice(0, 7) + '••••••' + c.publishableKey.slice(-4) : null,
  };
}
function tapView() {
  const c = gw.tapConfig();
  return {
    configured: !!c.secretKey,
    verified: c.verified,
    maskedSecretKey: c.secretKey ? c.secretKey.slice(0, 7) + '••••••' + c.secretKey.slice(-4) : null,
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

// ---------- Tap keys ----------
async function saveTapKeys(secretKey, { verify = true } = {}) {
  if (!secretKey) throw new Error('أدخل مفتاح Tap السري (sk_test_...).');
  gw.assertTestKey('Tap', secretKey);
  if (verify) {
    const prev = db.prepare('SELECT * FROM tap_config WHERE id = 1').get();
    db.prepare(
      `INSERT INTO tap_config (id, secret_key) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET secret_key = excluded.secret_key`
    ).run(secretKey);
    try {
      // charges/list authenticates without creating anything.
      await (async () => {
        const { secretKey: sk } = gw.tapConfig();
        const res = await fetch('https://api.tap.company/v2/charges/list', {
          method: 'POST',
          headers: { Authorization: `Bearer ${sk}`, 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({}),
        });
        if (!res.ok) {
          const err = new Error(`رفض Tap الطلب (HTTP ${res.status})`);
          err.status = res.status;
          throw err;
        }
      })();
      db.prepare('UPDATE tap_config SET verified = 1, updated_at = datetime(\'now\') WHERE id = 1').run();
      return { ok: true, verified: true };
    } catch (e) {
      if (prev?.secret_key) {
        db.prepare('UPDATE tap_config SET secret_key = ? WHERE id = 1').run(prev.secret_key);
      } else {
        db.prepare('DELETE FROM tap_config WHERE id = 1').run();
      }
      throw e;
    }
  }
  db.prepare(
    `INSERT INTO tap_config (id, secret_key, verified, updated_at) VALUES (1, ?, 0, datetime('now'))
     ON CONFLICT(id) DO UPDATE SET secret_key = excluded.secret_key, verified = 0, updated_at = datetime('now')`
  ).run(secretKey);
  return { ok: true, verified: false };
}

function clearTapKeys() {
  db.prepare('DELETE FROM tap_config WHERE id = 1').run();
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
  if (body.marginType) setSetting('margin_type', body.marginType);
  if (body.marginValue !== undefined) setSetting('margin_value', body.marginValue);
  if (body.codFeeSar !== undefined) setSetting('cod_fee_sar', body.codFeeSar);
  if (body.defaultSort) setSetting('default_sort', body.defaultSort);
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
  tapView,
  saveTorodKeys,
  clearTorodKeys,
  saveMoyasarKeys,
  clearMoyasarKeys,
  saveTapKeys,
  clearTapKeys,
  getSettingsView,
  saveSettingsView,
};
