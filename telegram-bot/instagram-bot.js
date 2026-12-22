'use strict';
// ShipChat Instagram order channel — a separate service from the
// Telegram bot, reusing the exact same Bot brain (bot.js) through the
// Zernio transport (zernio-instagram.js):
//   Zernio webhook -> zernio-webhook.js -> transport queue -> Bot
//   Bot replies    -> transport -> Zernio inbox API -> Instagram DM
// It never polls Instagram and never touches the Telegram service.
// Replies stay OFF until INSTAGRAM_REPLIES_ENABLED is deliberately set
// (see instagram-config.js and ZERNIO-INSTAGRAM.md at the repo root).
//
// Note: this module does not load instagram-config.js (which requires
// secrets) at import time; main() loads it.

const { Bot } = require('./bot');
const { GeminiAgent } = require('./agent');
const { ZernioClient } = require('./zernio');
const { ZernioInstagramTransport } = require('./zernio-instagram');
const { startWebhookServer } = require('./zernio-webhook');

async function main() {
  const config = require('./instagram-config');
  const client = new ZernioClient(config.zernioApiKey);
  const transport = new ZernioInstagramTransport({
    client,
    accountId: config.zernioInstagramAccountId,
    repliesEnabled: config.repliesEnabled,
  });
  const bot = new Bot({
    telegram: transport,
    agent: new GeminiAgent(config.geminiKey, config.geminiModel),
    shipchatBaseUrl: config.shipchatBaseUrl,
    catalogTtlMs: config.catalogTtlMs,
    paymentPollIntervalMs: config.paymentPollIntervalMs,
    paymentPollMaxAttempts: config.paymentPollMaxAttempts,
    pendingPaymentsPath: config.pendingPaymentsPath,
  });
  const server = startWebhookServer({
    transport,
    secret: config.zernioWebhookSecret,
    repliesEnabled: config.repliesEnabled,
    path: config.webhookPath,
    port: config.port,
    host: config.host,
  });
  // eslint-disable-next-line no-console
  console.log(`[instagram-bot] ShipChat Instagram channel started (replies ${config.repliesEnabled ? 'ENABLED' : 'disabled — test mode'}).`);

  let stopping = false;
  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    // eslint-disable-next-line no-console
    console.log('[instagram-bot] Shutting down; finishing active work.');
    server.close();
    if (!await bot.drain()) console.error('[instagram-bot] Stop deadline reached; persisted jobs will resume.');
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  await bot.start();
}

if (require.main === module) {
  main().catch((e) => {
    // eslint-disable-next-line no-console
    console.error('[instagram-bot] Fatal:', e.message);
    process.exit(1);
  });
}

module.exports = { main };
