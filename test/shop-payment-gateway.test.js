'use strict';
const {test,after}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'shop-gateway-'));process.env.APP_MODE='test';process.env.DB_PATH=path.join(dir,'db');process.env.SECRETS_ENCRYPTION='enabled';process.env.SECRETS_KEY_FILE=path.join(dir,'key');fs.writeFileSync(process.env.SECRETS_KEY_FILE,require('node:crypto').randomBytes(32));process.env.MOYASAR_PUBLISHABLE_KEY='pk_test_fixture';process.env.MOYASAR_SECRET_KEY='sk_test_fixture';
const gw=require('../server/gateways'),{db}=require('../server/db'),original=global.fetch;
after(()=>{global.fetch=original;db.close();fs.rmSync(dir,{recursive:true});});
test('Moyasar payload preserves merchant context while protecting reconciliation IDs and metadata limits',async()=>{
 let sent,calls=0;global.fetch=async(url,options)=>{calls++;sent=JSON.parse(options.body);return new Response(JSON.stringify({id:'pi_fixture',client_secret:'pi_secret_fixture',amount:sent.amount,currency:sent.currency}),{status:200,headers:{'Content-Type':'application/json'}});};
 const input={orderId:'shop-order',amountSar:198,attemptId:'attempt-fixture',description:'Two bundles',metadata:{channel:'shipchat_shop',order_id:'spoofed',attempt_id:'spoofed',items:'باكج × 2'}};
 await gw.createMoyasarIntent(input);assert.equal(sent.amount,19800);assert.equal(sent.metadata.order_id,'shop-order');assert.equal(sent.metadata.attempt_id,'attempt-fixture');assert.equal(sent.metadata.items,'باكج × 2');assert.equal(sent.description,'Two bundles');
 for(const metadata of [{long:'a'.repeat(501)},{number:3},Object.fromEntries(Array.from({length:29},(_,i)=>['k'+i,'v']))])await assert.rejects(gw.createMoyasarIntent({...input,metadata}),/مرجع الدفع/);
 assert.equal(calls,1);
});
