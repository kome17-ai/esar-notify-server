/* EsarPay store: top ups (Fluide Pay), verified badge and gifts. All money is counted in XAF. */
const express=require('express');
const router=express.Router();
const admin=require('firebase-admin');
const crypto=require('crypto');
const {getRates}=require('./currency');
const PLATFORM_UID='noOqePmdRKMf23QyJu14IUn8weq2';
const HOST_SHARE=Math.min(0.9,Math.max(0,process.env.GIFT_CREATOR_SHARE===undefined?0.7:Number(process.env.GIFT_CREATOR_SHARE)||0));
const SITE=process.env.SITE_URL||'https://esar.onrender.com/';
/* prices in FCFA; battle points follow the price, one Star being one point */
const GIFTS={};
for(const [id,name,price] of [['star','Star',50],['heart','Big Heart',100],['flame','Fire',250],['super','Super Esar',500],['crown','Crown',1000],
  ['lion','Lion',5000],['rocket','Rocket',10000],['unicorn','Unicorn',20000],['king','King of Esar',50000],['livegod','Live God',100000],['universe','Esar Universe',200000]])
  GIFTS[id]={name,price,points:price/50};
const PLANS={month:{price:2000,days:30},year:{price:20000,days:365}};
const PAY_IN=['XAF','XOF','NGN','GHS','KES','UGX','TZS','RWF','ZAR','ZMW','EGP','USD','EUR','GBP'];
const WHOLE=['XAF','XOF','UGX','RWF','TZS'];
const AUTHOR_KEYS=['author_uid','authorUid','authorId','userId','user_id','uid','poster'];
const ID_RE=/^[A-Za-z0-9_-]{1,100}$/;
const db=()=>admin.database();
const SELF=process.env.SERVER_URL||'https://esar-notify-server.onrender.com';
const ADMIN_UIDS=String(process.env.ADMIN_UIDS||'').split(',').map(x=>x.trim()).filter(Boolean);
const ADMIN_EMAILS=String('komesamuelkwelle@gmail.com,komesammuel@gmail.com,'+(process.env.ADMIN_EMAILS||'')).toLowerCase().split(',').map(x=>x.trim());
/* the Flutterwave keys: typed by the owner on the website, kept where no phone or browser can read them */
async function keys(){
  const k=(await db().ref('/serverSecrets/flutterwave').once('value')).val()||{};
  return{secret:k.secret||process.env.FLUTTERWAVE_SECRET_KEY||'',hash:k.hash||process.env.FLUTTERWAVE_SECRET_HASH||''};
}
const num=v=>Number.isFinite(Number(v))?Number(v):0;
const fail=(res,status,error)=>res.status(status).json({ok:false,error});

async function requireAuth(req,res,next){
  try{
    const h=req.headers.authorization||'';
    if(!h.startsWith('Bearer '))return fail(res,401,'authentication_required');
    const d=await admin.auth().verifyIdToken(h.substring(7),true);
    req.uid=d.uid;req.email=d.email||'';req.signedInAt=num(d.auth_time)*1000;
    req.owner=ADMIN_UIDS.includes(d.uid)||(d.email_verified===true&&ADMIN_EMAILS.includes(String(d.email||'').toLowerCase()));next();
  }catch(e){return fail(res,401,'invalid_token');}
}
const hits=new Map();
const limit=(name,max)=>(req,res,next)=>{
  const k=name+req.uid,t=Date.now(),a=(hits.get(k)||[]).filter(x=>t-x<60000);
  if(a.length>=max)return fail(res,429,'too_many_requests');
  a.push(t);hits.set(k,a);next();
};
setInterval(()=>{const t=Date.now();for(const [k,a] of hits)if(!a.some(x=>t-x<60000))hits.delete(k);},60000).unref();

/* one atomic change to a wallet; the same key is never applied twice */
async function walletChange(uid,key,change,type,description){
  const ref=db().ref('/users/'+uid+'/esarPay');
  let error=null;
  const result=await ref.transaction(w=>{
    error=null;
    if(w===null&&change<0)return w;
    w=w&&typeof w==='object'?w:{};
    w.balance=num(w.balance);
    w.transactions=w.transactions||{};
    w.marketplaceLedger=w.marketplaceLedger||{};
    if(w.marketplaceLedger[key])return w;
    if(change<0&&w.balance+change<0){error='insufficient_balance';return;}
    w.balance=Math.round((w.balance+change)*100)/100;
    w.marketplaceLedger[key]={amount:change,createdAt:Date.now(),type};
    w.transactions[key]={transactionId:key,amount:change,type,status:'completed',description,createdAt:Date.now()};
    return w;
  });
  if(error)throw new Error(error);
  if(!result.committed)throw new Error('wallet_update_failed');
  const saved=result.snapshot.val();
  if(change<0&&!(saved&&saved.marketplaceLedger&&saved.marketplaceLedger[key]))throw new Error('insufficient_balance');
}
const payError=(res,e,other)=>e.message==='insufficient_balance'?fail(res,402,'insufficient_balance'):fail(res,500,other);

