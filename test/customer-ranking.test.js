'use strict';
const {test,after}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),crypto=require('node:crypto');
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'shipchat-ranking-'));
process.env.APP_MODE='test';process.env.DB_PATH=path.join(dir,'app.db');process.env.SECRETS_KEY_FILE=path.join(dir,'key');process.env.ADMIN_SETUP_TOKEN='ranking-fixture';
fs.writeFileSync(process.env.SECRETS_KEY_FILE,crypto.randomBytes(32),{mode:0o600});
const app=require('../server/app'),{db}=require('../server/db'),{ranking,range}=require('../server/customer-ranking');
const server=app.listen(0,'127.0.0.1'),ready=new Promise(r=>server.once('listening',r));
after(async()=>{await new Promise(r=>server.close(r));db.close();fs.rmSync(dir,{recursive:true});});
let serial=0;
function account(){const n=++serial,id='a'+n,owner='owner'+n,phone='+96655'+String(n).padStart(7,'0');db.prepare('INSERT INTO customer_accounts VALUES(?,?,?,?)').run(id,phone,owner,Date.now());return {id,owner,phone};}
function order(a,{amount=1699,refunded=0,status='paid',issued=true,date='2026-12-12 12:00:00',role='broker'}={}){
 const id='order'+(++serial),payment='pay'+serial,invoice='invoice'+serial;
 // Deliberately reuse a sender phone across different verified owners.
 db.prepare("INSERT INTO customer_orders(id,owner_hash,details,warehouse,state,payment_id,result) VALUES(?,?,?,'fixture',?,?,?)").run(id,a.owner,JSON.stringify({creatorRole:role,senderPhone:'0559999999',recipientPhone:'0558888888'}),issued?'shipped':'paid',invoice,issued?JSON.stringify({paymentTransactionId:payment}):null);
 db.prepare('INSERT INTO payment_transactions(id,invoice_id,order_id,status,amount,currency,refunded) VALUES(?,?,?,?,?,?,?)').run(payment,invoice,id,status,amount,'SAR',refunded);
 if(issued)db.prepare('INSERT INTO shipments(order_id,created_at) VALUES(?,?)').run(id,date);
 return id;
}
test('ranking attributes issued settlements to their verified owner, counts once and subtracts refunds',()=>{
 const broker=account(),sender=account(),recipient=account();
 const one=order(broker),last=order(broker,{amount:2000,refunded:500,date:'2026-12-12 13:00:00'});
 db.prepare('INSERT INTO shipments(order_id,created_at) VALUES(?,?)').run(one,'2026-12-12 12:01:00');
 order(sender,{amount:3000,role:'sender'});order(recipient,{status:'refunded',refunded:1699});
 order(recipient,{issued:false});order(recipient,{status:'failed'});order(recipient,{status:'paid',refunded:1699});
 const result=ranking();assert.equal(result.total,2);assert.equal(result.totals.waybills,3);assert.equal(result.totals.netSalesSar,61.99);
 assert.equal(result.customers[0].phone,broker.phone);assert.equal(result.customers[0].waybills,2);assert.equal(result.customers[0].netSalesSar,31.99);assert.equal(result.customers[0].lastOrderId,last);
 assert.equal(result.customers[1].phone,sender.phone);assert.doesNotMatch(JSON.stringify(result),/0559999999|0558888888|owner_hash|invoice/);
});
test('Saudi date boundaries, validation and latest order within the chosen period',()=>{
 const a=account();order(a,{date:'2026-12-10 20:59:59'});const inRange=order(a,{date:'2026-12-10 21:00:00'});order(a,{date:'2026-12-11 21:00:00'});
 const r=ranking({period:'custom',from:'2026-12-11',to:'2026-12-11'});assert.equal(r.total,1);assert.equal(r.customers[0].waybills,1);assert.equal(r.customers[0].lastOrderId,inRange);
 const now=Date.parse('2026-12-10T21:30:00Z');assert.equal(range({period:'today'},now).from,'2026-12-11');assert.equal(range({period:'month'},now).start,'2026-11-30 21:00:00');
 for(const q of [{period:'bad'},{period:'custom',from:'2026-02-30',to:'2026-03-01'},{period:'custom',from:'2026-12-12',to:'2026-12-01'},{period:'custom'},{page:-1},{page:'NaN'},{page:1.5}])assert.throws(()=>ranking(q),e=>e.status===400);
 assert.equal(ranking({period:'custom',from:'2020-01-01',to:'2020-01-01'}).totals.waybills,0);
});
test('pagination preserves rank and totals with stable ordering',()=>{
 for(let i=0;i<22;i++)order(account(),{date:'2026-08-01 12:00:00'});
 const q={period:'custom',from:'2026-08-01',to:'2026-08-01'},first=ranking(q),next=ranking({...q,page:2});
 assert.equal(first.total,22);assert.equal(first.customers.length,20);assert.equal(next.customers.length,2);assert.equal(next.customers[0].rank,21);assert.deepEqual(first.totals,next.totals);
 assert.equal(new Set([...first.customers,...next.customers].map(c=>c.phone)).size,22);
});
test('ranking endpoint requires admin and never accepts a customer session as administration',async()=>{
 await ready;const base='http://127.0.0.1:'+server.address().port;
 assert.equal((await fetch(base+'/api/admin/customer-ranking')).status,401);
 const a=account(),token=crypto.randomBytes(32).toString('hex'),now=Date.now();
 db.prepare('INSERT INTO customer_sessions VALUES(?,?,?,?,?)').run(crypto.createHash('sha256').update(token).digest('hex'),a.id,now,now,now+60000);
 assert.equal((await fetch(base+'/api/admin/customer-ranking',{headers:{Cookie:'shipping-customer='+token}})).status,401);
 const setup=await fetch(base+'/api/admin/setup',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({password:'fixture-ranking-password',setupToken:'ranking-fixture'})});assert.equal(setup.status,200);
 const cookie=setup.headers.get('set-cookie').split(';')[0];const response=await fetch(base+'/api/admin/customer-ranking',{headers:{Cookie:cookie}});assert.equal(response.status,200);assert.match(response.headers.get('cache-control'),/no-store/);assert.ok((await response.json()).customers.length);
});
