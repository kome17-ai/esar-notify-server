const express=require('express');
const router=express.Router();
const admin=require('firebase-admin');
const crypto=require('crypto');
const store=require('./store');
const {getRates}=require('./currency');
const db=()=>admin.database();
const ADMIN_UIDS=String(process.env.ADMIN_UIDS||'').split(',').map(x=>x.trim()).filter(Boolean);
const ADMIN_EMAILS=String('komesamuelkwelle@gmail.com,komesammuel@gmail.com,'+(process.env.ADMIN_EMAILS||'')).toLowerCase().split(',').map(x=>x.trim());
const DAY=86400000;
const PLANS={starter:{name:'Starter',month:5,year:50,jobs:3},business:{name:'Business',month:20,year:200,jobs:15},global:{name:'Global',month:60,year:600,jobs:100}};
const TYPES=['Full-time','Part-time','Contract','Internship','Gig or daily work','Apprenticeship'];
const ID_RE=/^[A-Za-z0-9_-]{1,128}$/;
const text=(v,max)=>String(v==null?'':v).replace(/[\u0000-\u0008\u000b-\u001f]+/g,' ').trim().slice(0,max);
const norm=v=>String(v||'').normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLowerCase().trim();
const skills=v=>[...new Set((Array.isArray(v)?v:String(v||'').split(',')).map(x=>text(x,30)).filter(Boolean))].slice(0,15);
const country=v=>/^[A-Z]{2}$/.test(String(v||''))?v:'';
const link=v=>{const u=text(v,300);return/^https:\/\/[^\s"'<>]+$/.test(u)?u:'';};
const mail=v=>{const m=text(v,120);return/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(m)?m:'';};
const fail=(res,status,error)=>res.status(status).json({ok:false,error});
const read=async path=>(await db().ref(path).once('value')).val();

async function requireAuth(req,res,next){
  try{
    const h=req.headers.authorization||'';
    if(!h.startsWith('Bearer '))return fail(res,401,'authentication_required');
    const d=await admin.auth().verifyIdToken(h.substring(7),true);
    req.uid=d.uid;req.email=d.email||'';
    req.owner=ADMIN_UIDS.includes(d.uid)||(d.email_verified===true&&ADMIN_EMAILS.includes(String(d.email||'').toLowerCase()));next();
  }catch(e){return fail(res,401,'invalid_token');}
}
const hits=new Map();
const limit=(name,max)=>(req,res,next)=>{
  const k=name+req.uid,t=Date.now(),a=(hits.get(k)||[]).filter(x=>t-x<60000);
  if(a.length>=max)return fail(res,429,'too_many_requests');
  a.push(t);hits.set(k,a);next();
};
const run=fn=>(req,res)=>fn(req,res).catch(e=>{console.error('Jobs error:',e.message);fail(res,500,'fetch_failed');});
const tell=(to,from,name,message)=>db().ref('/notifications/'+to).push({type:'jobs',senderId:from,senderName:name,message,time:Date.now()}).catch(()=>{});

const live=c=>!!c&&c.status==='approved'&&(c.paidUntil||0)>Date.now();
const match=(need,have)=>{
  if(!need||!need.length)return 0;
  const mine=(have||[]).map(norm);
  return Math.round(100*need.filter(n=>mine.some(m=>m===norm(n))).length/need.length);
};
const prices=async()=>{
  const r=await getRates(),per=r.XAF/(r.USD||1);
  return Object.entries(PLANS).map(([id,p])=>({id,name:p.name,jobs:p.jobs,usdMonth:p.month,usdYear:p.year,month:Math.ceil(p.month*per),year:Math.ceil(p.year*per)}));
};
const companyCard=(id,c)=>({id,name:c.name,country:c.country,city:c.city,industry:c.industry,website:c.website||'',about:c.about||''});
const jobCard=(id,j,c,have)=>({id,title:j.title,type:j.type,country:j.country,city:j.city,remote:!!j.remote,entry:!!j.entry,skills:j.skills||[],currency:j.currency,min:j.min,max:j.max,per:j.per,createdAt:j.createdAt,company:c?c.name:'',companyId:j.company,match:match(j.skills,have)});

router.get('/me',requireAuth,run(async(req,res)=>{
  const profile=await read('/work/people/'+req.uid),c=await read('/work/companies/'+req.uid);
  let company=null;
  if(c){
    const open=Object.values(await read('/work/jobs')||{}).filter(j=>j.company===req.uid&&j.open).length;
    company={...companyCard(req.uid,c),regNumber:c.regNumber,email:c.email,phone:c.phone||'',status:c.status,plan:c.plan||'',paidUntil:c.paidUntil||0,openJobs:open};
  }
  res.json({ok:true,profile,company,owner:req.owner,plans:await prices(),pay:(await store.payState(req.owner)).open,types:TYPES});
}));

router.post('/profile',requireAuth,limit('profile',10),run(async(req,res)=>{
  const b=req.body||{};
  const profile={name:text(b.name,60),headline:text(b.headline,90),country:country(b.country),city:text(b.city,60),skills:skills(b.skills),languages:text(b.languages,120),about:text(b.about,1500),cv:link(b.cv),updatedAt:Date.now()};
  if(!profile.name||!profile.headline||!profile.country||!profile.skills.length)return fail(res,400,'fill_all_fields');
  await db().ref('/work/people/'+req.uid).set(profile);
  res.json({ok:true});
}));

router.get('/search',requireAuth,limit('search',40),run(async(req,res)=>{
  const q=norm(req.query.q),where=country(req.query.country),type=String(req.query.type||'');
  const remote=req.query.remote==='1',entry=req.query.entry==='1';
  const companies=await read('/work/companies')||{},have=(await read('/work/people/'+req.uid+'/skills'))||[];
  const list=Object.entries(await read('/work/jobs')||{}).filter(([,j])=>{
    const c=companies[j.company];
    if(!j.open||!live(c))return false;
    if(where&&j.country!==where&&!j.remote)return false;
    if(type&&j.type!==type)return false;
    if(remote&&!j.remote)return false;
    if(entry&&!j.entry)return false;
    return!q||norm([j.title,j.city,c.name,c.industry,(j.skills||[]).join(' ')].join(' ')).includes(q);
  }).map(([id,j])=>jobCard(id,j,companies[j.company],have));
  list.sort((a,b)=>b.match-a.match||b.createdAt-a.createdAt);
  res.json({ok:true,list:list.slice(0,60),total:list.length});
}));

router.get('/job',requireAuth,run(async(req,res)=>{
  const id=String(req.query.id||'');
  if(!ID_RE.test(id))return fail(res,400,'invalid_request');
  const j=await read('/work/jobs/'+id);
  if(!j)return fail(res,404,'not_found');
  const c=await read('/work/companies/'+j.company),mine=await read('/work/apps/'+id+'_'+req.uid);
  if((!j.open||!live(c))&&!mine&&j.company!==req.uid&&!req.owner)return fail(res,404,'not_found');
  const have=(await read('/work/people/'+req.uid+'/skills'))||[];
  res.json({ok:true,job:{...jobCard(id,j,c,have),description:j.description,open:!!j.open&&live(c),about:c.about||'',website:c.website||'',mine:j.company===req.uid},applied:mine?mine.status:''});
}));

router.post('/apply',requireAuth,limit('apply',10),run(async(req,res)=>{
  const id=String(req.body.jobId||'');
  if(!ID_RE.test(id))return fail(res,400,'invalid_request');
  const j=await read('/work/jobs/'+id),c=j&&await read('/work/companies/'+j.company);
  if(!j||!j.open||!live(c)||j.company===req.uid)return fail(res,404,'not_found');
  const profile=await read('/work/people/'+req.uid);
  if(!profile)return fail(res,409,'no_profile');
  const ref=db().ref('/work/apps/'+id+'_'+req.uid);
  if((await ref.once('value')).val())return fail(res,409,'already_applied');
  await ref.set({job:id,company:j.company,user:req.uid,title:j.title,companyName:c.name,note:text(req.body.note,1000),email:req.email,profile,status:'sent',message:'',createdAt:Date.now(),updatedAt:Date.now()});
  await tell(j.company,req.uid,profile.name,'New application: '+j.title);
  res.json({ok:true});
}));

router.get('/applications',requireAuth,run(async(req,res)=>{
  const list=Object.entries(await read('/work/apps')||{}).filter(([,a])=>a.user===req.uid)
    .map(([id,a])=>({id,job:a.job,title:a.title,company:a.companyName,status:a.status,message:a.message||'',createdAt:a.createdAt,updatedAt:a.updatedAt}));
  list.sort((a,b)=>b.updatedAt-a.updatedAt);
  res.json({ok:true,list});
}));
router.post('/withdraw',requireAuth,limit('withdraw',10),run(async(req,res)=>{
  const id=String(req.body.id||'');
  const a=ID_RE.test(id)?await read('/work/apps/'+id):null;
  if(!a||a.user!==req.uid)return fail(res,404,'not_found');
  await db().ref('/work/apps/'+id).remove();
  res.json({ok:true});
}));

router.post('/company',requireAuth,limit('company',5),run(async(req,res)=>{
  const b=req.body||{};
  const next={name:text(b.name,80),country:country(b.country),city:text(b.city,60),industry:text(b.industry,60),website:link(b.website),regNumber:text(b.regNumber,60),email:mail(b.email),phone:text(b.phone,25),about:text(b.about,1500)};
  if(!next.name||!next.country||!next.city||!next.industry||!next.regNumber||!next.email||!next.about)return fail(res,400,'fill_all_fields');
  const ref=db().ref('/work/companies/'+req.uid),old=(await ref.once('value')).val();
  const changed=!old||['name','country','regNumber','website','email'].some(k=>(old[k]||'')!==next[k]);
  next.status=!old?'pending':old.status==='suspended'?'suspended':changed?'pending':old.status;
  next.createdAt=old&&old.createdAt||Date.now();
  await ref.update(next);
  res.json({ok:true,status:next.status});
}));

router.post('/subscribe',requireAuth,limit('subscribe',5),run(async(req,res)=>{
  const {plan,period,requestId}=req.body||{};
  if(!Object.hasOwn(PLANS,plan)||!['month','year'].includes(period)||!/^[A-Za-z0-9_-]{8,64}$/.test(String(requestId||''))||req.uid===store.PLATFORM_UID)return fail(res,400,'invalid_request');
  if(!(await store.payState(req.owner)).open)return fail(res,403,'pay_closed');
  const ref=db().ref('/work/companies/'+req.uid),c=(await ref.once('value')).val();
  if(!c||c.status!=='approved')return fail(res,403,'not_approved');
  if((c.payments||{})[requestId])return res.json({ok:true});
  const active=(c.paidUntil||0)>Date.now()&&PLANS[c.plan];
  if(active&&PLANS[plan].month<PLANS[c.plan].month)return fail(res,409,'lower_plan');
  const bad=await store.checkPin(req.uid,String(req.body.pin||''));
  if(bad)return fail(res,403,bad);
  const price=(await prices()).find(p=>p.id===plan)[period],key='jp_'+requestId;
  try{await store.walletChange(req.uid,key,-price,'jobs_plan','Esar Jobs '+PLANS[plan].name+' plan');}
  catch(e){if(e.message==='insufficient_balance')return fail(res,402,'insufficient_balance');throw e;}
  await store.walletChange(store.PLATFORM_UID,key+'_'+req.uid,price,'jobs_income','Jobs plan from '+c.name);
  await ref.transaction(v=>{
    if(!v||(v.payments||{})[requestId])return v;
    extend(v,plan,(period==='year'?365:30)*DAY);
    v.payments={...v.payments,[requestId]:{plan,period,price,at:Date.now()}};
    return v;
  });
  await tell(store.PLATFORM_UID,req.uid,c.name,'Paid the '+PLANS[plan].name+' plan');
  res.json({ok:true});
}));
function extend(c,plan,length){
  const now=Date.now();
  let left=Math.max(0,(c.paidUntil||0)-now);
  if(left&&PLANS[c.plan]&&c.plan!==plan)left=Math.floor(left*PLANS[c.plan].month/PLANS[plan].month);
  c.plan=plan;c.paidUntil=now+left+length;
}

router.post('/post',requireAuth,limit('post',10),run(async(req,res)=>{
  const c=await read('/work/companies/'+req.uid);
  if(!c||c.status!=='approved')return fail(res,403,'not_approved');
  if(!live(c))return fail(res,402,'no_plan');
  const open=Object.values(await read('/work/jobs')||{}).filter(j=>j.company===req.uid&&j.open).length;
  if(open>=(PLANS[c.plan]||PLANS.starter).jobs)return fail(res,409,'plan_full');
  const b=req.body||{},amount=v=>Math.max(0,Math.min(1e9,Math.round(Number(v)||0)));
  const job={company:req.uid,title:text(b.title,90),description:text(b.description,4000),skills:skills(b.skills),type:TYPES.includes(b.type)?b.type:'',country:country(b.country),city:text(b.city,60),
    remote:b.remote===true,entry:b.entry===true,currency:/^[A-Z]{3}$/.test(String(b.currency||''))?b.currency:'USD',min:amount(b.min),max:amount(b.max),per:['hour','day','month','year'].includes(b.per)?b.per:'month',open:true,createdAt:Date.now()};
  if(!job.title||!job.description||!job.type||!job.country||!job.skills.length||!job.min)return fail(res,400,'fill_all_fields');
  if(job.max&&job.max<job.min)job.max=0;
  await db().ref('/work/jobs').push(job);
  res.json({ok:true});
}));
router.post('/close',requireAuth,limit('close',20),run(async(req,res)=>{
  const id=String(req.body.id||'');
  const j=ID_RE.test(id)?await read('/work/jobs/'+id):null;
  if(!j||j.company!==req.uid)return fail(res,404,'not_found');
  await db().ref('/work/jobs/'+id+'/open').set(false);
  res.json({ok:true});
}));

router.get('/desk',requireAuth,run(async(req,res)=>{
  const apps=Object.values(await read('/work/apps')||{}).filter(a=>a.company===req.uid);
  const list=Object.entries(await read('/work/jobs')||{}).filter(([,j])=>j.company===req.uid)
    .map(([id,j])=>({id,title:j.title,open:!!j.open,createdAt:j.createdAt,applicants:apps.filter(a=>a.job===id).length,waiting:apps.filter(a=>a.job===id&&a.status==='sent').length}));
  list.sort((a,b)=>b.open-a.open||b.createdAt-a.createdAt);
  res.json({ok:true,list});
}));

router.get('/applicants',requireAuth,run(async(req,res)=>{
  const id=String(req.query.job||'');
  const j=ID_RE.test(id)?await read('/work/jobs/'+id):null;
  if(!j||j.company!==req.uid)return fail(res,404,'not_found');
  if(!live(await read('/work/companies/'+req.uid)))return fail(res,402,'no_plan');
  const list=[];
  for(const [appId,a] of Object.entries(await read('/work/apps')||{})){
    if(a.job!==id)continue;
    if(a.status==='sent'){await db().ref('/work/apps/'+appId).update({status:'viewed',updatedAt:Date.now()});a.status='viewed';}
    list.push({id:appId,user:a.user,email:a.email,note:a.note,status:a.status,message:a.message||'',createdAt:a.createdAt,profile:a.profile,match:match(j.skills,a.profile.skills)});
  }
  list.sort((a,b)=>b.match-a.match||a.createdAt-b.createdAt);
  res.json({ok:true,title:j.title,list});
}));

router.post('/status',requireAuth,limit('status',40),run(async(req,res)=>{
  const id=String(req.body.id||''),status=req.body.status;
  if(!ID_RE.test(id)||!['shortlisted','interview','hired','declined'].includes(status))return fail(res,400,'invalid_request');
  const a=await read('/work/apps/'+id);
  if(!a||a.company!==req.uid)return fail(res,404,'not_found');
  await db().ref('/work/apps/'+id).update({status,message:text(req.body.message,600),updatedAt:Date.now()});
  await tell(a.user,req.uid,a.companyName,a.title+': '+status);
  res.json({ok:true});
}));

router.post('/report',requireAuth,limit('report',5),run(async(req,res)=>{
  const id=String(req.body.jobId||''),why=text(req.body.text,400);
  const j=ID_RE.test(id)?await read('/work/jobs/'+id):null;
  if(!j||!why)return fail(res,400,'fill_all_fields');
  await db().ref('/work/companies/'+j.company+'/reports/'+req.uid).set({text:j.title+': '+why,at:Date.now()});
  res.json({ok:true});
}));

router.get('/admin',requireAuth,run(async(req,res)=>{
  if(!req.owner)return fail(res,403,'owner_only');
  const order={pending:0,approved:1,rejected:2,suspended:3};
  const list=Object.entries(await read('/work/companies')||{}).map(([id,c])=>({...companyCard(id,c),regNumber:c.regNumber,email:c.email,phone:c.phone||'',status:c.status,plan:c.plan||'',paidUntil:c.paidUntil||0,reports:Object.values(c.reports||{}).map(r=>r.text)}));
  list.sort((a,b)=>order[a.status]-order[b.status]||b.reports.length-a.reports.length);
  res.json({ok:true,list,people:Object.keys(await read('/work/people')||{}).length,jobs:Object.values(await read('/work/jobs')||{}).filter(j=>j.open).length});
}));
router.post('/admin',requireAuth,run(async(req,res)=>{
  if(!req.owner)return fail(res,403,'owner_only');
  const id=String(req.body.id||''),action=req.body.action;
  const status={approve:'approved',reject:'rejected',suspend:'suspended'}[action];
  if(!ID_RE.test(id)||!(status||action==='clear'||action==='grant'))return fail(res,400,'invalid_request');
  const ref=db().ref('/work/companies/'+id),c=(await ref.once('value')).val();
  if(!c)return fail(res,404,'not_found');
  if(action==='clear')await ref.child('reports').remove();
  else if(action==='grant'){
    if(!Object.hasOwn(PLANS,req.body.plan)||c.status!=='approved')return fail(res,400,'invalid_request');
    const next={...c};extend(next,req.body.plan,30*DAY);
    await ref.update({plan:next.plan,paidUntil:next.paidUntil});
    await tell(id,req.uid,'Esar Jobs','Your '+PLANS[next.plan].name+' plan is active for 30 days');
  }else{
    await ref.update({status});
    await tell(id,req.uid,'Esar Jobs',c.name+': '+status);
  }
  res.json({ok:true});
}));
module.exports=router;
