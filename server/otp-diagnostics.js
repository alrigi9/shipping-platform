'use strict';
const {db}=require('./db');
db.exec(`CREATE TABLE IF NOT EXISTS otp_provider_events (
 id INTEGER PRIMARY KEY AUTOINCREMENT,event_id TEXT,operation TEXT NOT NULL,
 result TEXT NOT NULL,http_status INTEGER,provider_code TEXT,provider_message TEXT,
 transport_code TEXT,content_type TEXT,request_id TEXT,duration_ms INTEGER,created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS otp_provider_event ON otp_provider_events(event_id,id);`);
// Only explicit diagnostic fields are retained, never response bodies or request values.
function clean(value,secrets=[]){
 if(typeof value!=='string'&&typeof value!=='number')return null;
 let s=String(value).slice(0,4096);
 for(const secret of secrets.filter(Boolean))s=s.split(String(secret)).join('[محجوب]');
 s=s.replace(/<[^>]*>/g,' ').replace(/https?:\/\/\S+/gi,'[رابط محجوب]')
  .replace(/[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}/g,'[بريد محجوب]')
  .replace(/(?:bearer|token|authorization|api[_ -]?key|otp|password|رمز التحقق)\s*["':= -]+[^\s,;}]+/gi,'[بيانات محجوبة]')
  .replace(/[+\d٠-٩][\d٠-٩ ().+-]{3,}/g,'[رقم محجوب]')
  .replace(/[A-Za-z0-9_./+=-]{32,}/g,'[معرف محجوب]')
  .replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g,' ').replace(/\s+/g,' ').trim();
 return s.slice(0,500)||null;
}
function fields(data,secrets){
 const messages=[];
 const add=v=>{const s=clean(v,secrets);if(s&&!messages.includes(s))messages.push(s);};
 add(data?.message);add(data?.error_description);add(data?.error?.message);add(data?.error);
 // Validation messages from the provider, without retaining arbitrary field names/data.
 for(const value of Object.values(data?.errors&&typeof data.errors==='object'?data.errors:{}).slice(0,8)){
  if(Array.isArray(value))value.slice(0,3).forEach(add);else add(value);
 }
 return {provider_code:clean(data?.error_code??data?.code??data?.error?.code,secrets),provider_message:messages.join(' · ').slice(0,1000)||null};
}
function record({eventId,operation,result,response,data,error,started,secrets=[]}){
 try{
  const status=Number.isInteger(response?.status)?response.status:null;
  const contentType=String(response?.headers?.get('content-type')||'').split(';')[0];
  const type=/^[a-zA-Z0-9.+-]+\/[a-zA-Z0-9.+-]+$/.test(contentType)?contentType.slice(0,80):null;
  const requestId=clean(response?.headers?.get('x-request-id')||response?.headers?.get('request-id'),secrets);
  const transport=error?.name==='TimeoutError'?'timeout':error?.name==='AbortError'?'aborted':
   ['ENOTFOUND','EAI_AGAIN','ECONNRESET','ECONNREFUSED','ETIMEDOUT','UND_ERR_CONNECT_TIMEOUT','UND_ERR_SOCKET','CERT_HAS_EXPIRED','UNABLE_TO_VERIFY_LEAF_SIGNATURE'].includes(error?.cause?.code)?error.cause.code:error?'network_error':null;
  const f=fields(data,secrets),now=Date.now();
  db.prepare('INSERT INTO otp_provider_events(event_id,operation,result,http_status,provider_code,provider_message,transport_code,content_type,request_id,duration_ms,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)')
   .run(eventId||null,operation,result,status,f.provider_code,f.provider_message,transport,type,requestId,Math.max(0,now-started),now);
  db.prepare('DELETE FROM otp_provider_events WHERE created_at<? OR id<=(SELECT max(id)-10000 FROM otp_provider_events)').run(now-90*86400000);
 }catch{console.error('[otp-diagnostics] Could not persist provider diagnostic');}
}
function history(id){return db.prepare('SELECT operation,result,http_status,provider_code,provider_message,transport_code,content_type,request_id,duration_ms,created_at FROM otp_provider_events WHERE event_id=? ORDER BY id DESC LIMIT 10').all(id);}
module.exports={record,history};
