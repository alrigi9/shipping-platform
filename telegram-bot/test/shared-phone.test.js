'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {SharedPhone}=require('../shared-phone');
test('shared-phone suggestions survive encrypted restart, expire, and stay scoped to the sharing private user',t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'shared-phone-')),old=process.env.TELEGRAM_BOT_TOKEN;process.env.TELEGRAM_BOT_TOKEN='fixture-only-credential';
 t.after(()=>{if(old===undefined)delete process.env.TELEGRAM_BOT_TOKEN;else process.env.TELEGRAM_BOT_TOKEN=old;fs.rmSync(dir,{recursive:true,force:true});});
 const bot={pendingPaymentsPath:path.join(dir,'state')},p=new SharedPhone(bot),message={chat:{id:1,type:'private'},from:{id:1},contact:{user_id:1,phone_number:'+966550000000'}};
 assert.equal(p.remember({...message,contact:{phone_number:'0550000000'}}),false);
 assert.equal(p.remember({...message,chat:{id:1,type:'group'}}),false);assert.equal(p.remember({...message,from:{id:2}}),false);
 assert.equal(p.remember(message),true);assert.doesNotMatch(fs.readFileSync(p.path,'utf8'),/0550000000/);assert.equal(fs.statSync(p.path).mode&0o777,0o600);
 const restored=new SharedPhone(bot);assert.equal(restored.get(1),'0550000000');assert.equal(restored.get(2),null);
 restored.rows[0].expiresAt=Date.now()-1;restored.prune();assert.equal(new SharedPhone(bot).get(1),null);
 p.forget(1);assert.equal(new SharedPhone(bot).get(1),null);
});
