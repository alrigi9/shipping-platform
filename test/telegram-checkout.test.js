'use strict';
const {test,after}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),crypto=require('node:crypto');
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'shipchat-mini-test-'));
process.env.DB_PATH=path.join(dir,'app.db');process.env.SECRETS_KEY_FILE=path.join(dir,'key');
process.env.APP_MODE='test';process.env.MOYASAR_PUBLISHABLE_KEY='pk_test_fixture';process.env.PUBLIC_ORIGIN='https://shipchat.app';
fs.writeFileSync(process.env.SECRETS_KEY_FILE,crypto.randomBytes(32),{mode:0o600});
const app=require('../server/app'),{db}=require('../server/db'),gw=require('../server/gateways');
const server=app.listen(0,'127.0.0.1'),ready=new Promise(resolve=>server.once('listening',resolve));
let seq=0,reads=0;const invoices=new Map();
gw.getMoyasarInvoice=async id=>{reads++;const raw=invoices.get(id);assert.ok(raw,'only fixture invoices');return {id,status:raw.status,raw};};
async function req(route,body,headers={}) {await ready;return fetch(`http://127.0.0.1:${server.address().port}${route}`,{...(body===undefined?{}:{method:'POST',body:JSON.stringify(body)}),headers:{'Content-Type':'application/json',...headers}});}
function fixture() {
  const n=++seq,id='fixture-'+n,invoiceId='invoice-'+n,cookie=crypto.randomBytes(32).toString('hex');
  const owner=crypto.createHash('sha256').update(cookie).digest('hex');
  const quote={partnerId:'7',name:'SMSA',priceSar:16.99,basePriceSar:12,warning:'You have to drop-off this parcel at the nearest SMSA retail outlet'};
  db.prepare("INSERT INTO customer_orders(id,owner_hash,details,warehouse,selected_quote,payment_id,gateway,state) VALUES(?,?,?,'fixture',?,?,'moyasar','awaiting_payment')").run(id,owner,JSON.stringify({orderNumber:id,recipientName:'PRIVATE_NAME',recipientPhone:'PRIVATE_PHONE',sender:{address:'PRIVATE_ADDRESS'}}),JSON.stringify(quote),invoiceId);
  const expires=new Date(Date.now()+1800000).toISOString();
  const url='https://checkout.moyasar.com/invoices/'+invoiceId;
  db.prepare("INSERT INTO invoice_attempts(attempt_id,order_id,invoice_id,status,amount,url,expired_at) VALUES(?,?,?,'initiated',1699,?,?)").run('attempt-'+n,id,invoiceId,url,expires);
  db.prepare("INSERT INTO checkout_meta(order_id,owner_hash,payment_state) VALUES(?,?,'pending')").run(id,owner);
  invoices.set(invoiceId,{id:invoiceId,status:'initiated',amount:1699,currency:'SAR',url,expired_at:expires,payments:[]});
  return {id,invoiceId,headers:{Cookie:'shipping='+cookie}};
}
async function mint(f) {const r=await req('/api/orders/'+f.id+'/telegram-checkout',{invoiceId:f.invoiceId},f.headers);assert.equal(r.status,200);const result=await r.json(),url=new URL(result.url);const id=url.pathname.split('/').pop(),token=new URLSearchParams(url.hash.slice(1)).get('checkout');return {...result,id,token,headers:{Authorization:'Bearer '+token}};}
after(async()=>{await new Promise(resolve=>server.close(resolve));db.close();fs.rmSync(dir,{recursive:true});});
test('only the order owner can mint a scoped checkout and invoice identity must match',async()=>{
  const f=fixture();assert.equal((await req('/api/orders/'+f.id+'/telegram-checkout',{invoiceId:f.invoiceId})).status,404);
  assert.equal((await req('/api/orders/'+f.id+'/telegram-checkout',{invoiceId:'other'},f.headers)).status,409);
  const recipient=fixture(),recipientOwner=crypto.createHash('sha256').update(recipient.headers.Cookie.slice('shipping='.length)).digest('hex');
  assert.equal((await req('/api/orders/'+f.id+'/telegram-checkout',{invoiceId:f.invoiceId},recipient.headers)).status,404);
  db.prepare('INSERT INTO order_recipients(order_id,owner_hash) VALUES(?,?)').run(f.id,recipientOwner);
  assert.equal((await req('/api/orders/'+f.id+'/telegram-checkout',{invoiceId:f.invoiceId},recipient.headers)).status,403);
  const link=await mint(f),url=new URL(link.url);
  assert.equal(url.origin,'https://shipchat.app');assert.equal(url.search,'');
  assert.match(link.token,/^[a-f0-9]{64}$/);
  assert.notEqual(db.prepare('SELECT token_hash FROM telegram_checkouts WHERE id=?').get(link.id).token_hash,link.token);
  assert.equal((await req('/api/orders/'+f.id,undefined,link.headers)).status,404,'payment link is not an account session');
});
test('checkout capability exposes only payment fields and rejects missing or incorrect tokens',async()=>{
  const f=fixture(),link=await mint(f),route='/api/telegram-checkout/'+link.id;
  assert.equal((await req(route)).status,401);
  assert.equal((await req(route,undefined,{Authorization:'Bearer '+'0'.repeat(64)})).status,401);
  const r=await req(route,undefined,link.headers),data=await r.json();
  assert.equal(r.status,200);assert.match(r.headers.get('cache-control'),/no-store/);
  assert.equal(data.amount,1699);assert.equal(data.invoiceId,f.invoiceId);
  assert.match(data.fallbackUrl,/lang=ar/);assert.match(data.delivery,/للفرع/);
  assert.doesNotMatch(JSON.stringify(data),/PRIVATE_|owner_hash|client_secret|secretKey|token_hash|recipientPhone/);
});
test('gateway verification ignores reported success and duplicate checks do not create payments',async()=>{
  const f=fixture(),link=await mint(f),route='/api/telegram-checkout/'+link.id+'/check',before=reads;
  const data=await (await req(route,{status:'paid',amount:1,paymentId:'made-up'},link.headers)).json();
  assert.equal(data.paid,false);assert.equal(data.canPay,true);assert.equal(reads,before+1);
  await req(route,{},link.headers);assert.equal(reads,before+1);
  assert.equal(db.prepare('SELECT count(*) n FROM shipments WHERE order_id=?').get(f.id).n,0);
  assert.equal(db.prepare('SELECT count(*) n FROM invoice_attempts WHERE order_id=?').get(f.id).n,1);
});
test('expired capabilities and superseded invoices cannot be used',async()=>{
  const f=fixture(),link=await mint(f);
  db.prepare('UPDATE telegram_checkouts SET expires_at=? WHERE id=?').run(Date.now()-1,link.id);
  assert.equal((await req('/api/telegram-checkout/'+link.id,undefined,link.headers)).status,410);
  const next=await mint(f);db.prepare('UPDATE customer_orders SET payment_id=? WHERE id=?').run('replaced',f.id);
  assert.equal((await req('/api/telegram-checkout/'+next.id,undefined,next.headers)).status,409);
});
test('verified paid, pending and mismatched amounts cannot show another payable form',async()=>{
  for(const state of ['paid','initiated','mismatch']){
    const f=fixture(),link=await mint(f),raw=invoices.get(f.invoiceId);
    raw.status=state==='paid'?'paid':'initiated';
    raw.payments=[{id:'p-'+f.id,invoice_id:f.invoiceId,status:state==='initiated'?'initiated':'paid',amount:state==='mismatch'?1:1699,currency:'SAR'}];
    const r=await req('/api/telegram-checkout/'+link.id+'/check',{},link.headers),data=await r.json();
    assert.equal(r.status,200);assert.equal(data.canPay,false);assert.equal(data.publishableKey,undefined);
    assert.equal(data.paid,state==='paid');
    assert.equal(db.prepare('SELECT count(*) n FROM shipments WHERE order_id=?').get(f.id).n,0,'checking alone never issues a label');
  }
});
test('checkout HTML is framed only by Telegram and disables caching without changing site-wide frame policy',async()=>{
  const f=fixture(),link=await mint(f),r=await req('/telegram-checkout/'+link.id),html=await r.text();
  assert.equal(r.status,200);assert.match(html,/id="moyasar-form"/);
  assert.match(r.headers.get('content-security-policy'),/frame-ancestors https:\/\/web.telegram.org/);
  assert.equal(r.headers.get('x-frame-options'),null);assert.equal(r.headers.get('referrer-policy'),'no-referrer');
  assert.match(r.headers.get('cache-control'),/no-store/);
  assert.equal((await req('/')).headers.get('x-frame-options'),'DENY');
});

