'use strict';
// Durable record of payments being watched, so a bot restart (deploy,
// crash, systemd restart) does not strand a customer who already paid.
//
// Sessions live in memory, and so does the ShipChat cookie jar that
// owns the order — if the process restarts while a payment is pending,
// the watch timer is gone and the waybill would never be delivered in
// Telegram. This module stores one small record per chat that entered
// AWAITING_PAYMENT: the order, the payment link, the chosen courier,
// and the chat's ShipChat cookies (the guest owner session the server
// uses to authorise the sync call). On start the bot reloads the
// records and resumes the watch.
//
// The file lives on the server only, is written mode 0600, and each
// record is deleted as soon as the payment resolves (waybill delivered,
// payment failed/expired, order cancelled, or a new /start). It holds
// no Telegram token and no Gemini key. A record older than 2 hours is
// ignored on resume (the Moyasar invoice itself expires after 30 min).

const fs = require('fs');

const MAX_AGE_MS = 2 * 60 * 60 * 1000;

function isValidRecord(r) {
  return r && typeof r === 'object' && !Array.isArray(r)
    && r.chatId !== undefined && r.chatId !== null
    && typeof r.orderId === 'string' && r.orderId.length > 0;
}

function loadPendingPayments(filePath) {
  let data;
  try {
    data = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return [];
  }
  if (!Array.isArray(data)) return [];
  const now = Date.now();
  return data.filter((r) => isValidRecord(r) && (!r.updatedAt || now - r.updatedAt < MAX_AGE_MS));
}

function savePendingPayments(filePath, records) {
  const tmp = `${filePath}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(records, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, filePath);
  try { fs.chmodSync(filePath, 0o600); } catch { /* best effort */ }
}

module.exports = { loadPendingPayments, savePendingPayments, MAX_AGE_MS };
