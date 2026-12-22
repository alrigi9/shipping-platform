'use strict';
// Runtime configuration for the ShipChat Instagram channel service
// (instagram-bot.js). Mirrors config.js conventions: secrets come from
// the environment only — never from files, defaults, or logs — and the
// service refuses to start without them.

const path = require('node:path');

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
  // Zernio credentials. The API key sends replies; the webhook secret
  // verifies incoming deliveries (it is the secret chosen when the
  // webhook endpoint is created in Zernio — see ZERNIO-INSTAGRAM.md).
  zernioApiKey: required('ZERNIO_API_KEY'),
  zernioWebhookSecret: required('ZERNIO_WEBHOOK_SECRET'),
  // Gemini key for the shared order-taking agent (same key as the
  // Telegram bot service).
  geminiKey: required('GEMINI_API_KEY'),
  // The connected Instagram account in Zernio. Optional at runtime (the
  // sending account is learned from each webhook), but set it in
  // production: it filters out events for any other account and lets
  // payment-watch deliveries resume after a restart.
  zernioInstagramAccountId: (process.env.ZERNIO_INSTAGRAM_ACCOUNT_ID || '').trim() || null,
  // Controlled test mode is the default: incoming DMs are logged and
  // acknowledged, nothing is queued and nothing is sent. Replies go
  // live only when this is deliberately set to 1/true/yes.
  repliesEnabled: /^(1|true|yes)$/i.test((process.env.INSTAGRAM_REPLIES_ENABLED || '').trim()),
  // Webhook listener. Bind to localhost in production and publish the
  // path through the existing reverse proxy (see ZERNIO-INSTAGRAM.md).
  webhookPath: process.env.ZERNIO_WEBHOOK_PATH || '/webhooks/zernio/instagram',
  host: process.env.INSTAGRAM_BOT_HOST || '127.0.0.1',
  port: optionalInt('INSTAGRAM_BOT_PORT', 3100),
  // Shared with the Telegram bot service (same names and defaults as
  // config.js): ShipChat server API, Gemini model, payment watch and
  // catalog cache.
  shipchatBaseUrl: (process.env.SHIPCHAT_BASE_URL || 'http://127.0.0.1:3000').replace(/\/$/, ''),
  geminiModel: process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite',
  paymentPollIntervalMs: optionalInt('PAYMENT_POLL_INTERVAL_MS', 45_000),
  paymentPollMaxAttempts: optionalInt('PAYMENT_POLL_MAX_ATTEMPTS', 40),
  catalogTtlMs: optionalInt('CATALOG_TTL_MS', 6 * 3_600_000),
  // Durable payment-watch record, separate from the Telegram service's
  // file so the two services never write the same state.
  pendingPaymentsPath: process.env.INSTAGRAM_PENDING_PAYMENTS_PATH || path.join(__dirname, 'pending-payments-instagram.json'),
};

module.exports = config;