router.get('/config',requireAuth,async(req,res)=>{
  try{
    const u=(await db().ref('/users/'+req.uid).once('value')).val()||{};
    res.json({ok:true,gifts:GIFTS,plans:PLANS,hostShare:HOST_SHARE,topup:(await payState(req.owner)).open,owner:req.owner,
      balance:num(u.esarPay&&u.esarPay.balance),verified:u.verified===true||u.isVerified===true,verifiedUntil:num(u.verifiedUntil)});
  }catch(e){fail(res,500,'fetch_failed');}
});

/* ---------- verified badge ---------- */
router.post('/verify',requireAuth,limit('verify',3),async(req,res)=>{
  const uid=req.uid,plan=PLANS[req.body.plan];
  if(!plan||uid===PLATFORM_UID)return fail(res,400,'invalid_request');
  const lock=db().ref('/verifyLocks/'+uid);
  let locked=false,paid=false,key='';
  try{
    const l=await lock.transaction(v=>v&&Date.now()-v<30000?undefined:Date.now());
    if(!l.committed)return fail(res,429,'too_many_requests');
    locked=true;
    const u=(await db().ref('/users/'+uid).once('value')).val()||{};
    if((u.verified===true||u.isVerified===true)&&!u.verifiedUntil)return fail(res,409,'already_verified');
    const until=Math.max(Date.now(),num(u.verifiedUntil))+plan.days*86400000;
    key='verify_'+uid+'_'+Date.now();
    await walletChange(uid,key+'_pay',-plan.price,'verification_payment','Verified badge, '+plan.days+' days');
    paid=true;
    await walletChange(PLATFORM_UID,key+'_in',plan.price,'verification_income','Verified badge from '+uid);
    await db().ref('/users/'+uid).update({verified:true,isVerified:true,verifiedUntil:until});
    res.json({ok:true,verifiedUntil:until});
  }catch(e){
    console.error('Verify error:',uid,key,paid?'PAID':'',e.message);
    if(paid)console.error('CRITICAL check this verification payment:',key);
    payError(res,e,'verify_failed');
  }finally{if(locked)await lock.remove().catch(()=>{});}
});
async function expire(){
  try{
    const s=await db().ref('/users').orderByChild('verifiedUntil').startAt(1).endAt(Date.now()).once('value');
    const jobs=[];
    s.forEach(c=>{jobs.push(c.ref.update({verified:false,isVerified:false,verifiedUntil:null}));return false;});
    await Promise.all(jobs);
  }catch(e){console.error('Verify expiry error:',e.message);}
}
setInterval(expire,3600000).unref();
setTimeout(expire,60000).unref();

/* ---------- gifts: bought from Esar, sent to creators, sold back to Esar ---------- */
/* bags and received gifts are kept where only this server can read or write them */
const bagRef=uid=>db().ref('/giftBags/'+uid);
const earnRef=uid=>db().ref('/creatorGifts/'+uid);
const shareOf=price=>Math.floor(price*HOST_SHARE);
const valueOf=held=>Object.entries(held||{}).reduce((a,[id,n])=>a+(GIFTS[id]?shareOf(GIFTS[id].price)*num(n):0),0);
const balanceOf=async uid=>num((await db().ref('/users/'+uid+'/esarPay/balance').once('value')).val());
const reqOk=id=>/^[A-Za-z0-9]{8,40}$/.test(id);

async function charge(uid,key,id,qty){
  const cost=GIFTS[id].price*qty,label=qty+' x '+GIFTS[id].name;
  await walletChange(uid,key+'_pay',-cost,'gift_purchase','Gifts bought: '+label);
  try{await walletChange(PLATFORM_UID,key+'_in',cost,'gift_income','Gifts sold: '+label+' to '+uid);}
  catch(e){console.error('CRITICAL gift money not booked to Esar:',key);}
}
async function takeFromBag(uid,id){
  let had=false;
  const t=await bagRef(uid).child(id).transaction(n=>{had=num(n)>0;return had?num(n)-1:n;});
  return t.committed&&had;
}
const addTo=(ref,n)=>ref.transaction(v=>num(v)+n);

router.get('/gifts',requireAuth,async(req,res)=>{
  try{
    const bag=(await bagRef(req.uid).once('value')).val()||{},e=(await earnRef(req.uid).once('value')).val()||{};
    res.json({ok:true,gifts:GIFTS,share:HOST_SHARE,balance:await balanceOf(req.uid),bag,held:e.held||{},total:e.total||{},value:valueOf(e.held),sold:num(e.sold)});
  }catch(e){fail(res,500,'fetch_failed');}
});
router.post('/gifts/buy',requireAuth,limit('buy',20),async(req,res)=>{
  const id=String(req.body.giftId||''),qty=Math.floor(num(req.body.qty)),requestId=String(req.body.requestId||'');
  if(!Object.hasOwn(GIFTS,id)||qty<1||qty>99||!reqOk(requestId)||req.uid===PLATFORM_UID)return fail(res,400,'invalid_request');
  const key='buy_'+req.uid+'_'+requestId,done=db().ref('/giftRequests/'+key);
  let paid=false;
  try{
    const first=await done.transaction(v=>v?undefined:Date.now());
    if(!first.committed)return res.json({ok:true,repeated:true});
    await charge(req.uid,key,id,qty);
    paid=true;
    await addTo(bagRef(req.uid).child(id),qty);
    res.json({ok:true,balance:await balanceOf(req.uid)});
  }catch(e){
    console.error('Gift buy error:',req.uid,key,paid?'PAID':'',e.message);
    if(paid)console.error('CRITICAL check this gift purchase:',key);
    else await done.remove().catch(()=>{});
    payError(res,e,'gift_failed');
  }
});

