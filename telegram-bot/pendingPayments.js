'use strict';
// Encrypted per-order delivery records survive conversation reset and service restart.
// Active jobs are retained until resolved; closed receipts are retained for 90 days.
// Optional draft snapshots use a separate file and expire after two hours.
// Telegram acknowledgement proves API acceptance, not customer reading.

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

function loadPendingPayments(filePath, secret = process.env.TELEGRAM_BOT_TOKEN, strict=!!process.env.SHIPCHAT_PENDING_PAYMENTS_PATH||process.env.NODE_ENV==='production') {
  let data;
  try {
    data = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    const k=key(secret);
    if(k){
      if(data?.version!==1)throw new Error('Invalid encrypted state');
      const decipher=crypto.createDecipheriv('aes-256-gcm',k,Buffer.from(data.iv,'base64'));
      decipher.setAAD(Buffer.from(CONTEXT));decipher.setAuthTag(Buffer.from(data.tag,'base64'));
      data=JSON.parse(Buffer.concat([decipher.update(Buffer.from(data.ciphertext,'base64')),decipher.final()]).toString('utf8'));
    } else if(process.env.SHIPCHAT_PENDING_PAYMENTS_PATH || process.env.NODE_ENV==='production') return [];
  } catch(e) {
    if(strict&&e.code!=='ENOENT')throw new Error('تعذر قراءة حالة البوت المحمية؛ يلزم استعادتها قبل التشغيل.');
    return [];
  }
  if (!Array.isArray(data)){if(strict)throw new Error('Invalid bot state');return [];}
  const now = Date.now();
  return data.filter((r) => isValidRecord(r) && (['draft','account'].includes(r.orderId) ? r.expiresAt>now : r.v===2 ? (!r.closed || now-(r.updatedAt||now)<90*86400000) : true));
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
  const fd=fs.openSync(tmp,'w',0o600);
  try{fs.writeFileSync(fd,serialized);fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
  fs.renameSync(tmp, filePath);
  const directory=fs.openSync(require('node:path').dirname(filePath),'r');try{fs.fsyncSync(directory);}finally{fs.closeSync(directory);}
  try { fs.chmodSync(filePath, 0o600); } catch { /* best effort */ }
}

module.exports = { loadPendingPayments, savePendingPayments, MAX_AGE_MS };
