const express=require('express');
const router=express.Router();
const admin=require('firebase-admin');
const PLATFORM_UID='noOqePmdRKMf23QyJu14IUn8weq2';
const MIN_FOLLOWERS=5000,MIN_VIEWS=1000000,MIN_ENGAGEMENT=Number(process.env.MIN_ENGAGEMENT)||5,BASE=5000,MAX_PAYOUT=50000,DAILY_CAP=200000,COOLDOWN=30*24*3600*1000;
const AUTHOR_KEYS=['author_uid','authorUid','authorId','userId','user_id','uid','poster'];
const db=()=>admin.database();
const num=v=>{const n=typeof v==='number'?v:Number(v);return Number.isFinite(n)?n:0;};
const fail=(res,status,error)=>res.status(status).json({ok:false,error});
const dayKey=()=>new Date().toISOString().slice(0,10);
const cnt=(p,map,n)=>{if(p[n]!=null&&Number.isFinite(Number(p[n])))return Math.max(0,Number(p[n]));const m=p[map];if(m==null)return 0;if(typeof m==='object')return Object.keys(m).length;return Math.max(0,num(m));};

const both=(p,map,n)=>Math.max(p[map]&&typeof p[map]==='object'?Object.keys(p[map]).length:num(p[map]),num(p[n]));

async function requireAuth(req,res,next){
  try{
    const h=req.headers.authorization||'';
    if(!h.startsWith('Bearer '))return fail(res,401,'authentication_required');
    const d=await admin.auth().verifyIdToken(h.substring(7),true);
    req.uid=d.uid;
    next();
  }catch(e){return fail(res,401,'invalid_token');}
}

const hits=new Map();
function rateLimit(req,res,next){
  const t=Date.now();
  const a=(hits.get(req.uid)||[]).filter(x=>t-x<60000);
  if(a.length>=3)return fail(res,429,'too_many_requests');
  a.push(t);hits.set(req.uid,a);next();
}
setInterval(()=>{const t=Date.now();for(const [k,a] of hits){if(!a.some(x=>t-x<60000))hits.delete(k);}},60000).unref();

async function walletChange(uid,key,change,entry){
  const ref=db().ref('/users/'+uid+'/esarPay');
  let error=null;
  const result=await ref.transaction(w=>{
    error=null;
    if(w===null&&change<0)return w;
    w=w&&typeof w==='object'?w:{};
    w.balance=num(w.balance);
    w.transactions=w.transactions&&typeof w.transactions==='object'?w.transactions:{};
    w.marketplaceLedger=w.marketplaceLedger&&typeof w.marketplaceLedger==='object'?w.marketplaceLedger:{};
    if(w.marketplaceLedger[key])return w;
    if(change<0&&w.balance+change<0){error='insufficient_balance';return;}
    w.balance=Math.round((w.balance+change)*100)/100;
    w.marketplaceLedger[key]={amount:change,createdAt:Date.now(),orderId:entry.orderId,type:entry.type};
    w.transactions[key]={transactionId:key,amount:change,type:entry.type,status:'completed',orderId:entry.orderId,description:entry.description,createdAt:Date.now()};
    return w;
  });
  if(error)throw new Error(error);
  if(!result.committed)throw new Error('wallet_update_failed');
  const saved=result.snapshot.val();
  if(change<0&&!(saved&&saved.marketplaceLedger&&saved.marketplaceLedger[key]))throw new Error('insufficient_balance');
  return result.snapshot.val();
}