/* send one gift: from the bag first, otherwise bought on the spot */
router.post('/gift',requireAuth,limit('gift',90),async(req,res)=>{
  const uid=req.uid,id=String(req.body.giftId||''),gift=Object.hasOwn(GIFTS,id)?GIFTS[id]:null;
  const liveId=String(req.body.liveId||''),postId=String(req.body.postId||''),requestId=String(req.body.requestId||'');
  const target=liveId||postId;
  if(!gift||!ID_RE.test(target)||!reqOk(requestId)||uid===PLATFORM_UID)return fail(res,400,'invalid_request');
  const key='gift_'+uid+'_'+requestId,done=db().ref('/giftRequests/'+key);
  let taken=false,bought=false,credited=false;
  try{
    let to='';
    if(liveId){
      const l=(await db().ref('/esarLives/'+liveId).once('value')).val();
      if(!l||l.status!=='live')return fail(res,400,'not_live');
      to=String(l.hostUid||l.channelId||'');
      const other=String(req.body.to||'');
      if(other&&other!==to){
        const b=(await db().ref('/liveGifts/'+liveId+'/_battle').once('value')).val();
        if(!ID_RE.test(other)||!b||!b.players||!Object.hasOwn(b.players,other))return fail(res,400,'not_in_battle');
        to=other;
      }
    }else{
      const p=(await db().ref('/posts/'+postId).once('value')).val()||{};
      const k=AUTHOR_KEYS.find(x=>p[x]);to=k?String(p[k]):'';
    }
    if(!ID_RE.test(to))return fail(res,404,'not_found');
    if(to===uid)return fail(res,400,'own_gift');
    const first=await done.transaction(v=>v?undefined:Date.now());
    if(!first.committed)return res.json({ok:true,repeated:true});
    taken=await takeFromBag(uid,id);
    if(!taken){await charge(uid,key,id,1);bought=true;}
    await addTo(earnRef(to).child('held/'+id),1);
    credited=true;
    await addTo(earnRef(to).child('total/'+id),1);
    const me=(await db().ref('/users/'+uid).once('value')).val()||{};
    const name=String(me.fullname||me.profileName||me.username||'Esar user').slice(0,60);
    if(liveId){
      await db().ref('/liveGifts/'+liveId+'/'+requestId).set({gift:id,uid,name,to,points:gift.points,time:Date.now()});
      await db().ref('/esarLives/'+liveId+'/totalGifts').transaction(v=>num(v)+1).catch(()=>{});
    }else{
      await db().ref('/notifications/'+to).push({type:'gift',senderId:uid,senderName:name,message:name+' sent you a '+gift.name,postId,time:Date.now()});
    }
    res.json({ok:true,fromBag:taken,balance:await balanceOf(uid)});
  }catch(e){
    console.error('Gift error:',uid,key,bought?'PAID':'',e.message);
    if(credited)return res.json({ok:true}); // the creator has it; only the announcement failed
    if(taken)await addTo(bagRef(uid).child(id),1).catch(()=>console.error('CRITICAL return gift to bag:',key));
    else if(bought)await addTo(bagRef(uid).child(id),1).catch(()=>console.error('CRITICAL paid gift not delivered:',key));
    else await done.remove().catch(()=>{});
    payError(res,e,'gift_failed');
  }
});

/* the creator sells everything received back to Esar */
router.post('/gifts/sell',requireAuth,limit('sell',5),async(req,res)=>{
  const uid=req.uid;
  if(uid===PLATFORM_UID)return fail(res,400,'invalid_request');
  let held=null,paidOut=false;
  const key='sell_'+uid+'_'+Date.now()+'_'+crypto.randomBytes(4).toString('hex');
  const giveBack=async()=>{for(const [id,n] of Object.entries(held))await addTo(earnRef(uid).child('held/'+id),num(n));};
  try{
    const t=await earnRef(uid).child('held').transaction(v=>{held=v&&typeof v==='object'?v:null;return v?{}:v;});
    const value=t.committed?valueOf(held):0;
    if(!(value>0))return fail(res,400,'nothing_to_sell');
    await walletChange(PLATFORM_UID,key+'_out',-value,'gift_payout','Gifts bought back from '+uid);
    paidOut=true;
    await walletChange(uid,key+'_in',value,'gift_sale','Gifts sold to Esar');
    await addTo(earnRef(uid).child('sold'),value);
    res.json({ok:true,amount:value});
  }catch(e){
    console.error('Gift sale error:',uid,key,paidOut?'ESAR PAID':'',e.message);
    if(!paidOut&&held){
      await giveBack().catch(()=>console.error('CRITICAL restore gifts:',uid,JSON.stringify(held)));
      return fail(res,503,e.message==='insufficient_balance'?'payout_unavailable':'sale_failed');
    }
    if(paidOut)console.error('CRITICAL check this gift sale:',key);
    fail(res,500,'sale_failed');
  }
});

