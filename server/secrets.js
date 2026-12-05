'use strict';
const crypto=require('node:crypto'),fs=require('node:fs');
const PREFIX='enc:v1:';
// Activate after the reader-compatible release is healthy, so rollout can roll back safely.
const enabled=()=>process.env.SECRETS_ENCRYPTION==='enabled'||fs.existsSync('/run/secrets/encryption-enabled');
let key;
function masterKey(){
  if(key)return key;
  const file=process.env.SECRETS_KEY_FILE||'/run/secrets/shipping_master_key';
  try{key=fs.readFileSync(file);}catch{throw new Error('مفتاح حماية بيانات الربط غير متاح.');}
  if(key.length!==32)throw new Error('مفتاح حماية بيانات الربط غير صالح.');
  return key;
}
function seal(value,context){
  if(value==null||value==='')return value;
  if(!enabled())return value;
  const iv=crypto.randomBytes(12),cipher=crypto.createCipheriv('aes-256-gcm',masterKey(),iv);
  cipher.setAAD(Buffer.from(context));
  const data=Buffer.concat([cipher.update(String(value),'utf8'),cipher.final()]);
  return PREFIX+Buffer.concat([iv,cipher.getAuthTag(),data]).toString('base64');
}
function open(value,context){
  if(value==null||value==='')return value;
  if(!String(value).startsWith(PREFIX))return value; // Legacy rows are migrated on startup.
  try{const data=Buffer.from(value.slice(PREFIX.length),'base64'),cipher=crypto.createDecipheriv('aes-256-gcm',masterKey(),data.subarray(0,12));cipher.setAAD(Buffer.from(context));cipher.setAuthTag(data.subarray(12,28));return Buffer.concat([cipher.update(data.subarray(28)),cipher.final()]).toString('utf8');}catch{throw new Error('تعذر قراءة بيانات الربط المحمية.');}
}
function migrate(db){
  masterKey();
  if(!enabled())return;
  const fields={torod_config:['client_id','client_secret','token'],moyasar_config:['publishable_key','secret_key'],tap_config:['secret_key']};
  db.transaction(()=>{
    for(const [table,columns]of Object.entries(fields)){
      const row=db.prepare('SELECT * FROM '+table+' WHERE id=1').get();if(!row)continue;
      for(const column of columns){const value=row[column],context=table+'.'+column;if(value&&!String(value).startsWith(PREFIX))db.prepare('UPDATE '+table+' SET '+column+'=? WHERE id=1').run(seal(value,context));else if(value)open(value,context);}
    }
    for(const name of ['moyasar_webhook_secret','moyasar_webhook_verification','admin_totp_secret','admin_totp_pending','admin_recovery_codes','authentica_token']){
      const row=db.prepare('SELECT value FROM settings WHERE key=?').get(name);if(row?.value&&!row.value.startsWith(PREFIX))db.prepare('UPDATE settings SET value=? WHERE key=?').run(seal(row.value,'settings.'+name),name);else if(row?.value)open(row.value,'settings.'+name);
    }
  }).immediate();
}
module.exports={seal,open,migrate};
