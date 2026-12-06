'use strict';
const {db} = require('./db');
// Persist the provider's cooling-off period across app restarts. No tokens stored here.
db.exec('CREATE TABLE IF NOT EXISTS torod_request_limits (scope TEXT PRIMARY KEY, until_ms INTEGER NOT NULL)');
function cooldownError(until) {
  const error=new Error('طرود وصلت إلى حد الطلبات مؤقتًا؛ ستُستأنف المتابعة تلقائيًا بعد فترة الانتظار.');
  error.status=429;error.provider='torod';error.retryAfterMs=Math.max(1,until-Date.now());
  return error;
}
function assertReady(scope) {
  const until=db.prepare('SELECT until_ms FROM torod_request_limits WHERE scope=?').get(scope)?.until_ms||0;
  if(until>Date.now())throw cooldownError(until);
}
function rateLimited(scope,header) {
  const now=Date.now(),raw=String(header||'').trim();
  const delay=/^\d+(?:\.\d+)?$/.test(raw)?Number(raw)*1000:Date.parse(raw)-now;
  const until=now+(Number.isFinite(delay)&&delay>0?delay:60000);
  db.prepare('INSERT INTO torod_request_limits VALUES(?,?) ON CONFLICT(scope) DO UPDATE SET until_ms=MAX(until_ms,excluded.until_ms)').run(scope,until);
  return cooldownError(until);
}
// Only idempotent order-list reads are shared. Never cache a write or a failed request.
const pages=new Map();
function clearOrderPages(){pages.clear();}
async function orderPage(key,load) {
  const existing=pages.get(key);
  if(existing&&(existing.pending||existing.expires>Date.now()))return existing.promise;
  if(pages.size>=100)for(const [k,v] of pages)if(!v.pending&&v.expires<=Date.now())pages.delete(k);
  const entry={pending:true,expires:0};
  entry.promise=Promise.resolve().then(load).then(value=>{entry.pending=false;entry.expires=Date.now()+15000;return value;},error=>{if(pages.get(key)===entry)pages.delete(key);throw error;});
  pages.set(key,entry);return entry.promise;
}
module.exports={assertReady,rateLimited,orderPage,clearOrderPages};
