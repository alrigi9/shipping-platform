'use strict';
// Remember server-issued account sessions, never OTP codes or shipment fields.
// The backend still checks expiry/revocation and phone ownership on every checkout.
const {loadPendingPayments,savePendingPayments}=require('./pendingPayments');
const {sanitizeFields}=require('./agent');
const COOKIE_NAMES=['shipping-customer','__Host-shipping-customer'];
class Accounts {
 constructor(bot){this.bot=bot;this.path=bot.pendingPaymentsPath+'.accounts';this.rows=loadPendingPayments(this.path).filter(r=>r.orderId==='account'&&r.expiresAt>Date.now());}
 remember(chatId,client,auth){
  if(!auth?.authenticated||!sanitizeFields({senderPhone:auth.phone}).senderPhone)return false;
  this.bot.sharedPhone?.rememberVerified(chatId,auth);
  this.bot.clients.set(chatId,client);
  const cookies=Object.fromEntries(COOKIE_NAMES.filter(k=>/^[a-f0-9]{64}$/.test(client.jar?.cookies.get(k)||'')).map(k=>[k,client.jar.cookies.get(k)]));
  if(!Object.keys(cookies).length||!Number.isFinite(auth.expiresAt)||auth.expiresAt<=Date.now())return false;
  this.rows=this.rows.filter(r=>String(r.chatId)!==String(chatId)&&r.expiresAt>Date.now());
  this.rows.push({chatId,orderId:'account',cookies,expiresAt:auth.expiresAt});this.save();return true;
 }
 restore(chatId,client){
  const r=this.rows.find(r=>String(r.chatId)===String(chatId)&&r.expiresAt>Date.now());
  if(r&&client.jar)for(const k of COOKIE_NAMES)if(/^[a-f0-9]{64}$/.test(r.cookies?.[k]||''))client.jar.cookies.set(k,r.cookies[k]);
  return client;
 }
 forget(chatId){const before=this.rows.length;this.rows=this.rows.filter(r=>String(r.chatId)!==String(chatId));if(before!==this.rows.length)this.save();}
 prune(){const before=this.rows.length;this.rows=this.rows.filter(r=>r.expiresAt>Date.now());if(before!==this.rows.length)this.save();}
 save(){savePendingPayments(this.path,this.rows);}
}
module.exports={Accounts};
