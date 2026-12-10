'use strict';
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shipping-app-pwa-'));
process.env.DB_PATH = path.join(dir, 'app.db');
process.env.SECRETS_KEY_FILE = path.join(dir, 'fixture-key');
fs.writeFileSync(process.env.SECRETS_KEY_FILE, require('node:crypto').randomBytes(32), { mode: 0o600 });
process.env.APP_MODE = 'test';
process.env.ADMIN_SETUP_TOKEN = 'app-pwa-setup-token';
process.env.SECRETS_ENCRYPTION = 'enabled';
const app = require('../server/app');
const { db } = require('../server/db');
const server = app.listen(0, '127.0.0.1');
const ready = new Promise(resolve => server.once('listening', resolve));
async function get(route, opts = {}) {
  await ready;
  return fetch(`http://127.0.0.1:${server.address().port}${route}`, { redirect: 'manual', ...opts });
}
after(async () => {
  await new Promise(resolve => server.close(resolve));
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('GET /app redirects to the trailing-slash app page', async () => {
  const res = await get('/app');
  assert.ok([301, 302, 307, 308].includes(res.status), `expected a redirect, got ${res.status}`);
  assert.match(res.headers.get('location') || '', /\/app\/$/);
});

test('GET /app/ serves the PWA page with manifest, noindex and the five tabs', async () => {
  const res = await get('/app/');
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type') || '', /text\/html/);
  const html = await res.text();
  assert.match(html, /<link rel="manifest" href="\/app\/manifest\.webmanifest">/);
  assert.match(html, /<meta name="robots" content="noindex">/);
  assert.match(html, /<link rel="apple-touch-icon" href="\/app\/icons\/apple-touch-icon\.png">/);
  assert.match(html, /src="\/app\/app\.js"/);
  for (const label of ['الرئيسية', 'الحاسبة', 'شحنة جديدة', 'شحناتي', 'حسابي']) assert.match(html, new RegExp(label));
  // The app shell must not pull scripts from third-party origins.
  assert.doesNotMatch(html, /<script[^>]+src="https?:\/\//);
});

test('manifest is valid JSON with the required PWA fields', async () => {
  const res = await get('/app/manifest.webmanifest');
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type') || '', /manifest\+json|application\/json/);
  const manifest = JSON.parse(await res.text());
  assert.equal(manifest.name, 'شيب شات');
  assert.equal(manifest.short_name, 'شيب شات');
  assert.equal(manifest.start_url, '/app/');
  assert.equal(manifest.scope, '/app/');
  assert.equal(manifest.display, 'standalone');
  assert.ok(manifest.theme_color && manifest.background_color);
  const bySize = (sizes, purpose) => manifest.icons.some(i => i.sizes === sizes && i.type === 'image/png' && (!purpose || i.purpose === purpose));
  assert.ok(bySize('192x192'), 'needs a 192x192 icon');
  assert.ok(bySize('512x512'), 'needs a 512x512 icon');
  assert.ok(bySize('512x512', 'maskable'), 'needs a maskable 512x512 icon');
  for (const icon of manifest.icons) assert.ok(icon.src.startsWith('/app/icons/'), `icon stays under /app: ${icon.src}`);
});

test('service worker is served and keeps API traffic network-only', async () => {
  const res = await get('/app/sw.js');
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type') || '', /javascript/);
  const sw = await res.text();
  assert.match(sw, /shipchat-app-/);
  assert.match(sw, /addEventListener\('fetch'/);
  assert.match(sw, /\/api\//, 'the worker must explicitly exclude /api/ from caching');
  assert.match(sw, /event\.request\.method !== 'GET'/, 'non-GET traffic must bypass the worker cache');
  assert.match(sw, /\/app\//);
  const onDisk = fs.readFileSync(path.join(__dirname, '..', 'public', 'app', 'sw.js'), 'utf8');
  assert.equal(sw, onDisk);
});

test('app shell assets and icons are served', async () => {
  for (const route of ['/app/app.js', '/app/app.css']) {
    const res = await get(route);
    assert.equal(res.status, 200, route);
    assert.ok((await res.text()).length > 1000, route);
  }
  for (const name of ['icon-192.png', 'icon-512.png', 'icon-maskable-512.png', 'apple-touch-icon.png']) {
    const res = await get('/app/icons/' + name);
    assert.equal(res.status, 200, name);
    assert.match(res.headers.get('content-type') || '', /image\/png/);
    const bytes = Buffer.from(await res.arrayBuffer());
    assert.ok(bytes.length > 1000, name);
    assert.deepEqual([...bytes.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47], `${name} is a real PNG`);
  }
});

test('secrecy: the main homepage never links to or mentions /app', async () => {
  // A link/mention of the app path — quoted "/app" or "/app/..." — while
  // the site's own "/app.js" bundle and "/apple-pay.js" stay allowed.
  const appPathMention = /["'(]\/app(?:["'/)\s]|$)/;
  const raw = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  assert.doesNotMatch(raw, appPathMention);
  assert.doesNotMatch(raw, /manifest\.webmanifest/);
  const res = await get('/');
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.doesNotMatch(html, appPathMention);
  assert.doesNotMatch(html, /manifest\.webmanifest/);
  assert.doesNotMatch(html, /href="\/app/);
});
