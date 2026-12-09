'use strict';
// Runtime configuration. Secrets come from the environment only — never
// from files, defaults, or logs. The deployer injects TELEGRAM_BOT_TOKEN
// and GEMINI_API_KEY (see DEPLOY.md); the service refuses to start
// without them.

function required(name) {
  const value = process.env[name];
  if (!value || !value.trim()) throw new Error(`Missing required environment variable ${name}.`);
  return value.trim();
}

function optionalInt(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) throw new Error(`Environment variable ${name} must be a positive number.`);
  return n;
}

const config = {
  telegramToken: required('TELEGRAM_BOT_TOKEN'),
  geminiKey: required('GEMINI_API_KEY'),
  // ShipChat server the bot talks to. Same host in production.
  shipchatBaseUrl: (process.env.SHIPCHAT_BASE_URL || 'http://127.0.0.1:3000').replace(/\/$/, ''),
  // Gemini model for the order-taking agent. gemini-2.5-flash-lite is
  // retired (404); gemini-3.5-flash-lite is the current Lite model.
  geminiModel: process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite',
  // Long-poll timeout (seconds) for Telegram getUpdates.
  pollTimeoutSeconds: optionalInt('TELEGRAM_POLL_TIMEOUT', 30),
  // Payment watch: how often to sync the order after the payment link
  // is sent, and how many times before giving up (45s x 40 = 30 min,
  // matching the 30-minute Moyasar invoice expiry).
  paymentPollIntervalMs: optionalInt('PAYMENT_POLL_INTERVAL_MS', 45_000),
  paymentPollMaxAttempts: optionalInt('PAYMENT_POLL_MAX_ATTEMPTS', 40),
  // Catalog cache lifetime (ms). Cities/districts change rarely.
  catalogTtlMs: optionalInt('CATALOG_TTL_MS', 6 * 3_600_000),
};

module.exports = config;
