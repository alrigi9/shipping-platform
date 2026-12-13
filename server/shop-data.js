'use strict';
const {db,getSetting}=require('./db');
db.exec(`CREATE TABLE IF NOT EXISTS shop_products(id TEXT PRIMARY KEY,name TEXT NOT NULL,description TEXT NOT NULL DEFAULT '',image TEXT NOT NULL DEFAULT '',price INTEGER NOT NULL CHECK(price>=0),weight INTEGER NOT NULL CHECK(weight>=0),stock INTEGER NOT NULL DEFAULT 0 CHECK(stock>=0),active INTEGER NOT NULL DEFAULT 0,version INTEGER NOT NULL DEFAULT 1);
CREATE TABLE IF NOT EXISTS shop_orders(order_id TEXT PRIMARY KEY REFERENCES customer_orders(id),account_id TEXT NOT NULL,request_fingerprint TEXT NOT NULL,items TEXT NOT NULL,subtotal INTEGER NOT NULL,shipping INTEGER NOT NULL,shipping_quote INTEGER NOT NULL,total INTEGER NOT NULL,inventory_state TEXT NOT NULL DEFAULT 'reserved',release_after INTEGER NOT NULL,approved INTEGER NOT NULL DEFAULT 0,created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE INDEX IF NOT EXISTS shop_owner ON shop_orders(account_id,created_at);
CREATE INDEX IF NOT EXISTS shop_reservations ON shop_orders(inventory_state,release_after);`);
db.exec(`CREATE TABLE IF NOT EXISTS shop_fulfillment(order_id TEXT PRIMARY KEY REFERENCES shop_orders(order_id),stage TEXT NOT NULL CHECK(stage IN ('pending','preparing','ready','on_hold')),version INTEGER NOT NULL DEFAULT 1,note TEXT NOT NULL DEFAULT '',updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`);
if(!db.prepare('PRAGMA table_info(shop_products)').all().some(c=>c.name==='compare_at'))db.exec('ALTER TABLE shop_products ADD COLUMN compare_at INTEGER NOT NULL DEFAULT 0 CHECK(compare_at>=0)');
db.exec(`CREATE TABLE IF NOT EXISTS shop_address_updates(order_id TEXT PRIMARY KEY REFERENCES shop_orders(order_id),payload TEXT NOT NULL,created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`);
const fail=(message,status=400)=>{throw Object.assign(new Error(message),{status});};
function settings(){try{return {holdMinutes:5,enabled:false,title:'متجر شيب شات',description:'منتجاتك، إلى بابك',supportPhone:'',applePay:false,shippingIncluded:false,taxIncluded:false,...JSON.parse(getSetting('shop_settings')||'{}')};}catch{return {holdMinutes:5,enabled:false,title:'متجر شيب شات'};}}
function order(id){return db.prepare('SELECT * FROM shop_orders WHERE order_id=?').get(id);}
function amount(row,q){const s=order(row.id);return s?s.total:Math.round(Number((q||JSON.parse(row.selected_quote||'{}')).priceSar)*100);}
function assertPayable(row,q){const s=order(row.id);if(!s)return;
 if(db.prepare('SELECT 1 FROM shop_address_updates WHERE order_id=?').get(row.id))fail('لم يتأكد تحديث العنوان. أعد حفظه قبل الدفع.',409);
 if(s.inventory_state!=='reserved'||s.release_after<=Date.now())fail('انتهى حجز المنتجات. حدّث حالة الطلب قبل إنشاء طلب جديد.',409);
 if(String(q.partnerId)!=='1'||Math.round(q.priceSar*100)!==s.shipping_quote)fail('عرض الشحن لا يطابق طلب المتجر.',409);
}
function mayShip(id){const s=order(id);return !s||(s.approved===1&&db.prepare('SELECT stage FROM shop_fulfillment WHERE order_id=?').get(id)?.stage!=='on_hold');}
function commitPaid(id){const s=order(id);if(!s)return;const paid=db.prepare("SELECT 1 FROM payment_transactions WHERE order_id=? AND status IN ('paid','captured') AND currency='SAR' AND amount=? AND refunded=0").get(id,s.total);if(paid)db.transaction(()=>{db.prepare("UPDATE shop_orders SET inventory_state='sold' WHERE order_id=? AND inventory_state='reserved'").run(id);if(db.prepare("SELECT 1 FROM sqlite_master WHERE name='shop_holds'").get())db.prepare("UPDATE shop_holds SET state='sold' WHERE order_id=? AND state='active'").run(id);}).immediate();}
function release(id){return db.transaction(()=>{const s=order(id);if(!s||s.inventory_state!=='reserved')return false;for(const i of JSON.parse(s.items))db.prepare('UPDATE shop_products SET stock=stock+?,version=version+1 WHERE id=?').run(i.quantity,i.id);db.prepare("UPDATE shop_orders SET inventory_state='released' WHERE order_id=?").run(id);if(db.prepare("SELECT 1 FROM sqlite_master WHERE name='shop_holds'").get())db.prepare("UPDATE shop_holds SET state='released' WHERE order_id=? AND state='active'").run(id);return true;}).immediate();}
module.exports={settings,order,amount,assertPayable,mayShip,commitPaid,release,fail};
