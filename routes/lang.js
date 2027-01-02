const express=require('express');
const router=express.Router();
const admin=require('firebase-admin');
const crypto=require('crypto');
const SITE=process.env.SITE_URL||'https://esar.onrender.com/';
const KEY=process.env.GEMINI_API_KEY;
const MODELS=Array.from(new Set([process.env.GEMINI_MODEL||'gemini-3.5-flash'].concat((process.env.GEMINI_FALLBACK_MODELS||'gemini-2.5-flash,gemini-2.0-flash').split(',')).map(s=>s.trim()).filter(Boolean)));
const LANGS={fr:'French',es:'Spanish',pt:'Portuguese',de:'German',it:'Italian',nl:'Dutch',pl:'Polish',ru:'Russian',uk:'Ukrainian',tr:'Turkish',ar:'Arabic',ur:'Urdu',hi:'Hindi',bn:'Bengali',zh:'Simplified Chinese',ja:'Japanese',ko:'Korean',id:'Indonesian',vi:'Vietnamese',th:'Thai',sw:'Swahili'};
const id=t=>crypto.createHash('sha1').update(t).digest('hex').slice(0,20);
const db=()=>admin.database();
let list={at:0,strings:[]};
async function strings(){
  if(Date.now()-list.at<600000&&list.strings.length)return list.strings;
  const r=await fetch(new URL('js/strings.json?t='+Date.now(),SITE));
  const j=await r.json();
  if(!Array.isArray(j))throw new Error('no_list');
  list={at:Date.now(),strings:j.filter(x=>typeof x==='string'&&x.length<=300).slice(0,4000)};
  return list.strings;
}
const memory={},busy={},problem={};
async function saved(code){
  if(!memory[code])memory[code]=(await db().ref('/uiStrings/'+code).once('value')).val()||{};
  return memory[code];
}
async function ask(texts,code){
  let last=new Error('no_model');
  for(const model of MODELS){
    const ctl=new AbortController(),timer=setTimeout(()=>ctl.abort(),45000);
    try{
      const r=await fetch('https://generativelanguage.googleapis.com/v1beta/models/'+model+':generateContent',{method:'POST',signal:ctl.signal,
        headers:{'Content-Type':'application/json','x-goog-api-key':KEY},
        body:JSON.stringify({systemInstruction:{parts:[{text:'You translate the interface of Esar, a social network app, into '+LANGS[code]+'. Input is a JSON array of labels, buttons and messages. Keep the brand names Esar, ESAR, EsarPay, EsarVid and ESAR AI, numbers, currency codes, @names and #tags. Keep labels short. Reply with only a JSON array of the same length in the same order.'}]},
          contents:[{role:'user',parts:[{text:JSON.stringify(texts)}]}],
          generationConfig:{temperature:0.2,maxOutputTokens:16384,responseMimeType:'application/json'}})});
      const j=await r.json();
      if(!r.ok)throw new Error((j.error&&j.error.message)||'http_'+r.status);
      const out=JSON.parse(j.candidates[0].content.parts.filter(p=>!p.thought).map(p=>p.text||'').join(''));
      if(!Array.isArray(out)||out.length!==texts.length)throw new Error('bad_answer');
      return out;
    }catch(e){last=e;}
    finally{clearTimeout(timer);}
  }
  throw last;
}
async function fill(code,missing){
  if(busy[code]||!KEY)return;
  busy[code]=true;
  let failures=0;
  try{
    for(let i=0;i<missing.length&&failures<3;i+=60){
      const part=missing.slice(i,i+60);
      try{
        const out=await ask(part,code),add={};
        part.forEach((t,n)=>{if(typeof out[n]==='string'&&out[n])add[id(t)]=out[n].slice(0,600);});
        Object.assign(memory[code],add);
        await db().ref('/uiStrings/'+code).update(add);
        delete problem[code];
      }catch(e){failures++;problem[code]=String(e.message).slice(0,160);console.error('[lang]',code,e.message);}
      await new Promise(r=>setTimeout(r,2500));
    }
  }catch(e){console.error('[lang]',code,e.message);}
  finally{busy[code]=false;}
}
const failedAt={};
router.get('/:code',async(req,res)=>{
  const code=String(req.params.code);
  if(!Object.hasOwn(LANGS,code))return res.status(404).json({ok:false,error:'unknown_language'});
  try{
    const all=await strings(),have=await saved(code),map={},missing=[];
    for(const t of all){const v=have[id(t)];if(v)map[t]=v;else missing.push(t);}
    if(missing.length&&!busy[code]&&Date.now()-(failedAt[code]||0)>60000){failedAt[code]=Date.now();fill(code,missing);}
    res.json({ok:true,map,pending:missing.length,problem:!KEY?'GEMINI_API_KEY is not set':problem[code]||''});
  }catch(e){console.error('[lang]',e.message);res.status(503).json({ok:false,error:'not_ready'});}
});
module.exports=router;
