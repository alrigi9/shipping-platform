'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict');
const l=require('../public/chat-language');
const cities=[{id:1,name:'جدة',name_en:'Jeddah'},{id:2,name:'الرياض',name_en:'Riyadh'}];
test('city aliases and Arabic variants resolve only to catalog IDs',()=>{for(const q of ['جده','جدة','Jeddah','jeddah','Jiddah','Jedda']){const r=l.rank(cities,q);assert.equal(r[0].item.id,1);assert.equal(r[0].exact,true);}assert.deepEqual(l.rank(cities,'Unknownville'),[]);});
test('typos are suggestions, never exact or invented locations',()=>{const r=l.rank(cities,'Jedah');assert.equal(r[0].item.id,1);assert.equal(r[0].exact,false);assert.equal(l.rank([{id:3,name:'السلام'}],'حي السَّلَام',true)[0].exact,true);});
test('same district names in different cities remain catalog scoped',()=>{assert.equal(l.rank([{id:3,name:'السلام'}],'السلام',true)[0].item.id,3);assert.equal(l.rank([{id:9,name:'السلام'}],'السلام',true)[0].item.id,9);assert.equal(l.rank([{id:3,name:'السلام'},{id:4,name:'السلام'}],'السلام',true).filter(r=>r.exact).length,2);});
test('extracts compound shipping phrases without inventing missing recipients or prices',()=>{const r=l.extract('أبغى أشحن ملابس كيلو ونص من Jiddah للرياض');assert.equal(r.weightKg,1.5);assert.equal(r.senderCity,'Jiddah');assert.equal(r.city,'الرياض');assert.equal(r.itemDescription,'ملابس');assert.equal(r.recipientName,undefined);assert.equal(l.extract('الشحن 21 ريال').orderTotal,undefined);assert.equal(l.extract('عطور ٢ كغ، قيمتها ١٠٠').orderTotal,100);});
test('commands and numeric corrections retain field intent',()=>{assert.deepEqual(l.command('غير رقم المستلم إلى ٠٥١٢٣٤٥٦٧٨'),{type:'edit',key:'recipientPhone',value:'0512345678'});assert.equal(l.command('لا، الوزن كيلوين').key,'weightKg');assert.equal(l.number('كيلوين','weightKg'),2);assert.equal(l.number('١٫٥','weightKg'),1.5);assert.equal(l.phone('+966 51 234 5678'),'966512345678');assert.equal(l.phone('123'),null);assert.equal(l.command('ارجع').type,'back');});
test('payment fields and card numbers are rejected before transcript/draft storage',()=>{assert.equal(l.sensitive('4111 1111 1111 1111'),true);assert.equal(l.sensitive('CVV: 123'),true);assert.equal(l.sensitive('رقم المستلم 0512345678'),false);});

test('numeric edits preserve decimals and reject negative or ambiguous quantities',()=>{assert.equal(l.command('عدل الوزن إلى 1.5').value,'1.5');assert.equal(l.number(l.command('عدل الوزن إلى -2').value,'weightKg'),null);assert.equal(l.number('2 أو 3','weightKg'),null);assert.equal(l.number('1,000','orderTotal'),1000);assert.equal(l.number('1,5','weightKg'),1.5);assert.equal(l.number('.5','weightKg'),.5);assert.equal(l.extract('ملابس -2 كغ').weightKg,null);assert.equal(l.extract('ملابس 2 كيلو ونص').weightKg,2.5);});

test('numeric input does not reinterpret unsupported units or uncertain phrases',()=>{for(const value of ['500 غرام','2g','- .5','1e3','يمكن 2','2 أو ثلاثة'])assert.equal(l.number(value,'weightKg'),null);assert.equal(l.number('1.5 kg','weightKg'),1.5);assert.equal(l.number('١٠٠ ريال سعودي','orderTotal'),100);assert.equal(l.number('2 صناديق','noOfBox'),2);assert.equal(l.placeKey('Al-Khobar'),l.placeKey('الخبر'));});

test('shipping questions remain questions rather than names or compound shipment data',()=>{
 for(const text of ['قبل أكمل، هل المندوب يستلم الطرد من بيتي؟','هل المندوب يجي البيت','أودّي الطرد لفرع أو خزانة؟'])assert.equal(l.question(text),'pickup');
 assert.equal(l.question('متى أقدر أختار الشركة؟'),'steps');assert.equal(l.question('ليش تطلبون رمز التحقق؟'),'verification');assert.equal(l.question('وش قيمة المحتويات؟'),'value');assert.equal(l.question('كيف حالك؟'),'general');
 for(const text of ['محمد عبدالله','Ahmed Alrigi','حي السلام','شارع الأمير محمد 25','كتاب','1 كيلو','عدل الوزن إلى كيلوين','أبغى أشحن كتاب من جدة إلى الرياض'])assert.equal(l.question(text),null,text);
});

test('contents value wording is understood for entry and correction',()=>{assert.equal(Number(l.extract('قيمة المحتويات: ٥٠').orderTotal),50);assert.deepEqual(l.command('عدل قيمة المحتويات إلى ٧٥'),{type:'edit',key:'orderTotal',value:'75'});});