/* a gift battle between the people on screen, started by the host */
router.post('/battle',requireAuth,limit('battle',10),async(req,res)=>{
  const liveId=String(req.body.liveId||''),minutes=Math.floor(num(req.body.minutes));
  if(!ID_RE.test(liveId)||minutes<0||minutes>30)return fail(res,400,'invalid_request');
  try{
    const l=(await db().ref('/esarLives/'+liveId).once('value')).val();
    if(!l||l.status!=='live')return fail(res,400,'not_live');
    if(String(l.hostUid||l.channelId)!==req.uid)return fail(res,403,'host_only');
    const ref=db().ref('/liveGifts/'+liveId+'/_battle');
    if(!minutes){await ref.remove();return res.json({ok:true});}
    const ids=[...new Set([req.uid,...(Array.isArray(req.body.players)?req.body.players:[]).map(String)])].filter(x=>ID_RE.test(x)).slice(0,8);
    if(ids.length<2)return fail(res,400,'need_two');
    const players={};
    for(const id of ids){
      const u=(await db().ref('/users/'+id).once('value')).val();
      if(u)players[id]=String(u.fullname||u.username||'Esar user').slice(0,40);
    }
    if(Object.keys(players).length<2)return fail(res,400,'need_two');
    const start=Date.now();
    await ref.set({start,end:start+minutes*60000,players});
    res.json({ok:true});
  }catch(e){console.error('Battle error:',e.message);fail(res,500,'battle_failed');}
});

/* ---------- Fluide Pay: the hosted payment page for Mobile Money and card ---------- */
const FLUIDE_URL={live:'https://api.fluideglobal.com',test:'https://test.api.fluidehr.com'};
const FLUIDE_CUR=['XAF','XOF','USD','EUR'];
const PAID=['PAID','COMPLETED','SUCCEEDED','SUCCESSFUL','SUCCESS'];
const DEAD=['FAILED','CANCELLED','CANCELED','EXPIRED'];
async function fluideKeys(){
  const k=(await db().ref('/serverSecrets/fluide').once('value')).val()||{};
  const env=n=>String(process.env[n]||'').trim();
  return{apiKey:env('FLUIDE_API_KEY')||k.apiKey||'',apiSecret:env('FLUIDE_API_SECRET')||k.apiSecret||'',
    mode:(env('FLUIDE_MODE').toLowerCase()||k.mode)==='live'?'live':'test'};
}
/* test money must never become real balance for the public: in test mode only the owner may pay */
async function payState(owner){
  const f=await fluideKeys();
  if(f.apiKey&&f.apiSecret)return{provider:'fluide',open:f.mode==='live'||owner,f};
  const w=await keys();
  if(w.secret)return{provider:'flutterwave',open:!w.secret.includes('_TEST')||owner};
  return{provider:'',open:false};
}
/* the owner sees what the provider last answered; secrets and tokens are blanked first */
const blank=o=>JSON.parse(JSON.stringify(o===undefined?null:o,(k,v)=>/token|secret|apikey/i.test(k)&&typeof v==='string'?'(hidden)':v));
const remember=(step,status,body)=>db().ref('/serverSecrets/fluideLast').set({step,status,time:Date.now(),body:JSON.stringify(blank(body)).slice(0,3000)}).catch(()=>{});
let token={value:'',until:0,key:''};
async function fluide(f,path,body){
  const ctl=new AbortController(),timer=setTimeout(()=>ctl.abort(),25000);
  const base=FLUIDE_URL[f.mode],who={'X-Fluide-Api-Key':f.apiKey,'X-Fluide-Client-Id':'fluide-developer'};
  const key=f.mode+f.apiKey+f.apiSecret;
  try{
    if(token.key!==key||Date.now()>token.until){
      const r=await fetch(base+'/api/v1/authorize/token',{method:'POST',signal:ctl.signal,headers:{...who,'X-Fluide-Api-Secret':f.apiSecret}});
      const j=await r.json().catch(()=>({})),d=j.data||j;
      if(!r.ok||!d.accessToken){await remember('login',r.status,j);throw new Error('provider_login_'+r.status);}
      token={value:d.accessToken,key,until:num(d.exp)?num(d.exp)*1000-60000:Date.now()+300000};
    }
    const r=await fetch(base+path,{method:body?'POST':'GET',signal:ctl.signal,
      headers:{...who,Authorization:'Bearer '+token.value,'Content-Type':'application/json'},body:body?JSON.stringify(body):undefined});
    const j=await r.json().catch(()=>({}));
    await remember(body?'create payment':'check payment',r.status,j);
    if(r.status===401)token.until=0;
    if(!r.ok||j.success===false)throw new Error('provider_'+(j.code||r.status));
    return j.data||j;
  }finally{clearTimeout(timer);}
}
const linkIn=d=>[d.url,d.checkoutUrl,d.hostedUrl,d.paymentUrl,d.publicUrl,d.session&&d.session.url,d.session&&d.session.checkoutUrl].find(x=>typeof x==='string'&&x.startsWith('https://'))||'';
const idIn=d=>String(d.id||d.sessionId||(d.session&&d.session.id)||'');

