'use strict';
const {test,after}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),crypto=require('node:crypto');
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'checkout-progress-'));process.env.DB_PATH=path.join(dir,'app.db');process.env.APP_MODE='test';process.env.SECRETS_KEY_FILE=path.join(dir,'key');fs.writeFileSync(process.env.SECRETS_KEY_FILE,crypto.randomBytes(32));process.env.SECRETS_ENCRYPTION='enabled';
const app=require('../server/app'),{db}=require('../server/db'),progress=require('../server/checkout-progress');
const server=app.listen(0,'127.0.0.1'),ready=new Promise(r=>server.once('listening',r));
async function req(route,body,cookie){await ready;return fetch('http://127.0.0.1:'+server.address().port+route,{method:body?'POST':'GET',headers:{'Content-Type':'application/json',...(cookie?{Cookie:cookie}:{})},...(body?{body:JSON.stringify(body)}:{})});}
after(async()=>{await new Promise(r=>server.close(r));db.close();fs.rmSync(dir,{recursive:true,force:true});});
test('checkout milestones are owned, allowlisted, deduplicated and never authorize payment',async()=>{
 const session=await req('/api/session'),cookie=session.headers.get('set-cookie').split(';')[0],hash=crypto.createHash('sha256').update(cookie.split('=')[1]).digest('hex');
 const id='sh-test-progress';db.prepare("INSERT INTO customer_orders(id,owner_hash,details,warehouse,state,quotes) VALUES(?,?,?,'','created',?)").run(id,hash,JSON.stringify({orderNumber:id}),JSON.stringify([{partnerId:7,name:'Test Carrier',priceSar:21,basePriceSar:10}]));
 const endpoint='/api/orders/'+id+'/progress';
 assert.equal((await req(endpoint,{step:'quotes_viewed'})).status,404);
 assert.equal((await req('/api/orders/'+id)).status,404);
 const other=(await req('/api/session')).headers.get('set-cookie').split(';')[0];
 assert.equal((await req(endpoint,{step:'courier_selected',courierId:7},other)).status,404);
 for(const body of [{step:'paid'},{step:'constructor'},{step:'quotes_ready'},{step:'courier_selected',courierId:999},{step:'payment_clicked',courierId:7,method:'card',cardNumber:'must-not-store'},{step:'checkout_error',phase:'payment',message:'must-not-store'}])assert.equal((await req(endpoint,body,cookie)).status,400);
 for(const step of ['quotes_viewed','courier_selected','payment_clicked','card_ready']){
  const body={step,...(step==='quotes_viewed'?{}:{courierId:7,method:'card'})};
  assert.equal((await req(endpoint,body,cookie)).status,200);assert.equal((await req(endpoint,body,cookie)).status,200);
 }
 const row=db.prepare('SELECT * FROM customer_orders WHERE id=?').get(id),events=db.prepare('SELECT * FROM order_events WHERE order_id=?').all(id);
 assert.equal(events.length,4);assert.equal(JSON.stringify(events).includes('must-not-store'),false);
 assert.equal(row.state,'created');assert.equal(row.selected_quote,null);assert.equal(row.payment_id,null);
 const summary=progress.summary(row);assert.equal(summary.carrier,'Test Carrier');assert.ok(summary.paymentClickedAt);assert.equal(summary.paymentAttempts,0);assert.equal(summary.label,'ظهر نموذج البطاقة');
 assert.equal((await req('/api/admin/orders/'+id+'/details')).status,401);
 const customer=await(await req('/api/orders/'+id,null,cookie)).json();assert.equal(customer.checkoutProgress,undefined);assert.equal(customer.selected,null);
 for(const body of [
  {step:'checkout_error',phase:'payment',reason:'sensitive-free-text'},
  {step:'checkout_error',phase:'payment',reason:'applepay_fulfill_rejected',providerStatus:'sensitive-free-text'},
  {step:'checkout_error',phase:'quotes',reason:'applepay_fulfill_rejected'},
  {step:'quotes_viewed',reason:'applepay_fulfill_rejected'}
 ])assert.equal((await req(endpoint,body,cookie)).status,400);
 const diagnosis={step:'checkout_error',phase:'payment',reason:'applepay_fulfill_rejected',providerStatus:422};
 assert.equal((await req(endpoint,diagnosis,cookie)).status,200);
 const last=JSON.parse(db.prepare('SELECT details FROM order_events WHERE order_id=? ORDER BY id DESC LIMIT 1').get(id).details);
 assert.deepEqual(last,{phase:'payment',reason:'applepay_fulfill_rejected',providerStatus:422});
 assert.equal(db.prepare('SELECT state FROM customer_orders WHERE id=?').get(id).state,'created');
 db.prepare("UPDATE customer_orders SET state='shipped' WHERE id=?").run(id);
 assert.equal((await req(endpoint,{step:'quotes_viewed'},cookie)).status,409);
});
test('legacy quote records do not invent a visitor timestamp or claim no selection',()=>{
 const summary=progress.summary({id:'legacy',quotes:JSON.stringify([{partnerId:1}])});
 assert.equal(summary.at,null);assert.equal(summary.source,'legacy');assert.match(summary.label,/التفاعل السابق غير مسجّل/);
});