test('provider return proof recovers only a verified receipt after browser storage is lost',async()=>{
  const f=fixture(),link=await mint(f);
  const data=await(await req('/api/telegram-checkout/'+link.id,undefined,link.headers)).json();
  const callback=new URL(data.callbackUrl),proof=callback.searchParams.get('receipt');
  assert.match(proof,/^[a-f0-9]{64}$/);assert.notEqual(proof,link.token);assert.equal(callback.href.includes(link.token),false);
  const headers={Authorization:'Bearer '+proof},route='/api/telegram-checkout/'+link.id+'/receipt';
  assert.equal((await req(route)).status,401);
  assert.equal((await req(route,undefined,link.headers)).status,401);
  assert.equal((await req('/api/telegram-checkout/'+link.id,undefined,headers)).status,401,'receipt cannot open payment');
  assert.equal((await req('/api/telegram-checkout/'+link.id+'/check',{},headers)).status,401);
  assert.equal((await req('/api/orders/'+f.id,undefined,headers)).status,404,'receipt cannot access account');
  const pending=await(await req(route+'/check',{status:'paid',id:'forged'},headers)).json();
  assert.equal(pending.paid,false);assert.equal(pending.canPay,false);assert.equal(pending.receiptOnly,true);
  assert.deepEqual(Object.keys(pending).sort(),['ok','receiptOnly','orderNumber','status','paid','shipped','canPay'].sort());
  const raw=invoices.get(f.invoiceId);raw.status='paid';raw.payments=[{id:'receipt-payment',invoice_id:f.invoiceId,status:'paid',amount:1699,currency:'SAR'}];
  db.prepare('UPDATE telegram_checkouts SET last_checked=0 WHERE id=?').run(link.id);
  const paid=await(await req(route+'/check',{},headers)).json();assert.equal(paid.paid,true);assert.equal(paid.shipped,false);
  assert.equal(paid.canPay,false);assert.doesNotMatch(JSON.stringify(paid),/PRIVATE_|publishableKey|invoiceId|callbackUrl|fallbackUrl/);
  assert.equal(db.prepare('SELECT count(*) n FROM shipments WHERE order_id=?').get(f.id).n,0,'receipt verification does not issue labels');
  const other=await mint(fixture());
  assert.equal((await req('/api/telegram-checkout/'+other.id+'/receipt',undefined,headers)).status,401,'proof bound to checkout');
});

