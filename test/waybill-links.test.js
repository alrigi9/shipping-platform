'use strict';
const {test,after}=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),crypto=require('node:crypto');
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'waybill-links-'));
process.env.DB_PATH=path.join(dir,'app.db');process.env.SECRETS_KEY_FILE=path.join(dir,'key');
process.env.APP_MODE='test';process.env.PUBLIC_ORIGIN='https://shipchat.app';
fs.writeFileSync(process.env.SECRETS_KEY_FILE,crypto.randomBytes(32),{mode:0o600});
const app=require('../server/app'),{db}=require('../server/db'),label=require('../server/label');
const server=app.listen(0,'127.0.0.1'),ready=new Promise(resolve=>server.once('listening',resolve));
let seq=0,downloads=0;
const pdf=Buffer.from('%PDF-1.4\nfixture');
label.download=async url=>{downloads++;assert.match(url,/^https:\/\/provider.example\/label-/);return pdf;};
async function req(route,body,headers={}){await ready;return fetch(`http://127.0.0.1:${server.address().port}${route}`,{...(body===undefined?{}:{method:'POST',body:JSON.stringify(body)}),headers:{'Content-Type':'application/json',...headers}});}
function fixture(){
 const id='label-'+(++seq),cookie=crypto.randomBytes(32).toString('hex'),owner=crypto.createHash('sha256').update(cookie).digest('hex');
 const result={awsLabel:'https://provider.example/'+id+'.pdf',trackingId:'tracking-'+seq,priceSar:16.99};
 db.prepare("INSERT INTO customer_orders(id,owner_hash,details,warehouse,selected_quote,state,result) VALUES(?,?,?,'fixture',?,'shipped',?)")
  .run(id,owner,JSON.stringify({orderNumber:id,recipientName:'PRIVATE',recipientPhone:'PRIVATE'}),JSON.stringify({name:'SMSA',priceSar:16.99}),JSON.stringify(result));
 return {id,owner,result,headers:{Cookie:'shipping='+cookie}};
}
async function mint(f){const r=await req('/api/orders/'+f.id+'/waybill-link',{},f.headers);assert.equal(r.status,200);const link=await r.json(),url=new URL(link.url);return {...link,id:url.pathname.split('/').pop(),token:new URLSearchParams(url.hash.slice(1)).get('access')};}
const bearer=l=>({Authorization:'Bearer '+l.token});
after(async()=>{await new Promise(resolve=>server.close(resolve));db.close();fs.rmSync(dir,{recursive:true,force:true});});
test('only an owner of an issued order can create a scoped waybill link',async()=>{
 const a=fixture(),b=fixture();
 assert.equal((await req('/api/orders/'+a.id+'/waybill-link',{})).status,404);
 assert.equal((await req('/api/orders/'+a.id+'/waybill-link',{},b.headers)).status,404);
 db.prepare('INSERT INTO order_recipients(order_id,owner_hash) VALUES(?,?)').run(a.id,b.owner);
 assert.equal((await req('/api/orders/'+a.id+'/waybill-link',{},b.headers)).status,403);
 db.prepare('UPDATE customer_orders SET result=NULL WHERE id=?').run(b.id);
 assert.equal((await req('/api/orders/'+b.id+'/waybill-link',{},b.headers)).status,409);
 const link=await mint(a),url=new URL(link.url);
 assert.equal(url.origin,'https://shipchat.app');assert.equal(url.search,'');assert.match(link.token,/^[a-f0-9]{64}$/);
 assert.notEqual(db.prepare('SELECT token_hash FROM waybill_links WHERE id=?').get(link.id).token_hash,link.token);
 assert.equal((await req('/api/orders/'+a.id,undefined,bearer(link))).status,404);
});
test('waybill metadata and PDF require the same scoped bearer and expose no account or price data',async()=>{
 const a=fixture(),b=fixture(),l=await mint(a),other=await mint(b),route='/api/waybills/'+l.id;
 assert.equal((await req(route)).status,401);
 assert.equal((await req(route+'?access='+l.token)).status,401);
 assert.equal((await req(route,undefined,bearer(other))).status,401);
 assert.equal((await req(route+'/pdf')).status,401);
 const r=await req(route,undefined,bearer(l)),body=await r.json();
 assert.equal(r.status,200);assert.equal(body.orderNumber,a.id);assert.equal(body.trackingId,a.result.trackingId);
 assert.deepEqual(Object.keys(body).sort(),['ok','orderNumber','trackingId','carrier','expiresAt'].sort());
 assert.match(r.headers.get('cache-control'),/no-store/);assert.equal(r.headers.get('referrer-policy'),'no-referrer');
 const f=await req(route+'/pdf?url=http://127.0.0.1/private',undefined,bearer(l));
 assert.equal(f.status,200);assert.equal(f.headers.get('content-type'),'application/pdf');assert.equal(f.headers.get('location'),null);
 assert.match(f.headers.get('content-disposition'),new RegExp(a.id));assert.deepEqual(Buffer.from(await f.arrayBuffer()),pdf);
});
test('expired, cancelled and replaced waybills reject old links without downloading a file',async()=>{
 for(const mode of ['expired','cancelled','replaced']){
  const f=fixture(),l=await mint(f),before=downloads;
  if(mode==='expired')db.prepare('UPDATE waybill_links SET expires_at=0 WHERE id=?').run(l.id);
  if(mode==='cancelled')db.prepare("UPDATE customer_orders SET state='cancelled' WHERE id=?").run(f.id);
  if(mode==='replaced')db.prepare('UPDATE customer_orders SET result=? WHERE id=?').run(JSON.stringify({...f.result,awsLabel:f.result.awsLabel+'?new'}),f.id);
  assert.equal((await req('/api/waybills/'+l.id+'/pdf',undefined,bearer(l))).status,410);assert.equal(downloads,before);
 }
});
test('waybill access is checked again if cancellation happens while downloading',async()=>{
 const f=fixture(),l=await mint(f),original=label.download;
 try{label.download=async()=>{db.prepare("UPDATE customer_orders SET state='cancelled' WHERE id=?").run(f.id);return pdf;};
  const r=await req('/api/waybills/'+l.id+'/pdf',undefined,bearer(l));assert.equal(r.status,410);assert.match(r.headers.get('content-type'),/json/);
 }finally{label.download=original;}
});
test('page has a private no-index shell with local assets and no third-party frames',async()=>{
 const l=await mint(fixture()),r=await req('/waybill/'+l.id),html=await r.text();
 assert.equal(r.status,200);assert.match(r.headers.get('cache-control'),/no-store/);assert.equal(r.headers.get('referrer-policy'),'no-referrer');
 assert.match(r.headers.get('content-security-policy'),/frame-src 'none'/);assert.match(r.headers.get('x-robots-tag'),/noindex/);
 assert.match(html,/عرض البوليصة/);assert.match(html,/تحميل PDF/);assert.doesNotMatch(html,/provider\.example|PRIVATE|16\.99/);
});
