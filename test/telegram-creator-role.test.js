'use strict';
const {test,after}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),crypto=require('node:crypto');
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'shipchat-role-test-'));
process.env.APP_MODE='test';process.env.DB_PATH=path.join(dir,'app.db');process.env.SECRETS_KEY_FILE=path.join(dir,'key');
fs.writeFileSync(process.env.SECRETS_KEY_FILE,crypto.randomBytes(32),{mode:0o600});
const app=require('../server/app'),{db}=require('../server/db'),torod=require('../server/torod'),wallet=require('../server/wallet');
const server=app.listen(0,'127.0.0.1'),ready=new Promise(resolve=>server.once('listening',resolve));
after(async()=>{await new Promise(resolve=>server.close(resolve));db.close();fs.rmSync(dir,{recursive:true});});
function account(phone){
  const id=crypto.randomUUID(),token=crypto.randomBytes(32).toString('hex'),owner=crypto.randomBytes(32).toString('hex'),now=Date.now();
  db.prepare('INSERT INTO customer_accounts(id,phone,owner_hash,created_at) VALUES(?,?,?,?)').run(id,phone,owner,now);
  db.prepare('INSERT INTO customer_sessions VALUES(?,?,?,?,?)').run(crypto.createHash('sha256').update(token).digest('hex'),id,now,now,now+60000);
  return {owner,cookie:'shipping-customer='+token};
}
async function call(route,user,body){
  await ready;const r=await fetch('http://127.0.0.1:'+server.address().port+route,{headers:{Cookie:user.cookie,'Content-Type':'application/json','Idempotency-Key':crypto.randomUUID()},...(body?{method:'POST',body:JSON.stringify(body)}:{})});
  return {status:r.status,data:await r.json()};
}
test('a recipient-owned order retains sender pickup and full owner access without sharing ownership with the sender phone',async()=>{
  let pickup,shipment;
  torod.getCities=async()=>[{id:1,name:'الرياض'},{id:3,name:'جدة'}];
  torod.getDistricts=async id=>[{id:id===1?2:4,name:id===1?'العليا':'الروضة'}];
  torod.createPickupAddress=async value=>{pickup=value;return 'FIXTURE-PICKUP';};
  torod.createOrder=async value=>{shipment=value;return {orderId:'fixture-provider-order'};};
  wallet.assertNewOrder=async()=>{};
  const creator=account('+966551111111'),sender=account('+966550000000');
  const body={senderName:'محمد',senderPhone:'0550000000',senderCityId:1,senderDistrictId:2,senderCity:'الرياض',senderDistrict:'العليا',senderAddress:'شارع المرسل مبنى 10',recipientName:'سارة',recipientPhone:'0551111111',cityId:3,districtId:4,city:'جدة',district:'الروضة',address:'شارع المستلم مبنى 20',itemDescription:'كتاب',orderTotal:100,weightKg:1,noOfBox:1};
  const created=await call('/api/orders',creator,body);
  assert.equal(created.status,200);assert.equal(created.data.state,'created');
  const id=created.data.orderId,row=db.prepare('SELECT * FROM customer_orders WHERE id=?').get(id);
  assert.equal(row.owner_hash,creator.owner);
  assert.equal(pickup.phone,body.senderPhone);assert.equal(pickup.address,body.senderAddress);assert.equal(pickup.cityId,1);
  assert.equal(shipment.recipientPhone,body.recipientPhone);assert.equal(shipment.address,body.address);assert.equal(shipment.cityId,3);
  const own=await call('/api/orders/'+id,creator);
  assert.equal(own.status,200);assert.equal(own.data.recipientOnly,undefined);
  assert.equal((await call('/api/orders/'+id,sender)).status,404);
  assert.equal((await call('/api/orders',creator,{...body,senderAddressId:'not-owned',senderAddressVersion:1})).status,404);
  assert.equal(db.prepare('SELECT count(*) n FROM customer_addresses').get().n,0);
  assert.equal(db.prepare('SELECT count(*) n FROM invoice_attempts').get().n,0);
});
