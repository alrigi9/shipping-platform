'use strict';
const crypto=require('node:crypto'),{db}=require('./db'),data=require('./shop-data'),{fail}=data;
db.exec(`CREATE TABLE IF NOT EXISTS shop_holds(id TEXT PRIMARY KEY,account_id TEXT NOT NULL REFERENCES customer_accounts(id),items TEXT NOT NULL,expires_at INTEGER NOT NULL,state TEXT NOT NULL DEFAULT 'active',order_id TEXT UNIQUE,created_at INTEGER NOT NULL);
CREATE UNIQUE INDEX IF NOT EXISTS shop_one_active_hold ON shop_holds(account_id) WHERE state='active';
CREATE INDEX IF NOT EXISTS shop_hold_expiry ON shop_holds(state,expires_at);
CREATE TABLE IF NOT EXISTS shop_expiry_checks(order_id TEXT PRIMARY KEY,next_check INTEGER NOT NULL);`);
const active=accountId=>db.prepare("SELECT * FROM shop_holds WHERE account_id=? AND state='active'").get(accountId);
function selection(items){if(!Array.isArray(items)||!items.length||items.length>20||items.some(i=>!i||typeof i.id!=='string'||!Number.isSafeInteger(i.quantity)||i.quantity<1||i.quantity>100))fail('اختر المنتجات والكميات.');return JSON.stringify(items.map(i=>({id:i.id,quantity:i.quantity})).sort((a,b)=>a.id.localeCompare(b.id)));}
function restore(h){if(!h||h.state!=='active'||h.order_id)return false;for(const i of JSON.parse(h.items))db.prepare('UPDATE shop_products SET stock=stock+?,version=version+1 WHERE id=?').run(i.quantity,i.id);db.prepare("UPDATE shop_holds SET state='released' WHERE id=? AND state='active'").run(h.id);return true;}
function expireDrafts(){return db.transaction(()=>{const rows=db.prepare("SELECT * FROM shop_holds WHERE state='active' AND order_id IS NULL AND expires_at<=? LIMIT 1000").all(Date.now());for(const h of rows)restore(h);return rows.length;}).immediate();}
function reserved(id){const draft=db.prepare("SELECT COALESCE(sum(json_extract(i.value,'$.quantity')),0) n FROM shop_holds h,json_each(h.items) i WHERE h.state='active' AND h.order_id IS NULL AND json_extract(i.value,'$.id')=?").get(id).n;const orders=db.prepare("SELECT COALESCE(sum(json_extract(i.value,'$.quantity')),0) n FROM shop_orders s,json_each(s.items) i WHERE s.inventory_state='reserved' AND json_extract(i.value,'$.id')=?").get(id).n;return draft+orders;}
function availability(p){return p.stock>0?'available':reserved(p.id)>0?'temporarily_unavailable':'sold_out';}
function view(h){return h?{id:h.id,items:JSON.parse(h.items),expiresAt:h.expires_at,orderId:h.order_id||null,paymentPending:!!h.order_id&&h.expires_at<=Date.now()}:null;}
function reserve(account,items,buildCart){return db.transaction(()=>{
 selection(items);let old=active(account.account_id);if(old&&!old.order_id&&old.expires_at<=Date.now()){restore(old);old=null;}
 if(old?.order_id)fail('لديك طلب دفع قائم؛ افتحه من طلباتي أو حدّث حالته قبل حجز آخر.',409);
 if(db.prepare("SELECT 1 FROM shop_orders WHERE account_id=? AND inventory_state='reserved'").get(account.account_id))fail('لديك طلب دفع يحتاج متابعة قبل حجز جديد.',409);
 if(old&&selection(JSON.parse(old.items))===selection(items))return old;
 // Return the previous basket inside the same transaction; rollback preserves it on failure.
 if(old)for(const i of JSON.parse(old.items))db.prepare('UPDATE shop_products SET stock=stock+?,version=version+1 WHERE id=?').run(i.quantity,i.id);
 const c=buildCart(items);for(const i of c.lines){const r=db.prepare('UPDATE shop_products SET stock=stock-?,version=version+1 WHERE id=? AND active=1 AND stock>=? AND price=? AND weight=?').run(i.quantity,i.id,i.quantity,i.price,i.weight);if(!r.changes)fail('الكمية المطلوبة غير متاحة حاليًا؛ عدّل الكمية وحاول مجددًا.',409);}
 const minutes=Number(data.settings().holdMinutes),duration=Number.isInteger(minutes)&&minutes>=1&&minutes<=30?minutes:5;
 if(old)db.prepare('UPDATE shop_holds SET items=? WHERE id=?').run(JSON.stringify(c.lines),old.id);
 else{const now=Date.now();db.prepare('INSERT INTO shop_holds(id,account_id,items,expires_at,created_at) VALUES(?,?,?,?,?)').run(crypto.randomUUID(),account.account_id,JSON.stringify(c.lines),now+duration*60000,now);}
 return active(account.account_id);
}).immediate();}
function attach(h,id,accountId,items){const fresh=active(accountId);if(!fresh||fresh.id!==h.id||fresh.order_id||fresh.expires_at<=Date.now()||fresh.items!==h.items||selection(JSON.parse(fresh.items))!==selection(items))fail('انتهى الحجز أو تغيرت الكمية؛ تحقق من التوفر مجددًا.',409);db.prepare('UPDATE shop_holds SET order_id=? WHERE id=?').run(id,h.id);return fresh.expires_at;}
function metrics(){return db.prepare('SELECT * FROM shop_products').all().map(p=>({id:p.id,name:p.name,available:p.stock,reserved:reserved(p.id),sold:db.prepare("SELECT COALESCE(sum(json_extract(i.value,'$.quantity')),0) n FROM shop_orders s,json_each(s.items) i WHERE s.inventory_state='sold' AND json_extract(i.value,'$.id')=?").get(p.id).n,checkingPayment:db.prepare("SELECT COALESCE(sum(json_extract(i.value,'$.quantity')),0) n FROM shop_orders s,json_each(s.items) i WHERE s.inventory_state='reserved' AND s.release_after<=? AND json_extract(i.value,'$.id')=?").get(Date.now(),p.id).n}));}
module.exports={active,selection,expireDrafts,reserved,availability,view,reserve,attach,metrics};
