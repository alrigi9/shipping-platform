'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {extractContact}=require('../input-parser');
const catalog={cities:[{id:1,name:'الرياض',name_en:'Riyadh'}],districts:[{id:2,name:'حي الملقا'},{id:3,name:'حي الملك فهد'}]};
const current={city:'الرياض',cityId:1};

test('single-line and multiline contact rows produce identical recipient fields',()=>{
  const expected={recipientName:'سالم',recipientPhone:'0551111111',district:'الملقا',address:'الملك خالد'};
  for (const row of ['سالم 0551111111 الملقا الملك خالد','سالم\n0551111111\nالملقا\nالملك خالد','سالم، ٠٥٥١١١١١١١، الملقا، الملك خالد']) {
    const result=extractContact(row,current,'recipient',catalog);
    assert.deepEqual(result.fields,expected);
    assert.equal(result.complete,true);
  }
});
test('a bare 9-digit mobile in a contact row is normalized to the 05 form',()=>{
  const result=extractContact('سالم 551111111 الملقا الملك خالد',current,'recipient',catalog);
  assert.equal(result.fields.recipientPhone,'0551111111');
  assert.equal(result.complete,true);
  const lone=extractContact('551111111',current,'recipient',catalog);
  assert.deepEqual(lone.fields,{recipientPhone:'0551111111'});
  assert.equal(lone.complete,true);
});
test('multiword names, districts and streets stay intact and are scoped to the sender',()=>{
  const result=extractContact('أحمد محمد +966551111111 الرياض حي الملك فهد شارع الملك عبدالعزيز',{ },'sender',catalog);
  assert.deepEqual(result.fields,{senderName:'أحمد محمد',senderPhone:'0551111111',senderCity:'الرياض',senderDistrict:'حي الملك فهد',senderAddress:'شارع الملك عبدالعزيز'});
  assert.equal(result.complete,true);
});
test('a standalone street is accepted when the address is the only missing contact field',()=>{
  const result=extractContact('الملك خالد',{...current,recipientName:'سالم',recipientPhone:'0551111111',district:'الملقا'},'recipient',catalog);
  assert.deepEqual(result.fields,{address:'الملك خالد'});
  for (const question of ['وين شركات الشحن','كم سعر الشحن','هل المندوب يجي البيت','عطني رابط الدفع','تمام']) {
    assert.deepEqual(extractContact(question,{...current,recipientName:'سالم',recipientPhone:'0551111111',district:'الملقا'},'recipient',catalog).fields,{});
  }
});
test('ambiguous prose and messages naming both participants are left to extraction',()=>{
  for (const row of ['أبغى أرسل شحنة لصديقي 0551111111','المرسل سالم 0551111111 المستلم محمد 0552222222']) {
    assert.equal(extractContact(row,current,'recipient',catalog).complete,false);
  }
  const result=extractContact('سالم 0551111111 حي غير معروف شارع تجريبي',current,'recipient',catalog);
  assert.equal(result.fields.recipientName,'سالم');
  assert.equal(result.fields.district,undefined,'unknown district never guessed');
  assert.equal(result.complete,false);
});
test('shipment information in a contact row is not swallowed as a street address',()=>{
  const result=extractContact('سالم 0551111111 الملقا شارع الملك خالد الوزن 5 كيلو القيمة 100 ريال',current,'recipient',catalog);
  assert.equal(result.complete,false);
  assert.equal(result.fields.address,undefined);
  assert.equal(result.fields.recipientPhone,'0551111111');
  assert.equal(extractContact('5 كيلو',{...current,recipientName:'سالم',recipientPhone:'0551111111',district:'الملقا'},'recipient',catalog).fields.address,undefined);
});
test('the selected city district wins over an identically named town',()=>{
  const result=extractContact('سالم 0551111111 الملقا الملك خالد',current,'recipient',{
    ...catalog,cities:[...catalog.cities,{id:99,name:'الملقا'}],
  });
  assert.equal(result.fields.city,undefined);
  assert.equal(result.fields.district,'الملقا');
  assert.equal(result.fields.address,'الملك خالد');
});
