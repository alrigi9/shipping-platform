'use strict';
const crypto=require('node:crypto');
const statusGroups=require('../public/order-statuses');
const {db,getSetting,setSetting}=require('./db');
const life=require('./lifecycle'),gw=require('./gateways'),torod=require('./torod');
const same=(a,b)=>typeof a==='string'&&typeof b==='string'&&a.length>0&&Buffer.byteLength(a)===Buffer.byteLength(b)&&crypto.timingSafeEqual(Buffer.from(a),Buffer.from(b));
function publicRoutes(app,asyncH){
  app.post('/api/webhooks/moyasar',asyncH(async(req,res)=>{
    if(!same(getSetting('moyasar_webhook_secret'),req.body?.secret_token))return res.status(401).json({ok:false,error:'Unauthorized'});
    if(req.body.type==='webhook_verification'){
      const code=String(req.body.data?.verification_code||'');if(!/^\d{6}$/.test(code))return res.status(400).json({ok:false});
      setSetting('moyasar_webhook_verification',JSON.stringify({code,receivedAt:new Date().toISOString()}));return res.json({ok:true});
    }
    if(typeof req.body.live!=='boolean'||req.body.live!==(gw.APP_MODE==='live'))return res.status(400).json({ok:false,error:'Mode mismatch'});
    const id=String(req.body.data?.invoice_id||'');
    const row=db.prepare('SELECT order_id FROM invoice_attempts WHERE invoice_id=?').get(id)||db.prepare('SELECT id order_id FROM customer_orders WHERE payment_id=?').get(id);
    if(!row){
      const orderId=String(req.body.data?.metadata?.order_id||''),paymentId=String(req.body.data?.id||'');
      if(!require('./shop-data').order(orderId)||!paymentId)return res.json({ok:true,ignored:true});
      const verified=await gw.getPayment(paymentId),attempt=db.prepare("SELECT attempt_id FROM invoice_attempts WHERE order_id=? AND kind='intent' AND attempt_id=?").get(orderId,verified.metadata?.attempt_id||'');
      if(verified.id!==paymentId||verified.metadata?.order_id!==orderId||!attempt)return res.status(400).json({ok:false,error:'Payment correlation failed'});
      await life.attachPayment(orderId,paymentId,'moyasar_webhook');
      await life.sync(orderId,'moyasar_webhook');
      return res.json({ok:true});
    }
    // The payload is a hint. Only a fresh authenticated API read can authorize fulfillment.
    try{await life.sync(row.order_id,'moyasar_webhook',{fulfill:true});}catch(e){if(e.status===409)return res.status(503).json({ok:false,error:'Retry later'});throw e;}
    res.json({ok:true});
  }));
  app.post('/api/webhooks/shipping',asyncH(async(req,res)=>{
    const secret=torod.getConfig().clientSecret;
    if(!same(secret,req.get('Authorization')))return res.status(401).json({ok:false,error:'Unauthorized'});
    const providerId=String(req.body?.order_id||'');
    const row=db.prepare('SELECT order_id FROM checkout_meta WHERE provider_order_id=?').get(providerId)||db.prepare('SELECT id order_id FROM customer_orders WHERE id=?').get(providerId);
    if(!row)return res.json({ok:true,ignored:true});
    // Never accept the callback's tracking ID or label URL directly.
    await life.sync(row.order_id,'shipping_webhook');res.json({ok:true});
  }));
}
function adminRoutes(app,asyncH){
  const order=id=>{const row=life.rowFor(String(id));if(!row){const e=new Error('الطلب غير موجود.');e.status=404;throw e;}return row;};
  const view=row=>({id:row.id,orderNumber:life.number(row),state:row.state,createdAt:row.created_at,order:JSON.parse(row.details),selected:JSON.parse(row.selected_quote||'null'),...life.details(row,{admin:true}),shop:require('./shop-data').order(row.id)?{total:require('./shop-data').order(row.id).total,subtotal:require('./shop-data').order(row.id).subtotal,shipping:require('./shop-data').order(row.id).shipping}:undefined,checkoutProgress:require('./checkout-progress').summary(row)});
  app.get('/api/admin/orders',(req,res)=>{
    const page=Math.max(1,Math.min(100000,Math.floor(Number(req.query.page)||1))),search='%'+String(req.query.search||'').slice(0,100)+'%',status=String(req.query.state||'');
    const source=String(req.query.source||'all');if(!['all','shipping','shop'].includes(source))return res.status(400).json({ok:false,error:'نوع الطلب غير صحيح.'});
    const sourceCondition=source==='all'?'1=1':(source==='shipping'?'NOT ':'')+'EXISTS(SELECT 1 FROM shop_orders so WHERE so.order_id=o.id)';
    const group=status.startsWith('group:')?statusGroups.find(g=>g.id===status.slice(6)):null;
    if(status.startsWith('group:')&&!group)return res.status(400).json({ok:false,error:'مجموعة حالة غير صحيحة.'});
    const stateCondition=group?`o.state IN (${group.states.map(()=>'?').join(',')})`:status.startsWith('pay:')?"EXISTS(SELECT 1 FROM checkout_meta m WHERE m.order_id=o.id AND m.payment_state=?)":'o.state=?';
    const where=`${sourceCondition} AND (?='' OR ${stateCondition}) AND (o.id LIKE ? OR json_extract(o.details,'$.orderNumber') LIKE ? OR o.payment_id LIKE ? OR json_extract(o.details,'$.sender.name') LIKE ? OR json_extract(o.details,'$.recipientName') LIKE ? OR EXISTS(SELECT 1 FROM payment_transactions p WHERE p.order_id=o.id AND p.id LIKE ?) OR EXISTS(SELECT 1 FROM shipments s WHERE s.order_id=o.id AND s.tracking_id LIKE ?))`;
    const args=[status,...(group?group.states:[status.startsWith('pay:')?status.slice(4):status]),search,search,search,search,search,search,search];
    const rows=db.prepare(`SELECT o.* FROM customer_orders o WHERE ${where} ORDER BY o.created_at DESC,o.rowid DESC LIMIT 25 OFFSET ?`).all(...args,(page-1)*25);
    const total=db.prepare(`SELECT count(*) n FROM customer_orders o WHERE ${where}`).get(...args).n;
    res.json({ok:true,page,total,orders:rows.map(view)});
  });
  app.get('/api/admin/orders/:id/details',(req,res)=>res.json({ok:true,...view(order(req.params.id))}));
  app.post('/api/admin/orders/:id/retry-creation',asyncH(async(req,res)=>{
    await life.locked(String(req.params.id),async()=>{const row=order(req.params.id);if(row.state!=='order_creation_failed'||row.payment_id||row.result||life.meta(row).cancel_requested){const e=new Error('هذا الطلب لا يسمح بإعادة التجهيز.');e.status=409;throw e;}await life.prepareOrder(row.id,'admin');});
    res.json({ok:true,...view(order(req.params.id))});
  }));
  app.post('/api/admin/orders/:id/sync',asyncH(async(req,res)=>{const row=order(req.params.id);await life.sync(row.id,'admin',{fulfill:true});res.json({ok:true,...view(order(row.id))});}));
  app.post('/api/admin/orders/:id/ship',asyncH(async(req,res)=>{const row=order(req.params.id);await life.ship(row.id,'admin',{acceptCost:req.body?.acceptCost===true,expectedCost:req.body?.expectedCost});res.json({ok:true,...view(order(row.id))});}));
  app.post('/api/admin/orders/:id/cancel',asyncH(async(req,res)=>{const row=order(req.params.id);const result=await life.cancel(row.id,'admin');res.json({ok:true,...result,...view(order(row.id))});}));
  app.post('/api/admin/orders/:id/refund',asyncH(async(req,res)=>{const row=order(req.params.id);const result=await life.refund(row.id,req.body||{});res.json({ok:true,refund:result,...view(order(row.id))});}));
  app.post('/api/admin/orders/:id/attach-invoice',asyncH(async(req,res)=>{const row=order(req.params.id);await life.attachInvoice(row.id,String(req.body?.invoiceId||''));res.json({ok:true,...view(order(row.id))});}));
  app.get('/api/admin/webhooks',(req,res)=>{
    let verification=null;try{verification=JSON.parse(getSetting('moyasar_webhook_verification')||'null');if(verification&&Date.now()-Date.parse(verification.receivedAt)>30*60_000)verification=null;}catch{}
    const origin=(process.env.PUBLIC_ORIGIN||'https://shipchat.app').replace(/\/$/,'');
    res.json({ok:true,moyasarUrl:origin+'/api/webhooks/moyasar',shippingUrl:origin+'/api/webhooks/shipping',configured:!!getSetting('moyasar_webhook_secret'),verification});
  });
  app.post('/api/admin/webhooks/moyasar-secret',(req,res)=>{
    // An explicit owner action creates/rotates this secret; it is never returned by GET.
    const secret=crypto.randomBytes(32).toString('hex');setSetting('moyasar_webhook_secret',secret);res.json({ok:true,secret});
  });
}
module.exports={publicRoutes,adminRoutes};
