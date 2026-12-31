/* EsarPay store: top ups (Flutterwave), verified badge and gifts. All money is counted in XAF. */
const express=require('express');
const router=express.Router();
const admin=require('firebase-admin');
const {getRates}=require('./currency');
const PLATFORM_UID='noOqePmdRKMf23QyJu14IUn8weq2';
const HOST_SHARE=Math.min(0.9,Math.max(0,process.env.GIFT_HOST_SHARE===undefined?0.5:Number(process.env.GIFT_HOST_SHARE)||0));
const SITE=process.env.SITE_URL||'https://esar.onrender.com/';
const GIFTS={star:{name:'Star',price:50},heart:{name:'Big Heart',price:100},flame:{name:'Fire',price:250},
  super:{name:'Super Esar',price:500},crown:{name:'Crown',price:1000},lion:{name:'Lion',price:5000},
  rocket:{name:'Rocket',price:10000},universe:{name:'Universe',price:25000}};
const PLANS={month:{price:2000,days:30},year:{price:20000,days:365}};
const PAY_IN=['XAF','XOF','NGN','GHS','KES','UGX','TZS','RWF','ZAR','ZMW','EGP','USD','EUR','GBP'];
const WHOLE=['XAF','XOF','UGX','RWF','TZS'];
const AUTHOR_KEYS=['author_uid','authorUid','authorId','userId','user_id','uid','poster'];
const ID_RE=/^[A-Za-z0-9_-]{1,100}$/;
const db=()=>admin.database();
const num=v=>Number.isFinite(Number(v))?Number(v):0;
const fail=(res,status,error)=>res.status(status).json({ok:false,error});

