'use strict';
/**
 * Admin auth + config management.
 * Admin is NOT linked from any public page; it lives only on the hidden
 * route #/admin. First visit creates the owner password (PBKDF2, salted,
 * server-side only). Sessions use HttpOnly cookies and last 30 days. All /api/admin/* routes except
 * status/setup/login require a valid session. Legacy header tokens migrate to cookies.
 */
const crypto = require('crypto');
const secrets=require('./secrets');
const pbkdf2 = require('util').promisify(crypto.pbkdf2);
const { db, getSetting, setSetting, getAllSettings } = require('./db');
const torod = require('./torod');
const gw = require('./gateways');

const SESSION_TTL_MS = 30 * 86400_000;
const COOKIE=process.env.NODE_ENV==='production'?'__Host-shipping-admin':'shipping-admin';
const digest=value=>crypto.createHash('sha256').update(value).digest('hex');
const fault=(message,status=400)=>Object.assign(new Error(message),{status});
const policy=password=>{if(typeof password!=='string'||password.length<15||password.length>1024)throw fault('كلمة المرور يجب أن تكون من 15 إلى 1024 حرفًا. استخدم عبارة طويلة وفريدة.');};
async function hashPassword(password,salt,version=2){
  if(typeof password!=='string'||password.length>1024)throw fault('كلمة المرور غير صالحة.');
  return (await pbkdf2(password,salt,version===1?100000:220000,64,'sha512')).toString('hex');
}
function hasPassword(){return !!db.prepare('SELECT 1 FROM admin_auth WHERE id=1').get();}
function cookie(res,token,maxAge=SESSION_TTL_MS){res.cookie(COOKIE,token,{httpOnly:true,secure:process.env.NODE_ENV==='production',sameSite:'strict',path:'/',maxAge});}
function tokenFor(req){const value=(req.headers.cookie||'').split(';').map(v=>v.trim()).find(v=>v.startsWith(COOKIE+'='))?.slice(COOKIE.length+1);return value||req.headers['x-admin-token'];}
function session(req){const token=tokenFor(req);if(typeof token!=='string'||!/^[a-f0-9]{64}$/.test(token))return null;const hashed=digest(token),row=db.prepare('SELECT * FROM admin_sessions WHERE token=? AND token_hash_version=1').get(hashed);if(!row||new Date(row.expires_at)<=new Date())return null;return {token,hashed,row};}
function authenticated(req){return !!session(req);}
function createSession(res){const token=crypto.randomBytes(32).toString('hex');db.prepare('INSERT INTO admin_sessions(token,expires_at,token_hash_version) VALUES(?,?,1)').run(digest(token),new Date(Date.now()+SESSION_TTL_MS).toISOString());cookie(res,token);}
async function setupPassword(password,res,setupToken){
  if(hasPassword())throw fault('تم إعداد حساب الأدمن مسبقًا.',409);
  const expected=process.env.ADMIN_SETUP_TOKEN;
  if(!expected||typeof setupToken!=='string'||!crypto.timingSafeEqual(Buffer.from(digest(setupToken)),Buffer.from(digest(expected))))throw fault('إعداد الأدمن يتطلب رمز التهيئة الخاص بالخادم.',403);
  policy(password);const salt=crypto.randomBytes(16).toString('hex');
  db.prepare('INSERT INTO admin_auth(id,password_hash,salt,password_version) VALUES(1,?,?,2)').run(await hashPassword(password,salt),salt);createSession(res);
}
async function verifyPassword(password){const row=db.prepare('SELECT * FROM admin_auth WHERE id=1').get();if(!row)return false;const hash=await hashPassword(password,row.salt,row.password_version);return crypto.timingSafeEqual(Buffer.from(hash),Buffer.from(row.password_hash));}
async function login(password,res,otp){
  if(!hasPassword()||!await verifyPassword(password))throw fault('كلمة المرور غير صحيحة.',401);
  if(require('./admin-factor').enabled()&&!require('./admin-factor').verify(otp))throw fault('رمز التحقق الإضافي غير صحيح أو استُخدم سابقًا.',401);
  const row=db.prepare('SELECT * FROM admin_auth WHERE id=1').get();
  if(row.password_version!==2){const salt=crypto.randomBytes(16).toString('hex');db.prepare('UPDATE admin_auth SET password_hash=?,salt=?,password_version=2 WHERE id=1').run(await hashPassword(password,salt),salt);}
  db.prepare('UPDATE admin_auth SET must_change_password=? WHERE id=1').run(password.length<15?1:0);
  createSession(res);return {mustChangePassword:password.length<15};
}
function logout(req,res){const token=tokenFor(req);if(typeof token==='string')db.prepare('DELETE FROM admin_sessions WHERE token=?').run(digest(token));res.clearCookie(COOKIE,{httpOnly:true,secure:process.env.NODE_ENV==='production',sameSite:'strict',path:'/'});}
function requireSession(req,res,next){
  const current=session(req);if(!current)return res.status(401).json({ok:false,error:'انتهت الجلسة أو غير صالحة — سجل دخول الأدمن.'});
  if(req.headers['x-admin-token'])cookie(res,current.token,Date.parse(current.row.expires_at)-Date.now()); // Upgrade an existing browser session once.
  req.adminActor=current.hashed.slice(0,16);
  req.adminSessionHash=current.hashed;
  const sensitive=/^\/api\/admin\/(?:catalog|staff|authentica|sessions|torod|moyasar|settings|fees|couriers|webhooks|security|label-branding|orders\/[^/]+\/(?:refund|cancel|ship|attach-invoice))/.test(req.originalUrl);
  if(sensitive&&!['GET','HEAD'].includes(req.method)&&Date.now()-Date.parse(current.row.created_at.replace(' ','T')+'Z')>15*60_000)return res.status(403).json({ok:false,error:'أكد هويتك من حماية الإدارة ← تأكيد الهوية، ثم أعد هذه العملية الحساسة.'});
  const mustChange=db.prepare('SELECT must_change_password FROM admin_auth WHERE id=1').get()?.must_change_password;
  if(mustChange&&!['GET','HEAD'].includes(req.method)&&!req.originalUrl.split('?')[0].endsWith('/change-password'))return res.status(403).json({ok:false,error:'حدّث كلمة مرور الأدمن إلى عبارة من 15 حرفًا على الأقل قبل تعديل النظام.'});
  next();
}
async function changePassword(current,nextPw){if(!await verifyPassword(current))throw fault('كلمة المرور الحالية غير صحيحة.');policy(nextPw);const salt=crypto.randomBytes(16).toString('hex');db.prepare("UPDATE admin_auth SET password_hash=?,salt=?,password_version=2,must_change_password=0,updated_at=datetime('now') WHERE id=1").run(await hashPassword(nextPw,salt),salt);db.prepare('DELETE FROM admin_sessions').run();}

