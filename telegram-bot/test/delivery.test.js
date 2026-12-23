'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {Bot}=require('../bot');const {loadPendingPayments}=require('../pendingPayments');
function fixture(t){
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'delivery-test-'));let sends=0,fail=0,reports=0;
 const client={ensureSession:async()=>{},getCities:async()=>({data:[]}),syncOrder:async id=>({state:'shipped',result:{trackingId:id+'-track',status:'in_transit',priceSar:20}}),getOrder:async id=>({result:{trackingId:id+'-track',status:'in_transit'}}),downloadLabel:async()=>Buffer.from('%PDF-fixture'),reportDelivery:async()=>{reports++;}};
 const telegram={sendMessage:async()=>({message_id:100}),editMessageText:async()=>true,sendDocument:async()=>{sends++;if(fail){fail--;throw Object.assign(new Error('unavailable'),{status:502,telegram:true});}return {message_id:101+sends};}};
 const bot=new Bot({telegram,agent:{},shipchatClientFactory:()=>client,pendingPaymentsPath:path.join(dir,'jobs.json'),paymentPollIntervalMs:60000,paymentPollMaxAttempts:40});
 t.after(()=>{bot.stop();fs.rmSync(dir,{recursive:true,force:true});});
 const track=id=>{const s=bot.sessionFor(1);s.orderId=id;s.orderNumber=id;s.selectedCourier={name:'Fixture'};return bot.delivery.track(1,s);};
 return {bot,client,telegram,track,get sends(){return sends;},set fail(n){fail=n;},get reports(){return reports;}};
}
test('two orders in one chat survive /start and each receives its own label',async t=>{
 const f=fixture(t),a=f.track('order-a'),b=f.track('order-b');await f.bot.handleStart(1,f.bot.sessionFor(1));
 assert.equal(f.bot.delivery.jobs.size,2);await f.bot.delivery.check(a);await f.bot.delivery.check(b);
 assert.equal(f.sends,2);assert.ok(a.deliveryMessageId&&b.deliveryMessageId);assert.equal(f.bot.sessionFor(1).orderId,null);
 await f.bot.delivery.check(a);assert.equal(f.sends,2,'polling never repeats an acknowledged document');
});
test('failed label upload stays durable and is retried after a restart',async t=>{
 const f=fixture(t),job=f.track('order-a');f.fail=1;await f.bot.delivery.check(job);
 assert.equal(job.deliveryMessageId,undefined);assert.equal(job.deliveryAttempts,1);
 const stored=loadPendingPayments(f.bot.pendingPaymentsPath);assert.equal(stored.length,1);assert.equal(stored[0].deliveryMessageId,undefined);
 f.bot.delivery.jobs.clear();f.bot.delivery.load();const restored=f.bot.delivery.jobs.get('order-a');await f.bot.delivery.check(restored);
 assert.equal(f.sends,2);assert.ok(restored.deliveryMessageId);assert.equal(restored.deliveryAttempts,2);
});
test('a failed operational report cannot cause a successful label to be resent',async t=>{
 const f=fixture(t),job=f.track('order-a');f.client.reportDelivery=async()=>{throw new Error('server unavailable');};
 await f.bot.delivery.check(job);assert.equal(f.sends,1);assert.ok(job.deliveryMessageId);
 await f.bot.delivery.check(job);assert.equal(f.sends,1);
});
test('overlapping polls of an order perform only one upload',async t=>{
 const f=fixture(t),job=f.track('order-a');await Promise.all([f.bot.delivery.check(job),f.bot.delivery.check(job)]);assert.equal(f.sends,1);
});
test('paid unfinished jobs remain resumable beyond the old two-hour cutoff',async t=>{
 const f=fixture(t),j=f.track('order-a');j.updatedAt=Date.now()-86400000;f.bot.delivery.save();
 assert.equal(loadPendingPayments(f.bot.pendingPaymentsPath).length,1);
});
test('admin retry unblocks an order and failed uploads never erase its receipt state',async t=>{
 const f=fixture(t),j=f.track('order-a');j.blocked=true;j.nextAt=Date.now()+60000;f.client.deliveryControl=async()=>({delivery:{retry_requested:1234}});await f.bot.delivery.tick();assert.equal(j.blocked,false);assert.ok(j.deliveryMessageId);assert.equal(j.controlSeen,1234);assert.equal(f.sends,1);
});
test('only provider tracking changes notify the customer; refresh updates the existing status card',async t=>{
 const f=fixture(t),j=f.track('order-a');let messages=0,edits=0;f.telegram.sendMessage=async()=>{messages++;return{message_id:100};};f.telegram.editMessageText=async()=>{edits++;};await f.bot.delivery.check(j);const initial=messages;await f.bot.delivery.check(j);assert.equal(messages,initial);
 await f.bot.delivery.check(j,{force:true});assert.equal(messages,initial);assert.ok(edits>0);f.client.getOrder=async()=>({result:{trackingId:'track',status:'delivered'}});await f.bot.delivery.check(j);assert.equal(messages,initial+1);assert.equal(j.closed,true);assert.equal(f.sends,1);
});
test('late verified payment reopens a closed unpaid watch but never bypasses a blocked Telegram chat',async t=>{
 const f=fixture(t),j=f.track('order-late');j.closed=true;f.client.deliveryControl=async()=>({paymentState:'paid',labelReady:true});await f.bot.delivery.tick();assert.ok(j.deliveryMessageId);
 const k=f.track('order-blocked');k.blocked=true;k.closed=false;f.bot.delivery.controlAt=0;await f.bot.delivery.tick();assert.equal(k.blocked,true);assert.equal(k.deliveryMessageId,undefined);
});
test('graceful shutdown waits for active delivery work before completing',async t=>{
 const f=fixture(t);f.bot.delivery.busy.add('in-flight');let completed=false;const draining=f.bot.drain(1000).then(result=>{completed=true;return result;});await new Promise(r=>setTimeout(r,10));assert.equal(completed,false);f.bot.delivery.busy.clear();assert.equal(await draining,true);assert.equal(f.bot.running,false);
});

