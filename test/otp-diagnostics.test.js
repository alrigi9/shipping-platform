'use strict';
const {test,after}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),crypto=require('node:crypto');
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'otp-diagnostics-'));
Object.assign(process.env,{APP_MODE:'test',DB_PATH:path.join(dir,'db'),SECRETS_KEY_FILE:path.join(dir,'key')});fs.writeFileSync(process.env.SECRETS_KEY_FILE,crypto.randomBytes(32));
const {db,setSetting}=require('../server/db'),otp=require('../server/authentica');
const token='fixture-private-provider-key';setSetting('authentica_token',token);setSetting('authentica_enabled','true');setSetting('authentica_daily_limit','100');
let response,calls=0,number=0;
global.fetch=async(url,options)=>{calls++;assert.ok(url.startsWith('https://api.authentica.sa/api/v2/'));assert.equal(options.headers.Accept,'application/json');assert.equal(options.redirect,'error');return response(url,options);};
const input=()=>({number:'550001'+String(++number).padStart(3,'0'),purpose:'customer',binding:crypto.randomUUID(),ip:crypto.randomUUID(),requestId:crypto.randomUUID()});
const row=id=>otp.history().rows.find(r=>r.id===id);
const json=(body,status=200)=>new Response(JSON.stringify(body),{status,headers:{'Content-Type':'application/json','x-request-id':'request-example'}});
after(()=>{db.close();fs.rmSync(dir,{recursive:true,force:true});});
test('provider validation error is linked to the attempt; only scrubbed diagnostic fields persist',async()=>{
 const p=input();response=()=>json({message:'Invalid phone +966'+p.number+' '+token,code:'invalid_phone',errors:{phone:['The phone must be a valid mobile number.']},otp:'889977',authorization:token,data:{secret:'do-not-retain'}},422);
 await assert.rejects(otp.send(p),e=>e.status===502&&e.providerCode==='http_422');
 const r=otp.history().rows.find(r=>r.phone==='+966'+p.number),d=r.provider[0];
 assert.equal(r.status,'failed');assert.equal(d.http_status,422);assert.equal(d.result,'http_error');assert.equal(d.provider_code,'invalid_phone');assert.match(d.provider_message,/valid mobile/);assert.equal(d.request_id,'request-example');
 const stored=JSON.stringify(db.prepare('SELECT * FROM otp_provider_events').all());for(const secret of [p.number,token,'889977','do-not-retain'])assert.ok(!stored.includes(secret));
});
test('non-JSON failure retains HTTP and content type, without HTML or duplicate SMS sends',async()=>{
 const p=input();response=()=>new Response('<html>private response '+token+'</html>',{status:503,headers:{'Content-Type':'text/html'}});const before=calls;
 await assert.rejects(otp.send(p),e=>e.providerCode==='invalid_response'&&e.unknown);
 const retry=await otp.send(p);assert.equal(calls,before+1);assert.equal(retry.status,'unknown');const d=row(retry.challengeId).provider[0];assert.equal(d.http_status,503);assert.equal(d.content_type,'text/html');assert.equal(d.provider_message,null);assert.equal(d.result,'invalid_response');
});
test('network and timeout causes are distinct; raw exception text and credentials are never retained',async()=>{
 for(const [error,expected]of [[Object.assign(new Error(token+' +966550000000'),{cause:{code:'ECONNRESET'}}),'ECONNRESET'],[Object.assign(new Error('private'),{name:'TimeoutError'}),'timeout']]){
  const p=input();response=()=>{throw error;};await assert.rejects(otp.send(p),e=>e.providerCode==='transport_error');const r=otp.history().rows.find(r=>r.phone==='+966'+p.number);assert.equal(r.provider[0].transport_code,expected);assert.equal(r.provider[0].http_status,null);assert.equal(r.status,'unknown');
 }
});
test('verification rejects bad codes including HTTP 422, then accepts a valid provider result without exposing codes',async()=>{
 const p=input();response=()=>json({success:true,message:'OTP send successfully'});const challenge=await otp.send(p);
 response=()=>json({message:'OTP 384721 is invalid',errors:{otp:['Code 384721 expired']}},422);
 await assert.rejects(otp.verify({id:challenge.challengeId,otp:'384721',binding:p.binding,purpose:p.purpose}),e=>e.status===400);
 assert.equal(row(challenge.challengeId).outcome,'pending');
 response=()=>json({status:true,message:'Verified code 923847',otp:'923847'});
 await otp.verify({id:challenge.challengeId,otp:'923847',binding:p.binding,purpose:p.purpose});
 const r=row(challenge.challengeId);assert.equal(r.outcome,'verified');assert.equal(r.provider.length,3);const stored=JSON.stringify(r.provider);assert.ok(!stored.includes('384721'));assert.ok(!stored.includes('923847'));
});
test('JSON rejection on HTTP 200 and malformed JSON shapes are diagnosed accurately',async()=>{
 let p=input();response=()=>json({success:false,message:'Recipient unavailable',error:{code:'recipient_unavailable'}});
 await assert.rejects(otp.send(p));let r=otp.history().rows.find(r=>r.phone==='+966'+p.number);assert.equal(r.provider[0].result,'rejected');assert.equal(r.provider[0].provider_code,'recipient_unavailable');
 p=input();response=()=>json(null);await assert.rejects(otp.send(p),e=>e.providerCode==='invalid_response');
 r=otp.history().rows.find(r=>r.phone==='+966'+p.number);assert.equal(r.status,'unknown');
});
test('incomplete phone is rejected locally without contacting provider or inventing a provider error',async()=>{
 const before=calls;await assert.rejects(otp.send({...input(),number:'055123'}),e=>e.status===400);assert.equal(calls,before);
});