// ---------- masked config views (never return a complete credential) ----------
const maskLastFour=value=>value?'••••••'+(String(value).length>4?String(value).slice(-4):''):null;
function torodView() {
  const { row, clientId, clientSecret } = torod.getConfig();
  return {
    configured: !!(clientId && clientSecret),
    verified: !!row?.verified,
    maskedClientId: maskLastFour(clientId),
    maskedClientSecret: maskLastFour(clientSecret),
    mode: gw.APP_MODE,
    baseUrl: torod.BASE,
  };
}
function moyasarView() {
  const c = gw.moyasarConfig();
  return {
    configured: !!(c.publishableKey && c.secretKey),
    verified: c.verified,
    maskedPublishableKey: maskLastFour(c.publishableKey),
    maskedSecretKey: maskLastFour(c.secretKey),
    mode: gw.APP_MODE,
  };
}
// ---------- Torod keys: save (verified or unverified) ----------
async function saveTorodKeys(clientId,clientSecret,{verify=true}={}){
  if(typeof clientId!=='string'||typeof clientSecret!=='string'||!clientId||!clientSecret||clientId.length>2000||clientSecret.length>2000)throw new Error('أدخل بيانات ربط صحيحة.');
  if(verify)await torod.verifyCredentials(clientId,clientSecret);
  db.prepare(`INSERT INTO torod_config(id,client_id,client_secret,token,token_expires_at,verified) VALUES(1,?,?,NULL,NULL,?) ON CONFLICT(id) DO UPDATE SET client_id=excluded.client_id,client_secret=excluded.client_secret,token=NULL,token_expires_at=NULL,verified=excluded.verified,updated_at=datetime('now')`).run(secrets.seal(clientId,'torod_config.client_id'),secrets.seal(clientSecret,'torod_config.client_secret'),verify?1:0);
  return {ok:true,verified:verify};
}

