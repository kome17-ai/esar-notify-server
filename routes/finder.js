const express=require('express');
const router=express.Router();
const admin=require('firebase-admin');
const crypto=require('crypto');
const db=()=>admin.database();
const ADMIN_UIDS=String(process.env.ADMIN_UIDS||'').split(',').map(x=>x.trim()).filter(Boolean);
const ADMIN_EMAILS=String('komesamuelkwelle@gmail.com,komesammuel@gmail.com,'+(process.env.ADMIN_EMAILS||'')).toLowerCase().split(',').map(x=>x.trim());
const BLOOD=['O-','O+','A-','A+','B-','B+','AB-','AB+'];
const DAY=86400000;
const ID_RE=/^[A-Za-z0-9_-]{1,128}$/;
const text=(v,max)=>String(v==null?'':v).replace(/[\u0000-\u001f]+/g,' ').trim().slice(0,max);
const phone=v=>{const p=String(v||'').replace(/[\s().-]/g,'');return/^\+?\d{8,15}$/.test(p)?p:'';};
const norm=v=>String(v||'').normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLowerCase().trim();
const fail=(res,status,error)=>res.status(status).json({ok:false,error});
const read=async path=>(await db().ref(path).once('value')).val();

async function requireAuth(req,res,next){
  try{
    const h=req.headers.authorization||'';
    if(!h.startsWith('Bearer '))return fail(res,401,'authentication_required');
    const d=await admin.auth().verifyIdToken(h.substring(7),true);
    req.uid=d.uid;
    req.owner=ADMIN_UIDS.includes(d.uid)||(d.email_verified===true&&ADMIN_EMAILS.includes(String(d.email||'').toLowerCase()));next();
  }catch(e){return fail(res,401,'invalid_token');}
}
const hits=new Map();
const limit=(name,max,span=60000)=>(req,res,next)=>{
  const k=name+req.uid,t=Date.now(),a=(hits.get(k)||[]).filter(x=>t-x<span);
  if(a.length>=max)return fail(res,429,'too_many_requests');
  a.push(t);hits.set(k,a);next();
};
const run=fn=>(req,res)=>fn(req,res).catch(e=>{console.error('Finder error:',e.message);fail(res,500,'fetch_failed');});
const tell=(to,from,name,message)=>db().ref('/notifications/'+to).push({type:'finder',senderId:from,senderName:name,message,time:Date.now()}).catch(()=>{});
const nameOf=async uid=>{const u=await read('/users/'+uid)||{};return text(u.fullname||u.profileName||u.username||'Esar user',60);};

const stockList=p=>Object.entries(p.stock||{}).map(([id,i])=>({id,name:i.name,inStock:!!i.inStock,price:i.price||0,confirmedAt:i.confirmedAt||0,fresh:Date.now()-(i.confirmedAt||0)<DAY}));
function trust(p){
  if(p.status!=='approved')return 0;
  const items=stockList(p),fresh=items.length?items.filter(i=>i.fresh).length/items.length:0;
  const weeks=Math.min(10,Math.floor((Date.now()-(p.verifiedAt||Date.now()))/(7*DAY)));
  return Math.max(0,Math.min(100,60+Math.round(30*fresh)+weeks-15*Object.keys(p.reports||{}).length));
}
const card=(id,p,items)=>({id,name:p.name,town:p.town,address:p.address,phone:p.phone,whatsapp:p.whatsapp||'',lat:p.lat||0,lng:p.lng||0,trust:trust(p),items});

router.get('/search',requireAuth,limit('search',40),run(async(req,res)=>{
  const q=norm(req.query.q),town=norm(req.query.town);
  const all=await read('/finder/pharmacies')||{};
  const list=[];
  for(const [id,p] of Object.entries(all)){
    if(p.status!=='approved')continue;
    if(town&&!norm(p.town).includes(town))continue;
    const items=stockList(p).filter(i=>!q||norm(i.name).includes(q));
    if(q&&!items.length)continue;
    list.push(card(id,p,items.slice(0,q?10:6)));
  }
  const rank=c=>c.items.some(i=>i.inStock&&i.fresh)?2:c.items.some(i=>i.inStock)?1:0;
  list.sort((a,b)=>rank(b)-rank(a)||b.trust-a.trust);
  res.json({ok:true,list:list.slice(0,50),owner:req.owner});
}));

router.get('/mine',requireAuth,run(async(req,res)=>{
  const p=await read('/finder/pharmacies/'+req.uid);
  res.json({ok:true,pharmacy:p?{...card(req.uid,p,stockList(p).sort((a,b)=>a.name.localeCompare(b.name))),status:p.status,licence:p.licence}:null,owner:req.owner});
}));

