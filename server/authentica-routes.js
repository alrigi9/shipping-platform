'use strict';
const otp=require('./authentica'),{db}=require('./db');
module.exports=function(app,asyncH){
 app.get('/api/admin/authentica',(req,res)=>res.json({ok:true,...otp.view()}));
 app.post('/api/admin/authentica',asyncH(async(req,res)=>res.json({ok:true,...await otp.save(req.body||{})})));
 app.delete('/api/admin/authentica',(req,res)=>{otp.clear();res.json({ok:true,...otp.view()});});
 app.get('/api/admin/authentica/balance',asyncH(async(req,res)=>res.json({ok:true,...await otp.balance()})));
 app.get('/api/admin/authentica/events',(req,res)=>res.json({ok:true,...otp.history(req.query)}));
 app.post('/api/admin/authentica/test/send',asyncH(async(req,res)=>{
  if(req.body?.confirmCost!==true)return res.status(400).json({ok:false,error:'أكد أن اختبار SMS يستهلك من رصيدك.'});
  res.json({ok:true,...await otp.send({number:req.body?.phone,purpose:'admin_test',binding:req.adminSessionHash,ip:req.ip,requestId:req.body?.requestId})});
 }));
 app.post('/api/admin/authentica/test/verify',asyncH(async(req,res)=>res.json({ok:true,...await otp.verify({id:req.body?.challengeId,otp:req.body?.otp,binding:req.adminSessionHash,purpose:'admin_test'})})));
 app.get('/api/admin/sessions',(req,res)=>res.json({ok:true,sessions:db.prepare('SELECT token,created_at,expires_at FROM admin_sessions WHERE expires_at>? ORDER BY created_at DESC').all(new Date().toISOString()).map(r=>({id:otp.hash('session-id:'+r.token),createdAt:r.created_at,expiresAt:r.expires_at,current:r.token===req.adminSessionHash}))}));
 app.post('/api/admin/sessions/revoke-others',(req,res)=>{db.prepare('DELETE FROM admin_sessions WHERE token!=?').run(req.adminSessionHash);res.json({ok:true});});
};
