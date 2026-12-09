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
// Runtime records are AES-256-GCM encrypted using a key derived from the
// injected bot credential; plaintext is permitted only in isolated tests.
// The file lives on the server only, is written mode 0600, and each
// record is deleted as soon as the payment resolves (waybill delivered,
// payment failed/expired, order cancelled, or a new /start). It holds
// no Telegram token and no Gemini key. A record older than 2 hours is
// ignored on resume (the Moyasar invoice itself expires after 30 min).

const fs = require('fs');
const crypto = require('node:crypto');
const CONTEXT='shipchat-pending-payments-v1';
function key(secret){return secret ? crypto.createHash('sha256').update(CONTEXT).update(secret).digest() : null;}

const MAX_AGE_MS = 2 * 60 * 60 * 1000;

function isValidRecord(r) {
  return r && typeof r === 'object' && !Array.isArray(r)
    && r.chatId !== undefined && r.chatId !== null
    && typeof r.orderId === 'string' && r.orderId.length > 0;
}

function loadPendingPayments(filePath, secret = process.env.TELEGRAM_BOT_TOKEN) {
  let data;
  try {
    data = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    const k=key(secret);
    if(k){
      if(data?.version!==1) return [];
      const decipher=crypto.createDecipheriv('aes-256-gcm',k,Buffer.from(data.iv,'base64'));
      decipher.setAAD(Buffer.from(CONTEXT));decipher.setAuthTag(Buffer.from(data.tag,'base64'));
      data=JSON.parse(Buffer.concat([decipher.update(Buffer.from(data.ciphertext,'base64')),decipher.final()]).toString('utf8'));
    } else if(process.env.SHIPCHAT_PENDING_PAYMENTS_PATH || process.env.NODE_ENV==='production') return [];
  } catch {
    return [];
  }
  if (!Array.isArray(data)) return [];
  const now = Date.now();
  return data.filter((r) => isValidRecord(r) && (!r.updatedAt || now - r.updatedAt < MAX_AGE_MS));
}

function savePendingPayments(filePath, records, secret = process.env.TELEGRAM_BOT_TOKEN) {
  const tmp = `${filePath}.tmp`;
  let serialized=JSON.stringify(records);
  const k=key(secret);
  if(k){
    const iv=crypto.randomBytes(12),cipher=crypto.createCipheriv('aes-256-gcm',k,iv);
    cipher.setAAD(Buffer.from(CONTEXT));
    const ciphertext=Buffer.concat([cipher.update(serialized,'utf8'),cipher.final()]);
    serialized=JSON.stringify({version:1,iv:iv.toString('base64'),tag:cipher.getAuthTag().toString('base64'),ciphertext:ciphertext.toString('base64')});
  } else if(process.env.SHIPCHAT_PENDING_PAYMENTS_PATH || process.env.NODE_ENV==='production') throw new Error('Encrypted bot state requires the runtime bot credential');
  fs.writeFileSync(tmp, serialized, { mode: 0o600 });
  fs.renameSync(tmp, filePath);
  try { fs.chmodSync(filePath, 0o600); } catch { /* best effort */ }
}

module.exports = { loadPendingPayments, savePendingPayments, MAX_AGE_MS };
