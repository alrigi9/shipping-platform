'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),vm=require('node:vm'),fs=require('node:fs'),crypto=require('node:crypto');
const source=fs.readFileSync(require.resolve('../public/visitor-analytics.js'),'utf8');
function browser(){
 let now=Date.now(),next=0,failNext=false;const calls=[],timers=[],nodes=new Map();
 const storage=()=>{const m=new Map();return {getItem:k=>m.get(k)||null,setItem:(k,v)=>m.set(k,String(v)),removeItem:k=>m.delete(k)}};
 function element(key){if(!nodes.has(key))nodes.set(key,{open:false,classList:{contains:()=>true,add(){},remove(){}},addEventListener(type,fn){this[type]=fn;},show(){this.open=true;},showModal(){this.open=true;},close(){this.open=false;}});return nodes.get(key);}
 const buttons=['basic','replay','none'].map(mode=>Object.assign(element('consent-'+mode),{dataset:{analyticsConsent:mode}}));
 const context={console,crypto:crypto.webcrypto,URL,AbortSignal,Date:class extends Date{static now(){return now}},navigator:{userAgent:'Safari',maxTouchPoints:0},location:{hash:'',hostname:'fixture'},localStorage:storage(),sessionStorage:storage(),setInterval:fn=>timers.push(fn),setTimeout,addEventListener(){},innerWidth:390,innerHeight:844,
  document:{hidden:false,referrer:'',body:{classList:{contains:()=>false}},getElementById:element,querySelector:()=>null,querySelectorAll:()=>buttons,addEventListener(){},documentElement:{scrollHeight:844}},
  fetch:async(url,opts={})=>{const body=opts.body?JSON.parse(opts.body):null;calls.push({url,body});let status=200,result={ok:true};if(url.endsWith('/config'))result={enabled:true,replay:true};else if(url==='/api/analytics/sessions')result={id:String(++next).padStart(32,'0'),token:'a'.repeat(64),createdAt:now,expiresAt:now+43200000,recording:false};else if(url.endsWith('/events'))result={remaining:200,recording:false};else if(url.endsWith('/order')&&failNext){failNext=false;status=503;}return {ok:status===200,status,json:async()=>result};}
 };context.window=context;context.analyticsSchema=require('../public/analytics-schema');vm.runInNewContext(source,context);
 return {context,calls,choose:mode=>element('consent-'+mode).click(),flush:()=>timers[0](),advance:ms=>{now+=ms},fail:()=>{failNext=true}};
}
const settle=async()=>{for(let i=0;i<8;i++)await new Promise(r=>setImmediate(r));};
const links=b=>b.calls.filter(c=>c.url.endsWith('/order'));
test('checkout before analytics readiness links after consent and records its current stage',async()=>{
 const b=browser();await b.context.shipAnalytics.order('owned-order',2);await settle();assert.equal(links(b).length,0);assert.equal(b.calls.filter(c=>c.url==='/api/analytics/sessions').length,0);
 b.choose('basic');await settle();assert.equal(links(b).length,1);assert.deepEqual(links(b)[0].body,{orderId:'owned-order'});
 b.flush();await settle();assert.ok(b.calls.some(c=>c.body?.events?.some(e=>e.type==='stage'&&e.stage===2)));
});
test('repeated checkout milestones deduplicate links while still recording later stages',async()=>{
 const b=browser();await settle();b.choose('basic');await settle();await Promise.all([b.context.shipAnalytics.order('owned-order',2),b.context.shipAnalytics.order('owned-order',3)]);await b.context.shipAnalytics.order('owned-order',4);b.flush();await settle();assert.equal(links(b).length,1);assert.ok(b.calls.some(c=>c.body?.events?.some(e=>e.stage===4)));
});
test('temporary link failure retries on navigation after cooldown, with checkout unblocked',async()=>{
 const b=browser();await settle();b.choose('basic');await settle();b.fail();await b.context.shipAnalytics.order('owned-order',2);assert.equal(links(b).length,1);await b.context.shipAnalytics.navigate();assert.equal(links(b).length,1);b.advance(15001);await b.context.shipAnalytics.navigate();assert.equal(links(b).length,2);await b.context.shipAnalytics.navigate();assert.equal(links(b).length,2);
});
test('opt-out prevents linking and reset removes the pending order before a later consent',async()=>{
 const b=browser();await settle();b.choose('none');await settle();await b.context.shipAnalytics.order('old-order',2);assert.equal(links(b).length,0);b.context.shipAnalytics.clearOrder();b.choose('basic');await settle();assert.equal(links(b).length,0);await b.context.shipAnalytics.order('new-order',2);assert.equal(links(b).length,1);assert.equal(links(b)[0].body.orderId,'new-order');
});
