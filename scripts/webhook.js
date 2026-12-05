#!/usr/bin/env node
'use strict';
/**
 * GitHub auto-deploy webhook listener — built-in Node modules only
 * (http, crypto, fs, path, child_process). No new dependencies.
 *
 * Listens for GitHub push webhooks and, on a verified push to main,
 * runs scripts/deploy-auto.sh asynchronously (git pull → npm ci →
 * syntax check → pm2 restart → health check).
 *
 * Environment (from .env, loaded below, or from PM2 env_file):
 *   GITHUB_WEBHOOK_SECRET  (required) — must match the secret set in
 *                          GitHub repo Settings → Webhooks. Without it
 *                          the listener refuses to start.
 *   WEBHOOK_PORT           (optional, default 3105)
 *   PORT                   (app port, default 3000 — only used for logs)
 *
 * Safety:
 * - Only POST /webhook with a valid HMAC-SHA256 signature
 *   (X-Hub-Signature-256) is accepted; everything else gets 401/404.
 * - Only the "push" event to refs/heads/main triggers a deploy.
 * - The deploy script NEVER deletes or overwrites .env or data/app.db
 *   and aborts if either file is missing after `git pull`.
 * - The webhook answers 200 immediately and deploys in the background,
 *   so GitHub never times out waiting for the deploy to finish.
 * - Only one deploy runs at a time; overlapping pushes are skipped.
 */

const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const DEPLOY_SCRIPT = path.join(__dirname, 'deploy-auto.sh');

// --- Minimal .env loader (built-in only) -------------------------------
// Lets the listener run standalone (`node scripts/webhook.js`) as well as
// under PM2 (which also injects .env via env_file). Existing env wins.
function loadDotEnv() {
  const envFile = path.join(ROOT, '.env');
  if (!fs.existsSync(envFile)) return;
  for (const line of fs.readFileSync(envFile, 'utf8').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq).trim();
    let value = trimmed.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (process.env[key] === undefined) process.env[key] = value;
  }
}
loadDotEnv();

const PORT = parseInt(process.env.WEBHOOK_PORT || '3105', 10);
const SECRET = process.env.GITHUB_WEBHOOK_SECRET || '';

if (!SECRET) {
  console.error(
    '[webhook] FATAL: GITHUB_WEBHOOK_SECRET is not set. ' +
    'Set it in .env (same value as in GitHub repo Settings → Webhooks) ' +
    'and restart. Refusing to listen without a signature secret.'
  );
  process.exit(1);
}

function log(...args) {
  console.log(`[${new Date().toISOString()}]`, ...args);
}

// --- Signature verification --------------------------------------------
function verifySignature(secret, rawBody, signatureHeader) {
  if (!signatureHeader || !signatureHeader.startsWith('sha256=')) return false;
  const expected = 'sha256=' +
    crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(signatureHeader, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

// --- Deploy runner (async, single-flight) -------------------------------
let deploying = false;

function runDeploy() {
  if (deploying) {
    log('Deploy already in progress — skipping this push.');
    return;
  }
  // Guard: never deploy into a repo that lost its protected files.
  if (!fs.existsSync(path.join(ROOT, '.env'))) {
    log('ABORT: .env is missing — refusing to deploy.');
    return;
  }
  if (!fs.existsSync(path.join(ROOT, 'data', 'app.db'))) {
    log('ABORT: data/app.db is missing — refusing to deploy.');
    return;
  }
  deploying = true;
  log('Starting auto-deploy:', DEPLOY_SCRIPT);
  const child = spawn('bash', [DEPLOY_SCRIPT], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.on('data', (d) => process.stdout.write(`[deploy] ${d}`));
  child.stderr.on('data', (d) => process.stderr.write(`[deploy] ${d}`));
  child.on('error', (err) => {
    log('Deploy failed to start:', err.message);
    deploying = false;
  });
  child.on('close', (code) => {
    log(`Auto-deploy finished with exit code ${code} (${code === 0 ? 'PASS' : 'FAIL'})`);
    deploying = false;
  });
}

// --- HTTP server ---------------------------------------------------------
const server = http.createServer((req, res) => {
  const url = req.url || '/';

  // Liveness probe: GET / or /health
  if (req.method === 'GET' && (url === '/' || url === '/health')) {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, service: 'shipping-webhook', deploying }));
    return;
  }

  if (req.method !== 'POST' || url.split('?')[0] !== '/webhook') {
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: false, error: 'not found' }));
    return;
  }

  const chunks = [];
  req.on('data', (chunk) => chunks.push(chunk));
  req.on('end', () => {
    const rawBody = Buffer.concat(chunks);

    if (!verifySignature(SECRET, rawBody, req.headers['x-hub-signature-256'])) {
      log('Rejected webhook: bad or missing signature.');
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'invalid signature' }));
      return;
    }

    let payload;
    try {
      payload = JSON.parse(rawBody.toString('utf8'));
    } catch (e) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'invalid json' }));
      return;
    }

    const event = req.headers['x-github-event'] || '';
    if (event === 'ping') {
      log('GitHub ping received — webhook is configured correctly.');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, message: 'pong' }));
      return;
    }
    if (event !== 'push') {
      log(`Ignoring GitHub event "${event}".`);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, ignored: event }));
      return;
    }
    if (payload.ref !== 'refs/heads/main') {
      log(`Ignoring push to ${payload.ref} (only main auto-deploys).`);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, ignored: payload.ref }));
      return;
    }

    const commit = (payload.after || '').slice(0, 7);
    log(`Verified push to main (commit ${commit}) — queuing deploy.`);
    // Answer immediately; the deploy runs in the background.
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, deploy: 'queued', commit }));
    runDeploy();
  });
});

server.listen(PORT, '0.0.0.0', () => {
  log(`GitHub auto-deploy webhook listening on http://0.0.0.0:${PORT}/webhook`);
  log('Protected files guard: .env and data/app.db are never touched by deploys.');
});
