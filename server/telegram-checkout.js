'use strict';
// A short-lived payment-only capability. It never transfers the bot's
// customer cookie, exposes address/account data or trusts Telegram initData.
const crypto = require('node:crypto');
const path = require('node:path');
const {db} = require('./db');
const life = require('./lifecycle');
const gw = require('./gateways');
const limit = require('./limits');
const TTL = 30 * 60_000;
const RETURN_TTL = 24 * 60 * 60_000;
// This proof permits only a minimal receipt. It cannot reopen payment or access
// an account, and survives a provider return in a new browser storage context.
const receiptProof = link => crypto.createHmac('sha256', Buffer.from(link.token_hash, 'hex'))
  .update('shipchat-receipt-v1:' + link.id + ':' + link.invoice_id + ':' + link.expires_at).digest('hex');
const fail = (message,status=400) => {throw Object.assign(new Error(message),{status});};
const hash = token => crypto.createHash('sha256').update(token).digest('hex');
db.exec(`CREATE TABLE IF NOT EXISTS telegram_checkouts (
  id TEXT PRIMARY KEY, token_hash TEXT NOT NULL, order_id TEXT NOT NULL,
  invoice_id TEXT NOT NULL, expires_at INTEGER NOT NULL, last_checked INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS telegram_checkouts_expiry ON telegram_checkouts(expires_at);`);
