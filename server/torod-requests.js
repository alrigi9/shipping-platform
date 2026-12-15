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
// Bound outbound sockets during checkout bursts; never retry a mutating request.
let activeRequests=0;const waiting=[];
async function run(scope,request){
 if(activeRequests>=4){if(waiting.length>=300)throw Object.assign(Error('خدمة الشحن مشغولة؛ أعد المحاولة بعد قليل.'),{status:503,definitiveRejection:true});await new Promise(resolve=>waiting.push(resolve));}else activeRequests++;
 try{assertReady(scope);return await request();}finally{const next=waiting.shift();if(next)next();else activeRequests--;}
}
// Only idempotent order-list reads are shared. Never cache a write or a failed request.
const pages=new Map();
function clearOrderPages(){pages.clear();}
async function orderPage(key,load,ttl=15000) {
  const existing=pages.get(key);
  if(existing&&(existing.pending||existing.expires>Date.now()))return existing.promise;
  if(pages.size>=100)for(const [k,v] of pages)if(!v.pending&&v.expires<=Date.now())pages.delete(k);
  const entry={pending:true,expires:0};
  entry.promise=Promise.resolve().then(load).then(value=>{entry.pending=false;entry.expires=Date.now()+ttl;return value;},error=>{if(pages.get(key)===entry)pages.delete(key);throw error;});
  pages.set(key,entry);return entry.promise;
}
// Coalesce identical read-only quote requests; never share creation, payment or shipping writes.
const quoteReads=new Map();
async function quoteRead(key,load){
 const cached=quoteReads.get(key);if(cached&&(cached.pending||cached.expires>Date.now()))return cached.promise;
 for(const [k,v]of quoteReads)if(!v.pending&&v.expires<=Date.now())quoteReads.delete(k);
 if(quoteReads.size>=300)return load();
 const entry={pending:true,expires:0};entry.promise=Promise.resolve().then(load).then(value=>{entry.pending=false;entry.expires=Date.now()+15000;return value;},error=>{if(quoteReads.get(key)===entry)quoteReads.delete(key);throw error;});quoteReads.set(key,entry);return entry.promise;
}
module.exports={run,quoteRead,assertReady,rateLimited,orderPage,clearOrderPages};