router.post('/pharmacy',requireAuth,limit('pharmacy',5),run(async(req,res)=>{
  const b=req.body||{};
  const next={name:text(b.name,80),town:text(b.town,40),address:text(b.address,140),phone:phone(b.phone),whatsapp:phone(b.whatsapp),licence:text(b.licence,60)};
  if(!next.name||!next.town||!next.address||!next.phone||!next.licence)return fail(res,400,'fill_all_fields');
  const lat=Number(b.lat),lng=Number(b.lng);
  if(Number.isFinite(lat)&&Number.isFinite(lng)&&Math.abs(lat)<=90&&Math.abs(lng)<=180&&(lat||lng)){next.lat=lat;next.lng=lng;}
  const ref=db().ref('/finder/pharmacies/'+req.uid),old=(await ref.once('value')).val();
  const changed=!old||['name','town','address','phone','whatsapp','licence'].some(k=>(old[k]||'')!==next[k]);
  next.status=!old?'pending':old.status==='suspended'?'suspended':changed?'pending':old.status;
  next.createdAt=old&&old.createdAt||Date.now();
  await ref.update(next);
  res.json({ok:true,status:next.status});
}));

router.post('/stock',requireAuth,limit('stock',60),run(async(req,res)=>{
  const ref=db().ref('/finder/pharmacies/'+req.uid),p=(await ref.once('value')).val();
  if(!p)return fail(res,404,'no_pharmacy');
  const b=req.body||{},name=text(b.name,80),price=Math.max(0,Math.min(10000000,Math.round(Number(b.price)||0)));
  if(!name)return fail(res,400,'fill_all_fields');
  const id=crypto.createHash('sha256').update(norm(name)).digest('hex').slice(0,20);
  if(!(p.stock||{})[id]&&Object.keys(p.stock||{}).length>=500)return fail(res,400,'list_full');
  await ref.child('stock/'+id).set({name,price,inStock:b.inStock===true,confirmedAt:Date.now()});
  res.json({ok:true});
}));
router.post('/stock/delete',requireAuth,limit('stockdel',60),run(async(req,res)=>{
  const id=String(req.body.id||'');
  if(!ID_RE.test(id))return fail(res,400,'invalid_request');
  await db().ref('/finder/pharmacies/'+req.uid+'/stock/'+id).remove();
  res.json({ok:true});
}));
router.post('/confirm',requireAuth,limit('confirm',5),run(async(req,res)=>{
  const p=await read('/finder/pharmacies/'+req.uid);
  if(!p)return fail(res,404,'no_pharmacy');
  const change={},now=Date.now();
  for(const id of Object.keys(p.stock||{}))change['stock/'+id+'/confirmedAt']=now;
  if(Object.keys(change).length)await db().ref('/finder/pharmacies/'+req.uid).update(change);
  res.json({ok:true});
}));

router.post('/report',requireAuth,limit('report',5,DAY),run(async(req,res)=>{
  const id=String(req.body.id||''),why=text(req.body.text,400);
  if(!ID_RE.test(id)||!why)return fail(res,400,'fill_all_fields');
  if(id===req.uid||!(await read('/finder/pharmacies/'+id+'/status')))return fail(res,404,'not_found');
  await db().ref('/finder/pharmacies/'+id+'/reports/'+req.uid).set({text:why,at:Date.now()});
  res.json({ok:true});
}));

router.get('/admin',requireAuth,run(async(req,res)=>{
  if(!req.owner)return fail(res,403,'owner_only');
  const all=await read('/finder/pharmacies')||{};
  const order={pending:0,approved:1,rejected:2,suspended:3};
  const list=Object.entries(all).map(([id,p])=>({...card(id,p,[]),status:p.status,licence:p.licence,reports:Object.values(p.reports||{}).map(r=>r.text)}));
  list.sort((a,b)=>order[a.status]-order[b.status]||b.reports.length-a.reports.length);
  res.json({ok:true,list});
}));
router.post('/admin',requireAuth,run(async(req,res)=>{
  if(!req.owner)return fail(res,403,'owner_only');
  const id=String(req.body.id||''),action=req.body.action;
  const status={approve:'approved',reject:'rejected',suspend:'suspended'}[action];
  if(!ID_RE.test(id)||!(status||action==='clear'))return fail(res,400,'invalid_request');
  const ref=db().ref('/finder/pharmacies/'+id),p=(await ref.once('value')).val();
  if(!p)return fail(res,404,'not_found');
  if(action==='clear')await ref.child('reports').remove();
  else{
    await ref.update({status,...(status==='approved'?{verifiedAt:p.verifiedAt||Date.now()}:{})});
    await tell(id,req.uid,'Esar',p.name+': '+status);
  }
  res.json({ok:true});
}));

const openRequest=r=>r.status==='waiting'&&Date.now()-r.createdAt<3*DAY;
const requestsBy=async(field,value)=>Object.fromEntries(Object.entries(await read('/finder/requests')||{}).filter(([,r])=>r[field]===value));

