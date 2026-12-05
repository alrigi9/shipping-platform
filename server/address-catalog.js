'use strict';
const {db}=require('./db');
db.exec(`CREATE TABLE IF NOT EXISTS address_catalogs (
 namespace TEXT NOT NULL, catalog_key TEXT NOT NULL, data TEXT, updated_at TEXT,
 last_attempt TEXT, failed INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(namespace,catalog_key)
);`);
const pending=new Map();
function validate(items,allowEmpty=false){
 if(!Array.isArray(items)||(!items.length&&!allowEmpty))throw new Error('لم يرجع مزود العناوين قائمة مكتملة؛ احتفظنا بالنسخة السابقة.');
 const seen=new Set();
 for(const item of items){const id=Number(item.id);if(!Number.isSafeInteger(id)||id<=0||typeof item.name!=='string'||!item.name.trim()||seen.has(id))throw new Error('رد قائمة العناوين غير صالح؛ احتفظنا بالنسخة السابقة.');seen.add(id);}
 return items;
}
function saved(namespace,key){const row=db.prepare('SELECT data FROM address_catalogs WHERE namespace=? AND catalog_key=?').get(namespace,key);return row?.data?JSON.parse(row.data):null;}
async function read(namespace,key,loader,{refresh=false,allowEmpty=false}={}){
 const previous=saved(namespace,key);
 if(previous&&!refresh)return previous;
 const id=namespace+'|'+key;
 if(pending.has(id))return pending.get(id);
 const job=(async()=>{
  try{
   const data=validate(await loader(),allowEmpty&&!previous?.length),now=new Date().toISOString();
   db.prepare(`INSERT INTO address_catalogs(namespace,catalog_key,data,updated_at,last_attempt,failed) VALUES(?,?,?,?,?,0)
    ON CONFLICT(namespace,catalog_key) DO UPDATE SET data=excluded.data,updated_at=excluded.updated_at,last_attempt=excluded.last_attempt,failed=0`).run(namespace,key,JSON.stringify(data),now,now);
   return data;
  }catch(e){
   db.prepare(`INSERT INTO address_catalogs(namespace,catalog_key,last_attempt,failed) VALUES(?,?,?,1)
    ON CONFLICT(namespace,catalog_key) DO UPDATE SET last_attempt=excluded.last_attempt,failed=1`).run(namespace,key,new Date().toISOString());
   throw e;
  }
 })();
 pending.set(id,job);
 try{return await job;}finally{pending.delete(id);}
}
function status(namespace){return db.prepare('SELECT catalog_key,updated_at,last_attempt,failed,COALESCE(json_array_length(data),0) count FROM address_catalogs WHERE namespace=?').all(namespace);}
module.exports={read,saved,status};
