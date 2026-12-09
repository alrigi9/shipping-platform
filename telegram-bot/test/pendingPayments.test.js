'use strict';
// Unit tests for pendingPayments.js: the durable record of payments
// being watched, used to resume the watch after a bot restart.
// No network, no credentials.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { loadPendingPayments, savePendingPayments } = require('../pendingPayments');

function tmpFile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shipchat-pending-test-'));
  return path.join(dir, 'pending.json');
}

test('save/load round-trips a pending payment record', () => {
  const file = tmpFile();
  const records = [{
    chatId: 42, orderId: 'sh0000000099', orderNumber: 'sh0000000099',
    paymentUrl: 'https://pay.example/inv-1', courierName: 'سمسا', courierPriceSar: 16.99,
    paymentPolls: 3, cookies: { shipping: 'abc' }, updatedAt: Date.now(),
  }];
  savePendingPayments(file, records);
  assert.deepEqual(loadPendingPayments(file), records);
});

test('missing, corrupt, or non-array files load as an empty list', () => {
  const file = tmpFile();
  assert.deepEqual(loadPendingPayments(file), []);
  fs.writeFileSync(file, 'not json{');
  assert.deepEqual(loadPendingPayments(file), []);
  fs.writeFileSync(file, '{"orderId": "x"}');
  assert.deepEqual(loadPendingPayments(file), []);
});

test('invalid records are removed but legacy unfinished jobs survive migration', () => {
  const file = tmpFile();
  const now = Date.now();
  savePendingPayments(file, [
    { chatId: 1, orderId: 'sh1', updatedAt: now },
    { chatId: 2, updatedAt: now }, // no orderId
    { orderId: 'sh3', updatedAt: now }, // no chatId
    { chatId: 4, orderId: 'sh4', updatedAt: now - 3 * 60 * 60 * 1000 }, // stale (>2h)
    'not an object',
    null,
  ]);
  assert.deepEqual(loadPendingPayments(file), [{ chatId: 1, orderId: 'sh1', updatedAt: now },{chatId:4,orderId:'sh4',updatedAt:now-3*60*60*1000}]);
});

test('the pending-payments file is written mode 0600', () => {
  const file = tmpFile();
  savePendingPayments(file, [{ chatId: 1, orderId: 'sh1', updatedAt: Date.now() }]);
  const mode = fs.statSync(file).mode & 0o777;
  assert.equal(mode, 0o600);
});


test('runtime payment cookies are authenticated-encrypted and reject a wrong key or modified file',()=>{
  const file=tmpFile(),secret='fixture-secret-not-a-real-token',records=[{chatId:2,orderId:'fixture',cookies:{shipping:'private-cookie-fixture'},updatedAt:Date.now()}];
  savePendingPayments(file,records,secret);
  const raw=fs.readFileSync(file,'utf8');
  assert.doesNotMatch(raw,/private-cookie-fixture|shipping|fixture-secret/);
  assert.deepEqual(loadPendingPayments(file,secret),records);
  assert.deepEqual(loadPendingPayments(file,'wrong-fixture-key'),[]);
  const edited=JSON.parse(raw);edited.tag=Buffer.alloc(16).toString('base64');fs.writeFileSync(file,JSON.stringify(edited));
  assert.deepEqual(loadPendingPayments(file,secret),[]);
});
test('runtime refuses unreadable encrypted state instead of silently replacing pending orders',()=>{
 const file=tmpFile();savePendingPayments(file,[{chatId:1,orderId:'paid-order'}],'fixture-key');assert.throws(()=>loadPendingPayments(file,'different-key',true),/حالة البوت المحمية/);assert.deepEqual(loadPendingPayments(file,'fixture-key',true).map(x=>x.orderId),['paid-order']);
});