test('receipt proof has a bounded return grace period and is invalidated by invoice replacement',async()=>{
  const f=fixture(),link=await mint(f),row=db.prepare('SELECT * FROM telegram_checkouts WHERE id=?').get(link.id);
  const makeProof=expiry=>crypto.createHmac('sha256',Buffer.from(row.token_hash,'hex')).update('shipchat-receipt-v1:'+row.id+':'+row.invoice_id+':'+expiry).digest('hex');
  const route='/api/telegram-checkout/'+link.id+'/receipt';
  const expiry=Date.now()-1000;db.prepare('UPDATE telegram_checkouts SET expires_at=? WHERE id=?').run(expiry,link.id);
  const headers={Authorization:'Bearer '+makeProof(expiry)};
  assert.equal((await req('/api/telegram-checkout/'+link.id,undefined,link.headers)).status,410);
  assert.equal((await req(route,undefined,headers)).status,200,'expired payment access can only read receipt');
  db.prepare('UPDATE customer_orders SET payment_id=? WHERE id=?').run('replacement',f.id);
  assert.equal((await req(route,undefined,headers)).status,409);
  db.prepare('UPDATE customer_orders SET payment_id=? WHERE id=?').run(f.invoiceId,f.id);
  const old=Date.now()-25*3600e3;db.prepare('UPDATE telegram_checkouts SET expires_at=? WHERE id=?').run(old,link.id);
  assert.equal((await req(route,undefined,{Authorization:'Bearer '+makeProof(old)})).status,410);
});

test('neutral variant mints a /checkout/ link backed by the same capability and page',async()=>{
  const f=fixture();
  const r=await req('/api/orders/'+f.id+'/telegram-checkout',{invoiceId:f.invoiceId,variant:'neutral'},f.headers);
  assert.equal(r.status,200);const result=await r.json(),url=new URL(result.url);
  const id=url.pathname.split('/').pop(),params=new URLSearchParams(url.hash.slice(1)),accessToken=params.get('checkout');
  assert.equal(url.origin,'https://shipchat.app');assert.equal(url.pathname,'/checkout/'+id);
  assert.match(accessToken,/^[a-f0-9]{64}$/);
  assert.ok(db.prepare('SELECT 1 FROM telegram_checkouts WHERE id=?').get(id),'one shared capability table');
  // The identical checkout page is served on the neutral path too.
  const page=await req('/checkout/'+id),html=await page.text();
  assert.equal(page.status,200);assert.match(html,/id="moyasar-form"/);
  assert.match(page.headers.get('content-security-policy'),/frame-ancestors https:\/\/web.telegram.org/);
  assert.match(page.headers.get('cache-control'),/no-store/);
  // And the capability API accepts the neutral-minted token unchanged.
  const view=await req('/api/telegram-checkout/'+id,undefined,{Authorization:'Bearer '+accessToken});
  assert.equal(view.status,200);assert.equal((await view.json()).amount,1699);
  // The default mint keeps the original Telegram path.
  const legacy=await mint(f);assert.match(new URL(legacy.url).pathname,/^\/telegram-checkout\/[a-f0-9]{32}$/);
});