function origin() {
  const url = new URL(process.env.PUBLIC_ORIGIN || 'https://shipchat.app');
  if (url.protocol !== 'https:' && !(gw.IS_TEST && ['localhost','127.0.0.1'].includes(url.hostname))) fail('عنوان صفحة الدفع غير جاهز.',503);
  return url.origin;
}
function invoice(row) {
  const attempt=db.prepare("SELECT * FROM invoice_attempts WHERE order_id=? AND invoice_id=? AND kind='invoice'").get(row.id,row.payment_id);
  if (!attempt) fail('فاتورة هذا الطلب غير متاحة للدفع هنا.',409);
  const quote=JSON.parse(row.selected_quote || '{}');
  if (!Number.isSafeInteger(attempt.amount) || attempt.amount<=0 || attempt.currency!=='SAR' || attempt.amount!==Math.round(quote.priceSar*100)) fail('مبلغ الفاتورة يحتاج مراجعة.',409);
  return {attempt,quote};
}
function mint(row,invoiceId,variant) {
  if (!invoiceId || row.payment_id!==invoiceId) fail('تغيرت فاتورة الطلب؛ حدّث رسالة الدفع.',409);
  const {attempt}=invoice(row);
  const expiry=attempt.expired_at ? Date.parse(attempt.expired_at) : Date.parse(attempt.created_at.replace(' ','T')+'Z')+TTL;
  const expiresAt=Math.min(Date.now()+TTL,expiry);
  if (!Number.isFinite(expiresAt) || expiresAt<=Date.now() || !['initiated','failed'].includes(attempt.status)) fail('الفاتورة غير متاحة؛ تابع حالة الطلب من البوت.',409);
  const id=crypto.randomBytes(16).toString('hex'), token=crypto.randomBytes(32).toString('hex');
  const base=origin();
  db.prepare('DELETE FROM telegram_checkouts WHERE expires_at<=?').run(Date.now()-RETURN_TTL);
  db.prepare('INSERT INTO telegram_checkouts(id,token_hash,order_id,invoice_id,expires_at) VALUES(?,?,?,?,?)').run(id,hash(token),row.id,invoiceId,expiresAt);
  // One capability table backs both page paths: /telegram-checkout/ is the
  // original, /checkout/ is the neutral alias other channels hand out.
  const segment=variant==='neutral' ? 'checkout' : 'telegram-checkout';
  return {url:`${base}/${segment}/${id}#checkout=${token}`,expiresAt};
}
function access(req) {
  const id=String(req.params.id || ''), token=String(req.get('Authorization') || '').match(/^Bearer ([a-f0-9]{64})$/)?.[1];
  if (!/^[a-f0-9]{32}$/.test(id) || !token) fail('افتح الدفع من أحدث زر في محادثة البوت.',401);
  const link=db.prepare('SELECT * FROM telegram_checkouts WHERE id=? AND token_hash=?').get(id,hash(token));
  if (!link) fail('افتح الدفع من أحدث زر في محادثة البوت.',401);
  if (link.expires_at<=Date.now()) fail('انتهت صلاحية نافذة الدفع. ارجع للبوت لتحديث حالة الطلب.',410);
  const row=life.rowFor(link.order_id);
  if (row.payment_id!==link.invoice_id) fail('تغيرت فاتورة الطلب. افتح أحدث زر دفع من البوت.',409);
  return {link,row};
}
function receiptAccess(req) {
  const id=String(req.params.id || ''), proof=String(req.get('Authorization') || '').match(/^Bearer ([a-f0-9]{64})$/)?.[1];
  if (!/^[a-f0-9]{32}$/.test(id) || !proof) fail('افتح متابعة الطلب من البوت.',401);
  const link=db.prepare('SELECT * FROM telegram_checkouts WHERE id=?').get(id);
  if (!link || !crypto.timingSafeEqual(Buffer.from(proof,'hex'),Buffer.from(receiptProof(link),'hex'))) fail('افتح متابعة الطلب من البوت.',401);
  if (link.expires_at+RETURN_TTL<=Date.now()) fail('انتهت صلاحية متابعة الدفع هنا. تابع طلبك من البوت.',410);
  const row=life.rowFor(link.order_id);
  if (!row || row.payment_id!==link.invoice_id) fail('تغيرت فاتورة الطلب. تابع طلبك من البوت.',409);
  return {link,row};
}
function receiptView(row) {
  const meta=life.meta(row);
  return {ok:true,receiptOnly:true,orderNumber:life.number(row),status:meta.payment_state,paid:meta.payment_state==='paid',shipped:!!row.result,canPay:false};
}
async function refresh(link,row,authorize) {
  await life.locked(row.id,async()=>{
    const current=authorize();
    if (Date.now()-current.link.last_checked>=5000) {
      await life.refreshPayments(current.row,'telegram-checkout');
      db.prepare('UPDATE telegram_checkouts SET last_checked=? WHERE id=?').run(Date.now(),link.id);
    }
  });
}
function view(link,row) {
  const {attempt,quote}=invoice(row), meta=life.meta(row);
  const pending=db.prepare("SELECT 1 FROM payment_transactions WHERE order_id=? AND status NOT IN ('failed','declined','expired','canceled','cancelled','voided','abandoned','timedout') LIMIT 1").get(row.id);
  const paid=meta.payment_state==='paid';
  const canPay=!row.result && !meta.cancel_requested && ['awaiting_payment','payment_failed'].includes(row.state) && attempt.status==='initiated' && !pending && Date.now()<link.expires_at;
  const service=require('./carrier-service').serviceDetails(quote);
  const key=gw.moyasarConfig().publishableKey;
  if (canPay && !key) fail('بوابة الدفع غير جاهزة. حاول لاحقًا.',503);
  // Hosted checkout is a fallback for browsers without Apple Pay support.
  let fallbackUrl=null;
  try {const u=new URL(attempt.url);if(u.protocol==='https:' && u.hostname==='checkout.moyasar.com' && u.pathname.startsWith('/invoices/')) {u.searchParams.set('lang','ar');fallbackUrl=u.href;}} catch {}
  return {ok:true,orderNumber:life.number(row),invoiceId:link.invoice_id,amount:attempt.amount,currency:'SAR',carrier:String(quote.name || 'شركة الشحن'),delivery:service.label || '',notices:service.notices || [],expiresAt:link.expires_at,status:meta.payment_state,paid,shipped:!!row.result,canPay,
    ...(canPay ? {publishableKey:key,fallbackUrl,callbackUrl:`${origin()}/telegram-checkout/${link.id}?receipt=${receiptProof(link)}`} : {})};
}
function mount(app,asyncH,{owned,ownerHashes}) {
  app.post('/api/orders/:id/telegram-checkout',limit(20,60_000,200),(req,res)=>{
    const row=owned(req,res,req.params.id);
    if (!ownerHashes(req,res).includes(row.owner_hash)) fail('صفحة الدفع متاحة لصاحب الطلب فقط.',403);
    res.json({ok:true,...mint(row,req.body?.invoiceId,req.body?.variant==='neutral'?'neutral':'telegram')});
  });
  app.use('/api/telegram-checkout',limit(60,60_000,1000));
  app.get('/api/telegram-checkout/:id',(req,res)=>{const {link,row}=access(req);res.json(view(link,row));});
  app.post('/api/telegram-checkout/:id/check',asyncH(async(req,res)=>{
    const {link,row}=access(req);
    // Neither browser success parameters nor payment IDs authorize payment.
    await refresh(link,row,()=>access(req));
    const current=access(req);
    res.json(view(current.link,current.row));
  }));
  app.get('/api/telegram-checkout/:id/receipt',(req,res)=>{
    const {row}=receiptAccess(req);res.json(receiptView(row));
  });
  app.post('/api/telegram-checkout/:id/receipt/check',asyncH(async(req,res)=>{
    const {link,row}=receiptAccess(req);
    await refresh(link,row,()=>receiptAccess(req));
    res.json(receiptView(receiptAccess(req).row));
  }));
  const checkoutPage=(req,res)=>{
    if (!/^[a-f0-9]{32}$/.test(req.params.id)) return res.status(404).send('Not found');
    res.removeHeader('X-Frame-Options');
    res.set({'Cache-Control':'no-store','Referrer-Policy':'no-referrer','Content-Security-Policy':"default-src 'self'; script-src 'self' https://telegram.org https://applepay.cdn-apple.com; style-src 'self' 'unsafe-inline'; font-src 'self' https://applepay.cdn-apple.com; img-src 'self' data:; connect-src 'self' https://api.moyasar.com; object-src 'none'; base-uri 'none'; frame-ancestors https://web.telegram.org; form-action 'self'"});
    res.sendFile(path.join(__dirname,'..','public','telegram-checkout.html'));
  };
  app.get('/telegram-checkout/:id',checkoutPage);
  // Neutral alias: the identical page and capability, without the
  // Telegram name in the path customers see (e.g. Instagram DMs). The
  // page script derives the id from the path and calls the same APIs.
  app.get('/checkout/:id',checkoutPage);
}
module.exports={mount};