async function earnedAmount(uid){
  const [u,p,f]=await Promise.all([db().ref('/users/'+uid).once('value'),db().ref('/posts').once('value'),db().ref('/following').once('value')]);
  if(!u.exists())return 0;
  // Count the accounts that really follow this user. Numbers stored on the profile can be edited by its owner.
  let followers=0;
  f.forEach(c=>{const x=c.val();if(c.key!==uid&&x&&x[uid])followers++;return false;});
  let views=0,inter=0;
  const mine=[];
  p.forEach(c=>{const x=c.val()||{};if(AUTHOR_KEYS.some(k=>x[k]&&String(x[k])===uid))mine.push([c.key,x]);return false;});
  for(const [id,x] of mine){
    const v=cnt(x,'views','viewCount');
    const com=(await db().ref('/comments/'+id).once('value')).val()||{};
    const written=Object.values(com).reduce((n,m)=>n+1+Object.keys(m.replies||{}).length,0);
    const likes=both(x,'likes','likesCount');
    views+=v;
    inter+=likes+Math.max(written,both(x,'comments','commentsCount'))+Math.min(num(x.shares),v);
  }
  const rate=views>0?Math.min(100,inter/views*100):0;
  if(followers<MIN_FOLLOWERS||views<MIN_VIEWS||rate<MIN_ENGAGEMENT)return 0;
  const amt=BASE*Math.min(views/1000000,10)*Math.min(followers/5000,5)*Math.min(rate/MIN_ENGAGEMENT,2);
  return Math.max(0,Math.min(MAX_PAYOUT,Math.round(amt)));
}

router.post('/payout',requireAuth,rateLimit,async(req,res)=>{
  const uid=req.uid;
  if(uid===PLATFORM_UID)return fail(res,403,'not_allowed');
  const now=Date.now(),key='creator_'+uid+'_'+now;
  const lockRef=db().ref('/creatorPayouts/'+uid+'/lastPayoutAt');
  let prev=null,locked=false,reserved=null,debited=false,amount=0;
  const undo=async()=>{
    if(reserved)await reserved.transaction(v=>Math.max(0,num(v)-amount)).catch(()=>{});
    if(locked)await lockRef.set(prev||null).catch(()=>{});
  };
  try{
    if((await db().ref('/payoutConfig/enabled').once('value')).val()!==true)return fail(res,503,'payouts_paused');
    amount=await earnedAmount(uid);
    if(amount<=0)return fail(res,400,'not_eligible');
    const lock=await lockRef.transaction(v=>{prev=v;if(v&&now-num(v)<COOLDOWN)return;return now;});
    if(!lock.committed)return fail(res,429,'already_paid_this_period');
    locked=true;
    const ref=db().ref('/payoutTotals/'+dayKey());
    const r=await ref.transaction(v=>{v=num(v);if(v+amount>DAILY_CAP)return;return v+amount;});
    if(!r.committed){await undo();return fail(res,503,'daily_limit_reached');}
    reserved=ref;
    await walletChange(PLATFORM_UID,key+'_debit',-amount,{orderId:uid,type:'creator_payout_out',description:'Creator payout'});
    debited=true;
    await walletChange(uid,key+'_credit',amount,{orderId:uid,type:'creator_earnings',description:'Creator earnings payout'});
    // Total shown by the app and the website. The money is already paid, so a failure here is only logged.
    await db().ref('/users/'+uid+'/earnings').transaction(v=>Math.round((num(v)+amount)*100)/100)
      .catch(e=>console.error('Earnings total not updated:',uid,amount,e.message));
    res.json({ok:true,message:'Payout completed',amount});
  }catch(e){
    console.error('Creator payout error:',uid,key,debited?'DEBITED':'',e.message);
    if(debited){
      try{
        const credited=(await db().ref('/users/'+uid+'/esarPay/marketplaceLedger/'+key+'_credit').once('value')).exists();
        if(credited){console.error('CHECK: credit exists, payout kept:',key);}
        else{
          await walletChange(PLATFORM_UID,key+'_refund',amount,{orderId:uid,type:'creator_payout_refund',description:'Creator payout refund'});
          await undo();
        }
      }catch(e2){console.error('CRITICAL manual fix needed:',uid,key,amount,e2.message);}
    }else{await undo();}
    fail(res,e.message==='insufficient_balance'?503:500,e.message==='insufficient_balance'?'payouts_unavailable':'payout_failed');
  }
});

module.exports=router;
