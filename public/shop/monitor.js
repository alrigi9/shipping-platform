'use strict';
(()=>{
 if(navigator.doNotTrack==='1'||navigator.globalPrivacyControl)return;
 const originalFetch=window.fetch.bind(window);let id,stage=0,pendingError=false,timer=null,inFlight=false,source='direct';
 try{const old=JSON.parse(sessionStorage.getItem('shop-monitor')||'null');id=old&&Date.now()-old.at<12*3600000?old.id:crypto.randomUUID().replaceAll('-','');sessionStorage.setItem('shop-monitor',JSON.stringify({id,at:old?.id===id?old.at:Date.now()}));}catch{id=crypto.randomUUID().replaceAll('-','');}
 try{const host=new URL(document.referrer).hostname;if(host&&host!==location.hostname)source=host.includes('instagram')?'instagram':host.includes('snapchat')?'snapchat':host.includes('tiktok')?'tiktok':host.includes('facebook')?'facebook':host==='t.co'||host.endsWith('x.com')?'x':host.includes('google')?'google':'referral';}catch{}
 function schedule(){clearTimeout(timer);timer=setTimeout(flush,1000);}
 async function flush(){if(inFlight||document.hidden)return;inFlight=true;const error=pendingError;pendingError=false;try{await originalFetch('/api/shop-telemetry',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({id,stage,source,error}),keepalive:true});}catch{/* Monitoring must never interrupt checkout. */}finally{inFlight=false;}}
 const step=n=>{if(n>stage){stage=n;schedule();}};
 document.addEventListener('click',e=>{if(e.target.closest('#beginCheckout'))step(1);});
 window.fetch=async(input,init)=>{let url;try{url=new URL(typeof input==='string'?input:input.url,location.href);}catch{return originalFetch(input,init);}const own=url.origin===location.origin,tracked=own&&/^\/api\/(shop\/|customer\/otp\/|cities|districts)/.test(url.pathname);let options=init;if(tracked){const headers=new Headers(init?.headers||(input instanceof Request?input.headers:undefined));headers.set('X-Shop-Channel','store');options={...init,headers};}
 try{const r=await originalFetch(input,options);if(tracked){if(r.status>=500){pendingError=true;schedule();}if(r.ok){if(url.pathname==='/api/customer/otp/send')step(2);if(url.pathname==='/api/customer/otp/verify'||url.pathname==='/api/shop/hold'&&options?.method==='POST')step(3);if(url.pathname==='/api/shop/orders'&&options?.method==='POST')step(4);}}return r;}catch(e){if(tracked){pendingError=true;schedule();}throw e;}};
 window.addEventListener('error',()=>{pendingError=true;schedule();});window.addEventListener('unhandledrejection',()=>{pendingError=true;schedule();});document.addEventListener('visibilitychange',()=>{if(!document.hidden)flush();});setInterval(flush,45000);void flush();
})();
