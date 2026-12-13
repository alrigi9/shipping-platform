'use strict';
function headers(req,res,next){
  res.set({'X-Content-Type-Options':'nosniff','X-Frame-Options':'DENY','Referrer-Policy':'same-origin','Permissions-Policy':'camera=(), microphone=(), geolocation=()','Content-Security-Policy':"default-src 'self'; script-src 'self' https://applepay.cdn-apple.com; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self' https://api.moyasar.com; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'"});
  if(/^\/shope\/tracking\/?$/.test(req.path))res.set('Content-Security-Policy',res.get('Content-Security-Policy')+'; frame-src https://torod.co');
  if(process.env.NODE_ENV==='production')res.set('Strict-Transport-Security','max-age=31536000');
  next();
}
function origin(req,res,next){
  if(['GET','HEAD','OPTIONS'].includes(req.method)||req.path.startsWith('/webhooks/'))return next();
  const expected=process.env.PUBLIC_ORIGIN?new URL(process.env.PUBLIC_ORIGIN).origin:req.protocol+'://'+req.get('host');
  if(req.get('Sec-Fetch-Site')==='cross-site'||(req.get('Origin')&&req.get('Origin')!==expected))return res.status(403).json({ok:false,error:'مصدر الطلب غير مسموح.'});
  next();
}
function redact(value){return String(value||'').replace(/((?:client_secret|secret_key|api[_-]?key|authorization|secret_token|password|bearer_token|access_token)["'\s:=]+)[^\s,}"']+/ig,'$1[REDACTED]').replace(/\b(?:sk|pk)_(?:test|live)_[A-Za-z0-9_-]+\b/g,'[REDACTED]').replace(/Bearer\s+[A-Za-z0-9._~-]+/ig,'Bearer [REDACTED]').slice(0,1000);}
module.exports={headers,origin,redact};
