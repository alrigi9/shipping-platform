'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {Catalog}=require('../catalog');
test('identical place names retain all API IDs for explicit disambiguation',async()=>{
  const catalog=new Catalog({getCities:async()=>({data:[{id:1,name:'السلام'},{id:2,name:'السلام'}]})});
  assert.deepEqual((await catalog.searchCities('السلام')).map(c=>c.id),[1,2]);
});
test('exactMatch accepts only a single exact normalized candidate',async()=>{
  const catalog=new Catalog({getCities:async()=>({data:[
    {id:3,name:'الرياض',name_en:'Riyadh'},
    {id:2108,name:'جدة',name_en:'Jeddah'},
    {id:9,name:'السلام'},{id:10,name:'السلام'},
  ]})});
  // Exact Arabic and English names resolve; normalization is forgiving.
  assert.equal((await catalog.resolveCityExact('جدة')).id,2108);
  assert.equal((await catalog.resolveCityExact('Jeddah')).id,2108);
  assert.equal((await catalog.resolveCityExact('الرياض')).id,3);
  // Fuzzy/partial, duplicate, and unknown names are NOT confident.
  assert.equal(await catalog.resolveCityExact('جد'),null);
  assert.equal(await catalog.resolveCityExact('السلام'),null,'duplicate rows are ambiguous');
  assert.equal(await catalog.resolveCityExact('الدمام'),null);
  assert.equal(await catalog.resolveCityExact(''),null);
});
test('district search is scoped and cached by parent city',async()=>{
  const calls=[];
  const catalog=new Catalog({getDistricts:async id=>{calls.push(id);return {data:[{id:id*10,name:'الروضة'}]};}});
  assert.equal((await catalog.searchDistricts(1,'حي الروضة'))[0].id,10);
  assert.equal((await catalog.searchDistricts(2,'الروضه'))[0].id,20);
  await catalog.searchDistricts(1,'الروضة');
  assert.deepEqual(calls,[1,2]);
});
