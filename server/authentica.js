'use strict';
const crypto=require('node:crypto');
const {db,getSetting,setSetting}=require('./db');
const fail=(message,status=400)=>{throw Object.assign(new Error(message),{status});};
const hash=v=>crypto.createHash('sha256').update(v).digest('hex');
const BASE='https://api.authentica.sa/api/v2/';
db.exec(`CREATE TABLE IF NOT EXISTS otp_events (
 id TEXT PRIMARY KEY, phone TEXT NOT NULL, purpose TEXT NOT NULL, binding TEXT NOT NULL,
 ip_hash TEXT NOT NULL, request_id TEXT NOT NULL, config_version TEXT NOT NULL, template_id INTEGER NOT NULL,
 status TEXT NOT NULL, outcome TEXT NOT NULL DEFAULT 'pending', error_code TEXT,
 attempts INTEGER NOT NULL DEFAULT 0, verifying_until INTEGER NOT NULL DEFAULT 0,
 created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, verified_at INTEGER,
 UNIQUE(binding,request_id)
);
CREATE INDEX IF NOT EXISTS otp_phone_time ON otp_events(phone,created_at);
CREATE INDEX IF NOT EXISTS otp_time ON otp_events(created_at);
CREATE TABLE IF NOT EXISTS customer_accounts(id TEXT PRIMARY KEY,phone TEXT UNIQUE NOT NULL,owner_hash TEXT UNIQUE NOT NULL,created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS customer_sessions(token_hash TEXT PRIMARY KEY,account_id TEXT NOT NULL REFERENCES customer_accounts(id),created_at INTEGER NOT NULL,last_seen INTEGER NOT NULL,expires_at INTEGER NOT NULL);`);
function phone(value){let p=String(value||'').trim().replace(/[٠-٩]/g,c=>String(c.charCodeAt(0)-1632));if(!/^(?:0|\+?966)?5[0-9]{8}$/.test(p))fail('أدخل 9 أرقام تبدأ بـ5 بعد مفتاح السعودية.');return '+966'+p.replace(/^(?:0|\+?966)/,'');}
function config(){return {token:getSetting('authentica_token')||'',templateId:Number(getSetting('authentica_template')||1),dailyLimit:Number(getSetting('authentica_daily_limit')||100),phoneDailyLimit:Number(getSetting('authentica_phone_daily_limit')||10),enabled:getSetting('authentica_enabled')==='true',version:getSetting('authentica_version')||'',tested:getSetting('authentica_tested')==='true'};}
function view(){const c=config();return {configured:!!c.token,maskedToken:c.token?'••••••'+c.token.slice(-4):null,templateId:c.templateId,dailyLimit:c.dailyLimit,phoneDailyLimit:c.phoneDailyLimit,enabled:c.enabled,tested:c.tested,customerSessionDays:90,adminSessionDays:30};}
async function call(endpoint,body,token=config().token,eventId=null){
 if(!token)fail('أضف توكن Authentica أولًا.');
 const diagnostics=require('./otp-diagnostics'),started=Date.now(),secrets=[token,body?.phone,body?.otp];
 let r,data;
 const record=(result,error)=>diagnostics.record({eventId,operation:endpoint,result,response:r,data,error,started,secrets});
 try {r=await fetch(BASE+endpoint,{method:body?'POST':'GET',headers:{'Accept':'application/json','Content-Type':'application/json','X-Authorization':token},...(body?{body:JSON.stringify(body)}:{}),redirect:'error',signal:AbortSignal.timeout(12000)});}
 catch(e){record('transport_error',e);throw Object.assign(new Error('تعذر تأكيد الاتصال بخدمة الرسائل. انتظر قبل إعادة المحاولة.'),{status:502,providerCode:'transport_error',unknown:true});}
 try {data=await r.json();if(!data||typeof data!=='object'||Array.isArray(data))throw Error('Invalid response shape');}
 catch {record('invalid_response');throw Object.assign(new Error('وصل رد غير مقروء من خدمة الرسائل. انتظر قبل إعادة المحاولة.'),{status:502,providerCode:'invalid_response',unknown:true});}
 if(!r.ok){
  record('http_error');const status=r.status;
  if(endpoint==='verify-otp'&&status===422)fail('رمز التحقق غير صحيح أو انتهت صلاحيته.');
  throw Object.assign(new Error(status===401||status===403?'رفضت Authentica بيانات الربط؛ راجع إعدادات خدمة الرسائل.':status===429?'بلغت حد المحاولات لدى Authentica. انتظر ثم حاول.':endpoint==='send-otp'&&status===422?'لم تقبل خدمة الرسائل بيانات طلب الإرسال. راجع رقم الجوال وحاول مجددًا.':'رفضت خدمة الرسائل الطلب. حاول لاحقًا أو تواصل مع الدعم.'),{status:502,providerCode:'http_'+status,unknown:status>=500});
 }
 const accepted=endpoint==='verify-otp'?data.status===true:data.success===true;
 record(accepted?'accepted':'rejected');
 return data;
}
async function balance(token){const r=await call('balance',null,token);const value=Number(r.data?.balance);if(r.success!==true||r.data?.balance==null||!Number.isFinite(value)||value<0)fail('تعذر قراءة رصيد Authentica.',502);return {balance:value,unit:'credits',checkedAt:new Date().toISOString()};}
async function save(body){
 const old=config(),token=typeof body.token==='string'&&body.token.trim()?body.token.trim():old.token;
 const templateId=Number(body.templateId),dailyLimit=Number(body.dailyLimit),phoneDailyLimit=body.phoneDailyLimit===undefined?old.phoneDailyLimit:Number(body.phoneDailyLimit);
 if(!token||token.length<8||token.length>4096||/[\r\n]/.test(token))fail('توكن التطبيق غير صالح.');
 if(!Number.isSafeInteger(templateId)||templateId<1||!Number.isInteger(dailyLimit)||dailyLimit<1||dailyLimit>1000)fail('أدخل رقم قالب صحيح وحدًا يوميًا من 1 إلى 1000.');
 if(!Number.isInteger(phoneDailyLimit)||phoneDailyLimit<1||phoneDailyLimit>100)fail('أدخل حد رسائل لكل رقم من 1 إلى 100 خلال 24 ساعة.');
 const changed=token!==old.token||templateId!==old.templateId;
 if(body.enabled===true&&(changed||!old.tested))fail('احفظ الربط واختبر إرسال الرمز والتحقق منه قبل تفعيله للعملاء.');
 const result=await balance(token);
 db.transaction(()=>{
  const current=config();
  if(current.version!==old.version||current.token!==old.token)fail('تغيرت إعدادات الربط أثناء التحقق. حدّث الصفحة وحاول مجددًا.',409);
  if(body.enabled===true&&!current.tested)fail('اختبر الربط الحالي قبل تفعيل العملاء.',409);
  setSetting('authentica_token',token);setSetting('authentica_template',templateId);setSetting('authentica_daily_limit',dailyLimit);setSetting('authentica_phone_daily_limit',phoneDailyLimit);
  if(changed){setSetting('authentica_version',crypto.randomUUID());setSetting('authentica_tested','false');db.prepare("UPDATE otp_events SET outcome='superseded' WHERE outcome='pending'").run();}
  setSetting('authentica_enabled',body.enabled===true?'true':'false');
 }).immediate();
 return {...view(),...result};
}
function clear(){db.transaction(()=>{for(const key of ['authentica_token','authentica_version','authentica_tested','authentica_enabled'])setSetting(key,'');db.prepare("UPDATE otp_events SET outcome='superseded' WHERE outcome='pending'").run();}).immediate();}
function challengeView(row){return {challengeId:row.id,phone:row.phone,status:row.status,outcome:row.outcome,expiresAt:row.expires_at,resendAt:row.created_at+60000};}
async function send({number,purpose,binding,ip,requestId}){
 const c=config(),normalized=phone(number),now=Date.now();
 if(!c.token)fail('خدمة التحقق غير مضبوطة.',503);
 if(purpose!=='admin_test'&&!c.enabled)fail('تسجيل الدخول بالجوال غير متاح حاليًا.',503);
 if(!/^[a-zA-Z0-9_-]{16,80}$/.test(requestId||''))fail('معرف محاولة الإرسال غير صالح.');
 const reservation=db.transaction(()=>{
  const prior=db.prepare('SELECT * FROM otp_events WHERE binding=? AND request_id=?').get(binding,requestId);
  if(prior){if(prior.phone!==normalized||prior.purpose!==purpose)fail('معرف المحاولة مستخدم لطلب آخر.',409);if(prior.status==='sending'&&now-prior.created_at>20000){db.prepare("UPDATE otp_events SET status='unknown',error_code='interrupted' WHERE id=?").run(prior.id);prior.status='unknown';}return {row:prior,reused:true};}
  const since=now-86400000,ipHash=hash(ip||'unknown');
  if(db.prepare('SELECT count(*) n FROM otp_events WHERE created_at>?').get(since).n>=c.dailyLimit)fail('وصل إرسال الرسائل للحد اليومي. حاول لاحقًا أو تواصل مع الدعم.',429);
  if(db.prepare('SELECT count(*) n FROM otp_events WHERE phone=? AND created_at>?').get(normalized,now-60000).n)fail('انتظر دقيقة قبل طلب رمز جديد.',429);
  if(db.prepare('SELECT count(*) n FROM otp_events WHERE phone=? AND created_at>?').get(normalized,since).n>=c.phoneDailyLimit)fail(`وصل رقمك للحد المسموح: ${c.phoneDailyLimit} رسائل تحقق خلال 24 ساعة. حاول لاحقًا بعد انتهاء الحد.`,429);
  if(db.prepare('SELECT count(*) n FROM otp_events WHERE ip_hash=? AND created_at>?').get(ipHash,now-3600000).n>=10)fail('محاولات كثيرة من هذا الاتصال؛ حاول لاحقًا.',429);
  db.prepare("UPDATE otp_events SET outcome='superseded' WHERE phone=? AND outcome='pending'").run(normalized);
  const id=crypto.randomUUID();
  db.prepare("INSERT INTO otp_events(id,phone,purpose,binding,ip_hash,request_id,config_version,template_id,status,created_at,expires_at) VALUES(?,?,?,?,?,?,?,?,'sending',?,?)").run(id,normalized,purpose,binding,ipHash,requestId,c.version,c.templateId,now,now+300000);
  return {row:db.prepare('SELECT * FROM otp_events WHERE id=?').get(id),reused:false};
 }).immediate();
 if(reservation.reused)return {...challengeView(reservation.row),reused:true};
 const id=reservation.row.id;
 try{const r=await call('send-otp',{method:'sms',phone:normalized,template_id:c.templateId},c.token,id);if(r.success!==true)throw Object.assign(new Error('لم تقبل Authentica إرسال الرسالة؛ راجع إعدادات الربط.'),{status:502,providerCode:'send_rejected'});db.prepare("UPDATE otp_events SET status='accepted' WHERE id=?").run(id);}
 catch(e){db.prepare('UPDATE otp_events SET status=?,error_code=? WHERE id=?').run(e.unknown?'unknown':'failed',e.providerCode||'send_failed',id);throw e;}
 return challengeView(db.prepare('SELECT * FROM otp_events WHERE id=?').get(id));
}
async function verify({id,otp,binding,purpose,onVerified}){
 if(typeof otp!=='string'||!/^\d{4,8}$/.test(otp))fail('أدخل رمز التحقق المرسل إليك.');
 const now=Date.now(),c=config();
 const row=db.transaction(()=>{
  const r=db.prepare('SELECT * FROM otp_events WHERE id=? AND binding=? AND purpose=?').get(String(id||''),binding,purpose);
  if(!r||r.outcome!=='pending'||r.expires_at<=now||r.config_version!==c.version||!['accepted','unknown'].includes(r.status))fail('انتهت صلاحية المحاولة أو استُخدمت. اطلب رمزًا جديدًا.');
  if(r.attempts>=5)fail('تجاوزت محاولات التحقق المسموحة.',429);
  if(r.verifying_until>now)fail('جاري التحقق من الرمز؛ انتظر.',409);
  db.prepare('UPDATE otp_events SET attempts=attempts+1,verifying_until=? WHERE id=?').run(now+20000,r.id);return r;
 }).immediate();
 try{
  const result=await call('verify-otp',{phone:row.phone,otp},c.token,row.id);
  if(result.status!==true)fail('رمز التحقق غير صحيح أو انتهت صلاحيته.');
  return db.transaction(()=>{
   const r=db.prepare('SELECT * FROM otp_events WHERE id=?').get(row.id);
   if(r.outcome!=='pending'||r.expires_at<=Date.now()||config().version!==row.config_version)fail('انتهت صلاحية محاولة التحقق.');
   db.prepare("UPDATE otp_events SET outcome='verified',verified_at=? WHERE id=?").run(Date.now(),row.id);
   if(purpose==='admin_test')setSetting('authentica_tested','true');
   return onVerified?onVerified(row.phone):{verified:true};
  }).immediate();
 }finally{db.prepare('UPDATE otp_events SET verifying_until=0 WHERE id=?').run(row.id);}
}
function history(query={}){
 const page=Math.max(1,Math.min(100000,Math.floor(Number(query.page)||1))),rawSearch=String(query.phone||'').trim().slice(0,20).replace(/[٠-٩]/g,c=>String(c.charCodeAt(0)-1632));
 const search=/^(?:0|\+?966)?5[0-9]{8}$/.test(rawSearch)?phone(rawSearch):rawSearch;
 const where=search?' WHERE phone LIKE ?':'',params=search?['%'+search.replace(/[%_]/g,'')+'%']:[];
 const total=db.prepare('SELECT count(*) n FROM otp_events'+where).get(...params).n;
 const rows=db.prepare('SELECT id,phone,purpose,template_id,status,outcome,error_code,attempts,created_at,expires_at,verified_at FROM otp_events'+where+' ORDER BY created_at DESC,rowid DESC LIMIT 25 OFFSET ?').all(...params,(page-1)*25);
 const stats=db.prepare("SELECT count(*) total,coalesce(sum(status='accepted'),0) accepted,coalesce(sum(status='failed'),0) failed,coalesce(sum(status IN ('unknown','sending')),0) unknown,coalesce(sum(outcome='verified'),0) verified,coalesce(sum(created_at>?),0) last24h FROM otp_events").get(Date.now()-86400000);
 return {page,total,rows:rows.map(row=>({...row,provider:require('./otp-diagnostics').history(row.id)})),stats};
}
module.exports={config,view,save,clear,balance,send,verify,history,phone,hash};