async function startFluide(f,req,txRef,xaf,pay,currency){
  const minor=['XAF','XOF'].includes(currency)?pay:Math.round(pay*100);
  const u=(await db().ref('/users/'+req.uid).once('value')).val()||{};
  const back=req.body.from==='app'?SELF+'/store/return?topup='+txRef:new URL('?topup='+txRef,SITE).href;
  const email=req.email||u.email;
  const d=await fluide(f,'/api/v1/payments/checkout-sessions',{amountMinor:minor,currency,
    lineItems:[{description:'EsarPay top up',quantity:1,unitAmountMinor:minor}],successUrl:back,cancelUrl:back,
    ...(email?{customerEmail:email}:{}),customerName:String(u.fullname||'Esar user').slice(0,60),metadata:{topup:txRef},
    branding:{displayName:'EsarPay',logoUrl:new URL('assets/logo.png',SITE).href,primaryColor:'#1fa463'},
    allowedMethods:['mobile_money','card'],mode:'payment',idempotencyKey:txRef,expiresInSeconds:3600});
  const link=linkIn(d),sessionId=idIn(d);
  if(!link||!ID_RE.test(sessionId))throw new Error('provider_answer_not_understood');
  await db().ref('/topups/'+txRef).update({sessionId,minor,mode:f.mode});
  return link;
}
/* money is added only when Fluide itself says this session is paid, for the same amount */
async function creditFluide(txRef){
  const ref=db().ref('/topups/'+txRef),t=(await ref.once('value')).val();
  if(!t||t.provider!=='fluide'||!t.sessionId)return{ok:false};
  if(t.status==='paid')return{ok:true,uid:t.uid,xaf:t.xaf,repeated:true};
  const f=await fluideKeys();
  if(f.mode!==t.mode)return{ok:false};
  const d=await fluide(f,'/api/v1/payments/checkout-sessions/'+encodeURIComponent(t.sessionId));
  const s=d.session||d,status=String(s.status||'').toUpperCase();
  if(DEAD.includes(status)){await ref.child('status').transaction(v=>v==='paid'?v:'failed');return{ok:false};}
  if(!PAID.includes(status))return{ok:false};
  if((s.amountMinor!==undefined&&num(s.amountMinor)!==t.minor)||(s.currency&&String(s.currency).toUpperCase()!==t.currency)){
    console.error('CRITICAL payment does not match its record:',txRef);return{ok:false};
  }
  const c=await ref.child('status').transaction(v=>v==='paid'?undefined:'paid');
  if(!c.committed)return{ok:true,uid:t.uid,xaf:t.xaf,repeated:true};
  try{await walletChange(t.uid,'topup_'+txRef,t.xaf,'deposit','Top up '+t.pay+' '+t.currency);}
  catch(e){await ref.child('status').set('pending');throw e;}
  await ref.update({paidAt:Date.now()});
  return{ok:true,uid:t.uid,xaf:t.xaf};
}
/* people close the page after approving on their phone, so pending payments are looked at again */
async function recheck(){
  try{
    const all=(await db().ref('/topups').orderByChild('status').startAt('pending').endAt('pending').once('value')).val()||{};
    const now=Date.now();
    const due=Object.entries(all).filter(([,t])=>t.sessionId&&now-t.createdAt<86400000&&num(t.checks)<9&&now>=num(t.nextCheck)).slice(0,10);
    for(const [ref,t] of due){
      await db().ref('/topups/'+ref).update({checks:num(t.checks)+1,nextCheck:now+60000*Math.pow(2,num(t.checks)+1)});
      await creditFluide(ref).catch(e=>console.error('Recheck error:',ref,e.message));
    }
  }catch(e){console.error('Recheck error:',e.message);}
}
setInterval(recheck,60000).unref();

