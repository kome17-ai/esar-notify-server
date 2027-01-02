const express=require('express');
const router=express.Router();
const admin=require('firebase-admin');
const db=()=>admin.database();
const ID_RE=/^[A-Za-z0-9_-]{1,128}$/;
const FIELDS=['photoUrl','profilePhoto','profileImage'];
const COPIES=['profileImage','senderPhoto','hostPhoto','channelPhoto','authorPhoto','callerPhoto','receiverPhoto','photo'];
const ROOTS=['posts','comments','notifications','esarLives','esarVidVideos','groupPosts','groupPending','calls'];
const OWNERS=['uid','authorUid','author_uid','authorId','senderId','hostUid','ownerUid','uploaderUid','userId'];
const fail=(res,status,error)=>res.status(status).json({ok:false,error});
const read=async path=>(await db().ref(path).once('value')).val();
const own=url=>/^https:\/\/res\.cloudinary\.com\/dtdohzvu\/[^\s"'<>]+$/.test(String(url||''));

async function requireAuth(req,res,next){
  try{
    const h=req.headers.authorization||'';
    if(!h.startsWith('Bearer '))return fail(res,401,'authentication_required');
    req.uid=(await admin.auth().verifyIdToken(h.substring(7),true)).uid;next();
  }catch(e){return fail(res,401,'invalid_token');}
}
const hits=new Map();
const limit=(name,max)=>(req,res,next)=>{
  const k=name+req.uid,t=Date.now(),a=(hits.get(k)||[]).filter(x=>t-x<60000);
  if(a.length>=max)return fail(res,429,'too_many_requests');
  a.push(t);hits.set(k,a);next();
};
const run=fn=>(req,res)=>fn(req,res).catch(e=>{console.error('Privacy error:',e.message);fail(res,500,'save_failed');});

function copiesOf(node,path,uid,change){
  if(!node||typeof node!=='object')return;
  const mine=OWNERS.some(k=>node[k]===uid),caller=node.callerId===uid,receiver=node.receiverId===uid;
  for(const [k,v] of Object.entries(node)){
    if(v&&typeof v==='object')copiesOf(v,path+'/'+k,uid,change);
    else if(v&&COPIES.includes(k)){
      const hit=k==='callerPhoto'?caller:k==='receiverPhoto'?receiver:mine;
      if(hit)change[path+'/'+k]='';
    }
  }
}
async function scrub(uid){
  for(const root of ROOTS){
    const change={};
    copiesOf(await read('/'+root),root,uid,change);
    if(Object.keys(change).length)await db().ref('/').update(change);
  }
}

router.get('/photo',requireAuth,limit('photo',240),run(async(req,res)=>{
  const uid=String(req.query.uid||'');
  if(!ID_RE.test(uid))return fail(res,400,'invalid_request');
  const allowed=uid===req.uid||!!(await read('/following/'+uid+'/'+req.uid));
  res.json({ok:true,url:allowed?(await read('/lockedPhotos/'+uid))||'':''});
}));

router.post('/lock',requireAuth,limit('lock',4),run(async(req,res)=>{
  const ref=db().ref('/users/'+req.uid),u=(await ref.once('value')).val()||{};
  if(req.body.locked===true){
    const url=FIELDS.map(k=>u[k]).find(Boolean)||(await read('/lockedPhotos/'+req.uid))||'';
    if(url)await db().ref('/lockedPhotos/'+req.uid).set(url);
    await ref.update({photoUrl:null,profilePhoto:null,profileImage:null,photoLocked:true});
    await scrub(req.uid);
  }else{
    const url=(await read('/lockedPhotos/'+req.uid))||FIELDS.map(k=>u[k]).find(Boolean)||null;
    await ref.update({photoUrl:url,profilePhoto:url,profileImage:url,photoLocked:null});
    await db().ref('/lockedPhotos/'+req.uid).remove();
  }
  res.json({ok:true});
}));

router.post('/photo',requireAuth,limit('newphoto',6),run(async(req,res)=>{
  if(!own(req.body.url))return fail(res,400,'invalid_request');
  await db().ref('/lockedPhotos/'+req.uid).set(req.body.url);
  await db().ref('/users/'+req.uid).update({photoUrl:null,profilePhoto:null,profileImage:null,photoLocked:true});
  res.json({ok:true});
}));
module.exports=router;