test('issued shipments keep the PDF and offer a real Instagram URL button to the scoped page',async t=>{
 const f=fixture(t),j=f.track('order-page');let mints=0,card;
 f.client.createWaybillLink=async()=>{mints++;return{url:'https://shipchat.app/waybill/'+'a'.repeat(32)+'#access='+'b'.repeat(64),expiresAt:Date.now()+86400000};};
 f.telegram.sendMessage=async(chat,text,options)=>{card=options;return{message_id:100};};
 await f.bot.delivery.check(j);assert.equal(f.sends,1);assert.equal(mints,1);
 const {convertSend}=require('../zernio-instagram'),converted=convertSend('بوليصتك جاهزة',card);
 assert.equal(converted.body.buttons.length,3);assert.equal(converted.body.buttons[0].type,'url');
 assert.equal(converted.body.buttons[0].url,j.waybillUrl);
 assert.ok(card.reply_markup.inline_keyboard.flat().some(b=>b.callback_data==='order:order-page:label'));
 assert.equal(loadPendingPayments(f.bot.pendingPaymentsPath)[0].waybillUrl,j.waybillUrl);
 await f.bot.delivery.check(j,{force:true});assert.equal(mints,1);assert.equal(f.sends,1);
 j.waybillExpiresAt=0;await f.bot.delivery.check(j,{force:true});assert.equal(mints,2);assert.equal(f.sends,1);
});
test('a missing page service never blocks or duplicates the PDF and can recover on refresh',async t=>{
 const f=fixture(t),j=f.track('order-page-failure');f.client.createWaybillLink=async()=>{throw new Error('offline');};
 await f.bot.delivery.check(j);assert.equal(f.sends,1);assert.ok(j.deliveryMessageId);assert.equal(j.waybillUrl,null);
 assert.equal(f.bot.delivery.buttons(j).reply_markup.inline_keyboard[0][0].callback_data,'order:order-page-failure:view-label');
 f.client.createWaybillLink=async()=>({url:'https://foreign.example/waybill/'+'a'.repeat(32)+'#access='+'b'.repeat(64),expiresAt:Date.now()+86400000});
 assert.equal(await f.bot.delivery.waybillLink(j),null);
 f.client.createWaybillLink=async()=>({url:'https://shipchat.app/waybill/'+'a'.repeat(32)+'#access='+'b'.repeat(64),expiresAt:Date.now()+86400000});
 await f.bot.delivery.check(j,{force:true});assert.ok(j.waybillUrl);assert.equal(f.sends,1);
});