/* ---------- adding money ---------- */
async function flw(path,body){
  const ctl=new AbortController(),t=setTimeout(()=>ctl.abort(),20000);
  try{
    const r=await fetch('https://api.flutterwave.com/v3'+path,{method:body?'POST':'GET',signal:ctl.signal,
      headers:{Authorization:'Bearer '+(await keys()).secret,'Content-Type':'application/json'},body:body?JSON.stringify(body):undefined});
    const j=await r.json();
    if(!r.ok||j.status!=='success')throw new Error('provider_'+(j.message||r.status));
    return j.data;
  }finally{clearTimeout(t);}
}
router.post('/topup',requireAuth,limit('topup',5),async(req,res)=>{
  const state=await payState(req.owner);
  if(!state.open)return fail(res,503,'topup_not_ready');
  const xaf=Math.floor(num(req.body.amount));
  if(xaf<500||xaf>1000000)return fail(res,400,'invalid_amount');
  try{
    const rates=await getRates();
    const asked=String(req.body.currency||'').toUpperCase();
    const list=state.provider==='fluide'?FLUIDE_CUR:PAY_IN;
    const currency=list.includes(asked)&&rates[asked]?asked:state.provider==='fluide'?'XAF':'USD';
    let pay=currency==='XAF'?xaf:xaf/rates.XAF*rates[currency];
    pay=WHOLE.includes(currency)?Math.ceil(pay):Math.ceil(pay*100)/100;
    const key=db().ref('/topups').push().key,txRef='esar'+key.replace(/[^A-Za-z0-9]/g,'');
    await db().ref('/topups/'+txRef).set({uid:req.uid,xaf,pay,currency,provider:state.provider,status:'pending',createdAt:Date.now()});
    if(state.provider==='fluide'){
      const link=await startFluide(state.f,req,txRef,xaf,pay,currency);
      return res.json({ok:true,link,pay,currency});
    }
    const u=(await db().ref('/users/'+req.uid).once('value')).val()||{};
    const data=await flw('/payments',{tx_ref:txRef,amount:pay,currency,redirect_url:req.body.from==='app'?SELF+'/store/return':SITE,
      customer:{email:req.email||u.email,name:u.fullname||'Esar user',phonenumber:u.phone||''},
      customizations:{title:'EsarPay top up',logo:new URL('assets/logo.png',SITE).href}});
    res.json({ok:true,link:data.link,pay,currency});
  }catch(e){console.error('Topup error:',req.uid,e.message);fail(res,502,req.owner?('Payment provider: '+String(e.message)).slice(0,200):'topup_failed');}
});
/* money is added only after Flutterwave itself confirms this exact payment */
async function credit(txId){
  const d=await flw('/transactions/'+encodeURIComponent(txId)+'/verify');
  const txRef=String(d.tx_ref||'');
  if(!ID_RE.test(txRef))return{ok:false};
  const ref=db().ref('/topups/'+txRef),t=(await ref.once('value')).val();
  if(!t)return{ok:false};
  if(d.status!=='successful'||d.currency!==t.currency||num(d.amount)<t.pay)return{ok:false,status:d.status,uid:t.uid};
  const c=await ref.child('status').transaction(v=>v==='paid'?undefined:'paid');
  if(!c.committed)return{ok:true,uid:t.uid,xaf:t.xaf,repeated:true};
  try{await walletChange(t.uid,'topup_'+txRef,t.xaf,'deposit','Top up '+t.pay+' '+t.currency);}
  catch(e){await ref.child('status').set('pending');throw e;}
  await ref.update({paidAt:Date.now(),providerId:String(d.id)});
  return{ok:true,uid:t.uid,xaf:t.xaf};
}
router.post('/topup/confirm',requireAuth,limit('confirm',10),async(req,res)=>{
  const txRef=String(req.body.txRef||'');
  if(txRef){
    if(!ID_RE.test(txRef))return fail(res,400,'invalid_request');
    try{
      const t=(await db().ref('/topups/'+txRef).once('value')).val();
      if(!t||t.uid!==req.uid)return fail(res,404,'not_found');
      const r=await creditFluide(txRef);
      if(!r.ok)return fail(res,400,'payment_not_confirmed');
      return res.json({ok:true,amount:r.xaf});
    }catch(e){console.error('Confirm error:',e.message);return fail(res,502,'confirm_failed');}
  }
  const txId=String(req.body.transactionId||'');
  if(!/^\d{1,20}$/.test(txId)||!(await keys()).secret)return fail(res,400,'invalid_request');
  try{
    const r=await credit(txId);
    if(!r.ok)return fail(res,400,'payment_not_confirmed');
    res.json({ok:true,amount:r.xaf});
  }catch(e){console.error('Confirm error:',e.message);fail(res,502,'confirm_failed');}
});
router.post('/flutterwave',async(req,res)=>{
  const k=await keys(),secret=k.hash;
  if(k.secret.includes('_TEST'))return res.sendStatus(200);
  if(!secret||req.headers['verif-hash']!==secret)return res.sendStatus(401);
  const id=req.body&&req.body.data&&req.body.data.id;
  try{if(/^\d{1,20}$/.test(String(id)))await credit(String(id));res.sendStatus(200);}
  catch(e){console.error('Webhook error:',e.message);res.sendStatus(500);}
});
/* where the app's payers land after paying */
router.get('/return',async(req,res)=>{
  const id=String(req.query.transaction_id||'');
  let text='We have not received this payment yet. If you approved it, your balance updates in a few minutes.';
  const ref=String(req.query.topup||'');
  try{if(ref?ID_RE.test(ref)&&(await creditFluide(ref)).ok:/^\d{1,20}$/.test(id)&&(await credit(id)).ok)text='Payment received. Your EsarPay is updated.';}
  catch(e){console.error('Return error:',e.message);text='We are still checking your payment.';}
  res.type('html').send('<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><body style="font:18px system-ui;text-align:center;padding:60px 24px;background:#080b14;color:#fff"><h2>EsarPay</h2><p>'+text+'</p><p>You can go back to the Esar app.</p>');
});

