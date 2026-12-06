// Serve public/ locally, set QA_BASE_URL and provide Playwright. All APIs are intercepted; no live orders or payments.
const {chromium,webkit}=require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const assert=require('node:assert/strict');
require('node:fs').mkdirSync('/tmp/shipchat-pro-qa',{recursive:true});
const cities=[{id:1,name:'جدة',name_en:'Jeddah'},{id:2,name:'الرياض',name_en:'Riyadh'},{id:3,name:'الدمام',name_en:'Dammam'}],districts=[{id:11,name:'السلام'},{id:12,name:'الورود'},{id:13,name:'الروضة'}];
(async()=>{for(const engine of ['chromium','webkit']){
 const browser=engine==='webkit'?await webkit.launch({headless:true,executablePath:process.env.PLAYWRIGHT_WEBKIT_EXECUTABLE}):await chromium.launch({headless:true,executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,args:['--no-sandbox']});
 const page=await browser.newPage({viewport:{width:390,height:844}}),errors=[],orders=[],events=[],support=[],adminReplies=[];let owner='fixture-owner-a',failCatalog=false,orderState='created';
 page.on('pageerror',e=>{errors.push(e.message);console.log('PAGEERROR',e.message)});
 await page.route('**/*',async route=>{const req=route.request(),u=new URL(req.url());if(u.origin!==new URL(process.env.QA_BASE_URL||'http://127.0.0.1:18763').origin)return route.abort();if(!u.pathname.startsWith('/api/'))return route.continue();let result={ok:true},status=200;
  if(u.pathname==='/api/customer/session')result={ok:true,authenticated:false,enabled:false};
  if(u.pathname==='/api/admin/chat-overview')result={ok:true,metrics:[{event:'completed',stage:'done',count:2,duration_total:180}],requests:[{id:'SC-TEST01',category:'shipment',status:'open',response:'',created_at:Date.now()}]};
  if(u.pathname==='/api/admin/chat-support/SC-TEST01'){adminReplies.push(JSON.parse(req.postData()));}
  if(u.pathname==='/api/chat/config')result={ok:true,draftOwner:owner,draftTtlMs:7200000,languageMode:'local'};
  if(u.pathname==='/api/chat/events'){const event=JSON.parse(req.postData());assert.deepEqual(Object.keys(event).filter(k=>!['event','stage','durationSeconds'].includes(k)),[]);events.push(event);}
  if(u.pathname==='/api/chat/support'){if(req.method()==='POST'){support.push(JSON.parse(req.postData()));result={ok:true,id:'SC-TEST01',status:'open'};}else result={ok:true,requests:[{id:'SC-TEST01',status:'resolved',response:'تمت مراجعة طلبك.'}]};}
  if(u.pathname==='/api/cities')result.data=cities;
  if(u.pathname==='/api/districts'){if(failCatalog){status=503;result={ok:false,error:'fixture down'};}else result.data=districts;}
  if(u.pathname==='/api/orders'&&req.method()==='POST'){orders.push({body:JSON.parse(req.postData()),key:req.headers()['idempotency-key']});result={ok:true,orderId:'qa-order',orderNumber:'SC-QA',state:'created'};}
  if(u.pathname==='/api/orders/qa-order')result={ok:true,id:'qa-order',orderNumber:'SC-QA',state:orderState,order:orders[0]?.body||{},selected:{name:'Aramex',partnerId:'aramex',priceSar:21},lifecycle:{paymentState:orderState==='shipped'?'paid':'unpaid',trackingStatus:orderState==='shipped'?'delivered':null,trackingId:orderState==='shipped'?'tracking-qa':null,actions:{canPay:false,canRenew:false,canShip:false}},...(orderState==='shipped'?{result:{trackingId:'tracking-qa',status:'delivered',awsLabel:'/api/orders/qa-order/label'}}:{})};
  if(u.pathname==='/api/couriers')result.couriers=[{partnerId:'aramex',name:'Aramex',priceSar:21}];
  return route.fulfill({status,json:result});
 });
 const ready=async()=>{await page.waitForFunction(()=>typeof chatOwner!=='undefined'&&chatOwner);await page.evaluate(()=>window.ensureCustomerVerification=async()=>true);};
 const send=async text=>{await page.locator('#chatInput').fill(text);await page.locator('#chatSend').click();};
 const step=key=>page.waitForFunction(k=>BASE_CHAT_STEPS[chatStep]?.key===k&&chatPhase==='collect',key);
 const pick=async text=>page.locator('.chat-location-options button').getByText(text,{exact:true}).click();
 await page.goto((process.env.QA_BASE_URL||'http://127.0.0.1:18763')+'/#/new');await ready();await page.locator('#chatLauncher').click();await page.locator('#chatExpand').click();
 await send('4111 1111 1111 1111');assert.ok(!(await page.locator('#chatBox').innerText()).includes('4111'));assert.equal(await page.evaluate(()=>sessionStorage.getItem('shippingChatDraftV2')),null);
 await send('أبغى أشحن ملابس كيلو ونص من Jiddah للرياض');await step('senderName');
 await send('مرسل تجريبي');await step('senderPhone');await send('ارجع');await step('senderName');await send('مرسل معدل');await send('٠٥١٢٣٤٥٦٧٨');
 await step('senderDistrict');await page.waitForSelector('.chat-location-options button');assert.equal(await page.evaluate(()=>chatAnswers.senderCityId),1);
 await send('حي السلام');await step('senderAddress');await send('شارع الاستلام مبنى 12');await send('مستلم تجريبي');await send('+966598765432');
 await step('district');await page.waitForSelector('.chat-location-options button');assert.equal(await page.evaluate(()=>chatAnswers.cityId),2);
 await pick('الورود');await send('شارع التوصيل مبنى 34');await step('orderTotal');await send('١٠٠');await step('shipmentType');await page.locator('#chatChips button').getByText('عادي',{exact:true}).click();
 await page.waitForFunction(()=>chatPhase==='review');assert.equal(orders.length,0);assert.equal(await page.evaluate(()=>chatAnswers.weightKg),1.5);assert.equal(await page.evaluate(()=>chatAnswers.noOfBox),1);
 await send('لا، الوزن كيلوين');await page.waitForFunction(()=>chatPhase==='review'&&chatAnswers.weightKg===2);
 await page.locator('[aria-label="تعديل جوال المستلم"]').click();await send('0555555555');await page.waitForFunction(()=>chatPhase==='review');
 // City correction invalidates district/address but preserves other data.
 await send('غير مدينة المستلم إلى Jiddah');await step('district');await page.waitForSelector('.chat-location-options button');assert.equal(await page.evaluate(()=>chatAnswers.cityId),1);assert.equal(await page.evaluate(()=>chatAnswers.address),undefined);
 await pick('السلام');await step('address');await send('شارع جديد مبنى 56');await page.waitForFunction(()=>chatPhase==='review');
 await page.screenshot({path:`/tmp/shipchat-pro-qa/review-${engine}.png`});
 // Reload offers explicit resume and revalidates locations, without recreating any order.
 await page.reload();await ready();await page.locator('#chatLauncher').click();
 await page.locator('#chatChips button').getByText('استكمال المسودة',{exact:true}).click();await page.waitForFunction(()=>chatPhase==='review');assert.equal(orders.length,0);assert.equal(await page.evaluate(()=>chatAnswers.senderName),'مرسل معدل');assert.equal(await page.evaluate(()=>chatAnswers.address),'شارع جديد مبنى 56');
 await page.locator('#chatChips button').getByText('تأكيد وعرض شركات الشحن',{exact:true}).evaluate(b=>{b.click();b.click();});await page.waitForSelector('.courier-btn');assert.equal(orders.length,1);
 assert.equal(orders[0].body.weightKg,2);assert.equal(orders[0].body.recipientPhone,'966555555555');
 await send('غير الوزن إلى 3');assert.equal(await page.evaluate(()=>chatAnswers.weightKg),2);assert.equal(orders.length,1);
 await page.locator('#chatHelp').click();await page.locator('#chatChips button').getByText('طلب مساعدة',{exact:true}).click();await page.locator('#chatChips button').getByText('الشحن',{exact:true}).click();await page.waitForFunction(()=>document.getElementById('chatBox').textContent.includes('SC-TEST01'));assert.equal(support.length,1);assert.deepEqual(Object.keys(support[0]).sort(),['category','orderId','requestId','stage']);
 await page.locator('#chatChips button').getByText('متابعة طلبات المساعدة',{exact:true}).click();await page.getByText('تمت مراجعة طلبك.',{exact:false}).waitFor();
 orderState='shipped';await send('تتبع');await page.locator('.chat-tracking-card').waitFor();assert.match(await page.locator('.chat-tracking-card').innerText(),/تم التسليم/);assert.ok(await page.locator('.chat-tracking-card a').isVisible());assert.equal(await page.evaluate(()=>chatPhase),'complete');
 const completedBefore=events.filter(e=>e.event==='completed').length;await send('تتبع');assert.equal(events.filter(e=>e.event==='completed').length,completedBefore);
 // Similar shipment requires confirmation and revalidates its location catalog IDs.
 await page.locator('#chatChips button').getByText('شحنة مشابهة',{exact:true}).click();assert.equal(orders.length,1);await page.locator('#chatChips button').getByText('نعم، ابدأ شحنة جديدة',{exact:true}).click();await page.waitForFunction(()=>chatPhase==='review');assert.equal(orders.length,1);assert.equal(await page.evaluate(()=>chatAnswers.weightKg),2);
 const stored=await page.evaluate(()=>sessionStorage.getItem('shippingChatDraftV2'));assert.ok(!stored.includes('4111'));assert.ok(!stored.includes('clientSecret'));assert.ok(!stored.includes('paymentId'));
 // Expired drafts are removed rather than silently restored.
 await page.evaluate(()=>{const d=JSON.parse(sessionStorage.getItem('shippingChatDraftV2'));d.savedAt=Date.now()-7200001;sessionStorage.setItem('shippingChatDraftV2',JSON.stringify(d));});await page.reload();await ready();await page.locator('#chatLauncher').click();assert.equal(await page.locator('#chatChips button').getByText('استكمال المسودة',{exact:true}).count(),0);
 // Create a new partial draft to check account isolation.
 await send('أبغى شحنة');await send('اسم خاص بالحساب الأول');
 // Different account cannot restore this draft.
 owner='fixture-owner-b';await page.reload();await ready();await page.locator('#chatLauncher').click();assert.equal(await page.locator('#chatChips button').getByText('استكمال المسودة',{exact:true}).count(),0);
 // Fuzzy suggestion requires explicit choice; failed catalog remains recoverable.
 await send('أبغى شحنة');await send('مرسل جديد');await send('0512345678');await step('senderCity');await page.waitForSelector('.chat-location-options button');await send('Jedah');assert.equal(await page.evaluate(()=>chatAnswers.senderCityId),undefined);failCatalog=true;await pick('جدة');await page.locator('#chatChips button').getByText('إعادة المحاولة',{exact:true}).waitFor();failCatalog=false;await page.locator('#chatChips button').getByText('إعادة المحاولة',{exact:true}).click();await page.waitForSelector('.chat-location-options button');
 // Full-screen UI with a simulated mobile keyboard keeps composer inside viewport.
 if(!(await page.locator('#view-chat').getAttribute('class')).includes('is-expanded'))await page.locator('#chatExpand').click();
 await page.evaluate(()=>{Object.defineProperty(visualViewport,'height',{configurable:true,value:360});Object.defineProperty(visualViewport,'offsetTop',{configurable:true,value:24});visualViewport.dispatchEvent(new Event('resize'));});
 const box=await page.locator('#chatInput').boundingBox();assert.ok(box.y+box.height<=384,JSON.stringify(box));
 // Opening payment for an existing order replaces draft identity and retires previous actions.
 await page.evaluate(async()=>{await customerPay({id:'qa-existing',state:'awaiting_payment',order:{recipientName:'مستلم الطلب السابق',weightKg:4},selected:{name:'Aramex',partnerId:'aramex',priceSar:21},lifecycle:{invoices:[]}});chatShowPayment();});
 assert.equal(await page.evaluate(()=>chatPhase),'checkout');assert.equal(await page.evaluate(()=>chatLastOrder),'qa-existing');assert.equal(await page.locator('.chat-payment-actions').count(),1);
 await send('عدل الوزن إلى 8');assert.equal(await page.evaluate(()=>chatAnswers.weightKg),4);assert.equal(await page.evaluate(()=>chatAnswers.senderName),undefined);
 assert.equal(await page.locator('.courier-btn:not(:disabled)').count(),0);assert.equal(orders.length,1);
 // Check both compact and full-screen layouts on narrow mobile and desktop widths.
 await page.reload();await ready();await page.locator('#chatLauncher').click();
 for(const width of [320,1440]){await page.setViewportSize({width,height:844});for(let i=0;i<2;i++){const panel=await page.locator('#view-chat').boundingBox(),input=await page.locator('#chatInput').boundingBox();assert.ok(panel.x>=0&&panel.x+panel.width<=width+1,JSON.stringify(panel));assert.ok(input.y+input.height<=844,JSON.stringify(input));assert.ok((await page.locator('#chatBox').boundingBox()).height>80);await page.locator('#chatExpand').click();}}
 // Admin UI fixture exercises rendering and saving, without production authentication or writes.
 await page.evaluate(()=>{closeChat(false);document.body.classList.add('admin-mode');document.getElementById('tab-admin').classList.remove('hidden');document.getElementById('adminPanel').classList.remove('hidden');document.getElementById('adminGate').classList.add('hidden');});
 await page.locator('[data-admin-tab="chat"]').click();await page.locator('#chatAdminMetrics').getByText('بوليصة صدرت',{exact:false}).waitFor();
 await page.locator('[aria-label="رد الإدارة على SC-TEST01"]').fill('تمت المراجعة');await page.locator('[aria-label="حالة SC-TEST01"]').selectOption('resolved');await page.getByText('حفظ الرد والحالة',{exact:true}).click();await page.getByText('حُفظ الرد، ويظهر للعميل عند تحديث طلبات المساعدة.',{exact:true}).waitFor();assert.deepEqual(adminReplies,[{status:'resolved',response:'تمت المراجعة'}]);
 await page.screenshot({path:`/tmp/shipchat-pro-qa/admin-${engine}.png`});
 assert.deepEqual(errors,[]);assert.ok(events.some(e=>e.event==='submitted'));console.log(JSON.stringify({engine,compound:true,aliases:true,commands:true,reviewBeforeCreate:true,draftResume:true,ownerIsolation:true,paymentIsolation:true,tracking:true,support:true,keyboard:true,errors}));await browser.close();
}})().catch(e=>{console.error(e);process.exit(1)});
