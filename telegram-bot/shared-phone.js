'use strict';
// A convenience suggestion, never an authenticated identity or shipping-party default.
const {loadPendingPayments,savePendingPayments}=require('./pendingPayments');
const {sanitizeFields}=require('./agent');
class SharedPhone {
 constructor(bot){this.path=bot.pendingPaymentsPath+'.contacts';this.rows=loadPendingPayments(this.path).filter(r=>r.orderId==='shared-phone'&&r.expiresAt>Date.now());}
 remember(message){
  const {chat,from,contact}=message;
  if(chat?.type!=='private'||!from?.id||String(chat.id)!==String(from.id)||String(contact?.user_id)!==String(from.id))return false;
  const phone=sanitizeFields({senderPhone:contact.phone_number}).senderPhone;if(!phone)return false;
  this.rows=this.rows.filter(r=>String(r.chatId)!==String(chat.id)&&r.expiresAt>Date.now());
  this.rows.push({chatId:chat.id,orderId:'shared-phone',phone,expiresAt:Date.now()+90*86400000});this.save();return true;
 }
 rememberVerified(chatId,auth){
  const phone=auth?.authenticated&&sanitizeFields({senderPhone:auth.phone}).senderPhone;if(!phone||this.get(chatId)===phone)return;
  this.rows=this.rows.filter(r=>String(r.chatId)!==String(chatId)&&r.expiresAt>Date.now());
  this.rows.push({chatId,orderId:'shared-phone',phone,expiresAt:Date.now()+90*86400000});this.save();
 }
 get(chatId){return this.rows.find(r=>String(r.chatId)===String(chatId)&&r.expiresAt>Date.now())?.phone||null;}
 forget(chatId){this.rows=this.rows.filter(r=>String(r.chatId)!==String(chatId));this.save();}
 prune(){const before=this.rows.length;this.rows=this.rows.filter(r=>r.expiresAt>Date.now());if(before!==this.rows.length)this.save();}
 save(){savePendingPayments(this.path,this.rows);}
}
module.exports={SharedPhone};
