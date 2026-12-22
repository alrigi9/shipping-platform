'use strict';
// HTTP receiver for Zernio v1 webhooks (message.received from
// Instagram). Contract, per https://docs.zernio.com/webhooks :
//   - POST with JSON body; answer any 2xx within 5 seconds;
//   - X-Zernio-Signature is the hex HMAC-SHA256 of the raw body, keyed
//     by the secret chosen when the endpoint was created — verify it
//     before parsing, and fail closed when no secret is configured;
//   - delivery is at-least-once: dedupe on the event id;
//   - a 2xx with an HTML body is retried, so always answer JSON.
// Events are only queued for the bot when replies are enabled. In the
// default test mode they are logged (ids and routing fields only —
// never message text) and acknowledged, so nothing can auto-reply.

const http = require('node:http');
const { verifySignature } = require('./zernio');

const DEFAULT_PATH = '/webhooks/zernio/instagram';
const MAX_BODY_BYTES = 1_000_000; // Zernio truncates payloads at ~125 KB
const MAX_SEEN_IDS = 2_000;

function readRawBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(Object.assign(new Error('Request body too large.'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function createWebhookHandler({ transport, secret, repliesEnabled = false, path = DEFAULT_PATH, logger = console } = {}) {
  if (!transport) throw new Error('A transport is required.');
  const seen = new Set();
  const seenOrder = [];
  const remember = (id) => {
    if (!id) return false;
    if (seen.has(id)) return true;
    seen.add(id);
    seenOrder.push(id);
    if (seenOrder.length > MAX_SEEN_IDS) seen.delete(seenOrder.shift());
    return false;
  };
  const reply = (res, status, body) => {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body));
  };

  return async function webhookHandler(req, res) {
    try {
      const pathname = new URL(req.url || '/', 'http://localhost').pathname;
      if (req.method !== 'POST' || pathname !== path) return reply(res, 404, { ok: false, error: 'not_found' });
      if (!secret) {
        logger.error?.('[zernio-webhook] ZERNIO_WEBHOOK_SECRET is not configured; refusing delivery.');
        return reply(res, 503, { ok: false, error: 'webhook_secret_not_configured' });
      }
      const raw = await readRawBody(req, MAX_BODY_BYTES);
      if (!verifySignature(raw, req.headers['x-zernio-signature'], secret)) {
        logger.warn?.('[zernio-webhook] rejected a delivery with an invalid signature.');
        return reply(res, 401, { ok: false, error: 'invalid_signature' });
      }
      let event;
      try {
        event = JSON.parse(raw.toString('utf8'));
      } catch {
        return reply(res, 400, { ok: false, error: 'invalid_json' });
      }
      if (remember(event.id)) return reply(res, 200, { ok: true, duplicate: true });

      if (event.event !== 'message.received') return reply(res, 200, { ok: true, ignored: event.event || 'unknown' });

      if (!repliesEnabled) {
        // Controlled test mode: acknowledge and log, never queue, so
        // the brain cannot act and no reply can be sent.
        logger.log?.('[zernio-webhook] test mode: message.received logged, replies disabled', {
          id: event.id,
          platform: event.message?.platform,
          conversationId: event.message?.conversationId,
          direction: event.message?.direction,
        });
        return reply(res, 200, { ok: true, mode: 'test' });
      }

      const result = transport.acceptEvent(event);
      return reply(res, 200, { ok: true, ...result });
    } catch (e) {
      const status = e.status || 500;
      if (status >= 500) logger.error?.('[zernio-webhook] handler error:', e.message);
      return reply(res, status, { ok: false, error: 'handler_error' });
    }
  };
}

function startWebhookServer({ port, host = '127.0.0.1', logger = console, ...handlerOptions } = {}) {
  const server = http.createServer(createWebhookHandler({ logger, ...handlerOptions }));
  server.listen(port, host, () => {
    logger.log?.(`[zernio-webhook] listening on http://${host}:${port}${handlerOptions.path || DEFAULT_PATH} (replies ${handlerOptions.repliesEnabled ? 'ENABLED' : 'disabled — test mode'})`);
  });
  return server;
}

module.exports = { createWebhookHandler, startWebhookServer, DEFAULT_PATH };