/* ---------- the EsarPay PIN: kept and checked here only ---------- */
const MARK='server';
const secretRef=uid=>db().ref('/pinSecrets/'+uid);
const publicPin=uid=>db().ref('/users/'+uid+'/esarPay/pinHash');
const scramble=(pin,salt)=>crypto.scryptSync(pin,salt,32).toString('hex');
async function savePin(uid,pin){
  const salt=crypto.randomBytes(16).toString('hex');
  await secretRef(uid).set({salt,hash:scramble(pin,salt),fails:0,lockedUntil:0});
  await publicPin(uid).set(MARK); // the app only looks whether a PIN exists
}
/* the app saved a readable 4 digit hash; take it out of sight, keeping the same PIN */
const javaHash=t=>String([...t].reduce((n,c)=>(Math.imul(n,31)+c.charCodeAt(0))|0,0));
async function adopt(uid){
  const seen=(await publicPin(uid).once('value')).val();
  if(!seen||seen===MARK)return;
  if((await secretRef(uid).once('value')).exists())return publicPin(uid).set(MARK);
  for(let i=0;i<10000;i++){const pin=String(i).padStart(4,'0');if(javaHash(pin)===String(seen))return savePin(uid,pin);}
  await publicPin(uid).remove();
}
async function adoptAll(){
  try{
    const users=(await db().ref('/users').once('value')).val()||{};
    for(const [uid,u] of Object.entries(users))if(u&&u.esarPay&&u.esarPay.pinHash&&u.esarPay.pinHash!==MARK)await adopt(uid);
  }catch(e){console.error('PIN move error:',e.message);}
}
setInterval(adoptAll,600000).unref();
setTimeout(adoptAll,15000).unref();

/* five wrong tries lock the PIN for 15 minutes, every further five for a day */
async function checkPin(uid,pin){
  await adopt(uid);
  if(!(await secretRef(uid).once('value')).exists())return'pin_not_set';
  if(!/^\d{4}$/.test(pin))return'wrong_pin'; // nothing typed: not a guess
  let locked=false;
  const t=await secretRef(uid).transaction(v=>{
    locked=false;
    if(!v)return v;
    if(num(v.lockedUntil)>Date.now()){locked=true;return;}
    v.fails=num(v.fails)+1; // counted before checking, so parallel guesses cannot slip through
    if(v.fails%5===0)v.lockedUntil=Date.now()+(v.fails>5?86400000:900000);
    return v;
  });
  if(locked)return'pin_locked';
  const v=t.snapshot.val();
  if(!t.committed||!v)return'pin_not_set';
  const ok=/^\d{4}$/.test(pin)&&crypto.timingSafeEqual(Buffer.from(scramble(pin,v.salt),'hex'),Buffer.from(v.hash,'hex'));
  if(!ok)return'wrong_pin';
  await secretRef(uid).update({fails:0,lockedUntil:0});
  return'';
}
router.get('/pin',requireAuth,async(req,res)=>{
  try{await adopt(req.uid);res.json({ok:true,set:(await secretRef(req.uid).once('value')).exists()});}
  catch(e){fail(res,500,'fetch_failed');}
});
router.post('/pin',requireAuth,limit('pin',8),async(req,res)=>{
  const pin=String(req.body.pin||''),old=String(req.body.oldPin||'');
  if(!/^\d{4}$/.test(pin))return fail(res,400,'invalid_request');
  try{
    await adopt(req.uid);
    const fresh=Date.now()-req.signedInAt<300000; // forgotten PIN: sign in again
    if((await secretRef(req.uid).once('value')).exists()&&!fresh){
      const bad=await checkPin(req.uid,old);
      if(bad)return fail(res,403,bad);
    }
    await savePin(req.uid,pin);
    res.json({ok:true});
  }catch(e){console.error('PIN save error:',req.uid,e.message);fail(res,500,'save_failed');}
});
router.post('/send',requireAuth,limit('send',10),async(req,res)=>{
  const toUid=String(req.body.toUid||''),amount=Math.round(num(req.body.amount)*100)/100,note=String(req.body.note||'').slice(0,200);
  if(!ID_RE.test(toUid)||toUid===req.uid||!(amount>0)||amount>100000000)return fail(res,400,'invalid_request');
  try{
    if(!(await db().ref('/users/'+toUid).once('value')).exists())return fail(res,404,'user not found');
    const bad=await checkPin(req.uid,String(req.body.pin||''));
    if(bad)return fail(res,403,bad);
    const failed=await require('./esarpay').moveMoney(req.uid,toUid,amount,note);
    if(failed)return fail(res,failed==='insufficient_balance'?402:500,failed);
    res.json({ok:true});
  }catch(e){console.error('Send error:',req.uid,e.message);fail(res,500,'send_failed');}
});

