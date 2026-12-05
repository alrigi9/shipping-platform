'use strict';
const crypto=require('node:crypto');
const {db}=require('./db');
const otp=require('./authentica');
const secure=process.env.NODE_ENV==='production';
const COOKIE=secure?'__Host-shipping-customer':'shipping-customer';
const BIND=secure?'__Host-shipping-otp':'shipping-otp';
const TTL=90*86400000;
const options={httpOnly:true,secure,sameSite:'strict',path:'/'};
function read(req,name){return(req.headers.cookie||'').split(';').map(x=>x.trim()).find(x=>x.startsWith(name+'='))?.slice(name.length+1);}
function binding(req,res){let token=read(req,BIND);if(!/^[a-f0-9]{64}$/.test(token||'')){token=crypto.randomBytes(32).toString('hex');res.cookie(BIND,token,{...options,maxAge:86400000});}return otp.hash(token);}
function session(req){const token=read(req,COOKIE);if(!/^[a-f0-9]{64}$/.test(token||''))return null;const row=db.prepare('SELECT s.*,a.phone,a.owner_hash FROM customer_sessions s JOIN customer_accounts a ON a.id=s.account_id WHERE s.token_hash=? AND s.expires_at>?').get(otp.hash(token),Date.now());if(row&&Date.now()-row.last_seen>3600000)db.prepare('UPDATE customer_sessions SET last_seen=? WHERE token_hash=?').run(Date.now(),row.token_hash);return row||null;}
function create(number,res){let account=db.prepare('SELECT * FROM customer_accounts WHERE phone=?').get(number);if(!account){account={id:crypto.randomUUID(),owner_hash:crypto.randomBytes(32).toString('hex')};db.prepare('INSERT INTO customer_accounts(id,phone,owner_hash,created_at) VALUES(?,?,?,?)').run(account.id,number,account.owner_hash,Date.now());}
 const token=crypto.randomBytes(32).toString('hex'),now=Date.now();
 db.prepare('DELETE FROM customer_sessions WHERE expires_at<=?').run(now);
 db.prepare('INSERT INTO customer_sessions VALUES(?,?,?,?,?)').run(otp.hash(token),account.id,now,now,now+TTL);
 res.cookie(COOKIE,token,{...options,maxAge:TTL});return {authenticated:true,phone:number,expiresAt:now+TTL};
}
function assertSender(req,number){if(!otp.config().enabled)return;const row=session(req);if(!row||row.phone!==otp.phone(number))throw Object.assign(new Error('أكد رقم جوال المرسل للمتابعة.'),{status:401});}
function mount(app,asyncH){
 const limit=require('./limits');
 app.get('/api/customer/session',(req,res)=>{binding(req,res);const row=session(req);res.json({ok:true,enabled:otp.config().enabled,authenticated:!!row,phone:row?.phone||null,expiresAt:row?.expires_at||null});});
 app.post('/api/customer/otp/send',limit(12,3600000,200),asyncH(async(req,res)=>{const number=otp.phone(req.body?.phone),row=session(req);if(row?.phone===number)return res.json({ok:true,authenticated:true,phone:number});res.json({ok:true,...await otp.send({number,purpose:'customer',binding:binding(req,res),ip:req.ip,requestId:req.body?.requestId})});}));
 app.post('/api/customer/otp/verify',limit(30,3600000,500),asyncH(async(req,res)=>{if(!otp.config().enabled)return res.status(503).json({ok:false,error:'التحقق بالجوال غير متاح حاليًا.'});res.json({ok:true,...await otp.verify({id:req.body?.challengeId,otp:req.body?.otp,binding:binding(req,res),purpose:'customer',onVerified:number=>create(number,res)})});}));
 app.post('/api/customer/logout',(req,res)=>{const row=session(req);if(row)db.prepare(req.body?.all===true?'DELETE FROM customer_sessions WHERE account_id=?':'DELETE FROM customer_sessions WHERE token_hash=?').run(req.body?.all===true?row.account_id:row.token_hash);for(const name of [COOKIE,BIND,secure?'__Host-shipping':'shipping'])res.clearCookie(name,options);res.json({ok:true});});
}
module.exports={mount,session,assertSender};
