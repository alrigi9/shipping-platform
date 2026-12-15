'use strict';
const crypto=require('node:crypto');
// Derived solely in memory. Provision only sha256(serviceKey) on the backend.
const serviceKey=token=>crypto.createHmac('sha256',token).update('shipchat-store-manager-v1').digest('hex');
class Manager {
 constructor({telegram,baseUrl,key,fetchImpl=fetch}){this.telegram=telegram;this.baseUrl=baseUrl;this.key=key;this.fetch=fetchImpl;this.busy=false;this.timer=null;this.running=false;this.pendingAck=null;}
 async request(path,body){const res=await this.fetch(this.baseUrl+'/api/shop-manager-bot/'+path,{method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer '+this.key},body:JSON.stringify(body),signal:AbortSignal.timeout(15000)});const data=await res.json();if(!res.ok){const e=new Error(data.error||'تعذر الاتصال بخدمة تنبيهات المتجر.');e.status=res.status;throw e;}return data;}
 async handle(message){const text=(message.text||'').trim(),match=text.match(/^\/start(?:@\w+)? shopadmin_([A-Za-z0-9_-]{32})$/),report=/^\/shop_report(?:@\w+)?$/.test(text);if(!match&&!report&&!/^\/start(?:@\w+)? shopadmin_/.test(text))return false;
 const id=message.chat?.id;if(message.chat?.type!=='private'||String(id)!==String(message.from?.id)||message.from?.is_bot){await this.telegram.sendMessage(id,'افتح رابط الربط في محادثتك الخاصة مع البوت.');return true;}
 try{if(match){const r=await this.request('claim',{token:match[1],chatId:id,userId:message.from.id,chatType:message.chat.type,isBot:!!message.from.is_bot,username:message.from.username,name:[message.from.first_name,message.from.last_name].filter(Boolean).join(' ')});const u=r.settings.recipient;await this.telegram.sendMessage(id,`تم ربط تنبيهات المتجر بحسابك ✅\n${u.name}${u.username?' — @'+u.username:''}\nمعرّف الحساب: ${u.userId}\nسنرسل الطلبات المدفوعة الجديدة وتنبيهات التشغيل. التقرير اليومي الساعة ${String(r.settings.reportHour).padStart(2,'0')}:00 بتوقيت السعودية عن اليوم السابق.\nأرسل /shop_report لتقرير اليوم. يمكنك تعديل التنبيهات أو فصل الحساب من الأدمن.`);}else if(report){const r=await this.request('report',{chatId:id});await this.telegram.sendMessage(id,r.text);}else await this.telegram.sendMessage(id,'رابط الربط غير صالح؛ استخدم رابطًا جديدًا من الأدمن.');}
 catch(e){await this.telegram.sendMessage(id,e.status&&e.status<500?e.message:'تعذر ربط التنبيهات أو جلب التقرير الآن. حاول لاحقًا.');}return true;
 }
 async tick(){if(this.busy)return false;this.busy=true;try{if(this.pendingAck){await this.request('ack',this.pendingAck);this.pendingAck=null;}const {job}=await this.request('next',{});if(!job)return false;try{const sent=await this.telegram.sendMessage(job.chatId,job.text,{reply_markup:{inline_keyboard:[[{text:'فتح طلبات المتجر',url:job.url}]]}});this.pendingAck={id:job.id,lease:job.lease,messageId:sent.message_id};}catch(e){this.pendingAck={id:job.id,lease:job.lease,blocked:e.status===403};}await this.request('ack',this.pendingAck);this.pendingAck=null;return true;}finally{this.busy=false;}}
 start(){if(this.running)return;this.running=true;const loop=async()=>{let delivered=false;try{delivered=await this.tick();}catch{/* Persisted outbox resumes after service recovery; never log credentials. */}if(this.running){this.timer=setTimeout(loop,delivered?1200:5000);this.timer.unref?.();}};void loop();}
 stop(){this.running=false;clearTimeout(this.timer);}
}
module.exports={Manager,serviceKey};
