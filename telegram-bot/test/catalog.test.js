'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {Catalog}=require('../catalog');
test('identical place names retain all API IDs for explicit disambiguation',async()=>{
  const catalog=new Catalog({getCities:async()=>({data:[{id:1,name:'السلام'},{id:2,name:'السلام'}]})});
  assert.deepEqual((await catalog.searchCities('السلام')).map(c=>c.id),[1,2]);
});
test('district search is scoped and cached by parent city',async()=>{
  const calls=[];
  const catalog=new Catalog({getDistricts:async id=>{calls.push(id);return {data:[{id:id*10,name:'الروضة'}]};}});
  assert.equal((await catalog.searchDistricts(1,'حي الروضة'))[0].id,10);
  assert.equal((await catalog.searchDistricts(2,'الروضه'))[0].id,20);
  await catalog.searchDistricts(1,'الروضة');
  assert.deepEqual(calls,[1,2]);
});
