'use strict';
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shipping-test-'));
process.env.DB_PATH = path.join(dir, 'app.db');
process.env.SECRETS_KEY_FILE=path.join(dir,'fixture-key');
fs.writeFileSync(process.env.SECRETS_KEY_FILE,require('node:crypto').randomBytes(32),{mode:0o600});
process.env.APP_MODE = 'test';
process.env.ADMIN_SETUP_TOKEN='fixture-setup-not-real';
process.env.SECRETS_ENCRYPTION='enabled';
process.env.APP_REVISION = 'test-revision';
const app = require('../server/app');
const { db } = require('../server/db');
// Test fixtures explicitly enable their provider ID through the same saved policy as Admin.
require('../server/pricing').saveRule('7',{type:'default',value:0,enabled:true});
const server = app.listen(0, '127.0.0.1');
const ready = new Promise(resolve => server.once('listening', resolve));
let adminToken;
async function request(route, body, headers = {}) {
  await ready;
  return fetch(`http://127.0.0.1:${server.address().port}${route}`, {
    ...(body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }),
    headers: { 'Content-Type': 'application/json', ...(route==='/api/orders'&&body!==undefined?{'Idempotency-Key':require('node:crypto').randomUUID()}:{}), ...headers },
  });
}
after(async () => {
  await new Promise(resolve => server.close(resolve));
  db.close();
  fs.rmSync(dir, { recursive: true });
});
test('health exposes the deployed revision and the homepage loads', async () => {
  const health = await (await request('/api/health')).json();
  assert.equal(health.ok, true);
  assert.equal(health.revision, 'test-revision');
  assert.equal(health.mode, 'test');
  const home = await request('/');
  assert.equal(home.status, 200);
  assert.match(await home.text(), /<title>ShipChat — شيب شات \| بوليصات شحن بالمحادثة<\/title>/);
});
test('homepage leaves offer prices to administrator configuration', async () => {
  const home = await request('/');
  const html = await home.text();
  assert.match(html, /id="promo-strip"/);
  assert.match(html, /id="promo-close"/);
  assert.doesNotMatch(html, /خصم 19%|16\.99/);
  const offer = await request('/api/experience/content');
  assert.equal(offer.status, 200);
  assert.equal((await offer.json()).offer.enabled, false);
});
test('homepage shows the price calculator box above the shipment form', async () => {
  const home = await request('/');
  const html = await home.text();
  assert.match(html, /id="priceCalculator"/);
  assert.match(html, /id="quoteForm"/);
  assert.match(html, /id="quoteFromSearch"/);
  assert.match(html, /id="quoteToSearch"/);
  assert.match(html, /id="quoteWeight"/);
  assert.match(html, /حاسبة الأسعار/);
  assert.match(html, /احسب السعر/);
  // Calculator icon is inline SVG (no emoji), and the box sits inside the
  // form view, above the shipment form card.
  assert.match(html, /quote-icon[^>]*><svg viewBox="0 0 24 24"/);
  assert.ok(html.indexOf('id="priceCalculator"') < html.indexOf('id="webForm"'));
  assert.ok(html.indexOf('id="priceCalculator"') > html.indexOf('id="view-form"'));
  const script = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
  assert.match(script, /quoteForm/);
  assert.match(script, /\/api\/quote\?from=/);
  assert.match(script, /setupCitySearch\('quoteFromSelect','quoteFromSearch'/);
  assert.match(script, /setupCitySearch\('quoteToSelect','quoteToSearch'/);
  // Discount display reads the Admin was-price, and a failed quote retries
  // once and then points at the form below.
  assert.match(script, /regularPriceSar/);
  assert.match(script, /جارٍ إعادة المحاولة/);
  assert.match(script, /أو أكمل النموذج بالأسفل وسيظهر لك السعر الدقيق لمسارك/);
});
test('public price quote uses existing pickups and Admin sale prices, cheapest first', async () => {
  const torod = require('../server/torod'), pricing = require('../server/pricing');
  const original = { warehouseForCity: torod.warehouseForCity, getCities: torod.getCities, quoteWithoutOrder: torod.quoteWithoutOrder };
  pricing.saveRule('9', { type: 'default', value: 0, enabled: true });
  pricing.saveRule('7', { type: 'sale', value: 16.99, enabled: true });
  torod.warehouseForCity = async () => ({ warehouse: 'WH-RUH', city: { id: 3, name: 'الرياض' } });
  torod.getCities = async () => [{ id: 3, name: 'الرياض', name_en: 'Riyadh' }, { id: 2108, name: 'جدة', name_en: 'Jeddah' }];
  torod.quoteWithoutOrder = async (input) => {
    assert.equal(input.warehouse, 'WH-RUH');
    assert.equal(input.cityId, 2108);
    assert.equal(input.weight, 1);
    return [
      { id: 9, partnerId: 9, name: 'J&T', rate: 21, days: 3, deliveryTime: '3 days' },
      { id: 7, partnerId: 7, name: 'SMSA', rate: 21, days: 2, deliveryTime: '2 days' },
    ];
  };
  try {
    const res = await request('/api/quote?from=3&to=2108&weight=1');
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.equal(body.from.name, 'الرياض');
    assert.equal(body.to.name, 'جدة');
    assert.equal(body.weight, 1);
    assert.equal(body.carriers.length, 2);
    assert.equal(body.carriers[0].name, 'SMSA');
    assert.equal(body.carriers[0].priceSar, 16.99);
    assert.equal(body.carriers[0].basePriceSar, 21);
    assert.equal(body.carriers[0].pricingRule.type, 'sale');
    assert.equal(body.carriers[1].name, 'J&T');
    assert.equal(body.carriers[1].priceSar, 21);
    assert.equal(body.carriers[0].feePolicy, undefined);
  } finally {
    torod.warehouseForCity = original.warehouseForCity;
    torod.getCities = original.getCities;
    torod.quoteWithoutOrder = original.quoteWithoutOrder;
    pricing.saveRule('7', { type: 'default', value: 0, enabled: true });
    pricing.saveRule('9', { type: 'default', value: 0, enabled: false });
  }
});
test('public price quote returns the was-price and serves a stale quote when the provider fails', async () => {
  const torod = require('../server/torod'), pricing = require('../server/pricing'), quoteCache = require('../server/quote-cache');
  const original = { warehouseForCity: torod.warehouseForCity, getCities: torod.getCities, quoteWithoutOrder: torod.quoteWithoutOrder };
  pricing.saveRule('7', { type: 'sale', value: 16.99, wasPrice: 21, enabled: true });
  pricing.saveRule('9', { type: 'default', value: 0, enabled: true });
  torod.warehouseForCity = async () => ({ warehouse: 'WH-RUH', city: { id: 3, name: 'الرياض' } });
  torod.getCities = async () => [{ id: 3, name: 'الرياض', name_en: 'Riyadh' }, { id: 2108, name: 'جدة', name_en: 'Jeddah' }];
  torod.quoteWithoutOrder = async () => [
    { id: 7, partnerId: 7, name: 'SMSA', rate: 14.95, days: 2, deliveryTime: '2 days' },
    { id: 9, partnerId: 9, name: 'J&T', rate: 21, days: 3, deliveryTime: '3 days' },
  ];
  quoteCache.clear();
  try {
    const first = await (await request('/api/quote?from=3&to=2108&weight=1')).json();
    assert.equal(first.carriers[0].name, 'SMSA');
    assert.equal(first.carriers[0].priceSar, 16.99);
    assert.equal(first.carriers[0].regularPriceSar, 21);
    assert.equal(first.stale, undefined);
    // Provider failure on a route that quoted before serves the stale quote.
    torod.quoteWithoutOrder = async () => { throw new Error('Torod unavailable'); };
    const stale = await (await request('/api/quote?from=3&to=2108&weight=1')).json();
    assert.equal(stale.stale, true);
    assert.equal(stale.quotedAt, first.quotedAt);
    assert.equal(stale.carriers[0].priceSar, 16.99);
    assert.equal(stale.carriers[0].regularPriceSar, 21);
    // A route with no cached quote still errors; errors are never cached.
    const missing = await request('/api/quote?from=3&to=2108&weight=2');
    assert.equal(missing.status, 400);
    assert.match((await missing.json()).error, /تعذر إكمال الطلب لدى مزود الشحن/);
    // After the TTL expires the stale quote is gone and the failure surfaces.
    const realNow = Date.now;
    Date.now = () => realNow() + 6 * 60 * 1000;
    try {
      const expired = await request('/api/quote?from=3&to=2108&weight=1');
      assert.equal(expired.status, 400);
    } finally { Date.now = realNow; }
  } finally {
    torod.warehouseForCity = original.warehouseForCity;
    torod.getCities = original.getCities;
    torod.quoteWithoutOrder = original.quoteWithoutOrder;
    pricing.saveRule('7', { type: 'default', value: 0, enabled: true });
    pricing.saveRule('9', { type: 'default', value: 0, enabled: false });
    quoteCache.clear();
  }
});
test('public price quote rejects bad input and a departure city without a pickup', async () => {
  const torod = require('../server/torod');
  const original = { warehouseForCity: torod.warehouseForCity, getCities: torod.getCities, quoteWithoutOrder: torod.quoteWithoutOrder };
  torod.warehouseForCity = async () => null;
  torod.getCities = async () => [{ id: 3, name: 'الرياض' }, { id: 2108, name: 'جدة' }];
  torod.quoteWithoutOrder = async () => { throw new Error('quote must not run without a pickup'); };
  try {
    assert.equal((await request('/api/quote?from=3&to=2108&weight=0')).status, 400);
    assert.equal((await request('/api/quote?from=3&to=2108&weight=31')).status, 400);
    assert.equal((await request('/api/quote?to=2108&weight=1')).status, 400);
    const missing = await request('/api/quote?from=3&to=2108&weight=1');
    assert.equal(missing.status, 404);
    assert.match((await missing.json()).error, /لا يوجد عنوان استلام/);
  } finally {
    torod.warehouseForCity = original.warehouseForCity;
    torod.getCities = original.getCities;
    torod.quoteWithoutOrder = original.quoteWithoutOrder;
  }
});
test('quote pickup matches the departure city by name or catalog id', () => {
  const script = `
    const assert=require('node:assert/strict');
    const json=data=>new Response(JSON.stringify({status:true,data}),{headers:{'Content-Type':'application/json'}});
    global.fetch=async(url,opts={})=>{const u=new URL(url);
      if(u.pathname==='/en/api/token')return json({bearer_token:'fixture'});
      if(u.pathname==='/en/api/get-all/countries')return json([{id:5,country_name:'Saudi Arabia',country_code:'SA',country_iso_code:'SAU'}]);
      if(u.pathname==='/en/api/get-all/regions')return json([{region_id:1,region_name_ar:'الرياض'}]);
      if(u.pathname==='/en/api/get-all/cities')return json([{id:3,cities_id:3,city_name_ar:'الرياض',city_name:'Riyadh'},{id:2108,cities_id:2108,city_name_ar:'جدة',city_name:'Jeddah'},{id:999,cities_id:999,city_name_ar:'مدينة بلا استلام',city_name:'Nowhere'}]);
      if(u.pathname==='/en/api/address/list')return json([{warehouse:'WH-RUH',warehouse_name:'Riyadh pickup',city:'Riyadh'},{warehouse:'WH-JED',warehouse_name:'Jeddah pickup',city:'جدة'}]);
      throw new Error('Unexpected provider route: '+u.pathname);
    };
    (async()=>{const t=require('./server/torod');
      assert.equal((await t.warehouseForCity(3)).warehouse,'WH-RUH');
      assert.equal((await t.warehouseForCity(2108)).warehouse,'WH-JED');
      assert.equal(await t.warehouseForCity(999),null);
      await assert.rejects(t.warehouseForCity(12345),/اختر مدينة انطلاق/);
      console.log('quote-pickup-pass');require('./server/db').db.close();
    })().catch(e=>{console.error(e);process.exit(1)});
  `;
  const result = execFileSync(process.execPath, ['-e', script], { encoding: 'utf8', env: { ...process.env, DB_PATH: path.join(dir, 'quote-pickup-test.db'), TOROD_CLIENT_ID: 'quote-fixture', TOROD_CLIENT_SECRET: 'quote-fixture' } });
  assert.match(result, /quote-pickup-pass/);
});
test('districts are searchable by typing like cities', async () => {
  const home = await request('/');
  const html = await home.text();
  assert.match(html, /id="senderDistrictSearch"/);
  assert.match(html, /id="districtSearch"/);
  const script = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
  assert.match(script, /districtSearches=\{senderDistrictSelect:setupCitySearch\('senderDistrictSelect','senderDistrictSearch'/);
  assert.match(script, /districtSelect:setupCitySearch\('districtSelect','districtSearch'/);
  assert.match(script, /اكتب اسم الحي للبحث/);
});
test('slow city catalogs return loading without cancelling provider work', async () => {
  const torod = require('../server/torod'), original = torod.getCities;
  let complete;
  const pending = new Promise(resolve => { complete = resolve; });
  torod.getCities = () => pending;
  try {
    const loading = await request('/api/cities');
    assert.equal(loading.status, 202);
    assert.equal((await loading.json()).loading, true);
    complete([{ id: 3, name: 'الرياض' }]);
    const ready = await request('/api/cities');
    assert.equal(ready.status, 200);
    assert.equal((await ready.json()).data[0].id, 3);
  } finally { complete([]); torod.getCities = original; }
});
test('Torod catalogs use get-all routes and load every page before caching', () => {
  const script=`
    const assert=require('node:assert/strict');let calls=[];
    const json=data=>new Response(JSON.stringify({status:true,data}),{headers:{'Content-Type':'application/json'}});
    global.fetch=async(url)=>{const u=new URL(url);calls.push(u.pathname+u.search);const page=Number(u.searchParams.get('page'));
      if(u.pathname==='/en/api/token')return json({bearer_token:'catalog-fixture'});
      if(u.pathname==='/en/api/get-all/countries')return json([{id:1,country_name:'Saudi Arabia',country_code:'SA'}]);
      if(u.pathname==='/en/api/get-all/regions'){assert.equal(u.searchParams.get('country_id'),'1');return json([{region_id:1,region_name_ar:'الأولى'},{region_id:2,region_name_ar:'الثانية'}]);}
      if(u.pathname==='/en/api/get-all/cities'){
        if(u.searchParams.get('region_id')==='2')return json([{id:3,city_name_ar:'الرياض'}]);
        return json(page===1?Array.from({length:50},(_,i)=>({id:1000+i,city_name_ar:'مدينة '+i})):[{id:2000,city_name_ar:'آخر مدينة'}]);
      }
      if(u.pathname==='/en/api/get-all/districts'){assert.equal(u.searchParams.get('cities_id'),'3');return json(page===1?Array.from({length:50},(_,i)=>({id:i+1,name_ar:'حي '+i})):[{id:51,name_ar:'آخر حي'}]);}
      throw new Error('Unexpected provider route: '+u.pathname);
    };
    (async()=>{const t=require('./server/torod');const cities=await t.getCities();assert.equal(cities.length,52);assert.ok(cities.some(c=>c.id===2000&&c.name==='آخر مدينة'));const districts=await t.getDistricts(3);assert.equal(districts.length,51);const count=calls.length;await t.getCities();await t.getDistricts(3);assert.equal(calls.length,count);assert.equal(calls.filter(p=>p.includes('/get-all/cities')).length,3);assert.equal(calls.filter(p=>p.includes('/get-all/districts')).length,2);console.log('catalogs-pass');require('./server/db').db.close();})().catch(e=>{console.error(e);process.exit(1)});
  `;
  const result=execFileSync(process.execPath,['-e',script],{encoding:'utf8',env:{...process.env,DB_PATH:path.join(dir,'catalog-test.db'),TOROD_CLIENT_ID:'catalog-fixture',TOROD_CLIENT_SECRET:'catalog-fixture'}});
  assert.match(result,/catalogs-pass/);
  const reopened=execFileSync(process.execPath,['-e',`
    const assert=require('node:assert/strict');let calls=0;
    global.fetch=async()=>{calls++;throw new Error('provider account unavailable');};
    const t=require('./server/torod'),{db}=require('./server/db');db.prepare('DELETE FROM torod_config').run();
    (async()=>{
      assert.equal((await t.getCities()).length,52);assert.equal((await t.getDistricts(3)).length,51);assert.equal(calls,0);
      await assert.rejects(t.getCities(undefined,{refresh:true}));
      assert.equal((await t.getCities()).length,52);assert.equal((await t.getDistricts(3)).length,51);
      console.log('offline-catalogs-survive-restart');db.close();
    })().catch(e=>{console.error(e);process.exit(1)});
  `],{encoding:'utf8',env:{...process.env,DB_PATH:path.join(dir,'catalog-test.db'),TOROD_CLIENT_ID:'',TOROD_CLIENT_SECRET:''}});
  assert.match(reopened,/offline-catalogs-survive-restart/);

});
test('cities are ordered by priority (Riyadh, Jeddah, …) then alphabetically', () => {
  const { sortCities } = require('../server/torod');
  const fixture = [
    { id: 1, name: 'الخرج' }, { id: 2, name: 'جدة' }, { id: 3, name: 'الرياض' },
    { id: 4, name: 'مكة' }, { id: 5, name: 'أبها' }, { id: 6, name: 'الدمام' },
    { id: 7, name: 'تبوك' }, { id: 8, name: 'المدينة المنورة' }, { id: 9, name: 'عرعر' },
    { id: 10, name: 'القطيف' }, { id: 12, name: 'الجبيل' }, { id: 13, name: 'سكاكا' },
    { id: 14, name: 'رفحاء' },
  ];
  assert.deepEqual(sortCities(fixture).map(c => c.id), [3, 2, 4, 8, 6, 7, 5, 12, 10, 9, 1, 14, 13]);
  // Name variants match the same priority entry: "مكة المكرمة" = Makkah,
  // "الهفوف" = Al Ahsa, and an English name in the name field also matches.
  assert.equal(sortCities([{ id: 1, name: 'مكة المكرمة' }, { id: 2, name: 'الرياض' }])[0].id, 2);
  assert.equal(sortCities([{ id: 1, name: 'الهفوف' }, { id: 2, name: 'جدة' }])[0].id, 2);
  assert.equal(sortCities([{ id: 1, name: 'Jeddah' }, { id: 2, name: 'الرياض' }])[0].id, 2);
  assert.equal(sortCities([{ id: 1, name: 'Riyadh', name_en: 'Riyadh' }, { id: 2, name: 'جدة' }])[0].id, 1);
});
test('city list is Saudi-only: regions come from the Saudi country, foreign regions return nothing', () => {
  const script = `
    const assert=require('node:assert/strict');let calls=[];
    const json=data=>new Response(JSON.stringify({status:true,data}),{headers:{'Content-Type':'application/json'}});
    global.fetch=async(url)=>{const u=new URL(url);calls.push(u.pathname+u.search);
      if(u.pathname==='/en/api/token')return json({bearer_token:'saudi-fixture'});
      if(u.pathname==='/en/api/get-all/countries')return json([{id:5,country_name:'Saudi Arabia',country_name_ar:'السعودية',country_code:'SA',country_iso_code:'SAU',country_phone_code:'966',currency_code:'SAR'},{id:9,country_name:'United Arab Emirates',country_name_ar:'الإمارات',country_code:'AE',country_iso_code:'ARE',country_phone_code:'971',currency_code:'AED'}]);
      if(u.pathname==='/en/api/get-all/regions'){assert.equal(u.searchParams.get('country_id'),'5');return json([{region_id:1,region_name_ar:'الرياض'},{region_id:2,region_name_ar:'مكة المكرمة'}]);}
      if(u.pathname==='/en/api/get-all/cities'){
        if(u.searchParams.get('region_id')==='1')return json([{id:3,cities_id:3,city_name_ar:'الرياض'},{id:4,cities_id:44,city_name_ar:'جدة'}]);
        if(u.searchParams.get('region_id')==='2')return json([{id:5,cities_id:5,city_name_ar:'مكة'}]);
        throw new Error('Unexpected region: '+u.searchParams.get('region_id'));
      }
      throw new Error('Unexpected provider route: '+u.pathname);
    };
    (async()=>{const t=require('./server/torod');
      assert.equal(await t.getSaudiCountryId(),5);
      assert.ok(!calls.some(p=>p.includes('country_id=1')));
      const cities=await t.getCities();
      assert.deepEqual(cities.map(c=>c.name),['الرياض','جدة','مكة']);
      assert.equal(cities.find(c=>c.id===4).cities_id,44);
      assert.deepEqual(await t.getCities(99),[]);
      assert.ok(!calls.some(p=>p.includes('region_id=99')));
      await assert.rejects(t.getDistricts(999),/داخل السعودية/);
      assert.ok(!calls.some(p=>p.includes('/get-all/districts')));
      const cache=require('./server/address-catalog'),db=require('./server/db').db;
      await cache.read(t.BASE,'get-all/cities?region_id=99',async()=>[{id:999,name:'Foreign city'}]);
      db.prepare('DELETE FROM address_catalogs WHERE namespace=? AND catalog_key=?').run(t.BASE,'get-all/regions?country_id=5');
      const originalFetch=global.fetch;global.fetch=async()=>{throw new Error('regions unavailable');};
      await assert.rejects(t.getCities(99),/regions unavailable/);
      assert.deepEqual((await t.getCities()).map(c=>c.name),['الرياض','جدة','مكة']);
      global.fetch=originalFetch;
      const count=calls.length;await t.getCities();assert.equal(calls.length,count);
      console.log('saudi-cities-pass');require('./server/db').db.close();
    })().catch(e=>{console.error(e);process.exit(1)});
  `;
  const result = execFileSync(process.execPath, ['-e', script], { encoding: 'utf8', env: { ...process.env, DB_PATH: path.join(dir, 'saudi-test.db'), TOROD_CLIENT_ID: 'saudi-fixture', TOROD_CLIENT_SECRET: 'saudi-fixture' } });
  assert.match(result, /saudi-cities-pass/);
  // A missing country list must never cause an assumed country or foreign region lookup.
  const fallback = `
    const assert=require('node:assert/strict');let calls=[];
    const json=data=>new Response(JSON.stringify({status:true,data}),{headers:{'Content-Type':'application/json'}});
    global.fetch=async(url)=>{const u=new URL(url);calls.push(u.pathname+u.search);
      if(u.pathname==='/en/api/token')return json({bearer_token:'saudi-fixture'});
      if(u.pathname==='/en/api/get-all/countries')throw new Error('countries unavailable');
      if(u.pathname==='/en/api/get-all/regions'){assert.equal(u.searchParams.get('country_id'),'1');return json([{region_id:1,region_name_ar:'الرياض'}]);}
      if(u.pathname==='/en/api/get-all/cities')return json([{id:3,cities_id:3,city_name_ar:'الرياض'}]);
      throw new Error('Unexpected provider route: '+u.pathname);
    };
    (async()=>{const t=require('./server/torod');
      await assert.rejects(t.getSaudiCountryId(),/countries unavailable/);
      await assert.rejects(t.getCities(),/countries unavailable/);
      await assert.rejects(t.getCities(99),/countries unavailable/);
      assert.ok(!calls.some(p=>p.includes('/get-all/regions')||p.includes('/get-all/cities')));
      console.log('saudi-fallback-pass');require('./server/db').db.close();
    })().catch(e=>{console.error(e);process.exit(1)});
  `;
  const fallbackResult = execFileSync(process.execPath, ['-e', fallback], { encoding: 'utf8', env: { ...process.env, DB_PATH: path.join(dir, 'saudi-fallback-test.db'), TOROD_CLIENT_ID: 'saudi-fixture', TOROD_CLIENT_SECRET: 'saudi-fixture' } });
  assert.match(fallbackResult, /saudi-fallback-pass/);
});
test('duplicate city rows collapse to one per name, keeping the live provider id', () => {
  const { dedupeCities } = require('../server/torod');
  // Live-verified duplicates: المستجدة 749 fails while 2541 works; مليح
  // works via provider id 3564, which belongs to the largest-id row 3563.
  const fixture = [
    { id: 749, cities_id: 749, name: 'المستجدة' },
    { id: 2541, cities_id: 2541, name: 'المستجدة' },
    { id: 307, cities_id: 307, name: 'مليح' },
    { id: 3240, cities_id: 3240, name: 'مليح' },
    { id: 3563, cities_id: 3564, name: 'مليح' },
    { id: 2373, cities_id: 2373, name: 'عينونة' },
    { id: 2376, cities_id: 2376, name: 'عينونة' },
    { id: 3, cities_id: 3, name: 'الرياض' },
  ];
  const kept = dedupeCities(fixture);
  assert.deepEqual(kept.map(c => c.id), [2541, 3563, 2376, 3]);
  assert.equal(kept.find(c => c.name === 'مليح').cities_id, 3564);
  // Both ids survive on the kept row.
  assert.equal(kept.find(c => c.id === 3563).cities_id, 3564);
  // Name variants with diacritics collapse; distinct names survive.
  assert.equal(dedupeCities([{ id: 1, name: 'مكة' }, { id: 2, name: 'مكّة' }, { id: 3, name: 'جدة' }]).length, 2);
  // Equal provider ids keep the first row.
  assert.equal(dedupeCities([{ id: 1, cities_id: 9, name: 'جدة' }, { id: 2, cities_id: 9, name: 'جدة' }])[0].id, 1);
});
test('districts, orders, pickup addresses and quotes send the provider city id (cities_id)', () => {
  const script = `
    const assert=require('node:assert/strict');let calls=[];let orderFields=null,pickupFields=null,quoteFields=null;
    const json=data=>new Response(JSON.stringify({status:true,data}),{headers:{'Content-Type':'application/json'}});
    global.fetch=async(url,opts={})=>{const u=new URL(url);calls.push(u.pathname+u.search);
      const fields=opts.body instanceof FormData?Object.fromEntries(opts.body):{};
      if(u.pathname==='/en/api/token')return json({bearer_token:'provider-fixture'});
      if(u.pathname==='/en/api/get-all/countries')return json([{id:5,country_name:'Saudi Arabia',country_code:'SA',country_iso_code:'SAU'}]);
      if(u.pathname==='/en/api/get-all/regions'){assert.equal(u.searchParams.get('country_id'),'5');return json([{region_id:1,region_name_ar:'تبوك'}]);}
      if(u.pathname==='/en/api/get-all/cities')return json([{id:5476,cities_id:5218,city_name_ar:'نيوم'},{id:3563,cities_id:3564,city_name_ar:'مليح'},{id:3,cities_id:3,city_name_ar:'الرياض'},{id:749,cities_id:749,city_name_ar:'المستجدة'},{id:2541,cities_id:2541,city_name_ar:'المستجدة'}]);
      if(u.pathname==='/en/api/get-all/districts'){
        if(u.searchParams.get('cities_id')==='5218')return json([{id:1,name_ar:'حي نيوم'}]);
        if(u.searchParams.get('cities_id')==='3564')return json([{id:2,name_ar:'حي مليح'}]);
        return new Response(JSON.stringify({status:false,message:'The address is not valid'}),{status:406,headers:{'Content-Type':'application/json'}});
      }
      if(u.pathname==='/en/api/create/address'){pickupFields=fields;return json({warehouse:fields.warehouse});}
      if(u.pathname==='/en/api/order/create'){orderFields=fields;return json({order_id:'9001'});}
      if(u.pathname==='/en/api/courier/partners/list'){quoteFields=fields;return json([{id:7,name:'SMSA',rate:20,approximate_delivery_time:'2 days'}]);}
      throw new Error('Unexpected provider route: '+u.pathname);
    };
    (async()=>{const t=require('./server/torod');
      // Dedupe runs inside getCities: one المستجدة row, the live one (2541).
      const cities=await t.getCities();
      assert.equal(cities.filter(c=>c.name==='المستجدة').length,1);
      assert.equal(cities.find(c=>c.name==='المستجدة').id,2541);
      // The provider never sees the local id: Neom 5476 -> 5218, مليح 3563 -> 3564.
      const neom=await t.getDistricts(5476);assert.deepEqual(neom.map(d=>d.name),['حي نيوم']);
      const mulayh=await t.getDistricts(3563);assert.deepEqual(mulayh.map(d=>d.name),['حي مليح']);
      assert.ok(!calls.some(p=>p.includes('cities_id=5476')||p.includes('cities_id=3563')));
      assert.ok(calls.some(p=>p.includes('cities_id=5218')));
      // A provider id passed directly also works (old tabs / future clients).
      assert.deepEqual((await t.getDistricts(5218)).map(d=>d.name),['حي نيوم']);
      // Order creation, pickup addresses and quotes send the provider id too.
      const order=await t.createOrder({recipientName:'R',recipientPhone:'0500000001',itemDescription:'x',orderTotal:100,weightKg:1,noOfBox:1,address:'street',cityId:5476,districtId:1});
      assert.equal(order.orderId,'9001');assert.equal(orderFields.city_id,'5218');assert.equal(orderFields.district_id,'1');
      await t.createPickupAddress({name:'S',phone:'0500000002',cityId:3563,districtId:2,city:'مليح',district:'حي مليح',address:'street'});
      assert.equal(pickupFields.city_id,'3564');
      const quotes=await t.quoteWithoutOrder({warehouse:'WH1',cityId:5476,weight:1,orderTotal:100,boxes:1});
      assert.equal(quotes.length,1);assert.equal(quoteFields.customer_city_id,'5218');
      console.log('provider-city-id-pass');require('./server/db').db.close();
    })().catch(e=>{console.error(e);process.exit(1)});
  `;
  const result = execFileSync(process.execPath, ['-e', script], { encoding: 'utf8', env: { ...process.env, DB_PATH: path.join(dir, 'provider-city-test.db'), TOROD_CLIENT_ID: 'provider-fixture', TOROD_CLIENT_SECRET: 'provider-fixture' } });
  assert.match(result, /provider-city-id-pass/);
});
test('short admin passwords are rejected without creating an account or session', async () => {
  for (const password of ['', '12345']) {
    const response = await request('/api/admin/setup', { password,setupToken:process.env.ADMIN_SETUP_TOKEN });
    assert.notEqual(response.status, 200);
    assert.match((await response.json()).error, /15 إلى 1024/);
    assert.equal(db.prepare('SELECT count(*) AS n FROM admin_auth').get().n, 0);
    assert.equal(db.prepare('SELECT count(*) AS n FROM admin_sessions').get().n, 0);
  }
});
test('first admin requires a setup token and returns only an HttpOnly cookie', async () => {
  const body = { password: 'test-password-not-a-real-secret',setupToken:process.env.ADMIN_SETUP_TOKEN };
  assert.equal((await request('/api/admin/setup',{password:body.password})).status,403);
  const setup = await request('/api/admin/setup', body);
  assert.equal(setup.status, 200);
  assert.equal((await setup.json()).token,undefined);
  assert.match(setup.headers.get('set-cookie'),/HttpOnly/);
  adminToken = setup.headers.get('set-cookie').split(';')[0].split('=')[1];
  assert.ok(adminToken);
  assert.equal((await request('/api/admin/setup', body)).status, 409);
  assert.equal((await request('/api/admin/login', body)).status, 200);
});
test('admin settings require authentication and persist across a new process', async () => {
  assert.equal((await request('/api/admin/settings')).status, 401);
  const saved = await request('/api/admin/settings', { marginValue: 12 }, { 'x-admin-token': adminToken });
  assert.equal(saved.status, 200);
  assert.equal((await saved.json()).marginValue, 12);
  const persisted = execFileSync(process.execPath, ['-e', 'const {db,getSetting}=require("./server/db"); console.log(getSetting("margin_value")); db.close();'], { env: process.env, encoding: 'utf8' });
  assert.equal(persisted.trim(), '12');
});
test('admin status groups filter all matching orders before pagination and preserve detailed states', async () => {
  const groups=require('../public/order-statuses'),headers={'x-admin-token':adminToken};
  const states=groups.flatMap(g=>g.states);assert.equal(new Set(states).size,states.length);
  const insert=db.prepare("INSERT INTO customer_orders(id,owner_hash,details,warehouse,state) VALUES(?,?,?,?,?)");
  try {
    for(const state of states)insert.run('group-fixture-'+state,'fixture-owner',JSON.stringify({orderNumber:'fixture-'+state,recipientName:'عميل الفحص'}),'pickup',state);
    for(let i=0;i<26;i++)insert.run('group-fixture-extra-'+i,'fixture-owner','{}','pickup','shipping_failed');
    assert.equal((await request('/api/admin/orders?state=group:attention')).status,401);
    for(const group of groups){
      const first=await (await request('/api/admin/orders?search=group-fixture-&state=group:'+group.id,undefined,headers)).json();
      const expected=group.states.length+(group.id==='attention'?26:0);assert.equal(first.total,expected);
      const second=await (await request('/api/admin/orders?search=group-fixture-&page=2&state=group:'+group.id,undefined,headers)).json();
      const orders=[...first.orders,...second.orders];assert.equal(new Set(orders.map(o=>o.id)).size,expected);
      assert.ok(orders.every(o=>group.states.includes(o.state)));
    }
    const exact=await (await request('/api/admin/orders?search=group-fixture-&state=shipping_failed',undefined,headers)).json();assert.equal(exact.total,27);
    const searched=await (await request('/api/admin/orders?search=group-fixture-payment_failed&state=group:attention',undefined,headers)).json();assert.equal(searched.total,1);assert.equal(searched.orders[0].state,'payment_failed');
    assert.equal((await request('/api/admin/orders?state=group:invalid',undefined,headers)).status,400);
  } finally {
    db.prepare("DELETE FROM checkout_meta WHERE order_id LIKE 'group-fixture-%'").run();
    db.prepare("DELETE FROM customer_orders WHERE id LIKE 'group-fixture-%'").run();
  }
});
test('admin order channels separate shop purchases before pagination/search and preserve direct details', async () => {
 const headers={'x-admin-token':adminToken},prefix='channel-fixture-';
 const before=await (await request('/api/admin/operations?source=shipping',undefined,headers)).json();const count=r=>r.counts.reduce((n,v)=>n+v.count,0);
 try{
  for(const type of ['shipping','shop'])for(let i=0;i<27;i++){
   const id=prefix+type+'-'+i;db.prepare('INSERT INTO customer_orders(id,owner_hash,details,warehouse,state) VALUES(?,?,?,?,?)').run(id,'owner',JSON.stringify({recipientName:'اختبار فصل الطلبات'}),'pickup','created');
   if(type==='shop')db.prepare('INSERT INTO shop_orders(order_id,account_id,request_fingerprint,items,subtotal,shipping,shipping_quote,total,release_after) VALUES(?,?,?,?,?,?,?,?,?)').run(id,'owner','fixture','[]',9900,0,2050,9900,Date.now()+60000);
  }
  for(const source of ['shipping','shop']){
   const first=await(await request('/api/admin/orders?source='+source+'&search='+prefix,undefined,headers)).json(),second=await(await request('/api/admin/orders?source='+source+'&search='+prefix+'&page=2',undefined,headers)).json();
   assert.equal(first.total,27);assert.equal(first.orders.length,25);assert.equal(second.orders.length,2);assert.ok([...first.orders,...second.orders].every(o=>o.id.startsWith(prefix+source+'-')));
   assert.equal((await(await request('/api/admin/orders?source='+source+'&search='+prefix+(source==='shop'?'shipping':'shop'),undefined,headers)).json()).total,0);
   assert.equal((await(await request('/api/admin/orders?source='+source+'&state=group:awaiting_payment&search='+prefix,undefined,headers)).json()).total,27);
  }
  assert.equal((await(await request('/api/admin/orders?search='+prefix,undefined,headers)).json()).total,54);
  assert.ok((await(await request('/api/admin/orders/'+prefix+'shop-0/details',undefined,headers)).json()).shop);
  assert.equal((await request('/api/admin/orders?source=invalid',undefined,headers)).status,400);
  assert.equal((await request('/api/admin/operations?source=invalid',undefined,headers)).status,400);
  const after=await(await request('/api/admin/operations?source=shipping',undefined,headers)).json();assert.equal(count(after)-count(before),27);
 }finally{db.prepare("DELETE FROM checkout_meta WHERE order_id LIKE 'channel-fixture-%'").run();db.prepare("DELETE FROM shop_orders WHERE order_id LIKE 'channel-fixture-%'").run();db.prepare("DELETE FROM customer_orders WHERE id LIKE 'channel-fixture-%'").run();}
});
test('admin credential indicators reveal only masked suffixes and remain authenticated', async () => {
  const keys={TOROD_CLIENT_ID:'fixture-client-AB12',TOROD_CLIENT_SECRET:'fixture-secret-CD34',MOYASAR_PUBLISHABLE_KEY:'pk_test_fixture_EF56',MOYASAR_SECRET_KEY:'sk_test_fixture_GH78'};
  const previous=Object.fromEntries(Object.keys(keys).map(key=>[key,process.env[key]]));Object.assign(process.env,keys);
  try {
    for(const route of ['/api/admin/torod','/api/admin/moyasar'])assert.equal((await request(route)).status,401);
    const headers={'x-admin-token':adminToken};
    const t=await (await request('/api/admin/torod',undefined,headers)).json(),m=await (await request('/api/admin/moyasar',undefined,headers)).json();
    assert.equal(t.maskedClientId,'••••••AB12');assert.equal(t.maskedClientSecret,'••••••CD34');assert.equal(t.configured,true);
    assert.equal(m.maskedPublishableKey,'••••••EF56');assert.equal(m.maskedSecretKey,'••••••GH78');assert.equal(m.mode,'test');
    for(const value of Object.values(keys))assert.equal(JSON.stringify({t,m}).includes(value),false);
    process.env.TOROD_CLIENT_SECRET='xyz';assert.equal((await (await request('/api/admin/torod',undefined,headers)).json()).maskedClientSecret,'••••••');
    delete process.env.TOROD_CLIENT_SECRET;assert.equal((await (await request('/api/admin/torod',undefined,headers)).json()).maskedClientSecret,null);
  } finally {for(const [key,value]of Object.entries(previous)){if(value===undefined)delete process.env[key];else process.env[key]=value;}}
});
test('short-address lookup validates the code before contacting a provider', async () => {
  const originalFetch=global.fetch;let providerCalls=0;
  global.fetch=(url,options)=>{if(String(url).startsWith('http://127.0.0.1:'))return originalFetch(url,options);providerCalls++;throw new Error('Lookup must validate first');};
  try{for(const code of ['invalid','RBJA4250']){const response=await request('/api/address/lookup?shortAddress='+code);assert.equal(response.status,400);assert.match((await response.json()).error,/4 أحرف ثم 4 أرقام/);}assert.equal(providerCalls,0);}finally{global.fetch=originalFetch;}
});
test('Saudi mobiles validate both parties and payment defaults to prepaid', () => {
  const {validate}=require('../server/checkout');
  const body={senderName:'Sender',senderPhone:'966500000001',senderEmail:'sender@example.test',senderCityId:3,senderDistrictId:1,senderCity:'Riyadh',senderDistrict:'District',senderAddress:'Street 10',recipientName:'Recipient',recipientPhone:'966500000002',email:'recipient@example.test',cityId:3,districtId:1,city:'Riyadh',district:'District',address:'Street 20',itemDescription:'Clothes',orderTotal:100,weightKg:1};
  for(const phone of ['500000001','0500000001','966500000001','+966500000001']) {
    const result=validate({...body,senderPhone:phone,recipientPhone:phone});
    assert.equal(result.sender.phone,'0500000001');assert.equal(result.recipientPhone,'0500000001');assert.equal(result.payment,'Prepaid');
  }
  for(const key of ['senderPhone','recipientPhone'])for(const phone of ['400000001','50000000','5000000001','966400000001','971500000001','5a0000001','5 0000001','٥٠٠٠٠٠٠٠١'])assert.throws(()=>validate({...body,[key]:phone}));
  for(const payment of ['COD','Bank','',null])assert.throws(()=>validate({...body,payment}));
  for(const noOfBox of [1.5,'1.5','1,5','١.٥','1e2','',0,101,true,null,[]])assert.throws(()=>validate({...body,noOfBox}));
  for(const noOfBox of [1,100,'2'])assert.equal(validate({...body,noOfBox}).noOfBox,Number(noOfBox));
  for(const email of [undefined,null,'','invalid','customer@example.test']){
    const result=validate({...body,senderEmail:email,email});
    assert.equal(result.sender.email,'info@lamha.sa');assert.equal(result.senderEmail,'info@lamha.sa');assert.equal(result.email,'info@lamha.sa');
  }
});
test('cash on delivery is rejected before contacting the shipping provider', async () => {
  const response = await request('/api/orders', {
    recipientName: 'Test recipient', recipientPhone: '0500000000',
    cityId: 3, districtId: 1, address: 'Test address', itemDescription: 'Test item',
    orderTotal: 100, weightKg: 1, payment: 'COD',
  });
  assert.notEqual(response.status, 200);
  assert.match((await response.json()).error, /الدفع مسبق فقط/);
});

test('shipment type defaults to normal and rejects unknown values', () => {
  const { validate } = require('../server/checkout');
  const body = { senderName: 'Sender', senderPhone: '0500000001', senderCity: 'Riyadh', senderDistrict: 'District A', senderCityId: 3, senderDistrictId: 1, senderAddress: 'Sender street 10', recipientName: 'Recipient', recipientPhone: '0500000002', city: 'Jeddah', district: 'District B', cityId: 4, districtId: 2, address: 'Recipient street 20', itemDescription: 'A parcel', orderTotal: 100, weightKg: 1, noOfBox: 1, payment: 'Prepaid' };
  assert.equal(validate(body).shipmentType, 'normal');
  assert.equal(validate({ ...body, shipmentType: 'cold' }).shipmentType, 'cold');
  assert.equal(validate({ ...body, shipmentType: 'quick' }).shipmentType, 'quick');
  assert.throws(() => validate({ ...body, shipmentType: 'express' }), /نوع الشحنة/);
});

test('wallet capacity persists, serializes commitments and retains uncertain debits', () => {
  const script = `
    const assert=require('node:assert/strict'),{execFileSync}=require('node:child_process');
    const {db}=require('./server/db'),torod=require('./server/torod'),wallet=require('./server/wallet');
    let balance=30,unavailable=false;
    torod.getWalletBalance=async()=>{await new Promise(r=>setTimeout(r,5));if(unavailable)throw new Error('fixture unavailable');return {wallet_balance:balance};};
    (async()=>{
      balance=29.99;await assert.rejects(()=>wallet.assertNewOrder(),e=>e.walletBlocked);
      balance=30;await wallet.assertNewOrder();
      const raced=await Promise.allSettled([wallet.reserve('a',20),wallet.reserve('b',20)]);
      assert.equal(raced.filter(r=>r.status==='fulfilled').length,1);
      const held=db.prepare('SELECT * FROM wallet_holds').get();assert.equal(held.amount_cents,2000);
      assert.equal((await wallet.status()).availableSar,10);await assert.rejects(()=>wallet.assertNewOrder());
      const persisted=execFileSync(process.execPath,['-e',"const {db}=require('./server/db');console.log(db.prepare('SELECT sum(amount_cents) n FROM wallet_holds').get().n);db.close();"],{env:process.env,encoding:'utf8'});assert.equal(persisted.trim(),'2000');
      unavailable=true;await assert.rejects(()=>wallet.reserve('new',1));assert.equal(db.prepare('SELECT count(*) n FROM wallet_holds').get().n,1);unavailable=false;
      balance=null;await assert.rejects(()=>wallet.status());balance='not-a-number';await assert.rejects(()=>wallet.status());balance=30;
      await assert.rejects(()=>wallet.issue(held.order_id,20,async()=>{throw Object.assign(new Error('rejected'),{definitiveRejection:true});}));assert.equal(db.prepare('SELECT state FROM wallet_holds').get().state,'held');
      await assert.rejects(()=>wallet.issue(held.order_id,20,async()=>{throw new Error('ambiguous');}));wallet.release(held.order_id);assert.equal(db.prepare('SELECT state FROM wallet_holds').get().state,'issuing');
      // Reconciliation confirms issuance; stale balances keep the debit reserved.
      wallet.markShipped(held.order_id);assert.equal((await wallet.status()).availableSar,10);assert.equal((await wallet.status()).pendingDebitSar,20);
      balance=10;assert.equal((await wallet.status()).reservedSar,0);
      // Another buyer cannot spend the same unchanged provider balance after issue.
      balance=50;await wallet.reserve('paid-a',30);await wallet.issue('paid-a',30,async()=>({trackingId:'test'}));await assert.rejects(()=>wallet.reserve('paid-b',30));assert.equal((await wallet.status()).availableSar,20);
      balance=20;assert.equal((await wallet.status()).reservedSar,0);
      // Confirmed success survives a failed follow-up wallet read.
      balance=50;await wallet.reserve('paid-c',20);const issued=await wallet.issue('paid-c',20,async()=>{unavailable=true;return {trackingId:'issued'};});assert.equal(issued.trackingId,'issued');assert.equal(db.prepare('SELECT state FROM wallet_holds WHERE order_id=?').get('paid-c').state,'debit_pending');
      unavailable=false;balance=30;await wallet.status();assert.equal(db.prepare('SELECT count(*) n FROM wallet_holds').get().n,0);
      db.prepare("INSERT INTO customer_orders(id,owner_hash,details,warehouse,state,selected_quote) VALUES('legacy','owner','{}','pickup','awaiting_payment',?)").run(JSON.stringify({basePriceSar:20}));
      balance=40;assert.equal((await wallet.status()).availableSar,20);assert.equal(db.prepare('SELECT amount_cents FROM wallet_holds WHERE order_id=?').get('legacy').amount_cents,2000);
      // Separate Node processes share the same capacity lock and reservation store.
      const env={...process.env,DB_PATH:process.env.DB_PATH+'.race'};
      execFileSync(process.execPath,['-e',"require('./server/db').db.close()"],{env});
      const worker="require('./server/torod').getWalletBalance=async()=>({wallet_balance:30});require('./server/wallet').reserve(process.argv[1],20).then(()=>console.log('reserved')).catch(e=>{if(!e.walletBlocked)throw e;console.log('blocked')}).finally(()=>require('./server/db').db.close());";
      const exec=require('node:util').promisify(require('node:child_process').execFile);
      const workers=await Promise.all(['process-a','process-b'].map(id=>exec(process.execPath,['-e',worker,id],{env})));
      assert.deepEqual(workers.map(r=>r.stdout.trim()).sort(),['blocked','reserved']);
      console.log('wallet-pass');db.close();
    })().catch(e=>{console.error(e);process.exit(1)});
  `;
  const output=execFileSync(process.execPath,['-e',script],{encoding:'utf8',env:{...process.env,DB_PATH:path.join(dir,'wallet-test.db')}});
  assert.match(output,/wallet-pass/);
});

test('sender pickup, private ownership, server pricing and one-time fulfillment survive hostile requests', async () => {
  const originalFetch = global.fetch;
  const calls = [], invoices = new Map();
  let orderSeq = 0, paymentSeq = 0, ships = 0, rejectOrder=false, rejectPayment=false, ambiguousPayment=false, walletBalance=10000, walletUnavailable=false;
  process.env.TOROD_CLIENT_ID = 'isolated-client';
  process.env.TOROD_CLIENT_SECRET = 'isolated-secret';
  process.env.MOYASAR_SECRET_KEY = 'sk_test_isolated';
  const response = data => new Response(JSON.stringify(data), { status: 200, headers: { 'Content-Type': 'application/json' } });
  global.fetch = async (url, options = {}) => {
    if (String(url).startsWith('http://127.0.0.1:')) return originalFetch(url, options);
    const u = new URL(url), fields = options.body instanceof FormData ? Object.fromEntries(options.body) : JSON.parse(options.body || '{}');
    calls.push({ path: u.pathname, fields });
    if (u.hostname === 'demo.stage.torod.co') {
      if(u.pathname.endsWith('/get-wallet-balance')){if(walletUnavailable)throw new Error('wallet fixture unavailable');return response({data:{wallet_balance:walletBalance}});}
      if (u.pathname.endsWith('/get-all/countries')) return response({data:[{id:1,country_name:'Saudi Arabia',country_code:'SA'}]});
      if (u.pathname.endsWith('/get-all/regions')) return response({ data: [{ region_id: 1, region_name_ar: 'Region' }] });
      if (u.pathname.endsWith('/get-all/cities')) return response({ data: [{ id: 3, city_name_ar: 'Riyadh' }, { id: 4, city_name_ar: 'Jeddah' }] });
      if (u.pathname.endsWith('/get-all/districts')) return response({ data: [{ id: 1, name_ar: 'District A' }, { id: 2, name_ar: 'District B' }] });
      if (u.pathname.endsWith('/token')) return response({ data: { bearer_token: 'isolated-token' } });
      if (u.pathname.endsWith('/create/address')) return response({ status: true, data: { warehouse: fields.warehouse } });
      if (u.pathname.endsWith('/order/create')) {
        // Torod receives the NUMERIC sequence only; sh... stays the display number.
        assert.match(fields.order_id,/^[0-9]{10}$/);assert.equal(fields.reference_id,fields.order_id);
        if(rejectOrder)return new Response(JSON.stringify({message:'rejected fixture order'}),{status:422});
        return response({ data: { order_id: 'provider-' + ++orderSeq } });
      }
      if (u.pathname.endsWith('/courier/partners')) return response({ data: [{ id: 7, name: 'SMSA', rate: 20 }] });
      if (u.pathname.endsWith('/order/ship/process')) { ships++; await new Promise(r => setTimeout(r, 20)); return response({ data: { tracking_id: 'tracking-' + fields.order_id, aws_label: 'https://labels.example/waybill.pdf' } }); }
    }
    if (u.hostname === 'api.moyasar.com') {
      if (options.method === 'POST') {
        assert.equal(new URL(fields.success_url).origin,'https://shipchat.app');
        assert.equal(new URL(fields.back_url).origin,'https://shipchat.app');
        if(rejectPayment)return new Response(JSON.stringify({message:'invalid request'}),{status:422});
        if(ambiguousPayment)throw new Error('provider timeout');
        const id = 'payment-' + ++paymentSeq;
        const value = { id, payments:[], status: 'initiated', amount: fields.amount, currency: fields.currency, url: 'https://payments.example/' + id };
        invoices.set(id, value); return response(value);
      }
      const value = invoices.get(u.pathname.split('/').pop());
      if (value) {if(value.status==='paid')value.payments=[{id:'tx-'+value.id,invoice_id:value.id,status:'paid',amount:value.amount,currency:value.currency,refunded:0}];return response(value);}
    }
    throw new Error('Unexpected external request in isolated test: ' + u.pathname);
  };
  try {
    const body = {
      senderName: 'Sender One', senderPhone: '0500000001',
      senderCity: 'Riyadh', senderDistrict: 'District A', senderCityId: 3, senderDistrictId: 1, senderAddress: 'Sender street 10',
      recipientName: 'Recipient One', recipientPhone: '0500000002',
      city: 'Jeddah', district: 'District B', cityId: 4, districtId: 2, address: 'Recipient street 20',
      itemDescription: 'A parcel', orderTotal: 100, weightKg: 1, noOfBox: 1, shipmentType: 'cold', payment: 'Prepaid',
    };
    assert.equal((await request('/api/orders', { ...body, senderName: '' })).status, 400);
    assert.equal((await request('/api/orders', { ...body, shipmentType: 'express' })).status, 400, 'unknown shipment types are rejected');
    assert.equal(calls.length, 0);
    walletBalance=29.99;
    assert.equal((await request('/api/orders',body)).status,409);
    assert.equal(calls.filter(c=>c.path.endsWith('/create/address')||c.path.endsWith('/order/create')).length,0);
    assert.equal(db.prepare('SELECT count(*) n FROM customer_orders').get().n,0);
    walletBalance=10000;walletUnavailable=true;
    assert.equal((await request('/api/orders',body)).status,409);walletUnavailable=false;
    assert.equal((await request('/api/admin/wallet')).status,401);
    const walletView=await (await request('/api/admin/wallet',undefined,{'x-admin-token':adminToken})).json();assert.equal(walletView.wallet.balanceSar,10000);
    const created = await request('/api/orders', { ...body, orderNumber:'sh9999999999', sender: { name: 'Forged nested sender' } });
    assert.equal(created.status, 200);
    const cookie = created.headers.get('set-cookie').split(';')[0];
    const headers = { Cookie: cookie };
    const createdData = await created.json(), id = createdData.orderId;
    assert.equal(createdData.orderNumber,'sh0000000001');
    assert.equal(calls.find(c=>c.path.endsWith('/order/create')).fields.order_id,createdData.orderNumber.slice(2));
    assert.equal((await (await request('/api/orders/'+id,undefined,headers)).json()).orderNumber,createdData.orderNumber);
    const pickup = calls.find(c => c.path.endsWith('/create/address')).fields;
    assert.equal(pickup.contact_name, body.senderName);
    assert.equal(pickup.email,'info@lamha.sa');
    assert.equal(calls.find(c=>c.path.endsWith('/order/create')).fields.email,'info@lamha.sa');
    const stored=JSON.parse(db.prepare('SELECT details FROM customer_orders WHERE id=?').get(id).details);
    assert.equal(stored.sender.email,'info@lamha.sa');assert.equal(stored.email,'info@lamha.sa');
    assert.equal(stored.shipmentType,'cold');
    assert.equal(pickup.phone_number, body.senderPhone);
    assert.equal(pickup.type, 'address_city');
    assert.ok(pickup.address.includes(body.senderAddress));
    assert.equal(pickup.district_id,undefined);assert.equal(pickup.locate_address,undefined);
    assert.match(pickup.warehouse, /^[A-Za-z0-9]{1,20}$/); // Torod: warehouse must be short and alphanumeric only.
    assert.equal(pickup.city_id, String(body.senderCityId));
    assert.equal((await request('/api/couriers', { orderId: id })).status, 404);
    const quotes = await (await request('/api/couriers', { orderId: id, warehouse: 'ATTACKER' }, headers)).json();
    assert.equal(calls.find(c => c.path.endsWith('/courier/partners')).fields.warehouse, pickup.warehouse);
    const q = quotes.couriers[0];
    assert.equal(q.priceSar, 22.4); // Existing configured 12% margin.
    walletBalance=19.99;
    assert.equal((await (await request('/api/couriers',{orderId:id},headers)).json()).couriers[0].available,false);
    assert.equal((await request('/api/invoices/moyasar',{orderId:id,courierPartnerId:7},headers)).status,409);assert.equal(paymentSeq,0);
    walletBalance=20; // Exact shipping cost is sufficient even when the sale price is higher.
    assert.equal((await (await request('/api/couriers',{orderId:id},headers)).json()).couriers[0].available,true);
    const pay = await (await request('/api/invoices/moyasar', { orderId: id, courierPartnerId: 7, amountSar: 0.01 }, headers)).json();
    assert.equal(invoices.get(pay.id).amount, 2240);
    assert.equal(db.prepare('SELECT amount_cents FROM wallet_holds WHERE order_id=?').get(id).amount_cents,2000);
    walletBalance=10000;
    assert.equal((await request('/api/invoices/moyasar/' + pay.id)).status, 404);
    assert.equal((await request('/api/invoices/moyasar/..%2Fpayments', undefined, headers)).status, 404);
    assert.equal((await request('/api/shipments')).status, 200);
    const shipBody = { orderId: id, courierPartnerId: 7, gateway: 'moyasar', paymentId: pay.id, warehouse: 'ATTACKER', recipientName: '<img src=x onerror=alert(1)>', quotedPriceSar: 0.01 };
    assert.equal((await request('/api/ship', shipBody)).status, 404);
    assert.equal((await request('/api/ship', shipBody, headers)).status, 409);
    const invoice = invoices.get(pay.id); invoice.status = 'paid'; invoice.currency = 'USD';
    assert.equal((await request('/api/ship', shipBody, headers)).status, 409);
    invoice.currency = 'SAR'; invoice.amount = 1;
    assert.equal((await request('/api/ship', shipBody, headers)).status, 409);
    invoice.amount = 2240;
    walletBalance=19.99;
    const insufficientPaid=await request('/api/ship',shipBody,headers);assert.equal(insufficientPaid.status,409);assert.match((await insufficientPaid.json()).error,/لا تدفع مرة أخرى/);assert.equal(ships,0);
    assert.equal(db.prepare('SELECT shipping_state FROM checkout_meta WHERE order_id=?').get(id).shipping_state,'funding_wait');
    walletBalance=10000;
    const raced = await Promise.all([request('/api/ship', shipBody, headers), request('/api/ship', shipBody, headers)]);
    assert.deepEqual(raced.map(r => r.status).sort(), [200, 409]);
    assert.equal(ships, 1);
    assert.equal((await request('/api/ship', shipBody, headers)).status, 200);
    assert.equal(ships, 1);
    assert.equal(calls.find(c => c.path.endsWith('/order/ship/process')).fields.warehouse, pickup.warehouse);
    assert.ok(calls.filter(c=>c.path.endsWith('/courier/partners')).every(c=>c.fields.type==='cold'),'courier quotes use the order shipment type');
    assert.equal(calls.find(c => c.path.endsWith('/order/ship/process')).fields.type,'cold','shipping uses the order shipment type');
    const privateList = await (await request('/api/shipments', undefined, headers)).json();
    assert.equal(privateList.shipments.length, 1);
    assert.equal(privateList.shipments[0].recipient_name, body.recipientName);
    assert.equal(privateList.shipments[0].price_sar, 22.4);
    assert.deepEqual((await (await request('/api/shipments')).json()).shipments, []);
    // A forged owner cookie (valid format, never issued by the server) sees
    // nothing either: the owner token is a 256-bit server-issued random.
    const forged = { Cookie: 'shipping=' + require('node:crypto').randomBytes(32).toString('hex') };
    assert.deepEqual((await (await request('/api/shipments', undefined, forged)).json()).shipments, []);
    assert.equal((await request('/api/orders/' + id, undefined, forged)).status, 404);
    const second = await request('/api/orders', { ...body, senderName: 'Sender Two', senderAddress: 'Another street 30' });
    const h2 = { Cookie: second.headers.get('set-cookie').split(';')[0] };
    const secondData = await second.json(), id2 = secondData.orderId;
    assert.equal(secondData.orderNumber,'sh0000000002');
    await request('/api/couriers', { orderId: id2 }, h2);
    assert.notEqual(calls.filter(c => c.path.endsWith('/create/address'))[1].fields.warehouse, pickup.warehouse);
    assert.equal((await request('/api/ship', { ...shipBody, orderId: id2 }, h2)).status, 400);
    assert.equal((await request('/api/couriers', { orderId: id }, h2)).status, 404);
    assert.equal((await request('/api/charges/tap', { orderId:id2,courierPartnerId:7 }, h2)).status,404);
    assert.equal((await request('/api/admin/tap', undefined, {'x-admin-token':adminToken})).status,404);
    const secondPay=await (await request('/api/invoices/moyasar',{orderId:id2,courierPartnerId:7},h2)).json();
    invoices.get(secondPay.id).status='expired';
    const terminal=await (await request('/api/invoices/moyasar',{orderId:id2,courierPartnerId:7},h2)).json();
    assert.equal(db.prepare('SELECT 1 FROM wallet_holds WHERE order_id=?').get(id2),undefined);
    assert.equal(terminal.canRenew,true);
    assert.equal(terminal.id,secondPay.id);
    assert.equal(paymentSeq,2,'no second payment created for expired invoice');
    const review=await (await request('/api/admin/orders',undefined,{'x-admin-token':adminToken})).json();
    assert.ok(review.orders.some(o=>o.id===id2));
    assert.equal((await request('/api/ship',{orderId:id2,courierPartnerId:7,gateway:'moyasar',paymentId:secondPay.id},h2)).status,409);
    assert.equal((await request('/api/orders/'+id,undefined,h2)).status,404);
    assert.equal((await request('/api/orders/'+id+'/label',undefined,h2)).status,404);
    const label = require('../server/label'), originalDownload = label.download;
    const fixturePdf = Buffer.from('%PDF-1.4\nfixture waybill');
    label.download = async () => fixturePdf;
    try {
      const printed = await request('/api/orders/'+id+'/label',undefined,headers);
      assert.equal(printed.status,200,'the owner can download the issued label without a branding hold');
      assert.match(printed.headers.get('content-type'),/application\/pdf/);
      assert.deepEqual(Buffer.from(await printed.arrayBuffer()),fixturePdf);
    } finally { label.download = originalDownload; }
    assert.match(privateList.shipments[0].aws_label,/^\/api\/orders\/.+\/label$/);
    assert.equal(privateList.shipments[0].tracking_url,'');
    assert.equal(q.basePriceSar,undefined);assert.equal(q.feePolicy,undefined);
    assert.deepEqual((await (await request('/api/orders')).json()).orders,[]);
    const third = await request('/api/orders', body, headers);
    const id3 = (await third.json()).orderId;
    await request('/api/couriers', { orderId: id3 }, headers);
    delete process.env.MOYASAR_SECRET_KEY;
    assert.equal((await request('/api/invoices/moyasar', { orderId: id3, courierPartnerId: 7 }, headers)).status, 400);
    assert.equal(db.prepare('SELECT state FROM customer_orders WHERE id=?').get(id3).state, 'created', 'missing configuration must not reserve a payment');
    process.env.MOYASAR_SECRET_KEY = 'sk_test_isolated';
    rejectPayment=true;
    assert.equal((await request('/api/invoices/moyasar',{orderId:id3,courierPartnerId:7},headers)).status,422);
    assert.equal(db.prepare('SELECT state FROM customer_orders WHERE id=?').get(id3).state,'created');
    rejectPayment=false;ambiguousPayment=true;
    assert.equal((await request('/api/invoices/moyasar',{orderId:id3,courierPartnerId:7},headers)).status,400);
    assert.equal(db.prepare('SELECT state FROM customer_orders WHERE id=?').get(id3).state,'payment_creating');
    ambiguousPayment=false;
    assert.equal((await request('/api/invoices/moyasar',{orderId:id3,courierPartnerId:7},headers)).status,409);
    const financial=await (await request('/api/admin/shipments',undefined,{'x-admin-token':adminToken})).json();
    assert.equal(financial.shipments[0].financial.costSar,20);
    assert.equal(financial.shipments[0].financial.profitSar,null,'unknown fees are not silently zero');
    assert.equal(financial.shipments[0].sender.name,body.senderName);
    assert.equal(financial.shipments[0].order_number,'sh0000000001');
    const search=await (await request('/api/admin/shipments?search=sh0000000001',undefined,{'x-admin-token':adminToken})).json();
    assert.equal(search.total,1);
    assert.equal(privateList.shipments[0].order_number,'sh0000000001');
    rejectOrder=true;const failedDraft=await (await request('/api/orders',body,headers)).json();assert.equal(failedDraft.state,'order_creation_failed');rejectOrder=false;
    assert.equal((await request('/api/admin/orders/'+failedDraft.orderId+'/retry-creation',{},headers)).status,401);
    db.prepare('UPDATE checkout_meta SET cancel_requested=1 WHERE order_id=?').run(failedDraft.orderId);
    assert.equal((await request('/api/admin/orders/'+failedDraft.orderId+'/retry-creation',{}, {'x-admin-token':adminToken})).status,409);
    db.prepare('UPDATE checkout_meta SET cancel_requested=0 WHERE order_id=?').run(failedDraft.orderId);
    const retried=await (await request('/api/admin/orders/'+failedDraft.orderId+'/retry-creation',{}, {'x-admin-token':adminToken})).json();assert.equal(retried.state,'created');assert.equal(retried.orderNumber,failedDraft.orderNumber);
    assert.equal((await request('/api/admin/orders/'+failedDraft.orderId+'/retry-creation',{}, {'x-admin-token':adminToken})).status,409);
    const afterFailure=await (await request('/api/orders',body,headers)).json();
    assert.equal(afterFailure.orderNumber,'sh0000000005','failed attempts are reserved and never recycled');
    // Fixed sale price: a sale rule set in Admin overrides the provider rate
    // in fresh quotes, survives the resume path, and is what the customer
    // pays — while the Torod cost stays the base price for profit math.
    await request('/api/admin/couriers/7/pricing',{type:'sale',value:40},{'x-admin-token':adminToken});
    const saleOrder=await (await request('/api/orders',body,headers)).json();
    const saleId=saleOrder.orderId;
    const firstSaleQuotes=await (await request('/api/couriers',{orderId:saleId},headers)).json();
    assert.equal(firstSaleQuotes.couriers[0].priceSar,40,'a fixed sale price overrides the provider rate in fresh quotes');
    const salePay=await (await request('/api/invoices/moyasar',{orderId:saleId,courierPartnerId:7},headers)).json();
    assert.equal(invoices.get(salePay.id).amount,4000,'the invoice charges the fixed sale price');
    const resumedSale=await (await request('/api/couriers',{orderId:saleId},headers)).json();
    assert.equal(resumedSale.couriers[0].priceSar,40,'the resume path keeps the fixed sale price');
    invoices.get(salePay.id).status='paid';
    assert.equal((await request('/api/ship',{orderId:saleId,courierPartnerId:7,gateway:'moyasar',paymentId:salePay.id},headers)).status,200);
    const saleFinancial=await (await request('/api/admin/shipments?search='+saleOrder.orderNumber,undefined,{'x-admin-token':adminToken})).json();
    assert.equal(saleFinancial.shipments[0].financial.costSar,20);
    assert.equal(saleFinancial.shipments[0].financial.saleSar,40);
    const saleAdmin=await (await request('/api/admin/orders?search='+saleId,undefined,{'x-admin-token':adminToken})).json();
    assert.equal(saleAdmin.orders[0].financial.costSar,20,'admin orders list shows the Torod cost');
    assert.equal(saleAdmin.orders[0].financial.saleSar,40,'admin orders list shows the fixed sale price');
    assert.equal(saleAdmin.orders[0].financial.profitSar,null,'unknown fees are not silently zero in the orders list');
    assert.equal(saleAdmin.orders[0].selected.basePriceSar,20);
    assert.equal(saleAdmin.orders[0].selected.priceSar,40);
    // Restore the default 12% margin so later tests see the usual pricing.
    await request('/api/admin/couriers/7/pricing',{type:'percent',value:12},{'x-admin-token':adminToken});
    assert.equal((await request('/api/admin/shipments')).status,401);

  } finally { global.fetch = originalFetch; }
});

test('complete lifecycle reconciles failed, repeated, late, paid, shipped, cancelled and refunded operations',async()=>{
  const originalFetch=global.fetch,providerOrders=new Map(),invoices=new Map();
  let created=0,invoiceCount=0,shipCount=0,refundCount=0,mode='',client=30,rate=20,walletBalance=10000;
  const adminHeaders={'x-admin-token':adminToken};
  const json=(value,status=200)=>new Response(JSON.stringify(value),{status,headers:{'Content-Type':'application/json'}});
  global.fetch=async(url,options={})=>{
    if(String(url).startsWith('http://127.0.0.1:'))return originalFetch(url,options);
    const u=new URL(url),b=options.body instanceof FormData?Object.fromEntries(options.body):JSON.parse(options.body||'{}');
    if(u.hostname==='demo.stage.torod.co'){
      if(u.pathname.endsWith('/get-wallet-balance'))return json({data:{wallet_balance:walletBalance}});
      if(u.pathname.endsWith('/token'))return json({data:{bearer_token:'lifecycle-fixture'}});
      if(u.pathname.endsWith('/get-all/countries'))return json({data:[{id:1,country_name:'Saudi Arabia',country_code:'SA'}]});
      if(u.pathname.endsWith('/get-all/regions'))return json({data:[{region_id:1,region_name_ar:'Region'}]});
      if(u.pathname.endsWith('/get-all/cities'))return json({data:[{id:3,city_name_ar:'Riyadh'},{id:4,city_name_ar:'Jeddah'}]});
      if(u.pathname.endsWith('/get-all/districts'))return json({data:[{id:1,name_ar:'District A'},{id:2,name_ar:'District B'}]});
      if(u.pathname.endsWith('/create/address'))return json({data:{warehouse:b.warehouse},status:true});
      if(u.pathname.endsWith('/order/create')){created++;const order={order_id:'life-provider-'+created,reference_id:b.reference_id,status:'Created',tracking_id:null,aws_label:null};providerOrders.set(order.order_id,order);if(mode==='order-timeout')throw new Error('fixture order timeout after acceptance');return json({data:order});}
      if(u.pathname.endsWith('/courier/partners'))return json({data:[{id:7,name:'SMSA',rate}]});
      if(u.pathname.endsWith('/order/list')||u.pathname.endsWith('/shipments/list')){const values=[...providerOrders.values()].filter(o=>!u.pathname.endsWith('/shipments/list')||o.tracking_id);const start=(Number(u.searchParams.get('page')||1)-1)*10;return json({data:values.slice(start,start+10)});}
      if(u.pathname.endsWith('/order/track')){const order=[...providerOrders.values()].find(o=>o.tracking_id===b.tracking_id);assert.ok(order);return json({data:{order_id:order.order_id,tracking_id:order.tracking_id,shipment_status:order.status}});}
      if(u.pathname.endsWith('/order/ship/process')){
        shipCount++;if(mode==='ship-rejected')return json({message:'fixture validation failure'},422);
        if(mode==='ship-406')return json({message:'Unable to create shipment now. Please review shipment information or contact support.'},406);
        const order=providerOrders.get(b.order_id);assert.ok(order,'fulfillment must use provider identifier, not local order ID');Object.assign(order,{shipment_id:'shipment-'+created,tracking_id:'track-'+b.order_id,aws_label:'https://labels.example/fixture.pdf',status:'Ready For Pickup'});
        if(mode==='ship-timeout')throw new Error('fixture ship timeout after acceptance');await new Promise(r=>setTimeout(r,10));return json({data:order});
      }
    }
    if(u.hostname==='api.moyasar.com'){
      if(u.pathname==='/v1/invoices'&&options.method==='POST'){
        invoiceCount++;const id='life-invoice-'+invoiceCount,invoice={id,status:'initiated',amount:b.amount,currency:'SAR',payments:[],metadata:b.metadata,url:'https://payments.example/'+id,expired_at:b.expired_at};invoices.set(id,invoice);
        if(mode==='invoice-timeout')throw new Error('fixture invoice timeout after acceptance');return json(invoice);
      }
      if(u.pathname==='/v1/invoices')return json({invoices:[...invoices.values()],meta:{next_page:null}});
      const invoice=invoices.get(u.pathname.split('/')[3]);
      if(invoice&&u.pathname.endsWith('/cancel')){invoice.status='canceled';if(mode==='cancel-timeout')throw new Error('fixture cancellation timeout');return json(invoice);}
      if(invoice){if(mode==='refund-verification-denied')return json({message:'fixture read access denied'},403);return json(invoice);}
      if(u.pathname.endsWith('/refund')){
        refundCount++;const paymentId=u.pathname.split('/')[3];const invoice=[...invoices.values()].find(i=>i.payments.some(p=>p.id===paymentId));const p=invoice.payments.find(p=>p.id===paymentId);p.refunded+=b.amount;if(p.refunded===p.amount){p.status='refunded';invoice.status='refunded';}
        if(mode==='refund-timeout')throw new Error('fixture refund timeout after acceptance');if(mode==='refund-accepted-read-fails')mode='refund-verification-denied';return json(p);
      }
    }
    throw new Error('Unmocked lifecycle provider path: '+u.pathname);
  };
  const body={senderName:'Life sender',senderPhone:'0500000001',senderEmail:'sender@example.test',senderCityId:3,senderDistrictId:1,senderCity:'Riyadh',senderDistrict:'District A',senderAddress:'Pickup street 10',recipientName:'Life recipient',recipientPhone:'0500000002',email:'recipient@example.test',cityId:4,districtId:2,city:'Jeddah',district:'District B',address:'Delivery street 20',itemDescription:'Clothes',orderTotal:100,weightKg:1,noOfBox:1,payment:'Prepaid'};
  const newOrder=async()=>{const h={'X-Forwarded-For':'198.51.100.'+client++};const response=await request('/api/orders',body,h);assert.equal(response.status,200);h.Cookie=response.headers.get('set-cookie').split(';')[0];const order=await response.json();return {id:order.orderId,h};};
  const start=async o=>{await request('/api/couriers',{orderId:o.id},o.h);const res=await request('/api/invoices/moyasar',{orderId:o.id,courierPartnerId:7},o.h);assert.equal(res.status,200);const p=await res.json();o.invoice=p.id;return p;};
  const pay=(o,status='paid')=>{const i=invoices.get(o.invoice);i.status=status==='paid'?'paid':'initiated';const p={id:'transaction-'+o.invoice,invoice_id:o.invoice,status,amount:i.amount,currency:'SAR',refunded:0,fee:125,source:{company:'mada',reference_number:'123456789012',message:'fixture'},created_at:new Date().toISOString()};i.payments=[p];return p;};
  const view=async o=>(await (await request('/api/orders/'+o.id,undefined,o.h)).json());
  const sync=async(o,headers=o.h)=>request('/api/orders/'+o.id+'/sync',{},headers);
  try{
    // One submitted intent survives repeated clicks and network retries.
    const session=await request('/api/session');const h={Cookie:session.headers.get('set-cookie').split(';')[0],'X-Forwarded-For':'198.51.100.'+client++,'Idempotency-Key':'fixed-request-key-lifecycle'};
    const beforeCreated=created;
    const raced=await Promise.all([request('/api/orders',body,h),request('/api/orders',body,h)]);
    const first=await raced[0].json(),second=await raced[1].json();assert.equal(first.orderId,second.orderId);assert.equal(created,beforeCreated+1);
    assert.equal((await request('/api/orders',{...body,weightKg:2},h)).status,409);
    assert.equal((await request('/api/orders/'+first.orderId)).status,404);
    // Decline keeps the same invoice; no fulfillment and no second invoice.
    const declined=await newOrder();await start(declined);pay(declined,'failed');const beforeShip=shipCount;
    await sync(declined);let current=await view(declined);assert.equal(current.state,'payment_failed');assert.equal(current.lifecycle.transactions,undefined);assert.equal(shipCount,beforeShip);
    const reused=await (await request('/api/invoices/moyasar',{orderId:declined.id,courierPartnerId:7},declined.h)).json();assert.equal(reused.id,declined.invoice);assert.equal(reused.canRetry,true);
    // Authorization/3DS is not a successful payment.
    pay(declined,'authorized');await sync(declined);assert.equal((await view(declined)).lifecycle.paymentState,'authorized');assert.equal(shipCount,beforeShip);
    assert.equal((await request('/api/invoices/moyasar',{orderId:declined.id,courierPartnerId:7,renew:true,previousInvoiceId:declined.invoice},declined.h)).status,409);
    // Once captured, simultaneous verification issues only one shipment.
    pay(declined);const paidResults=await Promise.all([sync(declined),sync(declined)]);assert.deepEqual(paidResults.map(r=>r.status).sort(),[200,409]);assert.equal(shipCount,beforeShip+1);
    current=await view(declined);assert.equal(current.state,'shipped');assert.ok(current.result.trackingId);assert.equal(current.result.paymentTransactionId,undefined);assert.equal(current.lifecycle.transactions,undefined);
    await sync(declined);assert.equal(shipCount,beforeShip+1);
    const afterPaid=await (await request('/api/invoices/moyasar',{orderId:declined.id,courierPartnerId:7},declined.h)).json();assert.equal(afterPaid.alreadyShipped,true);
    // Late carrier updates preserve identity and fulfillment count.
    const providerId=db.prepare('SELECT provider_order_id FROM checkout_meta WHERE order_id=?').get(declined.id).provider_order_id;providerOrders.get(providerId).status='Delivered';await sync(declined);assert.equal((await view(declined)).lifecycle.trackingStatus,'Delivered');
    // Worker status checks are paced independently of payment reconciliation.
    const life=require('../server/lifecycle'),torodClient=require('../server/torod'),gateways=require('../server/gateways');
    const originalFind=torodClient.findOrder,originalInvoice=gateways.getMoyasarInvoice;
    let shippingReads=0,paymentReads=0;
    torodClient.findOrder=async(...args)=>{shippingReads++;return originalFind(...args);};
    gateways.getMoyasarInvoice=async(...args)=>{paymentReads++;return originalInvoice(...args);};
    try {
      db.prepare('DELETE FROM shipping_status_polls WHERE order_id=?').run(declined.id);
      await life.sync(declined.id,'worker');const firstReads=shippingReads,firstPayments=paymentReads;
      assert.ok(firstReads>0&&firstPayments>0);
      await life.sync(declined.id,'worker');assert.equal(shippingReads,firstReads);assert.ok(paymentReads>firstPayments);
      // A provider cooldown must not prevent the earlier Moyasar read or multiply identical history entries.
      torodClient.findOrder=async()=>{const error=new Error('fixture provider cooling off');error.status=429;error.provider='torod';throw error;};
      const beforePaymentReads=paymentReads;
      await assert.rejects(life.sync(declined.id,'admin'),e=>e.status===429);
      await assert.rejects(life.sync(declined.id,'admin'),e=>e.status===429);
      assert.ok(paymentReads>=beforePaymentReads+2);
      assert.equal(db.prepare("SELECT count(*) n FROM order_events WHERE order_id=? AND type='sync_error' AND details LIKE '%fixture provider cooling off%'").get(declined.id).n,1);
    } finally {torodClient.findOrder=originalFind;gateways.getMoyasarInvoice=originalInvoice;}

    // Expired invoice can be replaced explicitly; stale duplicate renewal reuses the replacement.
    const expired=await newOrder();await start(expired);pay(expired,'failed');invoices.get(expired.invoice).status='expired';await sync(expired);assert.equal((await view(expired)).lifecycle.actions.canRenew,true);
    const old=expired.invoice,beforeInvoices=invoiceCount;
    const renewed=await (await request('/api/invoices/moyasar',{orderId:expired.id,courierPartnerId:7,renew:true,previousInvoiceId:old},expired.h)).json();expired.invoice=renewed.id;assert.notEqual(expired.invoice,old);
    await request('/api/invoices/moyasar',{orderId:expired.id,courierPartnerId:7,renew:true,previousInvoiceId:old},expired.h);assert.equal(invoiceCount,beforeInvoices+1);
    // A late paid old invoice blocks another capture/fulfillment; duplicate success needs refund review.
    const oldInvoice=invoices.get(old);oldInvoice.status='paid';oldInvoice.payments[0].status='paid';await sync(expired);assert.equal((await view(expired)).lifecycle.paymentState,'review');pay(expired);await sync(expired);assert.equal((await view(expired)).lifecycle.paymentState,'duplicate_paid');assert.equal((await view(expired)).result,null);
    const failedInvoice=await newOrder();await start(failedInvoice);pay(failedInvoice,'failed');invoices.get(failedInvoice.invoice).status='failed';await sync(failedInvoice);assert.equal((await view(failedInvoice)).lifecycle.actions.canRenew,true);
    const failedOld=failedInvoice.invoice;const replacement=await (await request('/api/invoices/moyasar',{orderId:failedInvoice.id,courierPartnerId:7,renew:true,previousInvoiceId:failedOld},failedInvoice.h)).json();assert.notEqual(replacement.id,failedOld);assert.equal(invoices.get(failedOld).status,'canceled');
    // Ambiguous invoice creation is recovered through matching metadata, never a blind retry.
    const ambiguous=await newOrder();await request('/api/couriers',{orderId:ambiguous.id},ambiguous.h);mode='invoice-timeout';assert.equal((await request('/api/invoices/moyasar',{orderId:ambiguous.id,courierPartnerId:7},ambiguous.h)).status,400);mode='';const invoicesAfterTimeout=invoiceCount;
    assert.equal((await view(ambiguous)).state,'payment_creating');await sync(ambiguous);assert.equal((await view(ambiguous)).state,'awaiting_payment');assert.equal(invoiceCount,invoicesAfterTimeout);
    // Ambiguous order creation keeps a draft and recovers its provider reference.
    mode='order-timeout';const ambiguousOrder=await newOrder();mode='';assert.equal((await view(ambiguousOrder)).state,'order_creation_unknown');const countAfterTimeout=created;await sync(ambiguousOrder);assert.equal((await view(ambiguousOrder)).state,'created');assert.equal(created,countAfterTimeout);
    // Paid shipping rejection can retry without charging; unknown outcome only reconciles.
    const shipping=await newOrder();await start(shipping);pay(shipping);mode='ship-rejected';await sync(shipping);mode='';current=await view(shipping);assert.equal(current.state,'shipping_failed');assert.equal(current.lifecycle.paymentState,'paid');const paymentCount=invoiceCount;
    await sync(shipping);assert.match((await view(shipping)).lifecycle.lastError,/تم الدفع/);assert.match((await (await request('/api/admin/orders/'+shipping.id+'/details',undefined,adminHeaders)).json()).lastError,/fixture validation failure/);
    await request('/api/ship',{orderId:shipping.id,paymentId:shipping.invoice,gateway:'moyasar',courierPartnerId:7},shipping.h);assert.equal((await view(shipping)).state,'shipped');assert.equal(invoiceCount,paymentCount);
    const unknownShipping=await newOrder();await start(unknownShipping);pay(unknownShipping);mode='ship-timeout';await sync(unknownShipping);mode='';assert.equal((await view(unknownShipping)).state,'shipping_unknown');const shipCalls=shipCount;await sync(unknownShipping);assert.equal((await view(unknownShipping)).state,'shipped');assert.equal(shipCount,shipCalls);
    // A 406 is not permission to blindly issue or charge again; payment reads retain its reason.
    const pendingShipping=await newOrder();await start(pendingShipping);pay(pendingShipping);mode='ship-406';await sync(pendingShipping);mode='';
    const after406=shipCount,invoicesAfter406=invoiceCount;
    assert.equal((await view(pendingShipping)).state,'shipping_unknown');
    await sync(pendingShipping);assert.match((await view(pendingShipping)).lifecycle.lastError,/تم الدفع/);assert.match((await (await request('/api/admin/orders/'+pendingShipping.id+'/details',undefined,adminHeaders)).json()).lastError,/HTTP 406/);
    assert.equal((await view(pendingShipping)).lifecycle.actions.canShip,false);
    assert.equal(db.prepare('SELECT state FROM wallet_holds WHERE order_id=?').get(pendingShipping.id).state,'issuing');
    // Recover diagnostics hidden by older versions without changing provider or payment state.
    db.prepare('UPDATE checkout_meta SET last_error=NULL WHERE order_id=?').run(pendingShipping.id);
    assert.match((await view(pendingShipping)).lifecycle.lastError,/تم الدفع/);assert.match((await (await request('/api/admin/orders/'+pendingShipping.id+'/details',undefined,adminHeaders)).json()).lastError,/HTTP 406/);
    const review=await (await request('/api/admin/orders/review',undefined,adminHeaders)).json();
    const reviewed=review.orders.find(o=>o.id===pendingShipping.id);assert.equal(reviewed.payment_status,'paid');assert.equal(reviewed.stage,'إصدار الشحنة');assert.match(reviewed.last_error,/HTTP 406/);
    assert.equal((await request('/api/admin/orders/'+pendingShipping.id+'/ship',{},adminHeaders)).status,409);
    assert.equal((await request('/api/admin/orders/'+pendingShipping.id+'/retry-creation',{},adminHeaders)).status,409);
    await request('/api/invoices/moyasar',{orderId:pendingShipping.id,courierPartnerId:7},pendingShipping.h);
    assert.equal(shipCount,after406);assert.equal(invoiceCount,invoicesAfter406);
    await sync(pendingShipping);assert.match(db.prepare('SELECT last_error FROM checkout_meta WHERE order_id=?').get(pendingShipping.id).last_error,/HTTP 406/);
    // Provider reconciliation can still complete the same shipment without a new write.
    Object.assign(providerOrders.get(db.prepare('SELECT provider_order_id FROM checkout_meta WHERE order_id=?').get(pendingShipping.id).provider_order_id),{tracking_id:'resolved-406',shipment_id:'resolved-shipment',status:'Ready For Pickup'});
    await sync(pendingShipping);assert.equal((await view(pendingShipping)).state,'shipped');assert.equal((await view(pendingShipping)).lifecycle.lastError,null);assert.equal(shipCount,after406);
    // A cost increase requires an explicit administrator decision and never a new customer charge.
    const changedCost=await newOrder();await start(changedCost);pay(changedCost);rate=25;await sync(changedCost);assert.equal((await view(changedCost)).state,'shipping_price_changed');assert.equal((await view(changedCost)).lifecycle.proposedCost,undefined);assert.equal((await view(changedCost)).lifecycle.events,undefined);
    assert.equal((await request('/api/admin/orders/'+changedCost.id+'/ship',{acceptCost:true,expectedCost:24},adminHeaders)).status,409);
    assert.equal((await request('/api/admin/orders/'+changedCost.id+'/ship',{acceptCost:true,expectedCost:25},adminHeaders)).status,200);assert.equal((await view(changedCost)).state,'shipped');rate=20;
    // Partial capture, wrong currency and a paid invoice without transaction IDs cannot fulfill.
    const partial=await newOrder();await start(partial);const cap=pay(partial);cap.status='captured';cap.captured=100;const shipsBeforePartial=shipCount;assert.equal((await sync(partial)).status,409);assert.equal(shipCount,shipsBeforePartial);cap.captured=cap.amount;await sync(partial);assert.equal((await view(partial)).state,'shipped');
    const noTransactions=await newOrder();await start(noTransactions);invoices.get(noTransactions.invoice).status='paid';await sync(noTransactions);assert.equal((await view(noTransactions)).lifecycle.paymentState,'review');assert.equal((await view(noTransactions)).result,null);
    // An issued shipment retains its identity after a partial refund; financial reports subtract that refund.
    await request('/api/admin/orders/'+declined.id+'/refund',{requestId:'refund-issued-fixture-001',paymentId:'transaction-'+declined.invoice,amountSar:1,reason:'fixture issued partial refund'},adminHeaders);
    assert.equal((await view(declined)).state,'shipped');assert.equal((await view(declined)).lifecycle.paymentState,'partially_refunded');
    const report=await (await request('/api/admin/shipments?search='+declined.id,undefined,adminHeaders)).json();assert.equal(report.shipments[0].refund_sar,1);assert.equal(report.shipments[0].net_sale_sar,21.4);assert.equal(report.shipments[0].financial.profitSar,0.15);
    const refundFilter=await (await request('/api/admin/orders?state=pay:partially_refunded',undefined,adminHeaders)).json();assert.ok(refundFilter.orders.some(o=>o.id===declined.id));
    // A successful refund followed by a denied verification read stays unknown, never retryable rejection.
    const verifyRefund=await newOrder();await start(verifyRefund);pay(verifyRefund);mode='refund-accepted-read-fails';
    const verifyRefundBody={requestId:'refund-verify-fixture-001',paymentId:'transaction-'+verifyRefund.invoice,amountSar:1,reason:'fixture verification failure'};
    assert.equal((await request('/api/admin/orders/'+verifyRefund.id+'/refund',verifyRefundBody,adminHeaders)).status,403);mode='';
    assert.equal((await (await request('/api/admin/orders/'+verifyRefund.id+'/details',undefined,adminHeaders)).json()).refunds[0].status,'unknown');const acceptedRefundCount=refundCount;
    assert.equal((await request('/api/admin/orders/'+verifyRefund.id+'/refund',{...verifyRefundBody,requestId:'refund-verify-fixture-002'},adminHeaders)).status,409);assert.equal(refundCount,acceptedRefundCount);
    await sync(verifyRefund);assert.equal((await (await request('/api/admin/orders/'+verifyRefund.id+'/details',undefined,adminHeaders)).json()).refunds[0].status,'completed');
    // Cancellation blocks the invoice and never invents a successful refund.
    const canceled=await newOrder();await start(canceled);await request('/api/admin/orders/'+canceled.id+'/cancel',{},adminHeaders);assert.equal((await view(canceled)).state,'cancelled');assert.equal(invoices.get(canceled.invoice).status,'canceled');assert.equal((await request('/api/invoices/moyasar',{orderId:canceled.id,courierPartnerId:7},canceled.h)).status,409);
    const cancelTimeout=await newOrder();await start(cancelTimeout);mode='cancel-timeout';assert.equal((await request('/api/admin/orders/'+cancelTimeout.id+'/cancel',{},adminHeaders)).status,400);mode='';assert.equal((await view(cancelTimeout)).state,'cancellation_pending');assert.equal((await view(cancelTimeout)).lifecycle.cancelRequested,true);await sync(cancelTimeout);assert.equal((await view(cancelTimeout)).state,'cancelled');
    pay(canceled);await sync(canceled);assert.equal((await view(canceled)).state,'refund_requested');assert.equal((await view(canceled)).result,null,'late payment after cancellation never fulfills');
    const refunded=await newOrder();await start(refunded);pay(refunded);await request('/api/admin/orders/'+refunded.id+'/cancel',{},adminHeaders);assert.equal((await view(refunded)).state,'refund_requested');const total=invoices.get(refunded.invoice).amount/100;
    const refundBody={requestId:'refund-fixture-key-00001',paymentId:'transaction-'+refunded.invoice,amountSar:1,reason:'fixture partial refund'};
    assert.equal((await request('/api/admin/orders/'+refunded.id+'/refund',refundBody,refunded.h)).status,401);
    assert.equal((await request('/api/admin/orders/'+refunded.id+'/refund',refundBody,adminHeaders)).status,200);assert.equal((await view(refunded)).lifecycle.paymentState,'partially_refunded');const rc=refundCount;
    await request('/api/admin/orders/'+refunded.id+'/refund',refundBody,adminHeaders);assert.equal(refundCount,rc);
    mode='refund-timeout';assert.equal((await request('/api/admin/orders/'+refunded.id+'/refund',{...refundBody,requestId:'refund-fixture-key-00002',amountSar:total-1},adminHeaders)).status,400);mode='';assert.equal((await view(refunded)).state,'refund_unknown');await sync(refunded);assert.equal((await view(refunded)).state,'refunded');assert.equal((await (await request('/api/admin/orders/'+refunded.id+'/details',undefined,adminHeaders)).json()).refunds.every(r=>r.status==='completed'),true);
    // Paid capacity loss pauses issuance; background-style sync resumes after funding.
    const funding=await newOrder();await start(funding);pay(funding);const invoicesBeforeFunding=invoiceCount,shipsBeforeFunding=shipCount;
    walletBalance=0;assert.equal((await sync(funding)).status,409);assert.equal((await view(funding)).lifecycle.shippingState,'funding_wait');assert.equal(shipCount,shipsBeforeFunding);
    walletBalance=10000;assert.equal((await sync(funding)).status,200);assert.equal((await view(funding)).state,'shipped');assert.equal(invoiceCount,invoicesBeforeFunding);assert.equal(shipCount,shipsBeforeFunding+1);
    // Webhook state is never trusted; a fresh invoice API response is required.
    const webhookOrder=await newOrder();await start(webhookOrder);
    const secret=(await (await request('/api/admin/webhooks/moyasar-secret',{},adminHeaders)).json()).secret;
    const hook={id:'event-fixture',type:'payment_paid',live:false,secret_token:secret,data:{invoice_id:webhookOrder.invoice,status:'paid'}};
    assert.equal((await request('/api/webhooks/moyasar',{...hook,secret_token:'forged'})).status,401);
    assert.equal((await request('/api/webhooks/moyasar',hook)).status,200);assert.equal((await view(webhookOrder)).state,'awaiting_payment');
    pay(webhookOrder);await request('/api/webhooks/moyasar',hook);assert.equal((await view(webhookOrder)).state,'shipped');const webhookShips=shipCount;await request('/api/webhooks/moyasar',hook);assert.equal(shipCount,webhookShips);
    assert.equal((await request('/api/webhooks/moyasar',{...hook,live:true})).status,400);
    assert.equal((await request('/api/admin/orders/'+webhookOrder.id+'/details')).status,401);
    const adminDetail=await (await request('/api/admin/orders/'+webhookOrder.id+'/details',undefined,adminHeaders)).json();assert.equal(adminDetail.transactions[0].id,'transaction-'+webhookOrder.invoice);assert.ok(adminDetail.events.some(e=>e.type==='shipped'));
    assert.equal((await request('/api/orders/'+webhookOrder.id+'/sync',{},declined.h)).status,404);
    assert.equal((await request('/api/webhooks/shipping',{order_id:providerId,status:'Delivered'},{Authorization:'wrong'})).status,401);
    assert.equal((await request('/api/webhooks/shipping',{order_id:providerId,status:'Forged status'},{Authorization:require('../server/torod').getConfig().clientSecret})).status,200);assert.equal((await view(declined)).lifecycle.trackingStatus,'Delivered');
    await request('/api/webhooks/moyasar',{type:'webhook_verification',secret_token:secret,data:{verification_code:'123456'}});assert.equal((await (await request('/api/admin/webhooks',undefined,adminHeaders)).json()).verification.code,'123456');
    const workerOrder=await newOrder();await start(workerOrder);pay(workerOrder);await require('../server/lifecycle').tick();assert.equal((await view(workerOrder)).state,'shipped');
    const beforeFinal=shipCount;const fullRefund=await newOrder();await start(fullRefund);const refundedPayment=pay(fullRefund);refundedPayment.status='refunded';refundedPayment.refunded=refundedPayment.amount;invoices.get(fullRefund.invoice).status='refunded';await sync(fullRefund);assert.equal((await view(fullRefund)).state,'refunded');assert.equal(shipCount,beforeFinal);
  }finally{global.fetch=originalFetch;}
});

test('carrier sale rules and payment fee snapshots stay private, validated and financially consistent',async()=>{
  const pricing=require('../server/pricing');
  const headers={'x-admin-token':adminToken};
  assert.equal((await request('/api/admin/fees',{mada:{percent:1,fixed:1},taxIncluded:true,taxPercent:0})).status,401);
  assert.equal((await request('/api/admin/fees',{mada:{percent:-1,fixed:1},taxIncluded:true,taxPercent:0},headers)).status,400);
  assert.equal((await request('/api/admin/couriers/7/pricing',{type:'percent',value:25},headers)).status,200);
  await request('/api/admin/fees',{mada:{percent:1,fixed:1},visa:{percent:2,fixed:1},mastercard:{percent:3,fixed:1},taxIncluded:false,taxPercent:15},headers);
  const quote=pricing.applyPricing([{partnerId:7,name:'SMSA',rate:20}])[0];
  assert.equal(quote.priceSar,25);
  await request('/api/admin/fees',{mada:{percent:99,fixed:99},taxIncluded:true,taxPercent:0},headers);
  assert.deepEqual(pricing.financials(quote,{raw:{payments:[{status:'paid',source:{company:'mada'}}]}}),{costSar:20,saleSar:25,feeSar:1.44,profitSar:3.56,feeSource:'configured_estimate',network:'mada',percent:1,fixed:1,taxIncluded:false,taxPercent:15});
  const provider=pricing.financials(quote,{raw:{payments:[{status:'paid',fee:200,source:{company:'mada'}}]}});
  assert.equal(provider.feeSar,2);assert.equal(provider.profitSar,3);assert.equal(provider.feeSource,'provider_estimate');
  await request('/api/admin/couriers/7/pricing',{type:'fixed',value:5},headers);
  assert.equal(pricing.applyPricing([{partnerId:7,rate:30}])[0].priceSar,35);
  await request('/api/admin/couriers/7/pricing',{type:'sale',value:40},headers);
  assert.equal(pricing.applyPricing([{partnerId:7,rate:30}])[0].priceSar,40);
  await request('/api/admin/couriers/7/pricing',{type:'sale',value:40,enabled:false},headers);
  assert.equal(pricing.applyPricing([{partnerId:7,rate:30}]).length,0);
  assert.equal((await request('/api/admin/settings',{marginValue:-20},headers)).status,400);
  assert.equal((await request('/api/admin/settings',{disabledCouriers:['Legacy Carrier']},headers)).status,400,'legacy name lists cannot silently override ID-based admin settings');
  assert.equal(pricing.applyPricing([{partnerId:8,name:'الشركة',providerName:'Legacy Carrier',rate:20}]).length,0,'new provider IDs require explicit admin enablement');
});

test('label proxy rejects private and encoded destinations and pins public DNS across redirects',async()=>{
  const {download,publicIPv4}=require('../server/label');
  for(const ip of ['127.0.0.1','10.1.2.3','169.254.169.254','172.16.0.1','192.168.1.1','100.64.0.1','::1','224.0.0.1'])assert.equal(publicIPv4(ip),false);
  assert.equal(publicIPv4('8.8.8.8'),true);
  for(const url of ['http://example.com/a.pdf','https://user:pass@example.com/a.pdf','https://example.com:444/a.pdf'])await assert.rejects(download(url));
  const dns=require('node:dns').promises,https=require('node:https'),{EventEmitter}=require('node:events');
  const oldLookup=dns.lookup,oldGet=https.get;let mode='pdf',getCalls=0;
  dns.lookup=async host=>[{address:host==='private.test'||host==='127.0.0.1'?'127.0.0.1':'8.8.8.8',family:4}];
  https.get=(url,opts,cb)=>{
    getCalls++;opts.lookup(url.hostname,{all:true},(e,result)=>assert.equal(result[0].address,'8.8.8.8'));
    const req=new EventEmitter();req.destroy=e=>req.emit('error',e);
    process.nextTick(()=>{
      const res=new EventEmitter();res.headers={};res.resume=()=>{};res.statusCode=mode==='redirect'?302:200;res.headers.location='https://private.test/metadata';res.destroy=e=>res.emit('error',e);
      cb(res);if(mode!=='redirect'){res.emit('data',Buffer.from(mode==='pdf'?'%PDF-1.7 harmless fixture':'<html>not a PDF</html>'));res.emit('end');}req.emit('close');
    });return req;
  };
  try{
    await assert.rejects(download('https://2130706433/a.pdf'));assert.equal(getCalls,0);
    assert.match((await download('https://public.test/label.pdf')).toString(),/^%PDF-/);
    mode='html';await assert.rejects(download('https://public.test/label.pdf'),/ملف البوليصة/);
    mode='redirect';await assert.rejects(download('https://public.test/label.pdf'),/وجهة البوليصة/);
    assert.equal(getCalls,3,'redirect to private address is rejected before request');
  }finally{dns.lookup=oldLookup;https.get=oldGet;}
});

test('order numbers persist across processes, reserve concurrently and stop at ten digits',async()=>{
  const {promisify}=require('node:util'),exec=promisify(require('node:child_process').execFile);
  const last=db.prepare('SELECT max(sequence) n FROM order_numbers').get().n;
  const script='const {db,reserveOrderNumber}=require("./server/db");console.log(JSON.stringify(Array.from({length:10},reserveOrderNumber)));db.close();';
  const children=await Promise.all(Array.from({length:4},()=>exec(process.execPath,['-e',script],{env:process.env})));
  const numbers=children.flatMap(r=>JSON.parse(r.stdout));
  assert.equal(new Set(numbers).size,40);for(const n of numbers)assert.match(n,/^sh[0-9]{10}$/);
  assert.deepEqual(numbers.map(n=>Number(n.slice(2))).sort((a,b)=>a-b),Array.from({length:40},(_,i)=>last+i+1));
  const restarted=execFileSync(process.execPath,['-e','const {db,reserveOrderNumber}=require("./server/db");console.log(reserveOrderNumber());db.close();'],{env:process.env,encoding:'utf8'}).trim();
  assert.equal(restarted,'sh'+String(last+41).padStart(10,'0'));
  const boundary='const assert=require("node:assert/strict");const {db,reserveOrderNumber}=require("./server/db");db.prepare("INSERT INTO order_numbers(sequence) VALUES(?)").run(9999999998);assert.equal(reserveOrderNumber(),"sh9999999999");assert.throws(reserveOrderNumber,/الحد المسموح/);db.close();';
  execFileSync(process.execPath,['-e',boundary],{env:{...process.env,DB_PATH:path.join(dir,'sequence-limit.db')}});
});

test('password change revokes old sessions and login attempts are bounded', async () => {
  const changed = await request('/api/admin/change-password', { currentPassword: 'test-password-not-a-real-secret', newPassword: 'new-password-not-real' }, { 'x-admin-token': adminToken });
  assert.equal(changed.status, 200);
  assert.equal((await request('/api/admin/settings', undefined, { 'x-admin-token': adminToken })).status, 401);
  let limited = false;
  for (let i = 0; i < 12; i++) {
    if ((await request('/api/admin/login', { password: 'wrong' })).status === 429) { limited = true; break; }
  }
  assert.ok(limited);
});

test('security headers and origin checks protect browser actions',async()=>{
  const home=await request('/');assert.match(home.headers.get('content-security-policy'),/frame-ancestors 'none'/);assert.match(home.headers.get('content-security-policy'),/script-src 'self'/);assert.equal(home.headers.get('x-frame-options'),'DENY');
  const blocked=await request('/api/admin/login',{password:'test-password-not-a-real-secret'},{Origin:'https://attacker.example'});assert.equal(blocked.status,403);
  assert.equal((await request('/api/admin/setup',{password:'long-enough-password'},{'Sec-Fetch-Site':'cross-site'})).status,403);
});
test('encrypted credentials are authenticated, field-bound and recover after restart',()=>{
  const secrets=require('../server/secrets'),plain='fixture-secret-never-real';
  const encrypted=secrets.seal(plain,'test.secret');assert.notEqual(encrypted,plain);assert.equal(secrets.open(encrypted,'test.secret'),plain);assert.throws(()=>secrets.open(encrypted,'other.secret'));
  const buffer=Buffer.from(encrypted.slice('enc:v1:'.length),'base64');buffer[buffer.length-1]^=1;assert.throws(()=>secrets.open('enc:v1:'+buffer.toString('base64'),'test.secret'));
  const script=`const s=require('./server/secrets');console.log(s.open(process.env.FIXTURE_CIPHER,'test.secret')==='fixture-secret-never-real'?'restored':'wrong')`;
  assert.equal(execFileSync(process.execPath,['-e',script],{encoding:'utf8',env:{...process.env,FIXTURE_CIPHER:encrypted}}).trim(),'restored');
  assert.throws(()=>execFileSync(process.execPath,['-e',script],{stdio:'pipe',env:{...process.env,FIXTURE_CIPHER:encrypted,SECRETS_KEY_FILE:'/missing-key'}}));
});
test('new admin sessions use cookies and store only hashes; logout revokes them',async()=>{
  db.prepare('DELETE FROM rate_limits').run();
  const login=await request('/api/admin/login',{password:'new-password-not-real'});assert.equal(login.status,200);assert.equal((await login.json()).token,undefined);
  const cookie=login.headers.get('set-cookie').split(';')[0],token=cookie.split('=')[1];assert.match(login.headers.get('set-cookie'),/HttpOnly/);assert.match(login.headers.get('set-cookie'),/SameSite=Strict/);
  assert.equal(db.prepare('SELECT 1 FROM admin_sessions WHERE token=?').get(token),undefined);
  const hashed=require('node:crypto').createHash('sha256').update(token).digest('hex');assert.ok(db.prepare('SELECT 1 FROM admin_sessions WHERE token=?').get(hashed));assert.equal((await request('/api/admin/settings',undefined,{'x-admin-token':hashed})).status,401);assert.equal((await request('/api/admin/settings',undefined,{Cookie:'shipping-admin='+hashed})).status,401);
  assert.equal((await request('/api/admin/settings',undefined,{Cookie:cookie})).status,200);
  const saved=await request('/api/admin/settings',{marginValue:0},{Cookie:cookie});assert.equal(saved.status,200);
  const audit=await (await request('/api/admin/audit',undefined,{Cookie:cookie})).json();assert.ok(audit.events.some(e=>e.action==='POST'&&e.target==='/settings'&&e.status===200));assert.ok(!JSON.stringify(audit).includes(token));
  assert.equal((await request('/api/admin/logout',{}, {Cookie:cookie})).status,200);assert.equal((await request('/api/admin/settings',undefined,{Cookie:cookie})).status,401);
});
test('customer projection excludes provider transactions and cancellation stays admin-only',async()=>{
  const token='b'.repeat(64),owner=require('node:crypto').createHash('sha256').update(token).digest('hex'),id='private-fixture';
  db.prepare('INSERT INTO customer_orders(id,owner_hash,details,warehouse,state) VALUES(?,?,?,?,?)').run(id,owner,'{}','','created');
  try{const headers={Cookie:'shipping='+token};const view=await (await request('/api/orders/'+id,undefined,headers)).json();assert.equal(view.lifecycle.events,undefined);assert.equal(view.lifecycle.invoices,undefined);assert.equal(view.lifecycle.transactions,undefined);assert.equal(view.lifecycle.actions.canCancel,false);assert.equal((await request('/api/orders/'+id+'/cancel',{},headers)).status,403);assert.equal(db.prepare('SELECT state FROM customer_orders WHERE id=?').get(id).state,'created');}finally{db.prepare('DELETE FROM checkout_meta WHERE order_id=?').run(id);db.prepare('DELETE FROM customer_orders WHERE id=?').run(id);}
});
test('admin second factor enrollment requires password, proves possession and consumes recovery codes once',async()=>{
  db.prepare('DELETE FROM rate_limits').run();const factor=require('../server/admin-factor');
  assert.equal(factor.code('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ',1),'287082');
  const login=await request('/api/admin/login',{password:'new-password-not-real'}),headers={Cookie:login.headers.get('set-cookie').split(';')[0]};
  assert.equal((await request('/api/admin/security/enroll',{password:'wrong'},headers)).status,401);
  const enrollment=await (await request('/api/admin/security/enroll',{password:'new-password-not-real'},headers)).json();assert.match(enrollment.secret,/^[A-Z2-7]{32}$/);
  const code=factor.code(enrollment.secret,Math.floor(Date.now()/30000));
  const activated=await request('/api/admin/security/activate',{otp:code},headers);assert.equal(activated.status,200);const result=await activated.json();assert.equal(result.recoveryCodes.length,8);
  assert.match(db.prepare("SELECT value FROM settings WHERE key='admin_totp_secret'").get().value,/^enc:v1:/);
  assert.equal((await request('/api/admin/settings',undefined,headers)).status,401);
  assert.equal((await request('/api/admin/login',{password:'new-password-not-real'})).status,401);
  assert.equal((await request('/api/admin/login',{password:'new-password-not-real',otp:code})).status,401);
  const recovery=result.recoveryCodes[0];assert.equal((await request('/api/admin/login',{password:'new-password-not-real',otp:recovery})).status,200);assert.equal((await request('/api/admin/login',{password:'new-password-not-real',otp:recovery})).status,401);
});
test('abuse counters persist across process restarts',()=>{
  const env={...process.env,DB_PATH:path.join(dir,'rate-limits.db')};
  const script=`const limit=require('./server/limits')(1,60000,10);const result={set(){return this;},status(s){this.code=s;return this;},json(){console.log(this.code)}};limit({ip:'fixture'},result,()=>console.log('allowed'));require('./server/db').db.close();`;
  assert.equal(execFileSync(process.execPath,['-e',script],{env,encoding:'utf8'}).trim(),'allowed');
  assert.equal(execFileSync(process.execPath,['-e',script],{env,encoding:'utf8'}).trim(),'429');
});
test('rejected new provider credentials never replace working credentials',async()=>{
  const admin=require('../server/admin'),torod=require('../server/torod'),gw=require('../server/gateways');
  const t=torod.verifyCredentials,m=gw.verifySecret,oldT=db.prepare('SELECT * FROM torod_config WHERE id=1').get(),oldM=db.prepare('SELECT * FROM moyasar_config WHERE id=1').get();
  try{torod.verifyCredentials=async()=>{assert.deepEqual(db.prepare('SELECT * FROM torod_config WHERE id=1').get(),oldT);throw new Error('fixture rejected');};gw.verifySecret=async()=>{assert.deepEqual(db.prepare('SELECT * FROM moyasar_config WHERE id=1').get(),oldM);throw new Error('fixture rejected');};
  await assert.rejects(admin.saveTorodKeys('new-client','new-secret'),/fixture rejected/);await assert.rejects(admin.saveMoyasarKeys('pk_test_new','sk_test_new'),/fixture rejected/);assert.deepEqual(db.prepare('SELECT * FROM torod_config WHERE id=1').get(),oldT);assert.deepEqual(db.prepare('SELECT * FROM moyasar_config WHERE id=1').get(),oldM);
  }finally{torod.verifyCredentials=t;gw.verifySecret=m;}
});
test('legacy admin sessions migrate once and stored hashes cannot authenticate',()=>{
  const legacyPath=path.join(dir,'legacy-session.db'),token='c'.repeat(64);
  const fixture=`const DB=require('better-sqlite3'),db=new DB(process.env.DB_PATH);db.exec("CREATE TABLE admin_sessions(token TEXT PRIMARY KEY,expires_at TEXT,created_at TEXT DEFAULT (datetime('now')))");db.prepare('INSERT INTO admin_sessions(token,expires_at) VALUES(?,?)').run('c'.repeat(64),new Date(Date.now()+60000).toISOString());db.close();`;
  const env={...process.env,DB_PATH:legacyPath};execFileSync(process.execPath,['-e',fixture],{env});
  const check=`const assert=require('assert/strict'),a=require('./server/admin'),{db}=require('./server/db');const stored=db.prepare('SELECT token,token_hash_version FROM admin_sessions').get();assert.equal(stored.token_hash_version,1);assert.equal(a.authenticated({headers:{'x-admin-token':'c'.repeat(64)}}),true);assert.equal(a.authenticated({headers:{'x-admin-token':stored.token}}),false);console.log('migrated');db.close();`;
  for(let i=0;i<2;i++)assert.equal(execFileSync(process.execPath,['-e',check],{env,encoding:'utf8'}).trim(),'migrated');
});

test('Authentica encrypts configuration, gates activation, budgets sends and never retries an ambiguous send',()=>{
 const script=`
 const assert=require('node:assert/strict'),crypto=require('node:crypto'),a=require('./server/authentica'),{db,getSetting}=require('./server/db');
 let sends=0,mode='ok';
 global.fetch=async(url,options)=>{assert.ok(url.startsWith('https://api.authentica.sa/api/v2/'));assert.equal(options.redirect,'error');const body=JSON.parse(options.body||'{}');if(url.endsWith('/balance'))return {ok:options.headers['X-Authorization']!=='rejected-token',status:401,json:async()=>({success:true,data:{balance:100}})};if(url.endsWith('/send-otp')){sends++;assert.equal(body.method,'sms');assert.equal(body.template_id,31);assert.equal(body.phone.startsWith('+9665'),true);assert.equal(body.email,undefined);if(mode==='unknown')throw new Error('fixture timeout');return {ok:true,json:async()=>({success:true,data:null})};}return {ok:true,json:async()=>({status:body.otp==='123456'})};};
 (async()=>{
  await a.save({token:'fixture-api-token',templateId:31,dailyLimit:10});assert.match(db.prepare("SELECT value FROM settings WHERE key='authentica_token'").get().value,/^enc:v1:/);assert.equal(getSetting('authentica_token'),'fixture-api-token');assert.equal(JSON.stringify(a.view()).includes('fixture-api-token'),false);
  await assert.rejects(a.save({token:'rejected-token',templateId:31,dailyLimit:10}));assert.equal(getSetting('authentica_token'),'fixture-api-token');
  await assert.rejects(a.save({templateId:31,dailyLimit:10,enabled:true}));
  await assert.rejects(a.send({number:'551234567',purpose:'customer',binding:'x',ip:'1',requestId:crypto.randomUUID()}));assert.equal(sends,0);
  const input={number:'551234567',purpose:'admin_test',binding:'admin',ip:'1',requestId:crypto.randomUUID()};const event=await a.send(input);await a.send(input);assert.equal(sends,1);
  await assert.rejects(a.send({...input,requestId:crypto.randomUUID()}),e=>e.status===429);
  await assert.rejects(a.verify({id:event.challengeId,otp:'123456',binding:'other',purpose:'admin_test'}));
  await assert.rejects(a.verify({id:event.challengeId,otp:'000000',binding:'admin',purpose:'admin_test'}));
  await a.verify({id:event.challengeId,otp:'123456',binding:'admin',purpose:'admin_test'});assert.equal(a.config().tested,true);
  await assert.rejects(a.verify({id:event.challengeId,otp:'123456',binding:'admin',purpose:'admin_test'}));
  await a.save({templateId:31,dailyLimit:10,enabled:true});assert.equal(a.config().enabled,true);
  mode='unknown';const timeout={...input,number:'551234568',requestId:crypto.randomUUID()};await assert.rejects(a.send(timeout));const retry=await a.send(timeout);assert.equal(sends,2);assert.equal(retry.status,'unknown');
  const rows=a.history().rows;assert.equal(rows.length,2);assert.equal(JSON.stringify(rows).includes('123456"'),false);assert.equal(a.history().stats.verified,1);
  await a.save({templateId:31,dailyLimit:2,enabled:true});await assert.rejects(a.send({...input,number:'551234569',requestId:crypto.randomUUID()}),e=>e.status===429);assert.equal(sends,2);
  await assert.rejects(a.save({templateId:2,dailyLimit:10,enabled:true}));await a.save({templateId:2,dailyLimit:10,enabled:false});assert.equal(a.config().tested,false);assert.equal(a.config().enabled,false);
  const competing=await Promise.allSettled([a.save({token:'concurrent-token-a',templateId:2,dailyLimit:10}),a.save({token:'concurrent-token-b',templateId:2,dailyLimit:10})]);assert.equal(competing.filter(r=>r.status==='fulfilled').length,1);assert.equal(competing.filter(r=>r.status==='rejected')[0].reason.status,409);console.log('authentica-pass');db.close();
 })().catch(e=>{console.error(e);process.exit(1)});`;
 assert.match(execFileSync(process.execPath,['-e',script],{env:{...process.env,DB_PATH:path.join(dir,'otp-provider.db')},encoding:'utf8'}),/authentica-pass/);
});

test('customer OTP sessions are bound, persistent and revocable; sessions reuse OTP and do not claim historical phone orders',()=>{
 const script=`
 const assert=require('node:assert/strict'),crypto=require('node:crypto'),app=require('./server/app'),otp=require('./server/authentica'),auth=require('./server/customer-auth'),{db,setSetting}=require('./server/db');
 const realFetch=global.fetch;let sends=0,verifies=0;
 global.fetch=async(url,options)=>{if(!String(url).startsWith('https://api.authentica.sa/'))return realFetch(url,options);const b=JSON.parse(options.body||'{}');if(url.endsWith('/send-otp')){sends++;return{ok:true,json:async()=>({success:true})};}if(url.endsWith('/verify-otp')){verifies++;return{ok:true,json:async()=>({status:b.otp==='123456'})};}return{ok:true,json:async()=>({success:true,data:{balance:100}})};};
 const server=app.listen(0,'127.0.0.1',async()=>{try{
 const call=async(route,body,cookie='')=>{const r=await fetch('http://127.0.0.1:'+server.address().port+route,{...(body===undefined?{}:{method:'POST',body:JSON.stringify(body)}),headers:{'Content-Type':'application/json',cookie}});return {status:r.status,body:await r.json(),cookie:r.headers.get('set-cookie')?.split(';')[0],rawCookie:r.headers.get('set-cookie')};};
 await otp.save({token:'fixture-api-token',templateId:1,dailyLimit:100});setSetting('authentica_tested','true');await otp.save({templateId:1,dailyLimit:100,enabled:true});
 const first=await call('/api/customer/session'),second=await call('/api/customer/session');assert.equal(first.body.authenticated,false);
 const send=await call('/api/customer/otp/send',{phone:'551234567',requestId:crypto.randomUUID()},first.cookie);assert.equal(send.status,200);
 const body={challengeId:send.body.challengeId,otp:'123456'};
 assert.equal((await call('/api/customer/otp/verify',body,second.cookie)).status,400);assert.equal(verifies,0);
 const login=await call('/api/customer/otp/verify',body,first.cookie);assert.equal(login.status,200);assert.match(login.rawCookie,/Max-Age=7776000/);assert.match(login.rawCookie,/HttpOnly/);assert.match(login.rawCookie,/SameSite=Strict/);
 const token=login.cookie.split('=')[1];assert.equal(db.prepare('SELECT 1 FROM customer_sessions WHERE token_hash=?').get(token),undefined);
 assert.equal((await call('/api/customer/session',undefined,login.cookie)).body.authenticated,true);
 const reused=await call('/api/customer/otp/send',{phone:'551234567',requestId:crypto.randomUUID()},login.cookie);assert.equal(reused.body.authenticated,true);assert.equal(sends,1);
 auth.assertSender({headers:{cookie:login.cookie}},'0551234567');assert.doesNotThrow(()=>auth.assertSender({headers:{cookie:login.cookie}},'0551234568'));assert.throws(()=>auth.assertSender({headers:{}},'0551234567'));
 const account=auth.session({headers:{cookie:login.cookie}});assert.equal(account.phone,'+966551234567');assert.notEqual(account.owner_hash,crypto.createHash('sha256').update(account.phone).digest('hex'));
 const guestToken='a'.repeat(64),guestHash=otp.hash(guestToken);db.prepare("INSERT INTO customer_orders(id,owner_hash,details,warehouse,state) VALUES('legacy-phone-order',?,?,'','created')").run(guestHash,JSON.stringify({sender:{phone:'0551234567'}}));assert.equal((await call('/api/orders/legacy-phone-order',undefined,login.cookie)).status,404);assert.equal((await call('/api/orders/legacy-phone-order',undefined,login.cookie+'; shipping='+guestToken)).status,200);
 db.prepare('UPDATE otp_events SET created_at=created_at-61000').run();const newSend=await call('/api/customer/otp/send',{phone:'551234567',requestId:crypto.randomUUID()},second.cookie);const login2=await call('/api/customer/otp/verify',{challengeId:newSend.body.challengeId,otp:'123456'},second.cookie);assert.equal(login2.status,200);assert.equal(auth.session({headers:{cookie:login2.cookie}}).owner_hash,account.owner_hash);
 await call('/api/customer/logout',{all:true},login.cookie);assert.equal((await call('/api/customer/session',undefined,login2.cookie)).body.authenticated,false);
 const stale=crypto.randomBytes(32).toString('hex');db.prepare('INSERT INTO customer_sessions VALUES(?,?,?,?,?)').run(otp.hash(stale),account.account_id,1,1,Date.now()-1);assert.equal(auth.session({headers:{cookie:'shipping-customer='+stale}}),null);
 console.log('customer-auth-pass');server.close(()=>{db.close();});
 }catch(e){console.error(e);process.exit(1)}});`;
 assert.match(execFileSync(process.execPath,['-e',script],{env:{...process.env,DB_PATH:path.join(dir,'otp-customer.db')},encoding:'utf8'}),/customer-auth-pass/);
});

test('valid remembered admin sessions can save integrations without reauthentication; expired and revoked sessions stay blocked',()=>{
 const script=`
 const assert=require('node:assert/strict'),app=require('./server/app'),{db}=require('./server/db');
 const server=app.listen(0,'127.0.0.1',async()=>{try{
 const call=async(route,body,cookie='')=>{const r=await fetch('http://127.0.0.1:'+server.address().port+route,{...(body===undefined?{}:{method:'POST',body:JSON.stringify(body)}),headers:{'Content-Type':'application/json',cookie}});return {status:r.status,body:await r.json(),cookie:r.headers.get('set-cookie')?.split(';')[0],rawCookie:r.headers.get('set-cookie')};};
 const password='fixture-long-admin-password';const setup=await call('/api/admin/setup',{password,setupToken:process.env.ADMIN_SETUP_TOKEN});assert.match(setup.rawCookie,/Max-Age=2592000/);const another=await call('/api/admin/login',{password});assert.equal((await call('/api/admin/sessions',undefined,setup.cookie)).body.sessions.length,2);
 db.prepare("UPDATE admin_sessions SET created_at=datetime('now','-1 day')").run();
 const originalFetch=global.fetch;let providerReads=0;
 global.fetch=(url,options)=>{if(String(url).startsWith('http://127.0.0.1:'))return originalFetch(url,options);assert.equal(url,'https://api.authentica.sa/api/v2/balance');assert.equal(options.method,'GET');providerReads++;return Promise.resolve(new Response(JSON.stringify({success:true,data:{balance:100}}),{headers:{'Content-Type':'application/json'}}));};
 const config={token:'fixture-token-never-real',templateId:1,dailyLimit:100,enabled:false};
 assert.equal((await call('/api/admin/authentica',config)).status,401);
 assert.equal((await call('/api/admin/authentica',config,setup.cookie)).status,200);assert.equal(providerReads,1);
 assert.equal((await call('/api/admin/sessions',undefined,setup.cookie)).status,200);
 assert.equal((await call('/api/admin/sessions/revoke-others',{},setup.cookie)).status,200);assert.equal((await call('/api/admin/sessions',undefined,another.cookie)).status,401);assert.equal((await call('/api/admin/sessions',undefined,setup.cookie)).body.sessions.length,1);
 db.prepare("UPDATE admin_sessions SET expires_at=datetime('now','-1 day')").run();assert.equal((await call('/api/admin/authentica',config,setup.cookie)).status,401);assert.equal(providerReads,1);
 console.log('remembered-admin-pass');server.close(()=>db.close());
 }catch(e){console.error(e);process.exit(1)}});`;
 assert.match(execFileSync(process.execPath,['-e',script],{env:{...process.env,DB_PATH:path.join(dir,'remembered-admin.db')},encoding:'utf8'}),/remembered-admin-pass/);
});

test('OTP verification enforces expiry, five attempts, concurrent send reservation and cross-purpose isolation',()=>{
 const script=`
 const assert=require('node:assert/strict'),crypto=require('node:crypto'),a=require('./server/authentica'),{db,setSetting}=require('./server/db');let sent=0,checked=0;
 global.fetch=async(url,options)=>{if(url.endsWith('/balance'))return{ok:true,json:async()=>({success:true,data:{balance:100}})};if(url.endsWith('/send-otp')){sent++;await new Promise(r=>setTimeout(r,20));return{ok:true,json:async()=>({success:true})};}checked++;return{ok:true,json:async()=>({status:JSON.parse(options.body).otp==='123456'})};};
 (async()=>{await a.save({token:'fixture-only-token',templateId:1,dailyLimit:50,phoneDailyLimit:3});setSetting('authentica_tested','true');await a.save({templateId:1,dailyLimit:50,enabled:true});
 const input={number:'555111111',purpose:'customer',binding:'device',ip:'fixture',requestId:crypto.randomUUID()};const results=await Promise.all([a.send(input),a.send(input)]);assert.equal(sent,1);assert.equal(results[0].challengeId,results[1].challengeId);const v={id:results[0].challengeId,otp:'000000',binding:'device',purpose:'customer'};
 await assert.rejects(a.verify({...v,purpose:'admin_test',otp:'123456'}));assert.equal(checked,0);
 for(let i=0;i<5;i++)await assert.rejects(a.verify(v));await assert.rejects(a.verify({...v,otp:'123456'}),e=>e.status===429);assert.equal(checked,5);
 const other=await a.send({...input,number:'555111112',requestId:crypto.randomUUID()});db.prepare('UPDATE otp_events SET expires_at=? WHERE id=?').run(Date.now()-1,other.challengeId);await assert.rejects(a.verify({...v,id:other.challengeId,otp:'123456'}));assert.equal(checked,5);
 for(let i=0;i<2;i++){db.prepare('UPDATE otp_events SET created_at=created_at-61000 WHERE phone=?').run('+966555111111');await a.send({...input,requestId:crypto.randomUUID()});}
 db.prepare('UPDATE otp_events SET created_at=created_at-61000 WHERE phone=?').run('+966555111111');await assert.rejects(a.send({...input,requestId:crypto.randomUUID()}),e=>e.status===429);
 assert.equal(JSON.stringify(a.history()).includes('fixture-only-token'),false);console.log('otp-limits-pass');db.close();})().catch(e=>{console.error(e);process.exit(1)});`;
 assert.match(execFileSync(process.execPath,['-e',script],{env:{...process.env,DB_PATH:path.join(dir,'otp-limits.db')},encoding:'utf8'}),/otp-limits-pass/);
});

test('display dates use Gregorian calendar, Latin digits and Saudi timezone',()=>{
  const format=require('../public/format');
  assert.equal(format.date('2026-12-05T22:05:00Z'),'06/12/2026, 01:05');
  assert.equal(format.date('2026-12-05 22:05:00'),'06/12/2026, 01:05');
  assert.equal(format.date(Date.parse('2026-12-05T22:05:00Z')),'06/12/2026, 01:05');
  assert.equal(format.date(null),'—');assert.equal(format.date('invalid'),'—');
  assert.equal(format.digits('١.٥ / ۱۲۳'),'1.5 / 123');
});

test('merchant tenants own addresses, pickup mappings, sessions and links; recipient capabilities are narrow and single-use',async()=>{
 const crypto=require('node:crypto'),otp=require('../server/authentica'),t=require('../server/torod'),w=require('../server/wallet'),life=require('../server/lifecycle');
 const original={getCities:t.getCities,getDistricts:t.getDistricts,createPickupAddress:t.createPickupAddress,createOrder:t.createOrder,allCouriers:t.allCouriers,courierPartners:t.courierPartners,assertNewOrder:w.assertNewOrder,available:w.available};
 let pickups=0,orders=0,providerReads=0;
 t.getCities=async()=>{providerReads++;return [{id:1,name:'الرياض'}]};t.getDistricts=async()=>[{id:2,name:'العليا'}];t.allCouriers=async()=>[{id:7,name:'SMSA'},{id:8,name:'Aramex'}];
 t.createPickupAddress=async()=>{pickups++;return 'TENANT'+pickups};t.createOrder=async()=>({orderId:'provider-'+(++orders)});t.courierPartners=async()=>[{partnerId:7,name:'SMSA',rate:20},{partnerId:8,name:'Aramex',rate:25}];w.assertNewOrder=async()=>{};w.available=async()=>100000;
 const makeAccount=number=>{const id=crypto.randomUUID(),token=crypto.randomBytes(32).toString('hex'),owner=crypto.randomBytes(32).toString('hex'),now=Date.now();db.prepare('INSERT INTO customer_accounts(id,phone,owner_hash,created_at) VALUES(?,?,?,?)').run(id,number,owner,now);db.prepare('INSERT INTO customer_sessions VALUES(?,?,?,?,?)').run(otp.hash(token),id,now,now,now+86400000);return {id,owner,cookie:'shipping-customer='+token};};
 const A=makeAccount('+966551111111'),B=makeAccount('+966552222222');require('../server/pricing').saveRule('7',{type:'percent',value:0,enabled:true});
 const call=async(route,body,account=A,method=body===undefined?'GET':'POST')=>{await ready;const r=await fetch('http://127.0.0.1:'+server.address().port+route,{method,headers:{'Content-Type':'application/json',Cookie:account?.cookie||'','Idempotency-Key':crypto.randomUUID()},...(body===undefined?{}:{body:JSON.stringify(body)})});return {status:r.status,data:await r.json()};};
 const body={label:'مستودعي',name:'مرسل مشترك',phone:'553333333',cityId:1,districtId:2,address:'شارع الاختبار مبنى 10'};
 const orderBody={senderName:body.name,senderPhone:body.phone,senderCityId:1,senderDistrictId:2,senderCity:'الرياض',senderDistrict:'العليا',senderAddress:body.address,recipientName:'مستلم الاختبار',recipientPhone:'554444444',cityId:1,districtId:2,city:'الرياض',district:'العليا',address:'شارع آخر مبنى 20',itemDescription:'ملابس',orderTotal:100,weightKg:1,noOfBox:1};
 try{
  assert.equal((await call('/api/account/addresses',undefined,null)).status,401);
  const a=(await call('/api/account/addresses',{...body,account_id:B.id,warehouse:'FORGED'})).data.address,b=(await call('/api/account/addresses',body,B)).data.address;
  assert.ok(a.id);assert.ok(b.id);assert.notEqual(a.id,b.id);
  assert.deepEqual((await call('/api/account/addresses')).data.addresses.map(x=>x.id),[a.id]);assert.equal(a.warehouse,undefined);
  const before=providerReads;
  for(const [route,method,payload]of [['/api/account/addresses/'+b.id,'PUT',{...body,version:1}],['/api/account/addresses/'+b.id,'DELETE',undefined],['/api/account/addresses/'+b.id+'/default','POST',{}],['/api/orders','POST',{...orderBody,senderAddressId:b.id,senderAddressVersion:1}],['/api/account/links','POST',{senderAddressId:b.id,senderAddressVersion:1}]])assert.equal((await call(route,payload,A,method)).status,404,route);
  assert.equal(providerReads,before,'foreign addresses are rejected before any provider work');
  const first=(await call('/api/orders',{...orderBody,senderAddressId:a.id,senderAddressVersion:1})).data;
  assert.equal(first.state,'created');const firstRow=db.prepare('SELECT * FROM customer_orders WHERE id=?').get(first.orderId);assert.equal(firstRow.warehouse,'TENANT1');
  await call('/api/orders',orderBody);assert.equal(pickups,1,'same owner and immutable address reuse one pickup');
  const other=(await call('/api/orders',orderBody,B)).data;assert.equal(pickups,2,'same contact number never shares pickups across accounts');assert.equal(db.prepare('SELECT warehouse FROM customer_orders WHERE id=?').get(other.orderId).warehouse,'TENANT2');
  const edited=await call('/api/account/addresses/'+a.id,{...body,address:'شارع جديد مبنى 99',version:1},A,'PUT');assert.equal(edited.data.address.version,2);
  assert.equal((await call('/api/orders',{...orderBody,senderAddressId:a.id,senderAddressVersion:1})).status,409);
  await call('/api/orders',{...orderBody,senderAddressId:a.id,senderAddressVersion:2});assert.equal(pickups,3);assert.equal(JSON.parse(db.prepare('SELECT details FROM customer_orders WHERE id=?').get(first.orderId).details).sender.address,body.address);
  const pickupOriginal=t.createPickupAddress;let concurrentPickups=0;t.createPickupAddress=async()=>{concurrentPickups++;await new Promise(resolve=>setTimeout(resolve,30));return 'CONCURRENT'+concurrentPickups;};
  const parallel=await Promise.all([call('/api/orders',{...orderBody,senderAddress:'شارع التزامن مبنى 50'}),call('/api/orders',{...orderBody,senderAddress:'شارع التزامن مبنى 50'})]);assert.ok(parallel.every(r=>r.data.state==='created'));assert.equal(concurrentPickups,1);t.createPickupAddress=pickupOriginal;
  const bSession=(await call('/api/account/sessions',undefined,B)).data.sessions[0].id;assert.equal((await call('/api/account/sessions/'+bSession,undefined,A,'DELETE')).status,404);
  await call('/api/account/carriers',{allowed:['7']});
  const direct=(await call('/api/orders',orderBody)).data;assert.deepEqual((await call('/api/couriers',{orderId:direct.orderId})).data.couriers.map(c=>String(c.partnerId)),['7']);
  const linkBody={senderAddressId:a.id,senderAddressVersion:2,mode:'address',itemDescription:'ملابس',orderTotal:100,weightKg:1,noOfBox:1,expiresHours:48,allowedCouriers:['7']};
  assert.equal((await call('/api/account/links',{...linkBody,allowedCouriers:['8']})).status,400);
  const l=(await call('/api/account/links',linkBody)).data;assert.ok(l.token);assert.equal(db.prepare('SELECT token_hash FROM recipient_links WHERE id=?').get(l.link.id).token_hash,otp.hash(l.token));
  assert.equal((await call('/api/account/links/'+l.link.id,undefined,B,'DELETE')).status,404);assert.equal((await call('/api/account/links/'+l.link.id+'/token',{},B)).status,404);
  assert.equal((await call('/api/account/links',undefined,B)).data.links.length,0);
  const guest={cookie:'shipping='+crypto.randomBytes(32).toString('hex')},guest2={cookie:'shipping='+crypto.randomBytes(32).toString('hex')};
  const opened=(await call('/api/recipient-links/open',{token:l.token},guest)).data;assert.equal(opened.sender,undefined);assert.equal(opened.recipient,undefined);assert.equal(opened.warehouse,undefined);
  const preOrders=orders;const submitted=await call('/api/recipient-links/submit',{token:l.token,recipient:body},guest);assert.equal(submitted.status,200);assert.equal(orders,preOrders,'address-only submission does not create provider orders');
  assert.equal((await call('/api/recipient-links/submit',{token:l.token,recipient:body},guest2)).status,409);
  const started=(await call('/api/account/links/'+l.link.id+'/order',{})).data;assert.equal(started.state,'created');assert.equal((await call('/api/account/links/'+l.link.id+'/order',{})).data.orderId,started.orderId);assert.equal(orders,preOrders+1);
  assert.equal((await call('/api/orders/'+started.orderId,undefined,guest)).status,404,'address-only guests have no order grant');
  const paidLink=(await call('/api/account/links',{...linkBody,mode:'checkout'})).data;
  const raced=await Promise.all([call('/api/recipient-links/submit',{token:paidLink.token,recipient:body},guest),call('/api/recipient-links/submit',{token:paidLink.token,recipient:body},guest)]);assert.equal(raced[0].status,200);assert.equal(raced[0].data.orderId,raced[1].data.orderId);
  const id=raced[0].data.orderId;assert.equal((await call('/api/orders/'+id,undefined,guest2)).status,404);assert.equal((await call('/api/orders/'+id,undefined,B)).status,404);
  const recipientOrder=(await call('/api/orders/'+id,undefined,guest)).data;assert.equal(recipientOrder.recipientOnly,true);assert.equal(recipientOrder.order.sender,undefined);assert.equal(recipientOrder.order.senderAddress,undefined);
  assert.equal((await call('/api/orders/'+id+'/label',undefined,guest)).status,403);
  assert.deepEqual((await call('/api/couriers',{orderId:id,allowedCouriers:['8']},guest)).data.couriers.map(c=>String(c.partnerId)),['7']);assert.notEqual((await call('/api/invoices/moyasar',{orderId:id,courierPartnerId:8},guest)).status,200);
  assert.ok((await call('/api/orders?search='+id)).data.orders.some(o=>o.id===id));assert.equal((await call('/api/orders?search='+id,undefined,B)).data.orders.length,0);assert.equal((await call('/api/orders?status=delivered')).data.orders.length,0);
  const revoked=(await call('/api/account/links',linkBody)).data;await call('/api/account/links/'+revoked.link.id,undefined,A,'DELETE');assert.equal((await call('/api/recipient-links/open',{token:revoked.token},guest)).status,410);
  const expired=(await call('/api/account/links',linkBody)).data;db.prepare('UPDATE recipient_links SET expires_at=1 WHERE id=?').run(expired.link.id);assert.equal((await call('/api/recipient-links/submit',{token:expired.token,recipient:body},guest)).status,410);
  const rotated=(await call('/api/account/links',linkBody)).data;const replacement=(await call('/api/account/links/'+rotated.link.id+'/token',{})).data;assert.equal((await call('/api/recipient-links/open',{token:rotated.token},guest)).status,404);assert.equal((await call('/api/recipient-links/open',{token:replacement.token},guest)).status,200);
  life.event(first.orderId,'shipped','fixture');assert.ok((await call('/api/account/notifications')).data.notifications.some(n=>n.order_id===first.orderId));assert.ok(!(await call('/api/account/notifications',undefined,B)).data.notifications.some(n=>n.order_id===first.orderId));
  // Logging in keeps the browser's existing guest capability without giving
  // the new account's other devices access to someone else's recipient link.
  const signedGuest={cookie:guest.cookie+'; '+B.cookie};
  assert.equal((await call('/api/recipient-links/open',{token:paidLink.token},signedGuest)).data.orderId,id);
  assert.equal((await call('/api/recipient-links/submit',{token:paidLink.token},signedGuest)).data.orderId,id);
  assert.equal((await call('/api/recipient-links/open',{token:paidLink.token},B)).data.orderId,null);
  db.prepare('UPDATE recipient_links SET expires_at=1 WHERE id=?').run(paidLink.link.id);
  assert.equal((await call('/api/recipient-links/open',{token:paidLink.token},signedGuest)).data.orderId,id);
  assert.equal((await call('/api/recipient-links/open',{token:paidLink.token},guest2)).status,410);
  // Acknowledging an address must survive a lost response/reload and expiry.
  const received=(await call('/api/account/links',linkBody)).data;
  await call('/api/recipient-links/submit',{token:received.token,recipient:body},guest);
  db.prepare('UPDATE recipient_links SET expires_at=1 WHERE id=?').run(received.link.id);
  const receipt=(await call('/api/recipient-links/open',{token:received.token},guest)).data;
  assert.equal(receipt.received,true);assert.equal(receipt.canSubmit,false);
  assert.equal((await call('/api/recipient-links/open',{token:received.token},guest2)).status,410);
  assert.equal((await call('/api/account/links')).data.links.find(l=>l.id===received.link.id).status,'submitted');
  assert.equal((await call('/api/account/links/'+received.link.id+'/order',{})).status,200);
  // A wallet outage before reservation saves the address and allows exactly
  // one order to be resumed without retransmitting personal details.
  const interrupted=(await call('/api/account/links',{...linkBody,mode:'checkout'})).data;
  const assertNewOrder=w.assertNewOrder,beforeResume=orders;
  try{w.assertNewOrder=async()=>{throw new Error('fixture wallet unavailable');};assert.notEqual((await call('/api/recipient-links/submit',{token:interrupted.token,recipient:body},guest)).status,200);}finally{w.assertNewOrder=assertNewOrder;}
  assert.equal((await call('/api/recipient-links/open',{token:interrupted.token},guest)).data.canResume,true);
  assert.equal((await call('/api/recipient-links/open',{token:interrupted.token},guest2)).data.canResume,false);
  db.prepare('UPDATE recipient_links SET expires_at=1 WHERE id=?').run(interrupted.link.id);
  const resumed=await Promise.all(Array.from({length:3},()=>call('/api/recipient-links/submit',{token:interrupted.token},signedGuest)));
  assert.ok(resumed.every(r=>r.status===200));assert.equal(new Set(resumed.map(r=>r.data.orderId)).size,1);assert.equal(orders,beforeResume+1);
  const stopped=(await call('/api/account/links',linkBody)).data;
  await call('/api/recipient-links/submit',{token:stopped.token,recipient:body},guest);
  await call('/api/account/links/'+stopped.link.id,undefined,A,'DELETE');
  assert.equal((await call('/api/recipient-links/open',{token:stopped.token},guest)).status,410);
  assert.equal((await call('/api/recipient-links/submit',{token:stopped.token},guest)).status,410);
 }finally{Object.assign(t,Object.fromEntries(Object.entries(original).filter(([k])=>!['assertNewOrder','available'].includes(k))));w.assertNewOrder=original.assertNewOrder;w.available=original.available;}
});

test('staff access is explicit, read-only, role-scoped and immediately revocable; CSV neutralizes formulas',async()=>{
 const crypto=require('crypto'),otp=require('../server/authentica'),ops=require('../server/operations');
 const id=crypto.randomUUID(),token=crypto.randomBytes(32).toString('hex'),now=Date.now(),phone='+966559999991';db.prepare('INSERT INTO customer_accounts VALUES(?,?,?,?)').run(id,phone,'staff-owner-'+id,now);db.prepare('INSERT INTO customer_sessions VALUES(?,?,?,?,?)').run(otp.hash(token),id,now,now,now+86400000);
 const ownerToken=crypto.randomBytes(32).toString('hex');db.prepare('INSERT INTO admin_sessions(token,expires_at,token_hash_version) VALUES(?,?,1)').run(otp.hash(ownerToken),new Date(now+86400000).toISOString());const h={Cookie:'shipping-customer='+token},owner={Cookie:'shipping-admin='+ownerToken};
 assert.equal((await request('/api/team/orders',undefined,h)).status,403);
 assert.equal((await request('/api/admin/staff',{phone,name:'موظف الفحص',role:'finance'},h)).status,401);
 assert.equal((await request('/api/admin/staff',{phone,name:'موظف الفحص',role:'owner'},owner)).status,400);
 assert.equal((await request('/api/admin/staff',{phone,name:'موظف الفحص',role:'support'},owner)).status,200);
 const orders=await request('/api/team/orders',undefined,h);assert.equal(orders.status,200);const data=await orders.json();assert.ok(data.orders.length);assert.equal(data.orders[0].warehouse,undefined);assert.equal(data.orders[0].sender,undefined);assert.equal(data.orders[0].financial,undefined);
 assert.equal((await request('/api/team/reports.csv',undefined,h)).status,403);assert.equal((await request('/api/admin/torod',undefined,h)).status,401);assert.equal((await request('/api/admin/orders/'+data.orders[0].id+'/refund',{},h)).status,401);
 assert.equal((await request('/api/admin/staff',{phone,name:'موظف الفحص',role:'finance'},owner)).status,200);
 const report=await request('/api/team/reports.csv',undefined,h);assert.equal(report.status,200);assert.match(report.headers.get('content-type'),/text\/csv/);assert.match(await report.text(),/رقم الطلب/);
 for(const x of ['=HYPERLINK("x")','  +cmd','\t@SUM(1)','-cmd'])assert.ok(ops.csvCell(x).startsWith('"\''));assert.equal(ops.csvCell(-10),'"-10"');
 assert.equal((await request('/api/admin/reports.csv?from=2026-12-05&to=2026-11-01',undefined,owner)).status,400);
 const deletion=await fetch('http://127.0.0.1:'+server.address().port+'/api/admin/staff/'+id,{method:'DELETE',headers:owner});assert.equal(deletion.status,200);assert.equal((await request('/api/team/orders',undefined,h)).status,403);
 assert.ok(db.prepare("SELECT count(*) n FROM admin_audit WHERE actor=?").get('staff:'+id).n>=3);
});

test('background reconciliation records health and backs off failed reads without repeating payment writes',()=>{
 const script=`const assert=require('assert/strict'),app=require('./server/app'),{db}=require('./server/db'),life=require('./server/lifecycle'),t=require('./server/torod'),g=require('./server/gateways');
 t.getConfig=()=>({clientId:'fixture',clientSecret:'fixture'});g.moyasarConfig=()=>({secretKey:'fixture'});let reads=0;g.getMoyasarInvoice=async()=>{reads++;throw new Error('fixture read unavailable');};g.createMoyasarInvoice=async()=>{throw new Error('must never create another invoice');};
 db.prepare("INSERT INTO customer_orders(id,owner_hash,details,warehouse,state,payment_id,selected_quote,payment_response) VALUES('worker-fixture','owner','{}','pickup','awaiting_payment','invoice-fixture',?,?)").run(JSON.stringify({priceSar:20,basePriceSar:15,partnerId:7}),JSON.stringify({url:'https://example.invalid'}));
 (async()=>{await life.tick();assert.equal(reads,1);const job=db.prepare('SELECT * FROM sync_schedule').get();assert.equal(job.failures,1);assert.ok(job.next_at>Date.now()+60000);const health=require('./server/operations').summary().worker;assert.ok(health.finished_at>=health.started_at);assert.match(health.last_error,/fixture read unavailable/);await life.tick();assert.equal(reads,1);db.prepare("UPDATE customer_orders SET state='refunded',result=? WHERE id='worker-fixture'").run(JSON.stringify({status:'Delivered'}));db.prepare('UPDATE sync_schedule SET next_at=0').run();db.prepare("UPDATE checkout_meta SET last_sync=NULL WHERE order_id='worker-fixture'").run();await life.tick();assert.equal(reads,2,'delivery or refund must not stop unresolved financial reconciliation');assert.equal(db.prepare('SELECT payment_id FROM customer_orders').get().payment_id,'invoice-fixture');console.log('worker-pass');db.close();})().catch(e=>{console.error(e);process.exit(1)});`;
 assert.match(execFileSync(process.execPath,['-e',script],{encoding:'utf8',env:{...process.env,DB_PATH:path.join(dir,'worker-test.db')}}),/worker-pass/);
});

test('approved carriers intersect merchant choices and stale unapproved quotes cannot start payment',async()=>{
 const policy=require('../server/carrier-policy');for(const name of ['SMSA','سمسا','New Carrier','شركة جديدة'])assert.equal(policy.isAllowedCarrier({partnerId:7,name}),true,name);for(const name of ['SMSA','J&D','SENT','Runner'])assert.equal(policy.isAllowedCarrier({partnerId:99,name}),false,name);
 const crypto=require('crypto'),token=crypto.randomBytes(32).toString('hex'),id='stale-carrier-fixture';db.prepare("INSERT INTO customer_orders(id,owner_hash,details,warehouse,state,quotes,quote_expires) VALUES(?,?,?,'pickup','created',?,?)").run(id,crypto.createHash('sha256').update(token).digest('hex'),'{}',JSON.stringify([{partnerId:99,name:'J&D',priceSar:20,basePriceSar:15}]),Date.now()+60000);
 const r=await request('/api/invoices/moyasar',{orderId:id,courierPartnerId:99},{Cookie:'shipping='+token});assert.equal(r.status,409);assert.match((await r.json()).error,/الشركات المعتمدة/);assert.equal(db.prepare('SELECT count(*) n FROM invoice_attempts WHERE order_id=?').get(id).n,0);
});

test('live checkout requires verified production credentials before any order or provider call', async () => {
  const g=require('../server/gateways'),t=require('../server/torod'),readiness=require('../server/readiness');
  const original={mode:g.APP_MODE,payment:g.moyasarConfig,torod:t.getConfig};
  let shipping={clientId:'fixture-live-id',clientSecret:'fixture-live-secret',row:{verified:1}};
  let payment={publishableKey:'pk_live_fixture',secretKey:'sk_live_fixture',verified:true};
  const count=db.prepare('SELECT count(*) n FROM customer_orders').get().n;
  try {
    g.APP_MODE='live';g.moyasarConfig=()=>payment;t.getConfig=()=>shipping;
    assert.equal(readiness.liveReady(),true);
    for(const change of [()=>{payment.verified=false;},()=>{payment.secretKey='sk_test_fixture';},()=>{payment.publishableKey='pk_test_fixture';},()=>{shipping.row.verified=0;},()=>{shipping.clientSecret='';}]) {
      shipping={clientId:'fixture-live-id',clientSecret:'fixture-live-secret',row:{verified:1}};
      payment={publishableKey:'pk_live_fixture',secretKey:'sk_live_fixture',verified:true};change();
      assert.equal(readiness.liveReady(),false);
      await assert.rejects(require('../server/checkout').createOrderFor({},'fixture-owner','fixture-idempotency-key'),e=>e.status===503);
      assert.equal((await (await request('/api/health')).json()).ready,false);
    }
    assert.equal(db.prepare('SELECT count(*) n FROM customer_orders').get().n,count);
  } finally {g.APP_MODE=original.mode;g.moyasarConfig=original.payment;t.getConfig=original.torod;}
});


test('durable catalogs update atomically, preserve last good data on failure, and isolate provider environments', async()=>{
 const c=require('../server/address-catalog'),key='cities:all',initial=[{id:1,name:'الرياض'}];
 await c.read('fixture-test',key,async()=>initial);
 let finish;const waiting=new Promise(resolve=>finish=resolve);
 const refresh=c.read('fixture-test',key,()=>waiting,{refresh:true});
 assert.deepEqual(await c.read('fixture-test',key,async()=>{throw new Error('must stay offline');}),initial);
 finish([{id:1,name:'الرياض'},{id:2,name:'جدة'}]);await refresh;
 for(const loader of [async()=>[],async()=>[{id:1,name:'x'},{id:1,name:'duplicate'}],async()=>{throw new Error('page two failed');}]){
  await assert.rejects(c.read('fixture-test',key,loader,{refresh:true}));
  assert.equal((await c.read('fixture-test',key,()=>{throw new Error('must stay offline');})).length,2);
 }
 assert.equal(c.status('fixture-test')[0].failed,1);
 await assert.rejects(c.read('fixture-live',key,async()=>{throw new Error('no live credentials');}));
 assert.equal(c.saved('fixture-live',key),null);
 assert.equal(c.saved('fixture-test',key).length,2);
 await c.read('fixture-test',key,async()=>[{id:3,name:'الدمام'}],{refresh:true});assert.equal(c.status('fixture-test')[0].failed,0);
 assert.deepEqual(c.saved('fixture-test',key),[{id:3,name:'الدمام'}]);
});

test('embedded Moyasar payment via Payment Intents pays and ships without a hosted invoice', async () => {
  const originalFetch = global.fetch, payments = new Map(), remoteIntents=new Map();
  let providerWarning='You have to drop-off this parcel at the nearest SMSA retail outlet';
  let intentCount = 0, invoiceCount = 0, shipCount = 0, created = 0, client = 200, lastIntentRequest = null;
  const json = (value, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } });
  global.fetch = async (url, options = {}) => {
    if (String(url).startsWith('http://127.0.0.1:')) return originalFetch(url, options);
    const u = new URL(url), b = options.body instanceof FormData ? Object.fromEntries(options.body) : JSON.parse(options.body || '{}');
    if (u.hostname === 'demo.stage.torod.co') {
      if (u.pathname.endsWith('/get-wallet-balance')) return json({ data: { wallet_balance: 10000 } });
      if (u.pathname.endsWith('/token')) return json({ data: { bearer_token: 'intent-fixture' } });
      if (u.pathname.endsWith('/get-all/countries')) return json({data:[{id:1,country_name:'Saudi Arabia',country_code:'SA'}]});
      if (u.pathname.endsWith('/get-all/regions')) return json({ data: [{ region_id: 1, region_name_ar: 'Region' }] });
      if (u.pathname.endsWith('/get-all/cities')) return json({ data: [{ id: 3, city_name_ar: 'Riyadh' }, { id: 4, city_name_ar: 'Jeddah' }] });
      if (u.pathname.endsWith('/get-all/districts')) return json({ data: [{ id: 1, name_ar: 'District A' }, { id: 2, name_ar: 'District B' }] });
      if (u.pathname.endsWith('/create/address')) return json({ data: { warehouse: b.warehouse }, status: true });
      if (u.pathname.endsWith('/order/create')) { created++; return json({ data: { order_id: 'intent-provider-' + created, reference_id: b.reference_id, status: 'Created', tracking_id: null, aws_label: null } }); }
      if (u.pathname.endsWith('/courier/partners')) return json({ data: [{ id: 7, name: 'SMSA', rate: 20, pickup_status:'Yes', warning:providerWarning }] });
      if (u.pathname.endsWith('/order/ship/process')) { shipCount++; return json({ data: { order_id: b.order_id, shipment_id: 'shipment-intent-' + created, tracking_id: 'track-intent-' + created, aws_label: 'https://labels.example/intent.pdf', status: 'Ready For Pickup' } }); }
    }
    if (u.hostname === 'api.moyasar.com') {
      if (u.pathname === '/v1/payment_intents' && options.method === 'POST') {
        intentCount++; lastIntentRequest = b;
        const intent={ id: 'pi_intent-' + intentCount, client_secret: 'pi_secret_fixture_' + intentCount, status: 'created', expires_at: new Date(Date.now() + 3600e3).toISOString(), amount: b.amount, currency: b.currency,metadata:b.metadata };remoteIntents.set(intent.id,intent);return json(intent);
      }
      if (u.pathname.startsWith('/v1/payment_intents/') && u.pathname.endsWith('/cancel')) return json({ id: u.pathname.split('/')[3], status: 'canceled' });
      if(u.pathname.startsWith('/v1/payment_intents/')&&(!options.method||options.method==='GET'))return json(remoteIntents.get(u.pathname.split('/')[3]));
      if (u.pathname.startsWith('/v1/payments/')) {
        const p = payments.get(u.pathname.split('/')[3]);
        return p ? json(p) : json({ message: 'payment not found' }, 404);
      }
      if (u.pathname === '/v1/invoices' && options.method === 'POST') invoiceCount++;
    }
    throw new Error('Unmocked intent provider path: ' + u.pathname);
  };
  const previousKeys = { publishable: process.env.MOYASAR_PUBLISHABLE_KEY, secret: process.env.MOYASAR_SECRET_KEY };
  process.env.MOYASAR_PUBLISHABLE_KEY = 'pk_test_intent_fixture';
  process.env.MOYASAR_SECRET_KEY = 'sk_test_intent_fixture';
  const body = { senderName: 'Intent sender', senderPhone: '0500000001', senderEmail: 'sender@example.test', senderCityId: 3, senderDistrictId: 1, senderCity: 'Riyadh', senderDistrict: 'District A', senderAddress: 'Pickup street 10', recipientName: 'Intent recipient', recipientPhone: '0500000002', email: 'recipient@example.test', cityId: 4, districtId: 2, city: 'Jeddah', district: 'District B', address: 'Delivery street 20', itemDescription: 'Clothes', orderTotal: 100, weightKg: 1, noOfBox: 1, payment: 'Prepaid' };
  const newOrder = async () => { const h = { 'X-Forwarded-For': '198.51.100.' + client++ }; const response = await request('/api/orders', body, h); assert.equal(response.status, 200); h.Cookie = response.headers.get('set-cookie').split(';')[0]; const order = await response.json(); return { id: order.orderId, h }; };
  const view = async o => (await (await request('/api/orders/' + o.id, undefined, o.h)).json());
  const sync = async o => request('/api/orders/' + o.id + '/sync', {}, o.h);
  const makePayment = (id, status, amount, orderId, attemptId) => ({ id, status, amount, currency: 'SAR', refunded: 0, fee: 125, source: { company: 'mada', reference_number: '123456789012', message: 'fixture' }, metadata: { order_id: orderId, attempt_id: attemptId }, created_at: new Date().toISOString(), updated_at: new Date().toISOString() });
  try {
    // The publishable key is public by design; the secret key never is.
    const config = await (await request('/api/payments/moyasar/config')).json();
    assert.equal(config.publishableKey, 'pk_test_intent_fixture');
    assert.doesNotMatch(JSON.stringify(config), /sk_test_/);
    // Happy path: intent -> attach -> ship, with no hosted invoice.
    // The sale price comes from the live quote (margin/sale rules are
    // shared test-DB state), so the expected amount is derived from it.
    const order = await newOrder();
    const couriers = await (await request('/api/couriers', { orderId: order.id }, order.h)).json();
    assert.equal(couriers.couriers[0].service.method,'branch');
    assert.equal(couriers.couriers[0].service.warning,providerWarning);
    assert.equal(couriers.couriers[0].basePriceSar,undefined);
    assert.equal(couriers.couriers[0].pricingRule,undefined);
    const quotedWarning=providerWarning;providerWarning='New restrictions from the carrier';
    const changed=await request('/api/payments/moyasar/intent',{orderId:order.id,courierPartnerId:7},order.h);
    assert.equal(changed.status,409);assert.match((await changed.json()).error,/تغيرت شروط/);assert.equal(intentCount,0);
    const legacyChanged=await request('/api/invoices/moyasar',{orderId:order.id,courierPartnerId:7},order.h);
    assert.equal(legacyChanged.status,409);assert.equal(invoiceCount,0);
    providerWarning=quotedWarning;
    const priceSar = couriers.couriers[0].priceSar;
    assert.ok(Number.isFinite(priceSar) && priceSar > 0);
    const expectedHalalas = Math.round(priceSar * 100);
    const intentRes = await request('/api/payments/moyasar/intent', { orderId: order.id, courierPartnerId: 7 }, order.h);
    assert.equal(intentRes.status, 200);
    const intent = await intentRes.json();
    assert.match(intent.intentId, /^pi_/);
    assert.match(intent.clientSecret, /^pi_secret_/);
    assert.equal(intent.amountHalalas, expectedHalalas);
    assert.equal(intent.currency, 'SAR');
    const reused=await (await request('/api/payments/moyasar/intent',{orderId:order.id,courierPartnerId:7},order.h)).json();assert.equal(reused.intentId,intent.intentId);assert.equal(reused.reused,true);
    assert.doesNotMatch(JSON.stringify(intent), /sk_test_/);
    assert.equal(lastIntentRequest.amount, expectedHalalas);
    assert.equal(lastIntentRequest.currency, 'SAR');
    assert.equal(lastIntentRequest.callback_url, 'https://shipchat.app/?order=' + order.id);
    assert.equal(lastIntentRequest.metadata.order_id, order.id);
    assert.equal(typeof lastIntentRequest.metadata.attempt_id, 'string');
    assert.ok(lastIntentRequest.metadata.attempt_id.length > 0);
    payments.set('pay-intent-1', makePayment('pay-intent-1', 'paid', expectedHalalas, order.id, lastIntentRequest.metadata.attempt_id));
    const attachRes = await request('/api/payments/moyasar/' + order.id + '/attach', { paymentId: 'pay-intent-1' }, order.h);
    assert.equal(attachRes.status, 200);
    assert.equal((await attachRes.json()).lifecycle.paymentState, 'paid');
    const shipRes = await request('/api/ship', { orderId: order.id, courierPartnerId: 7, gateway: 'moyasar', paymentId: 'pay-intent-1' }, order.h);
    assert.equal(shipRes.status, 200);
    assert.ok((await shipRes.json()).trackingId);
    assert.equal((await view(order)).state, 'shipped');
    assert.equal(invoiceCount, 0, 'embedded payment must never create a hosted invoice');
    // A payment whose amount does not match the order is rejected.
    const mismatch = await newOrder();
    await request('/api/couriers', { orderId: mismatch.id }, mismatch.h);
    await (await request('/api/payments/moyasar/intent', { orderId: mismatch.id, courierPartnerId: 7 }, mismatch.h)).json();
    payments.set('pay-wrong-amount', makePayment('pay-wrong-amount', 'paid', 100, mismatch.id, lastIntentRequest.metadata.attempt_id));
    assert.equal((await request('/api/payments/moyasar/' + mismatch.id + '/attach', { paymentId: 'pay-wrong-amount' }, mismatch.h)).status, 409);
    assert.equal((await view(mismatch)).lifecycle.paymentState, 'pending');
    assert.equal((await view(mismatch)).state, 'awaiting_payment');
    // A consumed intent without an attached result is never reused or replaced,
    // even after its local expiry. Read-only sync marks it for review as well.
    for(const expired of [false,true]){
      const stuck=await newOrder();
      await request('/api/couriers',{orderId:stuck.id},stuck.h);
      const result=await (await request('/api/payments/moyasar/intent',{orderId:stuck.id,courierPartnerId:7},stuck.h)).json();
      const remote=remoteIntents.get(result.intentId);remote.status='fulfilled';
      if(expired){remote.expires_at=new Date(Date.now()-10000).toISOString();db.prepare('UPDATE invoice_attempts SET expired_at=? WHERE intent_id=?').run(remote.expires_at,result.intentId);}
      const before=intentCount;
      const refused=await request('/api/payments/moyasar/intent',{orderId:stuck.id,courierPartnerId:7},stuck.h);
      assert.equal(refused.status,409);assert.match((await refused.json()).error,/مستخدمة/);assert.equal(intentCount,before);
      const sync=await request('/api/orders/'+stuck.id+'/sync',{},stuck.h);assert.equal(sync.status,409);assert.equal(intentCount,before);
      assert.equal(db.prepare('select state from customer_orders where id=?').get(stuck.id).state,'payment_review');
      const legacy=await request('/api/invoices/moyasar',{orderId:stuck.id,courierPartnerId:7},stuck.h);assert.equal(legacy.status,409);assert.equal(invoiceCount,0);
      // A late response can still attach its verified payment and resolve review.
      const paymentId='pay-late-'+expired;
      payments.set(paymentId,makePayment(paymentId,'paid',remote.amount,stuck.id,remote.metadata.attempt_id));
      assert.equal((await request('/api/payments/moyasar/'+stuck.id+'/attach',{paymentId},stuck.h)).status,200);
      assert.equal((await view(stuck)).lifecycle.paymentState,'paid');
    }
    // Failed inspection never permits replacement; genuinely expired unused intents do.
    const expiring=await newOrder();await request('/api/couriers',{orderId:expiring.id},expiring.h);
    const expiringIntent=await (await request('/api/payments/moyasar/intent',{orderId:expiring.id,courierPartnerId:7},expiring.h)).json();
    const stale=remoteIntents.get(expiringIntent.intentId),originalAmount=stale.amount,beforeRenew=intentCount;
    stale.amount++;
    assert.equal((await request('/api/payments/moyasar/intent',{orderId:expiring.id,courierPartnerId:7},expiring.h)).status,409);
    assert.equal(intentCount,beforeRenew);stale.amount=originalAmount;stale.status='unknown';
    assert.equal((await request('/api/payments/moyasar/intent',{orderId:expiring.id,courierPartnerId:7},expiring.h)).status,409);
    assert.equal(intentCount,beforeRenew);stale.status='created';stale.expires_at=new Date(Date.now()-10000).toISOString();
    const fresh=await (await request('/api/payments/moyasar/intent',{orderId:expiring.id,courierPartnerId:7},expiring.h)).json();
    assert.notEqual(fresh.intentId,expiringIntent.intentId);assert.equal(intentCount,beforeRenew+1);
    // A declined card consumes its intent; retry needs a fresh one.
    const declined = await newOrder();
    await request('/api/couriers', { orderId: declined.id }, declined.h);
    const firstIntent = await (await request('/api/payments/moyasar/intent', { orderId: declined.id, courierPartnerId: 7 }, declined.h)).json();
    payments.set('pay-intent-failed', makePayment('pay-intent-failed', 'failed', expectedHalalas, declined.id, lastIntentRequest.metadata.attempt_id));
    assert.equal((await request('/api/payments/moyasar/' + declined.id + '/attach', { paymentId: 'pay-intent-failed' }, declined.h)).status, 200);
    await sync(declined);
    const declinedView = await view(declined);
    assert.equal(declinedView.lifecycle.paymentState, 'failed');
    assert.equal(declinedView.lifecycle.actions.canRenew, true);
    const renewed = await (await request('/api/payments/moyasar/intent', { orderId: declined.id, courierPartnerId: 7, renew: true, previousPaymentId: 'pay-intent-failed' }, declined.h)).json();
    assert.notEqual(renewed.intentId, firstIntent.intentId);
    assert.match(renewed.clientSecret, /^pi_secret_/);
  } finally { global.fetch = originalFetch; for (const [key, value] of [['MOYASAR_PUBLISHABLE_KEY', previousKeys.publishable], ['MOYASAR_SECRET_KEY', previousKeys.secret]]) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } }
});

test('per-phone SMS budget defaults to ten, is configurable and preserves cooldown and rolling history',()=>{
 const script=`
 const assert=require('node:assert/strict'),crypto=require('node:crypto'),a=require('./server/authentica'),{db,setSetting}=require('./server/db');let sends=0;
 global.fetch=async url=>{if(url.endsWith('/send-otp'))sends++;return{ok:true,json:async()=>({success:true,data:{balance:100}})};};
 (async()=>{
 await a.save({token:'fixture-only-token',templateId:1,dailyLimit:100});setSetting('authentica_tested','true');await a.save({templateId:1,dailyLimit:100,enabled:true});assert.equal(a.view().phoneDailyLimit,10);
 const number='0551234567',input=()=>({number,purpose:'customer',binding:'fixture',ip:crypto.randomUUID(),requestId:crypto.randomUUID()});
 for(let i=0;i<10;i++){await a.send(input());db.prepare('UPDATE otp_events SET created_at=created_at-61000').run();}
 await assert.rejects(a.send(input()),e=>e.status===429&&e.message.includes('10 رسائل'));assert.equal(sends,10);
 await a.save({templateId:1,dailyLimit:100,phoneDailyLimit:12,enabled:true});assert.equal(a.view().phoneDailyLimit,12);await a.send(input());assert.equal(sends,11);
 await assert.rejects(a.send(input()),e=>e.status===429&&e.message.includes('دقيقة'));assert.equal(sends,11);
 db.prepare('UPDATE otp_events SET created_at=created_at-61000').run();await a.save({templateId:1,dailyLimit:100,phoneDailyLimit:4,enabled:true});await assert.rejects(a.send(input()),e=>e.status===429&&e.message.includes('4 رسائل'));
 for(const value of [0,101,1.5,null,'bad'])await assert.rejects(a.save({templateId:1,dailyLimit:100,phoneDailyLimit:value,enabled:true}));
 assert.equal(a.view().phoneDailyLimit,4);assert.equal(db.prepare('SELECT count(*) n FROM otp_events').get().n,11);
 db.prepare('UPDATE otp_events SET created_at=created_at-86400000').run();await a.send(input());assert.equal(sends,12);console.log('phone-limit-pass');db.close();
 })().catch(e=>{console.error(e);process.exit(1)});`;
 assert.match(execFileSync(process.execPath,['-e',script],{env:{...process.env,DB_PATH:path.join(dir,'phone-limit.db')},encoding:'utf8'}),/phone-limit-pass/);
});

test('broker orders use verified account ownership and audit identity without changing shipping parties',()=>{
 const script=`
 const assert=require('node:assert/strict'),crypto=require('node:crypto'),app=require('./server/app'),{db}=require('./server/db'),otp=require('./server/authentica'),t=require('./server/torod'),w=require('./server/wallet');let provider=0;
 global.fetch=(()=>{const original=global.fetch;return (url,options)=>{if(!String(url).startsWith('http://127.0.0.1:'))throw new Error('External calls forbidden');return original(url,options);};})();
 t.getCities=async()=>[{id:1,name:'الرياض'}];t.getDistricts=async()=>[{id:2,name:'العليا'}];t.createPickupAddress=async()=> 'fixture-pickup';t.createOrder=async d=>{provider++;assert.equal(d.sender.phone,'0553333333');assert.equal(d.recipientPhone,'0554444444');return{orderId:'fixture-provider'};};t.courierPartners=async()=>[{partnerId:7,name:'SMSA',rate:20}];w.assertNewOrder=async()=>{};w.available=async()=>100000;require('./server/pricing').saveRule('7',{type:'percent',value:0,enabled:true});
 const makeAccount=phone=>{const id=crypto.randomUUID(),token=crypto.randomBytes(32).toString('hex'),owner=crypto.randomBytes(32).toString('hex'),now=Date.now();db.prepare('INSERT INTO customer_accounts VALUES(?,?,?,?)').run(id,phone,owner,now);db.prepare('INSERT INTO customer_sessions VALUES(?,?,?,?,?)').run(otp.hash(token),id,now,now,now+60000);return{id,owner,cookie:'shipping-customer='+token};};const A=makeAccount('+966552222222'),B=makeAccount('+966553333333');
 const body={creatorRole:'broker',creator:{accountId:B.id,phone:'+966553333333'},senderName:'المرسل الفعلي',senderPhone:'0553333333',senderCityId:1,senderDistrictId:2,senderCity:'الرياض',senderDistrict:'العليا',senderAddress:'شارع الاستلام مبنى 10',recipientName:'المستلم الفعلي',recipientPhone:'0554444444',cityId:1,districtId:2,city:'الرياض',district:'العليا',address:'شارع التسليم مبنى 20',itemDescription:'كتب',orderTotal:100,weightKg:1};
 const server=app.listen(0,'127.0.0.1',async()=>{try{const call=async(route,body,cookie='')=>{const r=await fetch('http://127.0.0.1:'+server.address().port+route,{method:body?'POST':'GET',headers:{'Content-Type':'application/json',cookie,'Idempotency-Key':crypto.randomUUID()},...(body?{body:JSON.stringify(body)}:{})});return{status:r.status,data:await r.json()};};
 assert.equal((await call('/api/orders',body)).status,401);assert.equal(provider,0);assert.equal((await call('/api/orders',{...body,creatorRole:'admin'},A.cookie)).status,400);
 const created=await call('/api/orders',body,A.cookie);assert.equal(created.status,200);assert.equal(provider,1);const row=db.prepare('SELECT * FROM customer_orders WHERE id=?').get(created.data.orderId);assert.equal(row.owner_hash,A.owner);assert.deepEqual(JSON.parse(row.details).creator,{role:'broker',accountId:A.id,phone:'+966552222222'});
 assert.equal((await call('/api/orders/'+row.id,null,B.cookie)).status,404);assert.equal((await call('/api/orders/'+row.id,null,A.cookie)).status,200);assert.equal((await call('/api/couriers',{orderId:row.id,payment:'Prepaid'},A.cookie)).status,200);
 db.prepare('UPDATE customer_sessions SET expires_at=0 WHERE account_id=?').run(A.id);assert.equal((await call('/api/orders',body,A.cookie)).status,401);assert.equal(provider,1);console.log('broker-owner-pass');server.close(()=>db.close());
 }catch(e){console.error(e);process.exit(1)}});`;
 assert.match(execFileSync(process.execPath,['-e',script],{env:{...process.env,DB_PATH:path.join(dir,'broker.db')},encoding:'utf8'}),/broker-owner-pass/);
});
