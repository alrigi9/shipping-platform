'use strict';
// Per-order durable work. Conversation resets never cancel a paid order's delivery.
const {loadPendingPayments,savePendingPayments}=require('./pendingPayments');
const {ShipChatClient}=require('./shipchat');
const terminal=/^(delivered|تم التسليم|cancelled|canceled|returned|مرتجع)$/i;
class DeliveryQueue {
  constructor(bot){this.bot=bot;this.jobs=new Map();this.clients=new Map();this.busy=new Set();this.timer=null;this.controlAt=0;this.maintenanceBusy=false;}
  // Instagram receives the PDF plus one compact summary with real action
  // buttons. Retrying a missing summary must never resend an accepted PDF.
  consolidated(){return !!this.bot.telegram?.capabilities?.consolidatedDelivery;}
  save(){savePendingPayments(this.bot.pendingPaymentsPath,[...this.jobs.values()]);}
  load(){for(const r of loadPendingPayments(this.bot.pendingPaymentsPath))this.jobs.set(r.orderId,{...r,reportPending:r.reportPending||(r.v===2?null:'watching'),selectedCourier:r.selectedCourier||(r.courierName?{name:r.courierName,priceSar:r.courierPriceSar}:null),v:2,deliveryCardSent:r.deliveryCardSent??!!(r.deliveryMessageId&&r.cardId),createdAt:r.createdAt||r.updatedAt||Date.now(),nextAt:0});}
  client(job){
    if(!this.clients.has(job.orderId)){
      const client=this.bot.shipchatClientFactory(job.chatId);
      // Production clients must retain the owning account, independent of the current chat login.
      const isolated=client instanceof ShipChatClient?new ShipChatClient(client.baseUrl,client.fetch):client;
      if(isolated.jar){isolated.jar.cookies.clear();for(const [k,v]of Object.entries(job.cookies||{}))isolated.jar.cookies.set(k,v);}
      this.clients.set(job.orderId,isolated);
    }
    return this.clients.get(job.orderId);
  }
  track(chatId,s){
    if(!s.orderId)return null;
    const previous=this.jobs.get(s.orderId)||{};
    const client=this.bot.clientFor(chatId);
    const job={...previous,v:2,chatId,orderId:s.orderId,orderNumber:s.orderNumber||s.orderId,creatorRole:s.creatorRole,
      invoiceId:s.invoiceId,paymentUrl:s.paymentUrl,checkoutUrl:s.checkoutUrl,selectedCourier:s.selectedCourier,
      cookies:previous.cookies||Object.fromEntries(client.jar?.cookies||[]),createdAt:previous.createdAt||Date.now(),updatedAt:Date.now(),nextAt:0,
      courierName:s.selectedCourier?.name||previous.courierName||'',courierPriceSar:s.selectedCourier?.priceSar??previous.courierPriceSar,
      paymentPolls:previous.paymentPolls??s.paymentPolls??0,kind:previous.kind||'payment',paymentAcked:previous.paymentAcked||s.paymentAcked||false};
    if(previous.invoiceId!==s.invoiceId && s.invoiceId){job.kind='payment';job.closed=false;job.paymentPolls=0;}
    this.jobs.set(job.orderId,job);this.save();return job;
  }
  start(){if(this.timer)return;this.timer=setInterval(()=>this.tick().catch(()=>console.error('[delivery] scheduler error')),5000);this.timer.unref?.();}
  stop(){if(this.timer)clearInterval(this.timer);this.timer=null;}
  async tick(){
    if(!this.maintenanceBusy&&Date.now()>=this.controlAt){
      this.maintenanceBusy=true;this.controlAt=Date.now()+60000;
      try{
        for(const j of this.jobs.values()){
          if(j.closed&&Date.now()-(j.updatedAt||0)>90*86400000){this.jobs.delete(j.orderId);this.clients.delete(j.orderId);this.save();continue;}
          if(j.closed&&Date.now()-(j.controlPolledAt||0)<15*60000)continue;
          j.controlPolledAt=Date.now();
          try{const r=await this.client(j).deliveryControl?.(j.orderId),stamp=r?.delivery?.retry_requested;
            if((stamp&&stamp>(j.controlSeen||0))||(!j.deliveryMessageId&&(r?.labelReady||r?.paymentState==='paid')&&j.closed)){j.controlSeen=stamp;j.blocked=false;j.closed=false;j.nextAt=0;this.save();}
          }catch{/* independent retries do not stop delivery */}
        }
        await this.bot.experience.pollSupport();
      }finally{this.maintenanceBusy=false;}
    }
    const due=[...this.jobs.values()].filter(j=>!j.closed&&!j.blocked&&j.nextAt<=Date.now()&&!this.busy.has(j.orderId));
    await Promise.all(due.slice(0,Math.max(0,2-this.busy.size)).map(j=>this.check(j)));
  }
  async waybillLink(j){
    if(j.waybillUrl&&j.waybillExpiresAt>Date.now()+60000)return j.waybillUrl;
    j.waybillUrl=null;j.waybillExpiresAt=0;
    try{
      const link=await this.client(j).createWaybillLink?.(j.orderId);
      if(!link)return null;
      const u=new URL(link.url);
      if(u.protocol!=='https:'||u.hostname!=='shipchat.app'||u.port||u.username||u.password||u.search||!/^\/waybill\/[a-f0-9]{32}$/.test(u.pathname)||!/^#access=[a-f0-9]{64}$/.test(u.hash)||!Number.isSafeInteger(link.expiresAt)||link.expiresAt<=Date.now())return null;
      j.waybillUrl=u.href;j.waybillExpiresAt=link.expiresAt;this.save();return j.waybillUrl;
    }catch{return null;} // A page-link failure must never prevent the attached PDF from arriving.
  }
  buttons(j){
    if(j.deliveryMessageId)return {reply_markup:{inline_keyboard:[
      [j.waybillUrl&&j.waybillExpiresAt>Date.now()?{text:'عرض وتحميل البوليصة',url:j.waybillUrl}:{text:'عرض وتحميل البوليصة',callback_data:`order:${j.orderId}:view-label`}],
      [{text:j.creatorRole==='broker'?'مشاركة للعميل':'إعادة إرسال PDF',callback_data:`order:${j.orderId}:${j.creatorRole==='broker'?'share':'label'}`},{text:'تحديث الحالة',callback_data:`order:${j.orderId}:refresh`}],
    ]}};
    if(this.consolidated())return {reply_markup:{inline_keyboard:[
      ...(!j.paymentAcked&&j.selectedCourier?[[(!j.paymentUrl||['payment_expired','payment_failed'].includes(j.kind))?{text:'تجديد رابط الدفع',callback_data:`order:${j.orderId}:pay`}:{text:`ادفع ${j.selectedCourier?.priceSar??j.courierPriceSar} ريال`,url:j.checkoutUrl||j.paymentUrl}]]:[]),
      [{text:'تحديث الدفع',callback_data:`order:${j.orderId}:refresh`}],
      [j.selectedCourier?{text:'شروط الشركة',callback_data:`order:${j.orderId}:terms`}:{text:'اختيار الشركة',callback_data:`order:${j.orderId}:choose`}],
    ]}};
    return {reply_markup:{inline_keyboard:[
    ...(j.deliveryMessageId?[[{text:'📄 تنزيل البوليصة',callback_data:`order:${j.orderId}:label`}]]:j.paymentUrl&&!j.paymentAcked?[[j.checkoutUrl?{text:'💳 إكمال الدفع',web_app:{url:j.checkoutUrl}}:{text:'💳 إكمال الدفع',url:j.paymentUrl}]]:[]),
    [{text:'تحديث الحالة',callback_data:`order:${j.orderId}:refresh`},{text:'مساعدة',callback_data:`order:${j.orderId}:support`}],
    ...(!j.selectedCourier&&!j.paymentAcked?[[{text:'اختيار شركة الشحن',callback_data:`order:${j.orderId}:choose`}]]:[]),
    ...(j.selectedCourier?[[{text:'شروط الشركة',callback_data:`order:${j.orderId}:terms`}]]:[]),
    ...(!j.paymentAcked&&j.selectedCourier&&!j.deliveryMessageId&&(!j.paymentUrl||['payment_expired','payment_failed'].includes(j.kind))?[[{text:'مراجعة / تجديد رابط الدفع',callback_data:`order:${j.orderId}:pay`}]]:[]),
  ]}};}
  async card(j,text){
    if(j.deliveryMessageId)await this.waybillLink(j);
    const options=this.buttons(j);
    if(j.cardId){try{await this.bot.telegram.editMessageText(j.chatId,j.cardId,text,options);return;}catch(e){if(/message is not modified/i.test(e.telegramDescription||e.message))return;if(e.status===403)throw e;}}
    const sent=await this.bot.telegram.sendMessage(j.chatId,text,options);if(!sent?.message_id)throw new Error('Missing card acknowledgement');j.cardId=sent.message_id;this.save();
  }
  async report(j,event){
    try{await this.client(j).reportDelivery?.(j.orderId,{event,attempts:j.deliveryAttempts||0,messageId:j.deliveryMessageId||null});j.reportPending=null;}catch{j.reportPending=event;}
    this.save();
  }
  async check(j,{force=false}={}){
    if(this.busy.has(j.orderId))return;
    this.busy.add(j.orderId);
    try{
      const client=this.client(j);const order=j.deliveryMessageId?await client.getOrder(j.orderId):await client.syncOrder(j.orderId);
      j.state=order.state;j.paymentPolls=(j.paymentPolls||0)+1;j.updatedAt=Date.now();j.failures=0;
      if(j.reportPending)await this.report(j,j.reportPending);
      if(order.result?.trackingId){
        j.trackingId=order.result.trackingId;
        if(!j.deliveryMessageId){
          j.paymentAcked=true;
          await this.report(j,'label_ready');
          await this.deliver(j,order.result);
          await this.completedCard(j);

        } else if(this.consolidated()&&!j.deliveryCardSent){
          await this.completedCard(j);
        } else if(force || (order.result.status && order.result.status!==j.lastTracking)){
          const text=`📦 تحديث شحنتك ${j.orderNumber}\n${order.result.status}\nرقم التتبع: ${j.trackingId}`;
          // Only actual provider state changes trigger a notification.
          if(!this.consolidated()&&j.lastTracking&&order.result.status!==j.lastTracking)await this.bot.telegram.sendMessage(j.chatId,text,this.buttons(j));
          await this.card(j,text);
        }
        j.lastTracking=order.result.status||j.lastTracking||'';j.kind='tracking';
        j.closed=terminal.test(j.lastTracking);j.nextAt=Date.now()+15*60_000;
      }else if(['payment_expired','payment_failed','cancelled','refunded'].includes(order.state)){
        j.kind=order.state;j.closed=true;
        await this.card(j,`طلبك ${j.orderNumber}\n${order.state==='refunded'?'تم استرداد الدفع حسب حالة النظام.':order.state==='cancelled'?'الطلب ملغى.':'الدفع لم يكتمل. يمكنك مراجعة الطلب من «طلباتي».'}`);
      }else{
        const paid=order.lifecycle?.paymentState==='paid'||order.state==='paid';
        if(paid&&!j.paymentAcked){j.paymentAcked=true;await this.report(j,'paid');await this.card(j,`تم استلام الدفع ✅\n${j.orderNumber}\nجاري إصدار البوليصة؛ لا تدفع مرة ثانية.`);}
        if(!j.paymentAcked&&j.paymentPolls>=this.bot.paymentPollMaxAttempts&&!j.waitNotice){j.waitNotice=true;await this.card(j,`طلبك ${j.orderNumber} ما زال بانتظار تأكيد الدفع. المتابعة مستمرة ويمكنك تحديث الحالة هنا.`);}
        j.nextAt=Date.now()+(j.paymentPolls>=this.bot.paymentPollMaxAttempts?300_000:this.bot.paymentPollIntervalMs);
        if(force)await this.card(j,`${j.orderNumber}\n${j.paymentAcked?'تم الدفع؛ نتابع إصدار البوليصة.':'لم يتأكد الدفع بعد. لا تكرر الدفع إذا أكملته.'}`);
      }
      this.save();this.mirror(j);
    }catch(e){
      j.failures=(j.failures||0)+1;j.updatedAt=Date.now();j.nextAt=Date.now()+Math.min(3600_000,15000*2**Math.min(j.failures,8));
      if(e.status===403&&e.telegram)j.blocked=true;
      this.save();await this.report(j,j.blocked?'blocked':'retrying');
      // No card data, raw gateway responses or personal form values in operational logs.
      console.error('[delivery] retry scheduled',j.orderId,'attempt',j.failures);
      if(force)await this.bot.send(j.chatId,'تعذر التحديث الآن. سنعيد المحاولة تلقائيًا؛ لا تدفع مرة أخرى.');
    }finally{this.busy.delete(j.orderId);}
  }
  async completedCard(j){
    await this.card(j,`${this.consolidated()?'✅ بوليصتك جاهزة':'✅ صدرت بوليصتك وأُرسلت هنا'}\n${j.orderNumber} · ${j.selectedCourier?.name||''}\nرقم التتبع: ${j.trackingId}`);
    j.deliveryCardSent=true;this.save();
  }
  async deliver(j,result){
    if(j.deliveryMessageId)return;
    j.deliveryAttempts=(j.deliveryAttempts||0)+1;this.save();
    const pdf=await this.client(j).downloadLabel(j.orderId);
    const caption=this.consolidated()?`بوليصة ${j.orderNumber}`:`✅ بوليصة شحنتك\nرقم الطلب: ${j.orderNumber}\nرقم التتبع: ${result.trackingId}\nشركة الشحن: ${j.selectedCourier?.name||''}${j.creatorRole==='broker'?'':`\nالسعر: ${result.priceSar} ريال`}`;

    const receipt=await this.bot.telegram.sendDocument(j.chatId,pdf,`waybill-${result.trackingId}.pdf`,caption);
    if(!receipt?.message_id)throw new Error('Missing Telegram delivery acknowledgement');
    j.deliveryMessageId=receipt.message_id;j.deliveredAt=Date.now();this.save();
    await this.report(j,'sent');
  }
  mirror(j){const s=this.bot.sessions.get(j.chatId);if(!s||s.orderId!==j.orderId)return;s.paymentPolls=j.paymentPolls;s.paymentAcked=!!j.paymentAcked;
    if(j.deliveryMessageId){s.stage='done';s.paymentWatchTimer=null;}else if(['payment_expired','payment_failed'].includes(j.kind)){s.stage='choosing_carrier';s.paymentWatchTimer=null;}
  }
}
module.exports={DeliveryQueue};
