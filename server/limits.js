'use strict';
// Shared, bounded windows survive restarts and are consistent across app workers.
const {db}=require('./db'),crypto=require('node:crypto');
let sequence=0;
module.exports=function limit(max,windowMs,totalMax=max*10,keyOf=req=>req.ip||'unknown'){
  const namespace=String(++sequence),consume=db.transaction((ip,now)=>{
    db.prepare('DELETE FROM rate_limits WHERE expires<=?').run(now);
    const keys=[namespace+':'+crypto.createHash('sha256').update(ip).digest('hex'),namespace+':total'];
    const values=keys.map(key=>db.prepare('SELECT used,expires FROM rate_limits WHERE bucket=?').get(key));
    if(values[0]?.used>=max||values[1]?.used>=totalMax)return Math.max(...values.filter(Boolean).map(v=>v.expires));
    for(const [i,key]of keys.entries())db.prepare('INSERT INTO rate_limits(bucket,used,expires) VALUES(?,1,?) ON CONFLICT(bucket) DO UPDATE SET used=used+1').run(key,values[i]?.expires||now+windowMs);
    return 0;
  });
  return(req,res,next)=>{const now=Date.now(),blockedUntil=consume.immediate(String(keyOf(req)),now);if(blockedUntil){res.set('Retry-After',String(Math.max(1,Math.ceil((blockedUntil-now)/1000))));return res.status(429).json({ok:false,error:'محاولات كثيرة؛ انتظر قليلًا ثم حاول مرة أخرى.'});}next();};
};