// Consolidated channels (Instagram): the delivery sequence is a single
// captioned PDF — summary + the scoped shipchat.app waybill page link —
// with no follow-up card and no second copy. Telegram keeps its card.
function channelFixture(t,{capabilities,linkFails=false}={}){
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'delivery-channel-'));const messages=[],documents=[];
 const client={ensureSession:async()=>{},syncOrder:async id=>({state:'shipped',result:{trackingId:id+'-track',status:'in_transit',priceSar:20}}),getOrder:async id=>({result:{trackingId:id+'-track',status:'in_transit'}}),downloadLabel:async()=>Buffer.from('%PDF-fixture'),reportDelivery:async()=>{},
  createWaybillLink:async()=>{if(linkFails)throw new Error('link unavailable');return {url:`https://shipchat.app/waybill/${'a'.repeat(32)}#access=${'b'.repeat(64)}`,expiresAt:Date.now()+86400000};}};
 const telegram={...(capabilities?{capabilities}:{}),sendMessage:async(chatId,text)=>{messages.push(text);return{message_id:100};},editMessageText:async()=>true,sendDocument:async(chatId,buf,name,caption)=>{documents.push({name,caption});return{message_id:101};}};
 const bot=new Bot({telegram,agent:{},shipchatClientFactory:()=>client,pendingPaymentsPath:path.join(dir,'jobs.json'),paymentPollIntervalMs:60000,paymentPollMaxAttempts:40});
 t.after(()=>{bot.stop();fs.rmSync(dir,{recursive:true,force:true});});
 const s=bot.sessionFor(1);s.orderId='order-ig';s.orderNumber='order-ig';s.selectedCourier={name:'Fixture'};
 const job=bot.delivery.track(1,s);
 return {bot,job,messages,documents};
}
test('instagram delivers the PDF once and one summary with a real waybill button',async t=>{
 const f=channelFixture(t,{capabilities:{consolidatedDelivery:true,neutralCheckout:true}});
 await f.bot.delivery.check(f.job);
 assert.equal(f.documents.length,1);assert.equal(f.messages.length,1);
 assert.equal(f.documents[0].caption,'بوليصة order-ig');assert.doesNotMatch(f.documents[0].caption,/السعر|ريال|https/);
 assert.match(f.messages[0],/order-ig-track/);assert.ok(f.job.deliveryCardSent);
 const buttons=f.bot.delivery.buttons(f.job).reply_markup.inline_keyboard.flat();assert.match(buttons[0].url,/https:\/\/shipchat.app\/waybill\//);
 await f.bot.delivery.check(f.job);assert.equal(f.documents.length,1);assert.equal(f.messages.length,1);
});
test('instagram PDF and fallback view action survive a temporary page-link failure',async t=>{
 const f=channelFixture(t,{capabilities:{consolidatedDelivery:true},linkFails:true});
 await f.bot.delivery.check(f.job);
 assert.equal(f.documents.length,1);assert.equal(f.messages.length,1);
 assert.equal(f.bot.delivery.buttons(f.job).reply_markup.inline_keyboard[0][0].callback_data,'order:order-ig:view-label');
});
test('summary retries after a failed send without duplicating the PDF',async t=>{
 const f=channelFixture(t,{capabilities:{consolidatedDelivery:true}});const send=f.bot.telegram.sendMessage;
 f.bot.telegram.sendMessage=async()=>{throw new Error('offline');};
 await f.bot.delivery.check(f.job);assert.equal(f.documents.length,1);assert.notEqual(f.job.deliveryCardSent,true);
 f.bot.telegram.sendMessage=send;await f.bot.delivery.check(f.job);assert.equal(f.documents.length,1);assert.equal(f.messages.length,1);assert.equal(f.job.deliveryCardSent,true);
});
test('broker share copy contains the PDF and tracking, with no purchase price, and checks conversation ownership',async t=>{
 const f=channelFixture(t,{capabilities:{consolidatedDelivery:true}});f.job.creatorRole='broker';
 await f.bot.delivery.check(f.job);const count=f.documents.length;
 await f.bot.experience.orderAction(2,'order-ig','share');assert.equal(f.documents.length,count);
 await f.bot.experience.orderAction(1,'order-ig','share');assert.equal(f.documents.length,count+1);
 const text=f.documents.at(-1).caption;assert.match(text,/order-ig-track/);assert.match(text,/عرض وتحميل/);assert.doesNotMatch(text,/20|السعر|ريال/);
 assert.ok(f.bot.delivery.buttons(f.job).reply_markup.inline_keyboard.flat().some(b=>b.callback_data==='order:order-ig:share'));
});
test('telegram delivery keeps its follow-up card after the PDF and no link in the caption',async t=>{
 const f=channelFixture(t);
 await f.bot.delivery.check(f.job);
 assert.equal(f.documents.length,1);assert.equal(f.messages.length,1);
 assert.match(f.messages[0],/^✅ صدرت بوليصتك وأُرسلت هنا/);
 assert.doesNotMatch(f.documents[0].caption,/shipchat\.app\/waybill\//,'no waybill link is minted into the Telegram caption');
});
