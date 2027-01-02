const express=require('express');
const router=express.Router();
const crypto=require('crypto');
const admin=require('firebase-admin');
const finder=require('./finder');
const env=n=>String(process.env[n]||'').trim();
const digits=v=>String(v||'').replace(/\D/g,'');
const full=v=>{const d=digits(v);return d.length===9?'237'+d:d;};
const HELP='Esar stock commands, one per line:\nin Paracetamol 500mg = 500\nout Insulin\nconfirm (everything is still correct)\nlist';

async function reply(to,body){
  const r=await fetch('https://graph.facebook.com/'+env('WHATSAPP_PHONE_ID')+'/messages',{method:'POST',
    headers:{Authorization:'Bearer '+env('WHATSAPP_TOKEN'),'Content-Type':'application/json'},
    body:JSON.stringify({messaging_product:'whatsapp',to,type:'text',text:{body:body.slice(0,4000)}})});
  if(!r.ok)console.error('WhatsApp reply failed:',r.status,(await r.text()).slice(0,300));
}
async function answer(from,message){
  const all=(await admin.database().ref('/finder/pharmacies').once('value')).val()||{};
  const found=Object.entries(all).find(([,p])=>p.status==='approved'&&p.whatsapp&&full(p.whatsapp)===digits(from));
  if(!found)return'This number is not linked to an approved pharmacy on Esar.';
  const [id,p]=found,out=[];
  for(const line of message.split('\n').map(x=>x.trim()).filter(Boolean).slice(0,30)){
    const m=/^(in|out|oui|non)\s+(.+?)(?:\s*=\s*(\d+))?$/i.exec(line);
    if(m){
      const inStock=/^(in|oui)$/i.test(m[1]);
      const done=await finder.setStock(id,m[2],m[3],inStock);
      out.push(done?done+': '+(inStock?'in stock':'out of stock'):'Could not save: '+line);
    }else if(/^(confirm|ok|confirmer)$/i.test(line)){
      await finder.confirmAll(id);out.push('All your stock is confirmed.');
    }else if(/^(list|liste)$/i.test(line)){
      const items=Object.values(p.stock||{}).map(i=>i.name+': '+(i.inStock?'in':'out')+(i.price?' = '+i.price:''));
      out.push(items.join('\n')||'No medicine added yet.');
    }else return HELP;
  }
  return out.join('\n')||HELP;
}

router.get('/webhook',(req,res)=>{
  const q=req.query;
  if(env('WHATSAPP_VERIFY_TOKEN')&&q['hub.mode']==='subscribe'&&q['hub.verify_token']===env('WHATSAPP_VERIFY_TOKEN'))return res.status(200).send(String(q['hub.challenge']));
  res.sendStatus(403);
});
const seen=new Set();
router.post('/webhook',express.raw({type:'*/*',limit:'256kb'}),async(req,res)=>{
  const secret=env('WHATSAPP_APP_SECRET');
  if(!secret||!Buffer.isBuffer(req.body))return res.sendStatus(403);
  const want=Buffer.from('sha256='+crypto.createHmac('sha256',secret).update(req.body).digest('hex'));
  const got=Buffer.from(String(req.headers['x-hub-signature-256']||''));
  if(got.length!==want.length||!crypto.timingSafeEqual(got,want))return res.sendStatus(403);
  res.sendStatus(200);
  try{
    for(const e of JSON.parse(req.body).entry||[])for(const c of e.changes||[])for(const m of c.value&&c.value.messages||[]){
      if(m.type!=='text'||seen.has(m.id))continue;
      seen.add(m.id);if(seen.size>500)seen.delete(seen.values().next().value);
      await reply(m.from,await answer(m.from,m.text.body));
    }
  }catch(err){console.error('WhatsApp error:',err.message);}
});
module.exports=router;
