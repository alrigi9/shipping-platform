'use strict';
const https = require('node:https');
const dns = require('node:dns').promises;
const net = require('node:net');
function publicIPv4(ip) {
  if (net.isIP(ip)!==4) return false;
  const [a,b,c]=ip.split('.').map(Number);
  return !(a===0 || a===10 || a===127 || a>=224 || (a===100&&b>=64&&b<=127) || (a===169&&b===254) || (a===172&&b>=16&&b<=31) || (a===192&&(b===168 || (b===0&&(c===0||c===2)))) || (a===198&&(b===18||b===19||(b===51&&c===100))) || (a===203&&b===0&&c===113));
}
async function download(value, redirects=0) {
  const url=new URL(value);
  if (url.protocol!=='https:' || (url.port&&url.port!=='443') || url.username || url.password || redirects>3) throw new Error('رابط البوليصة غير صالح.');
  const addresses=await dns.lookup(url.hostname,{family:4,all:true});
  if (!addresses.length || addresses.some(a=>!publicIPv4(a.address))) throw new Error('وجهة البوليصة غير مسموحة.');
  const response=await new Promise((resolve,reject)=>{
    const req=https.get(url, {headers:{Accept:'application/pdf','Accept-Encoding':'identity'}, lookup:(_h,opts,cb)=>opts?.all?cb(null,[addresses[0]]):cb(null,addresses[0].address,4)}, res=>{
      if ([301,302,303,307,308].includes(res.statusCode)) {res.resume();return resolve({redirect:res.headers.location});}
      if(res.statusCode!==200){res.resume();return reject(new Error('تعذر تحميل البوليصة.'));}
      const parts=[];let size=0;
      res.on('data',chunk=>{size+=chunk.length;if(size>10*1024*1024){res.destroy(new Error('حجم البوليصة يتجاوز الحد.'));return;}parts.push(chunk)});
      res.on('error',reject);res.on('end',()=>resolve({data:Buffer.concat(parts)}));
    });
    const deadline=setTimeout(()=>req.destroy(new Error('انتهت مهلة تحميل البوليصة.')),15000);
    req.once('close',()=>clearTimeout(deadline));req.on('error',reject);
  });
  if(response.redirect) return download(new URL(response.redirect,url).href,redirects+1);
  if(!response.data || response.data.subarray(0,5).toString()!=='%PDF-') throw new Error('ملف البوليصة غير صالح.');
  return response.data;
}
module.exports={download,publicIPv4};