router.get('/blood',requireAuth,run(async(req,res)=>{
  const me=await read('/finder/donors/'+req.uid);
  const got=Object.entries(await requestsBy('donor',req.uid)).filter(([,r])=>openRequest(r)||r.status==='accepted')
    .map(([id,r])=>({id,name:r.fromName,phone:r.phone,note:r.note,status:r.status,createdAt:r.createdAt}));
  const sent=[];
  for(const [id,r] of Object.entries(await requestsBy('from',req.uid))){
    const d=r.status==='accepted'?await read('/finder/donors/'+r.donor):null;
    const status=r.status==='waiting'&&!openRequest(r)?'expired':r.status;
    sent.push({id,bloodType:r.bloodType,town:r.town,status,createdAt:r.createdAt,...(d?{name:d.name,phone:d.phone}:{})});
  }
  const newest=(a,b)=>b.createdAt-a.createdAt;
  res.json({ok:true,me:me?{bloodType:me.bloodType,town:me.town,phone:me.phone,available:!!me.available}:null,got:got.sort(newest),sent:sent.sort(newest).slice(0,20)});
}));

router.post('/donor',requireAuth,limit('donor',6),run(async(req,res)=>{
  const b=req.body||{},ref=db().ref('/finder/donors/'+req.uid);
  if(b.remove===true){
    await ref.remove();
    for(const id of Object.keys(await requestsBy('donor',req.uid)))await db().ref('/finder/requests/'+id).remove();
    return res.json({ok:true});
  }
  const bloodType=BLOOD.includes(b.bloodType)?b.bloodType:'',town=text(b.town,40),tel=phone(b.phone);
  if(!bloodType||!town||!tel)return fail(res,400,'fill_all_fields');
  if(b.adult!==true||b.consent!==true)return fail(res,400,'consent_needed');
  const old=(await ref.once('value')).val();
  await ref.set({key:old&&old.key||crypto.randomBytes(12).toString('hex'),bloodType,town,phone:tel,name:await nameOf(req.uid),available:b.available!==false,consentAt:Date.now()});
  res.json({ok:true});
}));

router.get('/donors',requireAuth,limit('donors',20),run(async(req,res)=>{
  const type=String(req.query.type||''),town=norm(req.query.town);
  if(!BLOOD.includes(type)||!town)return fail(res,400,'fill_all_fields');
  const all=await read('/finder/donors')||{};
  const list=Object.entries(all).filter(([uid,d])=>uid!==req.uid&&d.available&&d.bloodType===type&&norm(d.town).includes(town))
    .map(([,d])=>({key:d.key,bloodType:d.bloodType,town:d.town})).sort(()=>Math.random()-0.5).slice(0,20);
  res.json({ok:true,list});
}));

router.post('/blood/request',requireAuth,limit('bloodreq',5,DAY),run(async(req,res)=>{
  const key=String(req.body.key||''),note=text(req.body.note,300),tel=phone(req.body.phone);
  if(!ID_RE.test(key)||!note||!tel)return fail(res,400,'fill_all_fields');
  const found=Object.entries(await read('/finder/donors')||{}).find(([,d])=>d.key===key);
  if(!found||!found[1].available||found[0]===req.uid)return fail(res,404,'not_found');
  const [donor,d]=found;
  if(Object.values(await requestsBy('from',req.uid)).some(r=>r.donor===donor&&openRequest(r)))return fail(res,409,'already_asked');
  const fromName=await nameOf(req.uid);
  await db().ref('/finder/requests').push({from:req.uid,fromName,donor,phone:tel,note,bloodType:d.bloodType,town:d.town,status:'waiting',createdAt:Date.now()});
  await tell(donor,req.uid,fromName,'Blood request: '+d.bloodType+' in '+d.town);
  res.json({ok:true});
}));

router.post('/blood/answer',requireAuth,limit('answer',20),run(async(req,res)=>{
  const id=String(req.body.id||'');
  if(!ID_RE.test(id))return fail(res,400,'invalid_request');
  const ref=db().ref('/finder/requests/'+id),r=(await ref.once('value')).val();
  if(!r||r.donor!==req.uid||!openRequest(r))return fail(res,404,'not_found');
  const status=req.body.accept===true?'accepted':'declined';
  await ref.update({status,answeredAt:Date.now()});
  await tell(r.from,req.uid,'Esar',status==='accepted'?'A donor accepted your blood request':'A donor could not help this time');
  res.json({ok:true});
}));

router.get('/passport',requireAuth,limit('passport',30),run(async(req,res)=>{
  const uid=String(req.query.uid||req.uid);
  if(!ID_RE.test(uid))return fail(res,400,'invalid_request');
  const account=await admin.auth().getUser(uid).catch(()=>null);
  if(!account)return fail(res,404,'not_found');
  const u=await read('/users/'+uid)||{},p=await read('/finder/pharmacies/'+uid);
  const since=Date.parse(account.metadata.creationTime)||Date.now(),months=Math.floor((Date.now()-since)/(30*DAY));
  const items=[
    {label:'Email verified',points:account.emailVerified?25:0,max:25},
    {label:'Phone number added',points:u.phone?10:0,max:10},
    {label:'Time on Esar',points:Math.min(35,months*3),max:35},
    {label:'Verified pharmacy',points:p&&p.status==='approved'?30:0,max:30}];
  res.json({ok:true,name:await nameOf(uid),since,score:items.reduce((n,i)=>n+i.points,0),items});
}));

module.exports=router;
