'use strict';
/**
 * SQLite storage (better-sqlite3). Single file, no separate DB server.
 * Path from env DB_PATH, default ./data/app.db (created on first run).
 */
const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');

const dbPath = process.env.DB_PATH || path.join(__dirname, '..', 'data', 'app.db');
fs.mkdirSync(path.dirname(dbPath), { recursive: true });

const db = new Database(dbPath);
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

db.exec(`
CREATE TABLE IF NOT EXISTS shipments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id TEXT NOT NULL,
  tracking_id TEXT,
  courier_name TEXT,
  courier_partner_id INTEGER,
  recipient_name TEXT,
  recipient_phone TEXT,
  email TEXT,
  city TEXT,
  district TEXT,
  address TEXT,
  item_description TEXT,
  order_total REAL,
  payment TEXT,
  weight_kg REAL,
  price_sar REAL,
  status TEXT,
  aws_label TEXT,
  tracking_url TEXT,
  created_at TEXT DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS admin_auth (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  password_hash TEXT NOT NULL,
  salt TEXT NOT NULL,
  created_at TEXT DEFAULT (datetime('now')),
  updated_at TEXT DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS admin_sessions (
  token TEXT PRIMARY KEY,
  expires_at TEXT NOT NULL,
  created_at TEXT DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS torod_config (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  client_id TEXT,
  client_secret TEXT,
  token TEXT,
  token_expires_at TEXT,
  verified INTEGER DEFAULT 0,
  updated_at TEXT DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS moyasar_config (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  publishable_key TEXT,
  secret_key TEXT,
  verified INTEGER DEFAULT 0,
  updated_at TEXT DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS tap_config (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  secret_key TEXT,
  verified INTEGER DEFAULT 0,
  updated_at TEXT DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS payments (
  id TEXT PRIMARY KEY,
  gateway TEXT NOT NULL,
  order_id TEXT,
  amount_sar REAL,
  status TEXT DEFAULT 'initiated',
  created_at TEXT DEFAULT (datetime('now')),
  updated_at TEXT DEFAULT (datetime('now'))
);
`);

// Customer-owned shipments. Existing tables and rows remain untouched.
db.exec(`CREATE TABLE IF NOT EXISTS customer_orders (
  id TEXT PRIMARY KEY,
  owner_hash TEXT NOT NULL,
  details TEXT NOT NULL,
  warehouse TEXT NOT NULL,
  quotes TEXT NOT NULL DEFAULT '[]',
  quote_expires INTEGER,
  selected_quote TEXT,
  payment_id TEXT UNIQUE,
  gateway TEXT,
  payment_response TEXT,
  state TEXT NOT NULL DEFAULT 'created',
  result TEXT,
  created_at TEXT DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS customer_orders_owner ON customer_orders(owner_hash);
CREATE TABLE IF NOT EXISTS shipment_financials (order_id TEXT PRIMARY KEY, details TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS order_numbers (
  sequence INTEGER PRIMARY KEY AUTOINCREMENT CHECK(sequence BETWEEN 1 AND 9999999999),
  provider_order_id TEXT UNIQUE,
  created_at TEXT DEFAULT (datetime('now'))
);`);

// Additive lifecycle records; old orders and provider identifiers stay intact.
db.exec(`
CREATE TABLE IF NOT EXISTS checkout_meta (
  order_id TEXT PRIMARY KEY, owner_hash TEXT NOT NULL, request_key TEXT,
  body_hash TEXT, provider_order_id TEXT,
  payment_state TEXT NOT NULL DEFAULT 'unpaid', shipping_state TEXT NOT NULL DEFAULT 'not_created',
  last_error TEXT, last_sync TEXT, review_cost REAL, cancel_requested INTEGER NOT NULL DEFAULT 0,
  UNIQUE(owner_hash,request_key)
);
CREATE TABLE IF NOT EXISTS invoice_attempts (
  attempt_id TEXT PRIMARY KEY, order_id TEXT NOT NULL, invoice_id TEXT UNIQUE,
  status TEXT NOT NULL, amount INTEGER NOT NULL, currency TEXT NOT NULL DEFAULT 'SAR',
  url TEXT, expired_at TEXT, created_at TEXT DEFAULT (datetime('now')), updated_at TEXT DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS invoice_attempts_order ON invoice_attempts(order_id);
CREATE TABLE IF NOT EXISTS payment_transactions (
  id TEXT PRIMARY KEY, invoice_id TEXT NOT NULL, order_id TEXT NOT NULL,
  status TEXT NOT NULL, amount INTEGER NOT NULL, currency TEXT NOT NULL,
  refunded INTEGER NOT NULL DEFAULT 0, fee INTEGER, network TEXT, reference_number TEXT,
  message TEXT, created_at TEXT, updated_at TEXT
);
CREATE INDEX IF NOT EXISTS payment_transactions_order ON payment_transactions(order_id);
CREATE TABLE IF NOT EXISTS order_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT, order_id TEXT NOT NULL, type TEXT NOT NULL,
  actor TEXT NOT NULL, details TEXT NOT NULL DEFAULT '{}', created_at TEXT DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS order_events_order ON order_events(order_id,id);
CREATE TABLE IF NOT EXISTS order_locks (order_id TEXT PRIMARY KEY, token TEXT NOT NULL, expires INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS refund_requests (
  id TEXT PRIMARY KEY, order_id TEXT NOT NULL, payment_id TEXT NOT NULL, amount INTEGER NOT NULL,
  prior_refunded INTEGER NOT NULL, status TEXT NOT NULL, reason TEXT NOT NULL,
  created_at TEXT DEFAULT (datetime('now')), updated_at TEXT DEFAULT (datetime('now'))
);
`);

