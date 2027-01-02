const express=require('express');
const router=express.Router();
const admin=require('firebase-admin');
const crypto=require('crypto');
const store=require('./store');
const FEE=Math.min(0.5,Math.max(0,process.env.FINDER_FEE===undefined?0.05:Number(process.env.FINDER_FEE)||0));
const FEATURE_PRICE=Math.max(1,Math.round(Number(process.env.FINDER_FEATURE_PRICE)||5000));
const HOUR=3600000;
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
const card=(id,p,items)=>({id,name:p.name,town:p.town,address:p.address,phone:p.phone,whatsapp:p.whatsapp||'',lat:p.lat||0,lng:p.lng||0,trust:trust(p),featured:(p.featuredUntil||0)>Date.now(),items});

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
  list.sort((a,b)=>rank(b)-rank(a)||b.featured-a.featured||b.trust-a.trust);
  res.json({ok:true,list:list.slice(0,50),owner:req.owner,pay:(await store.payState(req.owner)).open});
}));

router.get('/mine',requireAuth,run(async(req,res)=>{
  const p=await read('/finder/pharmacies/'+req.uid);
  res.json({ok:true,pharmacy:p?{...card(req.uid,p,stockList(p).sort((a,b)=>a.name.localeCompare(b.name))),status:p.status,licence:p.licence,featuredUntil:p.featuredUntil||0}:null,owner:req.owner,
    pay:(await store.payState(req.owner)).open,featurePrice:FEATURE_PRICE,fee:FEE,whatsappBot:String(process.env.WHATSAPP_NUMBER||'').replace(/\D/g,'')});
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

async function setStock(uid,rawName,rawPrice,inStock){
  const ref=db().ref('/finder/pharmacies/'+uid),p=(await ref.once('value')).val(),name=text(rawName,80);
  if(!p||!name)return'';
  const id=crypto.createHash('sha256').update(norm(name)).digest('hex').slice(0,20),old=(p.stock||{})[id];
  if(!old&&Object.keys(p.stock||{}).length>=500)return'';
  const price=rawPrice===undefined?old&&old.price||0:Math.max(0,Math.min(10000000,Math.round(Number(rawPrice)||0)));
  await ref.child('stock/'+id).set({name,price,inStock,confirmedAt:Date.now()});
  return name;
}
async function confirmAll(uid){
  const p=await read('/finder/pharmacies/'+uid);
  if(!p)return false;
  const change={},now=Date.now();
  for(const id of Object.keys(p.stock||{}))change['stock/'+id+'/confirmedAt']=now;
  if(Object.keys(change).length)await db().ref('/finder/pharmacies/'+uid).update(change);
  return true;
}
router.post('/stock',requireAuth,limit('stock',60),run(async(req,res)=>{
  const b=req.body||{};
  if(!(await read('/finder/pharmacies/'+req.uid)))return fail(res,404,'no_pharmacy');
  if(!(await setStock(req.uid,b.name,b.price,b.inStock===true)))return fail(res,400,'fill_all_fields');
  res.json({ok:true});
}));
router.post('/stock/delete',requireAuth,limit('stockdel',60),run(async(req,res)=>{
  const id=String(req.body.id||'');
  if(!ID_RE.test(id))return fail(res,400,'invalid_request');
  await db().ref('/finder/pharmacies/'+req.uid+'/stock/'+id).remove();
  res.json({ok:true});
}));
router.post('/confirm',requireAuth,limit('confirm',5),run(async(req,res)=>{
  if(!(await confirmAll(req.uid)))return fail(res,404,'no_pharmacy');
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

const reqOk=v=>/^[A-Za-z0-9_-]{8,64}$/.test(String(v||''));
async function pinOk(req,res){
  const bad=await store.checkPin(req.uid,String(req.body.pin||''));
  if(bad)fail(res,403,bad);
  return!bad;
}
const platform=(key,amount,type,description)=>amount>0?store.walletChange(store.PLATFORM_UID,key,amount,type,description):null;

router.post('/feature',requireAuth,limit('feature',5),run(async(req,res)=>{
  if(!(await store.payState(req.owner)).open)return fail(res,403,'pay_closed');
  const ref=db().ref('/finder/pharmacies/'+req.uid),p=(await ref.once('value')).val();
  if(!p||p.status!=='approved'||req.uid===store.PLATFORM_UID)return fail(res,403,'not_approved');
  if(!reqOk(req.body.requestId))return fail(res,400,'invalid_request');
  const key='ff_'+req.body.requestId;
  if(!(p.featureKeys||{})[key]){
    if(!(await pinOk(req,res)))return;
    try{await store.walletChange(req.uid,key,-FEATURE_PRICE,'finder_feature','Featured pharmacy, 30 days');}
    catch(e){if(e.message==='insufficient_balance')return fail(res,402,'insufficient_balance');throw e;}
    await platform(key+'_'+req.uid,FEATURE_PRICE,'finder_income','Featured pharmacy '+p.name);
    await ref.transaction(v=>{
      if(!v||(v.featureKeys||{})[key])return v;
      v.featureKeys={...v.featureKeys,[key]:true};
      v.featuredUntil=Math.max(Date.now(),v.featuredUntil||0)+30*DAY;
      return v;
    });
  }
  res.json({ok:true});
}));

const orderRef=id=>db().ref('/finder/orders/'+id);
async function move(id,from,to,more){
  const r=await orderRef(id).transaction(o=>{
    if(!o)return o;
    if(!from.includes(o.status))return;
    return{...o,...more,status:to};
  });
  const o=r.snapshot.val();
  return r.committed&&o&&o.status===to?o:null;
}
async function refund(id,from,reason){
  const o=await move(id,[...from,'refunding'],'refunding',{reason});
  if(!o)return false;
  await store.walletChange(o.buyer,'fo_'+id+'_back',o.amount,'finder_refund','Refund: '+o.item);
  await orderRef(id).update({status:'refunded'});
  await tell(o.buyer,o.pharmacy,o.pharmacyName,'Your money for '+o.item+' is back in EsarPay');
  return true;
}
async function sweep(){
  const all=await read('/finder/orders')||{},now=Date.now();
  for(const [id,o] of Object.entries(all)){
    try{
      if(o.status==='refunding')await refund(id,[],o.reason);
      else if(o.status==='waiting'&&now-o.createdAt>24*HOUR)await refund(id,['waiting'],'expired');
      else if(o.status==='accepted'&&now-o.acceptedAt>48*HOUR)await refund(id,['accepted'],'expired');
      else if(o.status==='paying'&&now-o.createdAt>600000){
        if(await read('/users/'+o.buyer+'/esarPay/marketplaceLedger/fo_'+id))await move(id,['paying'],'waiting');
        else await orderRef(id).remove();
      }
    }catch(e){console.error('Finder order error:',id,e.message);}
  }
}
setInterval(()=>sweep().catch(e=>console.error('Finder sweep:',e.message)),HOUR).unref();

router.post('/order',requireAuth,limit('order',8),run(async(req,res)=>{
  const b=req.body||{},shop=String(b.pharmacyId||''),itemId=String(b.itemId||''),qty=Math.floor(Number(b.qty));
  if(!ID_RE.test(shop)||!ID_RE.test(itemId)||!(qty>=1&&qty<=20)||!reqOk(b.requestId))return fail(res,400,'invalid_request');
  if(!(await store.payState(req.owner)).open)return fail(res,403,'pay_closed');
  const id=crypto.createHash('sha256').update(req.uid+':'+b.requestId).digest('hex').slice(0,24);
  if(await read('/finder/orders/'+id))return res.json({ok:true});
  const p=await read('/finder/pharmacies/'+shop),i=p&&(p.stock||{})[itemId];
  if(!p||p.status!=='approved'||shop===req.uid||req.uid===store.PLATFORM_UID)return fail(res,404,'not_found');
  if(!i||!i.inStock||!i.price||Date.now()-i.confirmedAt>=DAY)return fail(res,409,'not_available');
  if(!(await pinOk(req,res)))return;
  const amount=i.price*qty,buyerName=await nameOf(req.uid);
  await orderRef(id).set({buyer:req.uid,buyerName,pharmacy:shop,pharmacyName:p.name,item:i.name,qty,amount,fee:Math.round(amount*FEE),status:'paying',code:String(crypto.randomInt(100000,1000000)),tries:0,createdAt:Date.now()});
  try{await store.walletChange(req.uid,'fo_'+id,-amount,'finder_order','Reserved: '+i.name+' at '+p.name);}
  catch(e){if(e.message!=='insufficient_balance')throw e;await orderRef(id).remove();return fail(res,402,'insufficient_balance');}
  await move(id,['paying'],'waiting');
  await tell(shop,req.uid,buyerName,'New reservation: '+qty+' x '+i.name);
  res.json({ok:true});
}));

router.get('/orders',requireAuth,limit('orders',30),run(async(req,res)=>{
  await sweep();
  const all=Object.entries(await read('/finder/orders')||{}).filter(([,o])=>o.status!=='paying').sort((a,b)=>b[1].createdAt-a[1].createdAt);
  const view=(id,o)=>({id,item:o.item,qty:o.qty,amount:o.amount,status:o.status,reason:o.reason||'',createdAt:o.createdAt});
  res.json({ok:true,
    bought:all.filter(([,o])=>o.buyer===req.uid).slice(0,30).map(([id,o])=>({...view(id,o),pharmacyName:o.pharmacyName,...(['waiting','accepted'].includes(o.status)?{code:o.code}:{})})),
    sold:all.filter(([,o])=>o.pharmacy===req.uid).slice(0,30).map(([id,o])=>({...view(id,o),buyerName:o.buyerName,youGet:o.amount-o.fee}))});
}));

router.post('/order/act',requireAuth,limit('orderact',20),run(async(req,res)=>{
  const id=String(req.body.id||''),action=req.body.action;
  if(!ID_RE.test(id))return fail(res,400,'invalid_request');
  const o=await read('/finder/orders/'+id);
  if(!o||(o.buyer!==req.uid&&o.pharmacy!==req.uid))return fail(res,404,'not_found');
  const seller=o.pharmacy===req.uid;
  let done=false;
  if(action==='cancel'&&!seller)done=await refund(id,['waiting'],'cancelled');
  else if(action==='decline'&&seller)done=await refund(id,['waiting','accepted'],'declined');
  else if(action==='accept'&&seller){
    done=!!(await move(id,['waiting'],'accepted',{acceptedAt:Date.now()}));
    if(done)await tell(o.buyer,req.uid,o.pharmacyName,'Reservation accepted: '+o.item+'. Show your code when you collect it.');
  }else if(action==='collect'&&seller){
    if(!['accepted','releasing'].includes(o.status))return fail(res,409,'order_changed');
    const t=await orderRef(id).child('tries').transaction(n=>(n||0)+1);
    if(t.snapshot.val()>10)return fail(res,429,'too_many_requests');
    if(String(req.body.code||'').trim()!==o.code)return fail(res,403,'wrong_code');
    const paid=await move(id,['accepted','releasing'],'releasing');
    if(paid){
      await store.walletChange(paid.pharmacy,'fo_'+id+'_out',paid.amount-paid.fee,'finder_sale','Sale: '+paid.item);
      await platform('fo_'+id+'_fee',paid.fee,'finder_income','Fee on reservation '+id);
      await orderRef(id).update({status:'done'});
      await tell(paid.buyer,req.uid,paid.pharmacyName,'Collected: '+paid.item);
      done=true;
    }
  }else return fail(res,400,'invalid_request');
  if(!done)return fail(res,409,'order_changed');
  res.json({ok:true});
}));

router.setStock=setStock;
router.confirmAll=confirmAll;
module.exports=router;