function clearTorodKeys() {
  db.prepare('DELETE FROM torod_config WHERE id = 1').run();
}

// ---------- Moyasar keys ----------
async function saveMoyasarKeys(publishableKey,secretKey,{verify=true}={}){
  if(typeof publishableKey!=='string'||typeof secretKey!=='string'||!/^pk_(test|live)_/.test(publishableKey)||!/^sk_(test|live)_/.test(secretKey)||publishableKey.length>2000||secretKey.length>2000)throw new Error('أدخل مفتاحي ميسر الصحيحين.');
  gw.assertTestKey('Moyasar',publishableKey);gw.assertTestKey('Moyasar',secretKey);
  if(verify)await gw.verifySecret(secretKey);
  db.prepare(`INSERT INTO moyasar_config(id,publishable_key,secret_key,verified) VALUES(1,?,?,?) ON CONFLICT(id) DO UPDATE SET publishable_key=excluded.publishable_key,secret_key=excluded.secret_key,verified=excluded.verified,updated_at=datetime('now')`).run(secrets.seal(publishableKey,'moyasar_config.publishable_key'),secrets.seal(secretKey,'moyasar_config.secret_key'),verify?1:0);
  return {ok:true,verified:verify};
}

function clearMoyasarKeys() {
  db.prepare('DELETE FROM moyasar_config WHERE id = 1').run();
}

// ---------- settings ----------
function getSettingsView() {
  const s = getAllSettings();
  return {
    marginType: s.margin_type || 'percent',
    marginValue: Number(s.margin_value || 0),
    codFeeSar: Number(s.cod_fee_sar || 0),
    defaultSort: s.default_sort || 'cheapest',
    disabledCouriers: JSON.parse(s.disabled_couriers || '[]'),
  };
}
function saveSettingsView(body) {
  if (body.marginType !== undefined && !['percent','fixed'].includes(body.marginType)) throw new Error('نوع الهامش غير صالح.');
  if (body.marginValue !== undefined && (body.marginValue === '' || !Number.isFinite(Number(body.marginValue)) || Number(body.marginValue)<0 || Number(body.marginValue)>100000)) throw new Error('الهامش غير صالح.');
  if (body.defaultSort !== undefined && !['cheapest','fastest'].includes(body.defaultSort)) throw new Error('الترتيب غير صالح.');
  if (body.disabledCouriers !== undefined && (!Array.isArray(body.disabledCouriers) || body.disabledCouriers.length>200 || body.disabledCouriers.some(v=>typeof v!=='string'||v.length>100))) throw new Error('قائمة الشركات غير صالحة.');
  if (body.marginType !== undefined) setSetting('margin_type', body.marginType);
  if (body.marginValue !== undefined) setSetting('margin_value', Number(body.marginValue));
  if (body.defaultSort !== undefined) setSetting('default_sort', body.defaultSort);
  if (body.disabledCouriers !== undefined) setSetting('disabled_couriers', JSON.stringify(body.disabledCouriers));
  return getSettingsView();
}

module.exports = {
  hasPassword,
  authenticated,
  verifyPassword,
  createSession,
  setupPassword,
  login,
  logout,
  requireSession,
  changePassword,
  torodView,
  moyasarView,
  saveTorodKeys,
  clearTorodKeys,
  saveMoyasarKeys,
  clearMoyasarKeys,
  getSettingsView,
  saveSettingsView,
};