// Capacity reservations survive deploys, restarts and ambiguous provider responses.
db.exec(`
CREATE TABLE IF NOT EXISTS wallet_holds (
  order_id TEXT PRIMARY KEY, amount_cents INTEGER NOT NULL CHECK(amount_cents>=0),
  state TEXT NOT NULL CHECK(state IN ('held','issuing','debit_pending')),
  release_below_cents INTEGER, updated_at TEXT DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS wallet_lock (id INTEGER PRIMARY KEY CHECK(id=1), token TEXT NOT NULL, expires INTEGER NOT NULL);
`);

if(!db.prepare('PRAGMA table_info(admin_sessions)').all().some(c=>c.name==='token_hash_version'))db.exec('ALTER TABLE admin_sessions ADD COLUMN token_hash_version INTEGER NOT NULL DEFAULT 0');
// Payment attempts are generic: legacy Moyasar invoices (kind='invoice')
// and embedded-form Payment Intents (kind='intent'). For intents,
// invoice_id holds the linked payment id once attached, intent_id the
// intent, and client_secret the sealed single-use fulfillment secret
// (unsealed only when handing it back to the paying browser).
for (const [column, ddl] of [['kind', "ADD COLUMN kind TEXT NOT NULL DEFAULT 'invoice'"], ['intent_id', 'ADD COLUMN intent_id TEXT'], ['client_secret', 'ADD COLUMN client_secret TEXT']]) {
  if (!db.prepare('PRAGMA table_info(invoice_attempts)').all().some(c => c.name === column)) db.exec('ALTER TABLE invoice_attempts ' + ddl);
}
db.transaction(()=>{for(const row of db.prepare('SELECT token FROM admin_sessions WHERE token_hash_version=0').all()){const hash=require('node:crypto').createHash('sha256').update(row.token).digest('hex');db.prepare('UPDATE admin_sessions SET token=?,token_hash_version=1 WHERE token=?').run(hash,row.token);}}).immediate();
if(!db.prepare('PRAGMA table_info(admin_auth)').all().some(c=>c.name==='password_version'))db.exec('ALTER TABLE admin_auth ADD COLUMN password_version INTEGER NOT NULL DEFAULT 1');
if(!db.prepare('PRAGMA table_info(admin_auth)').all().some(c=>c.name==='must_change_password'))db.exec('ALTER TABLE admin_auth ADD COLUMN must_change_password INTEGER NOT NULL DEFAULT 0');
db.exec(`CREATE TABLE IF NOT EXISTS admin_audit(id INTEGER PRIMARY KEY AUTOINCREMENT,actor TEXT NOT NULL,action TEXT NOT NULL,target TEXT NOT NULL,status INTEGER NOT NULL,created_at TEXT DEFAULT (datetime('now')));
CREATE TABLE IF NOT EXISTS rate_limits(bucket TEXT PRIMARY KEY,used INTEGER NOT NULL,expires INTEGER NOT NULL);`);

// Secrets are protected with a key mounted separately from the database.
require('./secrets').migrate(db);
for (const file of [dbPath,dbPath+'-wal',dbPath+'-shm']) { try { fs.chmodSync(file,0o600); } catch(e) { if(e.code!=='ENOENT')throw e; } }
const protectedSettings=new Set(['moyasar_webhook_secret','moyasar_webhook_verification','admin_totp_secret','admin_totp_pending','admin_recovery_codes','authentica_token']);

// ---- settings helpers (defaults match the tested prototype) ----
const DEFAULT_SETTINGS = {
  margin_type: 'percent',
  margin_value: '0',
  cod_fee_sar: '0',
  default_sort: 'cheapest',
  disabled_couriers: '[]',
};
for (const [k, v] of Object.entries(DEFAULT_SETTINGS)) {
  db.prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)').run(k, v);
}

function getSetting(key) {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
  return row ? (protectedSettings.has(key)?require('./secrets').open(row.value,'settings.'+key):row.value) : null;
}
function setSetting(key, value) {
  db.prepare(
    `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, datetime('now'))
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')`
  ).run(key, protectedSettings.has(key)?require('./secrets').seal(String(value),'settings.'+key):String(value));
}
function getAllSettings() {
  const rows = db.prepare('SELECT key, value FROM settings').all();
  const out = {};
  for (const r of rows) if(!protectedSettings.has(r.key))out[r.key] = r.value;
  return out;
}

// Commit a reservation before contacting the provider. Never recycle numbers after
// timeouts: a provider may have accepted the request even without a response.
function reserveOrderNumber() { return reserveNumberWithPrefix('sh'); }
function reserveShopOrderNumber() { return reserveNumberWithPrefix('shop'); }
// Both channels share one sequence: Torod numeric references must never collide.
function reserveNumberWithPrefix(prefix) {
  try {
    const { lastInsertRowid } = db.prepare('INSERT INTO order_numbers DEFAULT VALUES').run();
    return prefix + String(lastInsertRowid).padStart(10, '0');
  } catch (error) {
    if (error.code === 'SQLITE_CONSTRAINT_CHECK') throw new Error('وصل تسلسل أرقام الطلبات إلى الحد المسموح.');
    throw error;
  }
}
module.exports = { db, getSetting, setSetting, getAllSettings, reserveOrderNumber, reserveShopOrderNumber };