/* ---------- withdrawals: only records written by this server are ever paid ---------- */
router.post('/withdraw',requireAuth,limit('withdraw',3),async(req,res)=>{
  const amount=Math.floor(num(req.body.amount)),clip=(v,n)=>String(v||'').trim().slice(0,n);
  const account={type:clip(req.body.type,20),provider:clip(req.body.provider,60),number:clip(req.body.number,34),name:clip(req.body.name,80)};
  if(amount<500||amount>1000000||!account.provider||!/^[+0-9A-Za-z -]{6,34}$/.test(account.number)||!account.name)return fail(res,400,'invalid_request');
  const id=db().ref('/withdrawals').push().key;
  try{
    const bad=await checkPin(req.uid,String(req.body.pin||''));
    if(bad)return fail(res,403,bad);
    await walletChange(req.uid,'wdr_'+id,-amount,'withdrawal','Withdrawal to '+account.provider);
    await db().ref('/users/'+req.uid+'/esarPay/transactions/wdr_'+id+'/status').set('pending');
    await db().ref('/withdrawals/'+id).set({uid:req.uid,amount,account,status:'pending',txn:'wdr_'+id,time:Date.now()});
    res.json({ok:true,id});
  }catch(e){console.error('Withdraw error:',req.uid,id,e.message);payError(res,e,'withdraw_failed');}
});
const ownerOnly=(req,res,next)=>req.owner?next():fail(res,403,'admin_only');
router.get('/admin',requireAuth,ownerOnly,async(req,res)=>{
  try{
    const k=await keys(),all=(await db().ref('/withdrawals').once('value')).val()||{};
    const pending=await Promise.all(Object.entries(all).filter(([,w])=>w.status==='pending').slice(0,100).map(async([id,w])=>{
      const u=(await db().ref('/users/'+w.uid).once('value')).val()||{};
      return{id,amount:w.amount,time:w.time,account:w.account||null,name:u.fullname||'',phone:u.phone||'',email:u.email||''};
    }));
    const wallet=(await db().ref('/users/'+PLATFORM_UID+'/esarPay/balance').once('value')).val();
    const earned=(await db().ref('/creatorGifts').once('value')).val()||{};
    const owed=Object.values(earned).reduce((t,e)=>t+valueOf(e.held),0);
    const f=await fluideKeys(),last=(await db().ref('/serverSecrets/fluideLast').once('value')).val();
    res.json({ok:true,owed,hasKey:!!f.apiKey,hasSecret:!!f.apiSecret,mode:f.mode,last,platformBalance:num(wallet),pending});
  }catch(e){fail(res,500,'fetch_failed');}
});
router.post('/admin/keys',requireAuth,ownerOnly,limit('keys',5),async(req,res)=>{
  const apiKey=String(req.body.apiKey||'').trim(),apiSecret=String(req.body.apiSecret||'').trim(),mode=String(req.body.mode||''),change={};
  if(apiKey&&!/^fl_[A-Za-z0-9_-]{8,200}$/.test(apiKey))return fail(res,400,'bad_key');
  if(apiSecret&&!/^\S{8,300}$/.test(apiSecret))return fail(res,400,'bad_secret');
  if(apiKey)change.apiKey=apiKey;
  if(apiSecret)change.apiSecret=apiSecret;
  if(mode==='live'||mode==='test')change.mode=mode;
  if(!Object.keys(change).length)return fail(res,400,'invalid_request');
  try{await db().ref('/serverSecrets/fluide').update(change);token.until=0;res.json({ok:true});}
  catch(e){fail(res,500,'save_failed');}
});
router.post('/admin/withdrawal',requireAuth,ownerOnly,async(req,res)=>{
  const id=String(req.body.id||''),action=req.body.action;
  if(!ID_RE.test(id)||!['paid','refunded'].includes(action))return fail(res,400,'invalid_request');
  const ref=db().ref('/withdrawals/'+id);
  try{
    const w=(await ref.once('value')).val();
    if(!w)return fail(res,404,'not_found');
    const t=await ref.child('status').transaction(v=>v&&v!=='pending'?undefined:action);
    if(!t.committed)return fail(res,409,'already_done');
    if(action==='refunded'){
      try{await walletChange(w.uid,'wdr_'+id+'_refund',w.amount,'withdrawal_refund','Withdrawal returned');}
      catch(e){await ref.child('status').set('pending');throw e;}
    }
    await db().ref('/users/'+w.uid+'/esarPay/transactions/'+(w.txn||id)+'/status').set(action==='paid'?'completed':'failed');
    res.json({ok:true});
  }catch(e){console.error('Withdrawal update error:',id,e.message);fail(res,500,'update_failed');}
});

module.exports=router;
router.checkPin=checkPin;
router.walletChange=walletChange;
router.payState=payState;
router.PLATFORM_UID=PLATFORM_UID;
