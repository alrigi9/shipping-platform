'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {Accounts}=require('../accounts'),{ShipChatClient}=require('../shipchat');
test('verified account cookies survive restart encrypted, isolated by chat and bounded by server expiry',t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'account-test-')),old=process.env.TELEGRAM_BOT_TOKEN;process.env.TELEGRAM_BOT_TOKEN='fixture-only-credential';
 t.after(()=>{if(old===undefined)delete process.env.TELEGRAM_BOT_TOKEN;else process.env.TELEGRAM_BOT_TOKEN=old;fs.rmSync(dir,{recursive:true,force:true});});
 const bot=()=>({pendingPaymentsPath:path.join(dir,'state'),clients:new Map()}),a=new Accounts(bot()),client=new ShipChatClient('http://fixture');
 client.jar.cookies.set('__Host-shipping-customer','c'.repeat(64));client.jar.cookies.set('__Host-shipping-otp','d'.repeat(64));
 assert.equal(a.remember(1,client,{authenticated:false}),false);assert.equal(fs.existsSync(a.path),false);
 assert.equal(a.remember(1,client,{authenticated:true,phone:'+966550000000',expiresAt:Date.now()+60000}),true);
 const raw=fs.readFileSync(a.path,'utf8');assert.doesNotMatch(raw,/cccccccc|dddddddd|550000000|shipping-customer/);assert.equal(fs.statSync(a.path).mode&0o777,0o600);
 const resumed=new Accounts(bot()),restored=resumed.restore(1,new ShipChatClient('http://fixture'));
 assert.equal(restored.jar.cookies.get('__Host-shipping-customer'),'c'.repeat(64));assert.equal(restored.jar.cookies.has('__Host-shipping-otp'),false);
 assert.equal(resumed.restore(2,new ShipChatClient('http://fixture')).jar.cookies.size,0);
 resumed.rows[0].expiresAt=Date.now()-1;resumed.save();assert.equal(new Accounts(bot()).restore(1,new ShipChatClient('http://fixture')).jar.cookies.size,0);
});
