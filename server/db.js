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
  return row ? row.value : null;
}
function setSetting(key, value) {
  db.prepare(
    `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, datetime('now'))
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')`
  ).run(key, String(value));
}
function getAllSettings() {
  const rows = db.prepare('SELECT key, value FROM settings').all();
  const out = {};
  for (const r of rows) out[r.key] = r.value;
  return out;
}

// Commit a reservation before contacting the provider. Never recycle numbers after
// timeouts: a provider may have accepted the request even without a response.
function reserveOrderNumber() {
  try {
    const { lastInsertRowid } = db.prepare('INSERT INTO order_numbers DEFAULT VALUES').run();
    return 'sh' + String(lastInsertRowid).padStart(10, '0');
  } catch (error) {
    if (error.code === 'SQLITE_CONSTRAINT_CHECK') throw new Error('وصل تسلسل أرقام الطلبات إلى الحد المسموح.');
    throw error;
  }
}
module.exports = { db, getSetting, setSetting, getAllSettings, reserveOrderNumber };
