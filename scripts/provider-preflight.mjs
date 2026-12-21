import fs from 'node:fs';
const out = process.env.GITHUB_OUTPUT, summary = process.env.GITHUB_STEP_SUMMARY;
const results = [];
const put = (k,v) => fs.appendFileSync(out, k + '=' + v + '\n');
const record = (p,ok,detail,model='') => { results.push({p,ok,detail,model}); console.log('PROVIDER_PREFLIGHT provider=' + p + ' status=' + (ok?'HEALTHY':'UNAVAILABLE') + ' detail=' + detail + (model?' model='+model:'')); };
const fetchT = (url,opts={}) => fetch(url,{...opts,signal:AbortSignal.timeout(12000)});
const prompt = 'Return exactly this JSON object and no other text: {"probe":"ok"}';
const valid = s => { try { const x=JSON.parse(s); return x && x.probe==='ok'; } catch { return false; } };
const chatText = p => typeof p?.choices?.[0]?.message?.content==='string' ? p.choices[0].message.content.trim() : '';
const openRouterFailureDetails = (response, payload) => {
 const error = payload?.error && typeof payload.error === 'object' ? payload.error : {};
 const rawMessage = typeof error.message === 'string' ? error.message : '';
 const message = rawMessage.replace(/Bearer\s+[^\s]+/gi,'Bearer [redacted]').replace(/\s+/g,' ').trim().slice(0,180);
 const code = typeof error.code === 'string' || typeof error.code === 'number' ? String(error.code).slice(0,48) : '';
 const headers = [
  ['retry_after','retry-after'],
  ['rate_limit_limit','x-ratelimit-limit'],
  ['rate_limit_remaining','x-ratelimit-remaining'],
  ['rate_limit_reset','x-ratelimit-reset'],
  ['requests_limit','x-ratelimit-requests-limit'],
  ['requests_remaining','x-ratelimit-requests-remaining'],
  ['requests_reset','x-ratelimit-requests-reset']
 ];
 const details = ['HTTP_'+response.status];
 if(code) details.push('code='+code);
 if(message) details.push('error='+message);
 for(const [label,name] of headers){ const value=response.headers.get(name); if(value) details.push(label+'='+value.slice(0,80)); }
 return details.join(';');
};
async function openrouter(){
 const k=process.env.OPENROUTER_API_KEY?.trim();
 if(!k)return record('openrouter',false,'missing_key');
 const primary=process.env.OPENROUTER_MODEL?.trim()||'openrouter/free';
 const fallback=process.env.OPENROUTER_FALLBACK_MODEL?.trim()||'google/gemma-4-26b-a4b-it:free';
 const models=[...new Set([primary,fallback,'openrouter/free'].filter(Boolean))];
 const attempts=[];
 for(const model of models){
  try {
   const r=await fetchT('https://openrouter.ai/api/v1/chat/completions',{method:'POST',headers:{Authorization:'Bearer '+k,'Content-Type':'application/json','HTTP-Referer':'https://github.com/emmabledan-stack/astrocade-qa-automation-live.','X-Title':'Astrocade provider preflight'},body:JSON.stringify({model,messages:[{role:'system',content:'Return valid JSON only.'},{role:'user',content:prompt}],response_format:{type:'json_object'},temperature:0,max_tokens:64})});
   const p=await r.json().catch(()=>({}));
   if(r.ok&&valid(chatText(p))){
    const actual=p.model||model;
    attempts.push(model+':PASS');
    console.log('OPENROUTER_MODEL_PROBE model='+model+' status=PASS');
    record('openrouter',true,'live_json_completion_passed; '+attempts.join(', '),actual);
    put('validated_openrouter_model',model);
    return;
   }
   const status=r.ok?'HTTP_'+r.status+'_invalid_json':openRouterFailureDetails(r,p);
   attempts.push(model+':'+status);
   console.log('OPENROUTER_MODEL_PROBE model='+model+' status='+status);
  }catch(e){
   const status=e.name==='TimeoutError'?'TIMEOUT':(e?.name||'NETWORK_OR_PROVIDER_ERROR');
   attempts.push(model+':'+status);
   console.log('OPENROUTER_MODEL_PROBE model='+model+' status='+status);
  }
 }
 record('openrouter',false,'all_configured_routes_failed; '+attempts.join(', '));
}
async function cloudflare(){
 const account=process.env.CLOUDFLARE_ACCOUNT_ID?.trim();
 const token=process.env.CLOUDFLARE_API_TOKEN?.trim();
 const model=process.env.CLOUDFLARE_MODEL?.trim()||'@cf/zai-org/glm-4.7-flash';
 const gateway=process.env.CLOUDFLARE_AI_GATEWAY_ID?.trim()||'default';
 if(!account||!token)return record('cloudflare',false,'missing_account_id_or_api_token',model);
 if(!/^@cf\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(model))return record('cloudflare',false,'invalid_model_id',model);
 try{
  const r=await fetchT('https://api.cloudflare.com/client/v4/accounts/'+encodeURIComponent(account)+'/ai/run/'+model,{method:'POST',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json','cf-aig-gateway-id':gateway},body:JSON.stringify({messages:[{role:'system',content:'Return exactly the requested JSON object. Do not include analysis or any other text.'},{role:'user',content:prompt}],max_tokens:512,temperature:0,options:{rejectIfBusy:true}})},30000);
  const p=await r.json().catch(()=>({}));
  const response=p?.result?.response;
  const choices=Array.isArray(p?.result?.choices)?p.result.choices:(Array.isArray(response?.choices)?response.choices:[]);
  const choice=choices[0]&&typeof choices[0]==='object'?choices[0]:{};
  const message=choice?.message&&typeof choice.message==='object'?choice.message:{};
  const content=message.content;
  const s=typeof response==='string'?response.trim():(typeof content==='string'?content.trim():(typeof content?.text==='string'?content.text.trim():(Array.isArray(content)?content.map(x=>typeof x?.text==='string'?x.text:'').join('').trim():(typeof message.text==='string'?message.text.trim():(typeof response?.text==='string'?response.text.trim():'')))));
  if(!r.ok||p.success===false||!valid(s)){
   const errors=Array.isArray(p.errors)?p.errors.map(x=>typeof x?.message==='string'?x.message:'').filter(Boolean).join('; '):'';
   const preview=(typeof response==='string'?response:JSON.stringify(content??message.text??null)).replace(/Bearer\s+[^\s]+/gi,'Bearer [redacted]').replace(/(api[_-]?key|token|secret)\s*[:=]\s*[^\s,;]+/gi,'$1=[redacted]').replace(/\s+/g,' ').slice(0,180);
   const resultKeys=p?.result&&typeof p.result==='object'?Object.keys(p.result).join(','):'none';
   const completionTokens=p?.result?.usage?.completion_tokens??'unknown';
   const detail='http_'+r.status+'; success='+String(p.success)+'; result_keys='+resultKeys+'; choices='+choices.length+'; finish_reason='+String(choice?.finish_reason??'unknown')+'; message_keys='+Object.keys(message||{}).join(',')+'; content_type='+typeof content+'; completion_tokens='+completionTokens+'; errors='+(errors||'none')+'; response_preview='+(preview||'empty');
   return record('cloudflare',false,'live_inference_failed: '+detail,model);
  }
  record('cloudflare',true,'live_json_inference_passed',model);
  put('validated_cloudflare_model',model);
 }catch(e){record('cloudflare',false,e.name==='TimeoutError'?'timeout':'network_or_provider_error',model);}
}
async function gemini(){
 const k=process.env.GEMINI_API_KEY?.trim();
 if(!k||k==='MY_GEMINI_API_KEY')return record('gemini',false,'missing_key');
 try {
  const l=await fetchT('https://generativelanguage.googleapis.com/v1beta/models?key='+encodeURIComponent(k));
  const d=await l.json().catch(()=>({}));
  if(!l.ok)return record('gemini',false,'model_list_http_'+l.status);
  const available=(d.models||[]).filter(x=>(x.supportedGenerationMethods||[]).includes('generateContent')&&/flash/i.test(x.name||'')&&!/(?:tts|audio|embedding|image|video|veo|live|robotics)/i.test(x.name||''));
  const exact=available.find(x=>/^models\/gemini-2\.5-flash$/i.test(x.name||''));
  const candidates=[...new Map([...(exact?[exact]:[]),...available.filter(x=>/gemini-2\.5-flash/i.test(x.name||'')),...available].map(x=>[x.name,x])).values()].slice(0,5);
  if(!candidates.length)return record('gemini',false,'no_text_generation_flash_model');
  const attempts=[];
  for(const chosen of candidates){
   try{
    const r=await fetchT('https://generativelanguage.googleapis.com/v1beta/'+chosen.name+':generateContent?key='+encodeURIComponent(k),{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({contents:[{parts:[{text:prompt}]}],generationConfig:{responseMimeType:'application/json',maxOutputTokens:64,temperature:0}})});
    const p=await r.json().catch(()=>({}));
    const s=(p.candidates?.[0]?.content?.parts||[]).map(x=>x.text||'').join('').trim();
    if(r.ok&&valid(s)){
     const model=chosen.name.replace(/^models\//,'');
     console.log('GEMINI_MODEL_PROBE model='+chosen.name+' status=PASS');
     record('gemini',true,'live_json_completion_passed',model);
     put('validated_gemini_model',model);
     return;
    }
    const status='HTTP_'+r.status+(r.ok?'_invalid_json':'');
    attempts.push(chosen.name+':'+status);
    console.log('GEMINI_MODEL_PROBE model='+chosen.name+' status='+status);
   }catch(e){
    const status=e.name==='TimeoutError'?'TIMEOUT':'NETWORK_OR_PROVIDER_ERROR';
    attempts.push(chosen.name+':'+status);
    console.log('GEMINI_MODEL_PROBE model='+chosen.name+' status='+status);
   }
  }
  record('gemini',false,'all_text_flash_models_failed; '+attempts.join(', '));
 }catch(e){record('gemini',false,e.name==='TimeoutError'?'timeout':'network_or_provider_error');}
}
async function groq(){ const k=process.env.GROQ_API_KEY?.trim(); if(!k)return record('groq',false,'missing_key'); try { const l=await fetchT('https://api.groq.com/openai/v1/models',{headers:{Authorization:'Bearer '+k}}); const d=await l.json().catch(()=>({})); if(!l.ok)return record('groq',false,'model_list_http_'+l.status); const a=(d.data||[]).filter(x=>x.active!==false&&typeof x.id==='string'&&!/(whisper|embedding|tts|speech|audio)/i.test(x.id)); const pref=['llama-3.3-70b-versatile','openai/gpt-oss-120b','qwen/qwen3-32b','llama-3.1-8b-instant']; const model=pref.find(id=>a.some(x=>x.id===id))||a[0]?.id; if(!model)return record('groq',false,'no_chat_model'); const r=await fetchT('https://api.groq.com/openai/v1/chat/completions',{method:'POST',headers:{Authorization:'Bearer '+k,'Content-Type':'application/json'},body:JSON.stringify({model,messages:[{role:'system',content:'Return valid JSON only.'},{role:'user',content:prompt}],response_format:{type:'json_object'},temperature:0,max_tokens:64})}); const p=await r.json().catch(()=>({})); if(!r.ok||!valid(chatText(p)))return record('groq',false,'completion_http_'+r.status+'_or_invalid_json',model); record('groq',true,'live_json_completion_passed',model); put('validated_groq_model',model); }catch(e){record('groq',false,e.name==='TimeoutError'?'timeout':'network_or_provider_error');} }
async function theta(){
 const k=process.env.THETA_API_KEY?.trim(), model=process.env.THETA_MODEL?.trim();
 if(process.env.THETA_ENABLE_FALLBACK!=='true'||!k||!model)return record('theta',false,'not_enabled_or_missing_credentials_or_model');
 let client, transport;
 const bounded=async(promise,ms,label)=>{
  let timer;
  try{return await Promise.race([promise,new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error(label+'_timeout')),ms);})]);}
  finally{clearTimeout(timer);}
 };
 const boundedClose=async(close)=>{
  let timer;
  try{await Promise.race([close(),new Promise(resolve=>{timer=setTimeout(resolve,2000);})]);}
  catch{}
  finally{clearTimeout(timer);}
 };
 try {
  const {Client}=await import('@modelcontextprotocol/sdk/client/index.js');
  const {StreamableHTTPClientTransport}=await import('@modelcontextprotocol/sdk/client/streamableHttp.js');
  client=new Client({name:'astrocade-provider-preflight',version:'1.0.0'});
  transport=new StreamableHTTPClientTransport(new URL(process.env.THETA_MCP_URL?.trim()||'https://controller.thetaedgecloud.com/mcp'),{requestInit:{headers:{Authorization:'Bearer '+k}}});
  await bounded(client.connect(transport),10000,'connect');
  const tools=await bounded(client.listTools(),10000,'list_tools');
  if(!tools.tools.some(t=>t.name==='infer'))return record('theta',false,'infer_tool_missing',model);
  if(!tools.tools.some(t=>t.name==='list_services'))return record('theta',false,'list_services_tool_missing',model);
  const listed=await bounded(client.callTool({name:'list_services',arguments:{}}),10000,'list_services');
  let serviceData=listed?.structuredContent??(listed?.content||[]).map(x=>x.text||'').join('\n');
  if(typeof serviceData==='string'){try{serviceData=JSON.parse(serviceData);}catch{}}
  const serviceNames=new Set();
  const collectServiceNames=(value,key='')=>{
   if(Array.isArray(value)){for(const item of value)collectServiceNames(item,key);return;}
   if(!value||typeof value!=='object'){
    if(typeof value==='string'&&/(service|name|alias|model|id)/i.test(key))serviceNames.add(value.trim());
    return;
   }
   for(const [childKey,childValue] of Object.entries(value))collectServiceNames(childValue,childKey);
  };
  collectServiceNames(serviceData);
  // Theta's list_services currently returns Markdown text with service aliases in parentheses.
  if(typeof serviceData==='string'){
   for(const match of serviceData.matchAll(/\\(([a-z0-9][a-z0-9_-]{1,})\\)/gi))serviceNames.add(match[1]);
  }
  const normalizeService=value=>String(value).toLowerCase().replace(/[^a-z0-9]/g,'');
  const configuredService=normalizeService(model);
  const resolvedModel=[...serviceNames].find(name=>normalizeService(name)===configuredService);
  if(!resolvedModel){
   const available=[...serviceNames].filter(name=>/glm|llama|qwen|deepseek|gemma/i.test(name)).slice(0,12).join(',');
   const listPreview=(typeof serviceData==='string'?serviceData:JSON.stringify(serviceData??null)).replace(/Bearer\s+[^\s]+/gi,'Bearer [redacted]').replace(/(api[_-]?key|token|secret)\s*[:=]\s*[^\s,;]+/gi,'$1=[redacted]').replace(/\s+/g,' ').slice(0,360);
   return record('theta',false,'configured_service_not_found_after_list_services; list_error='+String(listed?.isError===true)+'; available_llm_services='+(available||'unrecognized_service_list')+'; service_list_preview='+(listPreview||'empty'),model);
  }
  const r=await bounded(client.callTool({name:'infer',arguments:{service:resolvedModel,input:{messages:[{role:'system',content:'Return valid JSON only.'},{role:'user',content:prompt}]},wait:30}}),45000,'inference');
  const structured=r?.structuredContent;
  const s=typeof structured==='string'?structured:(typeof structured?.text==='string'?structured.text:(structured?JSON.stringify(structured):(r?.content||[]).map(x=>x.text||'').join('')));
  if(r?.isError||!valid(String(s).trim())){
   const raw=(r?.content||[]).map(x=>x.text||'').join(' ')||String(s);
   const safe=raw.replace(/Bearer\s+[^\s]+/gi,'Bearer [redacted]').replace(/(api[_-]?key|token|secret)\s*[:=]\s*[^\s,;]+/gi,'$1=[redacted]').replace(/\s+/g,' ').trim().slice(0,160);
   return record('theta',false,(r?.isError?'inference_tool_error: ':'invalid_json_response: ')+safe,model);
  }
  record('theta',true,'live_inference_passed',resolvedModel);
  put('validated_theta_model',resolvedModel);
 }catch(e){
  record('theta',false,String(e?.message||'').includes('_timeout')?'timeout':'connection_or_inference_error',model);
 }finally{
  if(client) await boundedClose(()=>client.close());
  if(transport) await boundedClose(()=>transport.close());
 }
}
// Independent health probes run concurrently; a slow fallback cannot delay OpenRouter proof.
await Promise.all([openrouter(), cloudflare(), gemini(), groq(), theta()]);
for(const p of ['cloudflare','gemini','groq','theta','openrouter']){const x=results.find(r=>r.p===p);put(p+'_healthy',x?.ok?'true':'false');}
const order=['cloudflare','gemini','groq','theta','openrouter'], healthy=order.filter(p=>results.find(x=>x.p===p)?.ok);
const openrouterHealthy=results.find(x=>x.p==='openrouter')?.ok===true;
put('openrouter_proof',openrouterHealthy?'PASS':'FAIL');
const lines=['### Live repair-provider preflight','','| Priority | Provider | Status | Detail |','|---:|---|---|---|',...order.map((p,i)=>{const x=results.find(r=>r.p===p);return '| '+(i+1)+' | '+p+' | '+(x?.ok?'HEALTHY':'UNAVAILABLE')+' | '+(x?.detail||'not checked')+' |';}),'','OpenRouter final-fallback model-chain JSON proof: '+(openrouterHealthy?'PASS':'FAIL')+'.','Selected order: '+(healthy.join(' → ')||'none')+'. Only live-probe-passing providers may be used.'];
fs.appendFileSync(summary,lines.join('\n')+'\n');
if(!healthy.length){console.error('No repair provider passed preflight. Game testing and game changes are blocked.');process.exit(1);}
console.log('OPENROUTER_FINAL_FALLBACK_PROOF='+(openrouterHealthy?'PASS':'FAIL'));
console.log('REPAIR_PROVIDER_ORDER='+healthy.join(' -> '));