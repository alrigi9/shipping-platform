'use strict';
/**
 * Partner API key management from the server shell (same operations
 * as the /api/admin/partners routes, for use before/without the UI).
 *
 *   node server/partner-admin.js create "Partner App Name"
 *   node server/partner-admin.js list
 *   node server/partner-admin.js enable  <partnerId>
 *   node server/partner-admin.js disable <partnerId>
 *   node server/partner-admin.js rotate  <partnerId>
 *
 * Uses DB_PATH like the server. A created/rotated key is printed
 * exactly once — store it in the partner's secret store, never in
 * the repo, chat, or a shared file.
 */
const { db } = require('./db');
const api = require('./partner-api');

const [command, ...args] = process.argv.slice(2);
function done(text) { console.log(text); db.close(); }
function fail(text) { console.error(text); db.close(); process.exit(1); }

if (command === 'create') {
  const name = args.join(' ').trim();
  if (name.length < 2) fail('Usage: node server/partner-admin.js create "Partner App Name"');
  const { partner, apiKey } = api.createPartner(name);
  done(`Partner #${partner.id} (${partner.name}) created.\nAPI key (shown once): ${apiKey}`);
} else if (command === 'list') {
  const rows = db.prepare('SELECT * FROM partners ORDER BY id').all().map(api.partnerView);
  done(JSON.stringify(rows, null, 2));
} else if (command === 'enable' || command === 'disable') {
  const id = Number(args[0]);
  const r = db.prepare('UPDATE partners SET enabled=? WHERE id=?').run(command === 'enable' ? 1 : 0, id);
  if (!r.changes) fail(`Partner #${args[0]} not found.`);
  done(`Partner #${id} ${command}d.`);
} else if (command === 'rotate') {
  const apiKey = api.rotatePartnerKey(Number(args[0]));
  if (!apiKey) fail(`Partner #${args[0]} not found.`);
  done(`Partner #${args[0]} key rotated. The old key stops working now.\nNew API key (shown once): ${apiKey}`);
} else {
  fail('Commands: create "Name" | list | enable <id> | disable <id> | rotate <id>');
}
