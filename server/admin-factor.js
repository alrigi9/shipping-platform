'use strict';
const crypto=require('node:crypto'),{db,getSetting,setSetting}=require('./db');
const alphabet='ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
function encode(buf){let value=0,bits=0,out='';for(const b of buf){value=(value<<8)|b;bits+=8;while(bits>=5){bits-=5;out+=alphabet[(value>>>bits)&31];}}if(bits)out+=alphabet[(value<<(5-bits))&31];return out;}
function decode(text){let value=0,bits=0,out=[];for(const ch of text){const n=alphabet.indexOf(ch);if(n<0)throw new Error('Invalid authentication key');value=(value<<5)|n;bits+=5;if(bits>=8){bits-=8;out.push((value>>>bits)&255);}}return Buffer.from(out);}
function code(secret,step){const counter=Buffer.alloc(8);counter.writeBigUInt64BE(BigInt(step));const h=crypto.createHmac('sha1',decode(secret)).update(counter).digest(),o=h[19]&15;return String((h.readUInt32BE(o)&0x7fffffff)%1000000).padStart(6,'0');}
const digest=value=>crypto.createHash('sha256').update(value).digest('hex');
const equal=(a,b)=>a.length===b.length&&crypto.timingSafeEqual(Buffer.from(a),Buffer.from(b));
function match(secret,otp){if(!/^\d{6}$/.test(otp||''))return null;const step=Math.floor(Date.now()/30000);for(const candidate of [step,step-1,step+1])if(equal(code(secret,candidate),otp))return candidate;return null;}
function enabled(){return !!getSetting('admin_totp_secret');}
function verify(value){
  const secret=getSetting('admin_totp_secret');if(!secret)return false;
  return db.transaction(()=>{
    const otp=String(value||'').replace(/\s/g,''),step=match(secret,otp),previous=Number(getSetting('admin_totp_last_step')||-1);
    if(step!==null&&step>previous){setSetting('admin_totp_last_step',step);return true;}
    if(!/^[a-f0-9]{20}$/.test(otp))return false;
    const hashes=JSON.parse(getSetting('admin_recovery_codes')||'[]'),hash=digest(otp),index=hashes.findIndex(h=>equal(h,hash));if(index<0)return false;hashes.splice(index,1);setSetting('admin_recovery_codes',JSON.stringify(hashes));return true;
  }).immediate();
}
function begin(){const secret=encode(crypto.randomBytes(20));setSetting('admin_totp_pending',JSON.stringify({secret,expires:Date.now()+10*60_000}));return {secret,expiresIn:600};}
function activate(otp){
  return db.transaction(()=>{if(enabled())throw new Error('التحقق الإضافي مفعّل بالفعل.');const pending=JSON.parse(getSetting('admin_totp_pending')||'null');if(!pending||pending.expires<Date.now())throw new Error('انتهى طلب الربط؛ ابدأ من جديد.');const step=match(pending.secret,String(otp||''));if(step===null)throw new Error('رمز التطبيق غير صحيح.');const codes=Array.from({length:8},()=>crypto.randomBytes(10).toString('hex'));setSetting('admin_totp_secret',pending.secret);setSetting('admin_totp_last_step',step);setSetting('admin_recovery_codes',JSON.stringify(codes.map(digest)));setSetting('admin_totp_pending','');db.prepare('DELETE FROM admin_sessions').run();return codes;}).immediate();
}
module.exports={enabled,verify,begin,activate,code};