async function requireAuth(req,res,next){
  try{
    const h=req.headers.authorization||'';
    if(!h.startsWith('Bearer '))return fail(res,401,'authentication_required');
    const d=await admin.auth().verifyIdToken(h.substring(7),true);
    req.uid=d.uid;req.email=d.email||'';next();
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
    res.json({ok:true,gifts:GIFTS,plans:PLANS,hostShare:HOST_SHARE,topup:!!process.env.FLUTTERWAVE_SECRET_KEY,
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

/* ---------- gifts: to a live, or to the author of a post ---------- */
router.post('/gift',requireAuth,limit('gift',40),async(req,res)=>{
  const uid=req.uid,gift=GIFTS[req.body.giftId];
  const liveId=String(req.body.liveId||''),postId=String(req.body.postId||''),requestId=String(req.body.requestId||'');
  const target=liveId||postId;
  if(!gift||!ID_RE.test(target)||!/^[A-Za-z0-9]{8,40}$/.test(requestId)||uid===PLATFORM_UID)return fail(res,400,'invalid_request');
  const key='gift_'+uid+'_'+requestId,done=db().ref('/giftRequests/'+key);
  let debited=false;
  try{
    let to='';
    if(liveId){
      const l=(await db().ref('/esarLives/'+liveId).once('value')).val();
      if(!l||l.status!=='live')return fail(res,400,'not_live');
      to=String(l.hostUid||l.channelId||'');
    }else{
      const p=(await db().ref('/posts/'+postId).once('value')).val()||{};
      const k=AUTHOR_KEYS.find(x=>p[x]);to=k?String(p[k]):'';
    }
    if(!ID_RE.test(to))return fail(res,404,'not_found');
    if(to===uid)return fail(res,400,'own_gift');
    const first=await done.transaction(v=>v?undefined:Date.now());
    if(!first.committed)return res.json({ok:true,repeated:true});
    const share=Math.floor(gift.price*HOST_SHARE);
    await walletChange(uid,key+'_pay',-gift.price,'gift_sent','Gift: '+gift.name);
    debited=true;
    await walletChange(PLATFORM_UID,key+'_in',gift.price-share,'gift_income','Gift '+gift.name+' from '+uid+' to '+to);
    if(share)await walletChange(to,key+'_share',share,'gift_received','Gift received: '+gift.name);
    const me=(await db().ref('/users/'+uid).once('value')).val()||{};
    const name=String(me.fullname||me.profileName||me.username||'Esar user').slice(0,60);
    if(liveId){
      await db().ref('/liveGifts/'+liveId+'/'+requestId).set({gift:req.body.giftId,uid,name,time:Date.now()});
      await db().ref('/esarLives/'+liveId+'/totalGifts').transaction(v=>num(v)+1).catch(()=>{});
    }else{
      await db().ref('/notifications/'+to).push({type:'gift',senderId:uid,senderName:name,message:name+' sent you a '+gift.name,postId,time:Date.now()});
    }
    res.json({ok:true});
  }catch(e){
    console.error('Gift error:',uid,key,debited?'PAID':'',e.message);
    if(debited)console.error('CRITICAL check this gift payment:',key);
    else await done.remove().catch(()=>{});
    payError(res,e,'gift_failed');
  }
});

/* ---------- top up with Flutterwave: card or mobile money ---------- */
async function flw(path,body){
  const ctl=new AbortController(),t=setTimeout(()=>ctl.abort(),20000);
  try{
    const r=await fetch('https://api.flutterwave.com/v3'+path,{method:body?'POST':'GET',signal:ctl.signal,
      headers:{Authorization:'Bearer '+process.env.FLUTTERWAVE_SECRET_KEY,'Content-Type':'application/json'},body:body?JSON.stringify(body):undefined});
    const j=await r.json();
    if(!r.ok||j.status!=='success')throw new Error('provider_'+(j.message||r.status));
    return j.data;
  }finally{clearTimeout(t);}
}
router.post('/topup',requireAuth,limit('topup',5),async(req,res)=>{
  if(!process.env.FLUTTERWAVE_SECRET_KEY)return fail(res,503,'topup_not_ready');
  const xaf=Math.floor(num(req.body.amount));
  if(xaf<500||xaf>1000000)return fail(res,400,'invalid_amount');
  try{
    const rates=await getRates();
    const asked=String(req.body.currency||'').toUpperCase();
    const currency=PAY_IN.includes(asked)&&rates[asked]?asked:'USD';
    let pay=xaf/rates.XAF*rates[currency];
    pay=WHOLE.includes(currency)?Math.ceil(pay):Math.ceil(pay*100)/100;
    const ref=db().ref('/topups').push(),txRef='esar'+ref.key.replace(/[^A-Za-z0-9]/g,'');
    await db().ref('/topups/'+txRef).set({uid:req.uid,xaf,pay,currency,status:'pending',createdAt:Date.now()});
    const u=(await db().ref('/users/'+req.uid).once('value')).val()||{};
    const data=await flw('/payments',{tx_ref:txRef,amount:pay,currency,redirect_url:SITE,
      customer:{email:req.email||u.email,name:u.fullname||'Esar user',phonenumber:u.phone||''},
      customizations:{title:'EsarPay top up'}});
    res.json({ok:true,link:data.link,pay,currency});
  }catch(e){console.error('Topup error:',req.uid,e.message);fail(res,502,'topup_failed');}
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
  const txId=String(req.body.transactionId||'');
  if(!/^\d{1,20}$/.test(txId)||!process.env.FLUTTERWAVE_SECRET_KEY)return fail(res,400,'invalid_request');
  try{
    const r=await credit(txId);
    if(!r.ok)return fail(res,400,'payment_not_confirmed');
    res.json({ok:true,amount:r.xaf});
  }catch(e){console.error('Confirm error:',e.message);fail(res,502,'confirm_failed');}
});
router.post('/flutterwave',async(req,res)=>{
  const secret=process.env.FLUTTERWAVE_SECRET_HASH;
  if(!secret||req.headers['verif-hash']!==secret)return res.sendStatus(401);
  const id=req.body&&req.body.data&&req.body.data.id;
  try{if(/^\d{1,20}$/.test(String(id)))await credit(String(id));res.sendStatus(200);}
  catch(e){console.error('Webhook error:',e.message);res.sendStatus(500);}
});
module.exports=router;
