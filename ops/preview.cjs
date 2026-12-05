const fs=require('fs'),crypto=require('crypto');fs.writeFileSync('/tmp/fixture-key',crypto.randomBytes(32));
process.env.SECRETS_KEY_FILE='/tmp/fixture-key';process.env.SECRETS_ENCRYPTION='enabled';process.env.DB_PATH='/tmp/fixture.db';process.env.ADMIN_SETUP_TOKEN='ui-fixture-setup';process.env.APP_MODE='test';process.env.APP_REVISION='local-isolated-fixture';
global.fetch=async()=>{throw new Error('External providers disabled in UI fixture');};
const app=require('/app/server/app'),{db,setSetting}=require('/app/server/db'),torod=require('/app/server/torod'),wallet=require('/app/server/wallet');
torod.getCities=async()=>[{id:1,name:'الرياض'}];torod.getDistricts=async()=>[{id:2,name:'العليا'}];torod.allCouriers=async()=>[{id:7,name:'SMSA — اختبار'},{id:8,name:'Aramex — اختبار'}];torod.createPickupAddress=async()=>crypto.randomBytes(8).toString('hex');torod.createOrder=async(d,id)=>({orderId:'fixture-'+id});torod.courierPartners=async()=>[{partnerId:7,name:'SMSA — اختبار',rate:20,days:3,deliveryTime:'3 أيام عمل'},{partnerId:8,name:'Aramex — اختبار',rate:25,days:5,deliveryTime:'5 أيام عمل'}];wallet.assertNewOrder=async()=>{};wallet.available=async()=>100000;
wallet.status=async()=>({balanceSar:1000,availableSar:1000,reservedSar:0,issuedCostSar:0,checkedAt:new Date().toISOString(),newOrdersAllowed:true});
const now=Date.now();for(const [id,number,token]of [['fixture-a','+966551111111','a'],['fixture-b','+966552222222','b']]){db.prepare('INSERT INTO customer_accounts VALUES(?,?,?,?)').run(id,number,'owner-'+id,now);db.prepare('INSERT INTO customer_sessions VALUES(?,?,?,?,?)').run(crypto.createHash('sha256').update(token.repeat(64)).digest('hex'),id,now,now,now+86400000);}
// This fixture is excluded from the runtime image and is only included by Dockerfile.preview.
const preview=require('express')();
preview.get('/__preview/login/:account',(req,res)=>{if(!['a','b'].includes(req.params.account))return res.sendStatus(404);res.cookie('shipping-customer',req.params.account.repeat(64),{httpOnly:true,sameSite:'strict',path:'/'});res.redirect('/#/account');});
preview.use(app);preview.listen(3000,'0.0.0.0');
