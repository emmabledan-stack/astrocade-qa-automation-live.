import fs from 'node:fs';
import { buildOrcaRouterPreflightModels, isValidOrcaRouterRepairPayload, shouldContinueOrcaRouterPreflight, shouldRotateOrcaRouterAccount } from './orcarouter-preflight-utils.mjs';
import { buildGroqPreflightCandidates, isModelSpecificGroqRateLimit } from './groq-preflight-utils.mjs';
import { buildCloudflareCredentialPairs, shouldRotateCloudflareToken, unpairedCloudflareTokenSlots } from './cloudflare-preflight-utils.mjs';
const out = process.env.GITHUB_OUTPUT, summary = process.env.GITHUB_STEP_SUMMARY;
const results = [];
const put = (k,v) => fs.appendFileSync(out, k + '=' + v + '\n');
const record = (p,ok,detail,model='') => { results.push({p,ok,detail,model}); console.log('PROVIDER_PREFLIGHT provider=' + p + ' status=' + (ok?'HEALTHY':'UNAVAILABLE') + ' detail=' + detail + (model?' model='+model:'')); };
const fetchT = (url,opts={},timeoutMs=12000) => fetch(url,{...opts,signal:AbortSignal.timeout(timeoutMs)});
const orcaRouterRepairPrompt = [
  'You are validating the exact Astrocade repair response schema.',
  'The complete source file game.js is exactly: const score = 0;',
  'Return exactly this JSON shape, with no extra wrapper: {"canSafelyRepair":true,"rootCause":"score initialization is incorrect","summary":"Corrected the initial score","patches":[{"fileName":"game.js","updatedContent":"const score = 1;"}]}.',
  'The patches array must contain exactly one object. Use the exact property names fileName and updatedContent.',
  'updatedContent must be the complete updated source file, not a diff. The complete updated game.js must be exactly const score = 1;',
  'Return valid JSON only. Do not use Markdown, code fences, or add prose.'
].join('\n');
const normalizeJson = value => { let t=String(value||'').trim(); if(t.startsWith('```json'))t=t.slice(7).trim(); else if(t.startsWith('```'))t=t.slice(3).trim(); if(t.endsWith('```'))t=t.slice(0,-3).trim(); try{JSON.parse(t);return t;}catch{} const a=t.indexOf('{'),b=t.lastIndexOf('}'); if(a>=0&&b>a){const c=t.slice(a,b+1);try{JSON.parse(c);return c;}catch{}} return ''; };
const valid = s => { try { const x=JSON.parse(normalizeJson(s)); return x && x.probe==='ok'; } catch { return false; } };
const validRepair = s => isValidOrcaRouterRepairPayload(normalizeJson(s));
const repairShape = s => {
 const normalized=normalizeJson(s);
 try{
  const value=JSON.parse(normalized),patches=Array.isArray(value.patches)?value.patches:[];
  const patch=patches[0]&&typeof patches[0]==='object'?patches[0]:{};
  return JSON.stringify({keys:Object.keys(value),canSafelyRepair:value.canSafelyRepair,patchCount:patches.length,patchKeys:Object.keys(patch),fileName:patch.fileName,updatedContentLength:typeof patch.updatedContent==='string'?patch.updatedContent.length:0});
 }catch{return 'invalid_json; response_length='+String(s||'').length;}
};
const safeOutput = value => String(value||'').replace(/[\r\n]/g,'').slice(0,160);
const safeDiagnosticPreview = value => String(value||'').replace(/Bearer\s+[^\s]+/gi,'Bearer [redacted]').replace(/(?:api[_-]?key|token)\s*[:=]\s*[^\s,;]+/gi,'credential=[redacted]').replace(/\s+/g,' ').slice(0,180);
const deepText = value => { if(typeof value==='string')return value; if(Array.isArray(value))return value.map(deepText).filter(Boolean).join('\\n'); if(!value||typeof value!=='object')return ''; if(typeof value.text==='string')return value.text; if(typeof value.content==='string')return value.content; if(Array.isArray(value.choices)&&typeof value.choices[0]?.message?.content==='string')return value.choices[0].message.content; for(const key of ['structuredContent','result','data','output','response','content','parts']){const found=deepText(value[key]);if(found)return found;} return ''; };
const chatText = p => { const content=p?.choices?.[0]?.message?.content; return (typeof content==='string'?content:deepText(content)).trim(); };
const cloudflareText = p => {
 const result=p?.result&&typeof p.result==='object'?p.result:{};
 const response=result.response&&typeof result.response==='object'?result.response:{};
 const choices=Array.isArray(result.choices)?result.choices:Array.isArray(response.choices)?response.choices:Array.isArray(p?.choices)?p.choices:[];
 const first=choices[0]&&typeof choices[0]==='object'?choices[0]:{};
 const message=first.message&&typeof first.message==='object'?first.message:{};
 const candidates=[
  typeof result.response==='string'?result.response:'',
  message.content,deepText(message.content),message.output_text,first.text,
  result.output_text,result.content,result.text,response.content,response.text,
  p?.output_text,p?.content,p?.text,typeof p?.response==='string'?p.response:'',
  // Cloudflare JSON Mode wraps structured model output as result.response: { ... }.
  // Serialise that object instead of treating it as absent text.
  result.response&&typeof result.response==='object'&&!Array.isArray(result.response)?JSON.stringify(result.response):'',
  p?.response&&typeof p.response==='object'&&!Array.isArray(p.response)?JSON.stringify(p.response):''
 ];
 return candidates.find(value=>typeof value==='string'&&value.trim())?.trim()||'';
};
const orcaRouterFailureDetails = (response, payload) => {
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
  ['requests_reset','x-ratelimit-requests-reset'],
  ['request_id','x-request-id'],
  ['request_id_alt','request-id']
 ];
 const details = ['HTTP_'+response.status];
 if(code) details.push('code='+code);
 if(message) details.push('error='+message);
 for(const [label,name] of headers){ const value=response.headers.get(name); if(value) details.push(label+'='+value.slice(0,80)); }
 return details.join(';');
};
async function orcarouterSingleKey(){
 const k=process.env.ORCAROUTER_API_KEY?.trim();
 let availableModels=[];
 try {
  const catalogResponse=await fetchT('https://api.orcarouter.ai/v1/models',{headers:{Authorization:'Bearer '+(process.env.ORCAROUTER_API_KEY?.trim()||'')}});
  const catalogPayload=await catalogResponse.json().catch(()=>({}));
  if(catalogResponse.ok&&Array.isArray(catalogPayload.data)) availableModels=catalogPayload.data;
  console.log('ORCAROUTER_CATALOG_DISCOVERY status=HTTP_'+catalogResponse.status+' text_models='+availableModels.filter(x=>String(x.architecture?.modality||'').includes('->text')&&!/(embedding|moderation|whisper|tts|speech|audio|image|video)/i.test(String(x.id||''))).length);
 } catch(error) { console.log('ORCAROUTER_CATALOG_DISCOVERY status='+(error?.name||'unavailable')); }
 const models=buildOrcaRouterPreflightModels(process.env.ORCAROUTER_MODEL,process.env.ORCAROUTER_FALLBACK_MODEL,availableModels).slice(0,4);
 put('orcarouter_http_status','0');
 put('orcarouter_actual_model','');
 put('orcarouter_request_id','');
 put('validated_orcarouter_model','');
 if(!k)return record('orcarouter',false,'missing_key',models[0]);
 const attempts=[];
 let lastStatus=0,lastModel=models[0]||'',lastActualModel='',lastRequestId='';
 for(let index=0;index<models.length;index++){
  const model=models[index];
  console.log('ORCAROUTER_MODEL_PROBE model='+model+' outcome=started attempt='+(index+1));
  try{
   const r=await fetchT('https://api.orcarouter.ai/v1/chat/completions',{
    method:'POST',
    headers:{Authorization:'Bearer '+k,'Content-Type':'application/json','HTTP-Referer':'https://github.com/emmabledan-stack/astrocade-qa-automation-live.','X-Title':'Astrocade provider preflight'},
    body:JSON.stringify({
     model,
     messages:[
      {role:'system',content:'Return strict JSON only, matching the requested complete-source repair schema.'},
      {role:'user',content:orcaRouterRepairPrompt}
     ],
     response_format:{type:'json_object'},
     temperature:0,
     max_completion_tokens:512
    })
   },120000);
   const payload=await r.json().catch(()=>({}));
   const actualModel=typeof payload?.model==='string'?payload.model.trim():'';
   const requestId=(typeof payload?.id==='string'&&payload.id.trim())||
    r.headers.get('x-request-id')||r.headers.get('request-id')||'';
   const repairJsonValid=validRepair(chatText(payload));
   const success=r.status===200&&repairJsonValid&&Boolean(actualModel)&&Boolean(requestId);
   lastStatus=r.status;
   lastModel=model;
   lastActualModel=safeOutput(actualModel);
   lastRequestId=safeOutput(requestId);
   if(success){
    put('orcarouter_http_status','200');
    put('orcarouter_actual_model',lastActualModel);
    put('orcarouter_request_id',lastRequestId);
    put('validated_orcarouter_model',model);
    console.log('ORCAROUTER_MODEL_PROBE model='+model+' status=PASS actual_model='+lastActualModel+' request_id='+lastRequestId);
    console.log('ORCAROUTER_FINAL_FALLBACK_PROOF=PASS');
    return record('orcarouter',true,'live_actionable_repair_schema_passed; actual_model='+lastActualModel+'; request_id='+lastRequestId,model);
   }
   const errorMessage=typeof payload?.error?.message==='string'?payload.error.message:'';
   const detail=r.status===200
    ? 'HTTP_200_invalid_repair_json_or_missing_model_or_request_id; shape='+repairShape(chatText(payload))
    : orcaRouterFailureDetails(r,payload);
   attempts.push(model+':'+detail);
   console.log('ORCAROUTER_MODEL_PROBE model='+model+' status=HTTP_'+r.status+' valid_repair_json='+String(repairJsonValid)+' actual_model='+(lastActualModel||'missing')+' request_id='+(lastRequestId||'missing'));
   if(!shouldContinueOrcaRouterPreflight(r.status,errorMessage,success))break;
  }catch(error){
   const status=error?.name==='TimeoutError'?504:503;
   lastStatus=status;
   lastModel=model;
   const detail=error?.name==='TimeoutError'?'TIMEOUT':(error?.name||'NETWORK_OR_PROVIDER_ERROR');
   attempts.push(model+':'+detail);
   console.log('ORCAROUTER_MODEL_PROBE model='+model+' status='+detail);
   if(!shouldContinueOrcaRouterPreflight(status,detail,false))break;
  }
 }
 put('orcarouter_http_status',String(lastStatus));
 put('orcarouter_actual_model',lastActualModel);
 put('orcarouter_request_id',lastRequestId);
 console.log('ORCAROUTER_FINAL_FALLBACK_PROOF=FAIL');
 return record('orcarouter',false,attempts.join(' | ')||'all_model_routes_failed',lastModel);
}
async function orcarouter(){
 if(process.env.ORCAROUTER_ENABLED === 'false')return record('orcarouter',false,'disabled_by_config',process.env.ORCAROUTER_MODEL||'orcarouter/free');
 const original=process.env.ORCAROUTER_API_KEY;
 const configured=[
  ['ORCAROUTER_API_KEY',original],
  ['ORCAROUTER_API_KEY1',process.env.ORCAROUTER_API_KEY1],
  ['ORCAROUTER_API_KEY2',process.env.ORCAROUTER_API_KEY2],
  ['ORCAROUTER_API_KEY3',process.env.ORCAROUTER_API_KEY3]
 ].map(([slot,value])=>({slot,value:String(value||'').trim()})).filter(item=>item.value);
 const seen=new Set();
 const keys=configured.filter(item=>{if(seen.has(item.value))return false;seen.add(item.value);return true;});
 if(!keys.length)return record('orcarouter',false,'missing_key');
 const outcomes=[];
 try{
  for(const key of keys){
   process.env.ORCAROUTER_API_KEY=key.value;
   const before=results.length;
   await orcarouterSingleKey();
   const outcome=results[results.length-1];
   if(outcome?.p==='orcarouter'){
    outcomes.push({slot:key.slot,ok:outcome.ok===true,detail:outcome.detail,model:outcome.model});
    results.splice(before);
    console.log('ORCAROUTER_KEY_PROBE key_slot='+key.slot+' outcome='+(outcome.ok?'healthy':'unavailable')+' account_wide_rotation='+String(shouldRotateOrcaRouterAccount(outcome.detail||''))+' configured_key_slots='+keys.length);
   }else{
    outcomes.push({slot:key.slot,ok:false,detail:'probe_result_missing'});
    results.splice(before);
    console.log('ORCAROUTER_KEY_PROBE key_slot='+key.slot+' outcome=unavailable configured_key_slots='+keys.length+' reason=probe_result_missing');
   }
  }
 }finally{
  process.env.ORCAROUTER_API_KEY=original;
 }
 const healthy=outcomes.filter(item=>item.ok);
 const failed=outcomes.filter(item=>!item.ok);
 if(healthy.length){
  put('orcarouter_healthy','true');
  put('orcarouter_proof','PASS');
  put('validated_orcarouter_model',healthy[0].model||'');
  record('orcarouter',true,'individually_probed_key_slots='+keys.length+'; healthy_key_slots='+healthy.map(item=>item.slot).join(',')+'; unavailable_key_slots='+failed.map(item=>item.slot).join(','),healthy[0].model);
 }else{
  put('orcarouter_healthy','false');
  put('orcarouter_proof','FAIL');
  record('orcarouter',false,'all_configured_keys_failed; '+failed.map(item=>item.slot+':'+String(item.detail||'unavailable')).join(' | '));
 }
}

async function cloudflareSingleToken(){
 const account=process.env.CLOUDFLARE_ACCOUNT_ID?.trim(),token=process.env.CLOUDFLARE_API_TOKEN?.trim();
 const configured=process.env.CLOUDFLARE_MODEL?.trim()||'@cf/zai-org/glm-4.7-flash';
 if(!account||!token)return record('cloudflare',false,'missing_account_id_or_api_token',configured);
 const base='https://api.cloudflare.com/client/v4/accounts/'+encodeURIComponent(account)+'/ai/';
 const headers={Authorization:'Bearer '+token,'Content-Type':'application/json','cf-aig-gateway-id':process.env.CLOUDFLARE_AI_GATEWAY_ID?.trim()||'default'};
 try{
  // Discover this account's current text-generation catalogue; a retired or
  // unavailable configured model must not disable Cloudflare as primary.
  let catalog=[];
  try{
   const listed=await fetchT(base+'models/search?task=Text%20Generation&per_page=100',{headers},20000);
   const body=await listed.json().catch(()=>({}));
   if(listed.ok&&body.success!==false&&Array.isArray(body.result)){
    // Runtime repair accepts @cf model IDs only; do not preflight @hf models that runtime cannot call.
    catalog=body.result.map(x=>String(x.model_id||'')).filter(id=>/^@cf\//.test(id)&&!/(embedding|rerank|whisper|tts|speech|audio|image|video|transcription)/i.test(id));
   }
  }catch{}
  // GLM-4.7/5.3 are valid text-generation models but are not in Cloudflare's
  // documented JSON Mode allowlist. Probe the configured model with prompt-only
  // JSON first, then other account-listed @cf text-generation models. Runtime
  // validates every response against the complete repair schema.
  const candidates=[...new Set([
   configured,
   '@cf/zai-org/glm-4.7-flash',
   '@cf/zai-org/glm-5.3',
   '@cf/meta/llama-3.3-70b-instruct-fp8-fast',
   ...catalog
  ].filter(Boolean))].slice(0,12);
  const jsonModeModels=new Set([
   '@cf/meta/llama-3.3-70b-instruct-fp8-fast',
   '@cf/meta/llama-3-8b-instruct',
   '@cf/meta/llama-3.1-8b-instruct',
   '@cf/deepseek-ai/deepseek-r1-distill-qwen-32b'
  ]);
  const attempts=[];
  for(const model of candidates){
   try{
    const requestBody={
     messages:[
      {role:'system',content:'Return strict JSON matching the complete-source Astrocade repair schema. If structured JSON mode is unavailable, still return one valid JSON object and no Markdown.'},
      {role:'user',content:orcaRouterRepairPrompt}
     ],
     max_completion_tokens:512,
     reasoning_effort:null,
     chat_template_kwargs:{enable_thinking:false},
     temperature:0
    };
    if(jsonModeModels.has(model))requestBody.response_format={type:'json_object'};
    const r=await fetchT(base+'run/'+model,{method:'POST',headers,body:JSON.stringify(requestBody)},30000);
    const p=await r.json().catch(()=>({}));
    const output=cloudflareText(p);
    if(r.ok&&p.success!==false&&validRepair(output)){
     put('validated_cloudflare_model',model);
     put('cloudflare_catalog_models_tested',String(attempts.length+1));
     console.log('CLOUDFLARE_MODEL_PROBE model='+model+' status=PASS');
     return record('cloudflare',true,'live_actionable_repair_schema_passed; catalog_models_tested='+(attempts.length+1),model);
    }
    const message=Array.isArray(p.errors)&&typeof p.errors[0]?.message==='string'?p.errors[0].message.replace(/Bearer\s+[^\s]+/gi,'Bearer [redacted]').replace(/[\r\n]/g,' ').slice(0,100):'invalid_or_non_actionable_repair_json';
    attempts.push(model+':HTTP_'+r.status+':'+message+'; shape='+repairShape(output));
    console.log('CLOUDFLARE_MODEL_PROBE model='+model+' status=HTTP_'+r.status+' detail='+message+' response_shape='+repairShape(output));
    if([401,403,402,429].includes(r.status))break;
   }catch(e){attempts.push(model+':'+(e?.name||'network_error'));console.log('CLOUDFLARE_MODEL_PROBE model='+model+' status='+(e?.name||'network_error'));}
  }
  put('cloudflare_catalog_models_tested',String(attempts.length));
  record('cloudflare',false,'no_available_text_model_passed_actionable_repair_schema; tested='+attempts.length+'; '+attempts.slice(0,8).join(' | '),configured);
 }catch(e){record('cloudflare',false,e?.name==='TimeoutError'?'timeout':'catalog_or_inference_error',configured);}
}

async function cloudflare(){
 const configured=process.env.CLOUDFLARE_MODEL?.trim()||'@cf/zai-org/glm-4.7-flash';
 const originalAccount=process.env.CLOUDFLARE_ACCOUNT_ID;
 const originalToken=process.env.CLOUDFLARE_API_TOKEN;
 const pairs=buildCloudflareCredentialPairs(process.env);
 const unpaired=unpairedCloudflareTokenSlots(process.env);
 for(const slot of unpaired)console.log('CLOUDFLARE_TOKEN_PROBE key_slot='+slot+' outcome=skipped reason=matching_account_id_missing');
 if(!pairs.length)return record('cloudflare',false,'missing_matching_account_id_and_token_pair');
 const outcomes=[];
 try{
  for(const pair of pairs){
   process.env.CLOUDFLARE_ACCOUNT_ID=pair.accountId;
   process.env.CLOUDFLARE_API_TOKEN=pair.token;
   const before=results.length;
   await cloudflareSingleToken();
   const outcome=results[results.length-1];
   if(outcome?.p==='cloudflare'){
    outcomes.push({slot:pair.slot,ok:outcome.ok===true,detail:outcome.detail,model:outcome.model});
    results.splice(before);
    console.log('CLOUDFLARE_TOKEN_PROBE key_slot='+pair.slot+' outcome='+(outcome.ok?'healthy':'unavailable')+' configured_account_token_pairs='+pairs.length);
    if(!outcome.ok&&!shouldRotateCloudflareToken(outcome.detail)){
     console.log('CLOUDFLARE_TOKEN_ROTATION stopped_after_slot='+pair.slot+' reason=non_account_level_http_status');
     break;
    }
   }else{
    outcomes.push({slot:pair.slot,ok:false,detail:'probe_result_missing'});
    results.splice(before);
    console.log('CLOUDFLARE_TOKEN_PROBE key_slot='+pair.slot+' outcome=unavailable configured_account_token_pairs='+pairs.length+' reason=probe_result_missing');
    break;
   }
  }
 }finally{
  process.env.CLOUDFLARE_ACCOUNT_ID=originalAccount;
  process.env.CLOUDFLARE_API_TOKEN=originalToken;
 }
 const healthy=outcomes.filter(item=>item.ok);
 const failed=outcomes.filter(item=>!item.ok);
 if(healthy.length){
  put('cloudflare_healthy','true');
  put('validated_cloudflare_model',healthy[0].model||configured);
  record('cloudflare',true,'probed_account_token_pairs='+outcomes.length+'; healthy_key_slots='+healthy.map(item=>item.slot).join(',')+'; unavailable_key_slots='+failed.map(item=>item.slot).join(','),healthy[0].model||configured);
 }else{
  put('cloudflare_healthy','false');
  record('cloudflare',false,'all_tested_account_token_pairs_failed; '+failed.map(item=>item.slot+':'+String(item.detail||'unavailable')).join(' | '),configured);
 }
}

async function gemini(){
 const k=process.env.GEMINI_API_KEY?.trim();
 if(!k||k==='MY_GEMINI_API_KEY')return record('gemini',false,'missing_key');
 try{
  const list=await fetchT('https://generativelanguage.googleapis.com/v1beta/models?key='+encodeURIComponent(k));
  const data=await list.json().catch(()=>({}));
  if(!list.ok)return record('gemini',false,'model_list_http_'+list.status);
  const available=(data.models||[]).filter(x=>(x.supportedGenerationMethods||[]).includes('generateContent')&&/flash/i.test(x.name||'')&&!/(?:tts|audio|embedding|image|video|veo|live|robotics)/i.test(x.name||''));
  const priority=['models/gemini-flash-lite-latest','models/gemini-flash-latest','models/gemini-3-flash-preview'];
  const candidates=[...new Map([...priority.map(name=>available.find(x=>x.name===name)).filter(Boolean),...available].map(x=>[x.name,x])).values()].slice(0,5);
  if(!candidates.length)return record('gemini',false,'no_text_generation_flash_model');
  const attempts=[];
  for(const chosen of candidates){
   let completed=false;
   for(let attempt=1;attempt<=2;attempt++){
    try{
     const response=await fetchT('https://generativelanguage.googleapis.com/v1beta/'+chosen.name+':generateContent?key='+encodeURIComponent(k),{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({contents:[{parts:[{text:orcaRouterRepairPrompt}]}],generationConfig:{responseMimeType:'application/json',responseSchema:{type:'OBJECT',properties:{canSafelyRepair:{type:'BOOLEAN'},rootCause:{type:'STRING'},summary:{type:'STRING'},patches:{type:'ARRAY',items:{type:'OBJECT',properties:{fileName:{type:'STRING'},updatedContent:{type:'STRING'}},required:['fileName','updatedContent']}}},required:['canSafelyRepair','rootCause','summary','patches']},maxOutputTokens:1024,temperature:0}})});
     const payload=await response.json().catch(()=>({}));
     const output=(payload.candidates?.[0]?.content?.parts||[]).map(x=>x.text||'').join('').trim();
     if(response.ok&&validRepair(output)){
      const model=chosen.name.replace(/^models\//,'');
      console.log('GEMINI_MODEL_PROBE model='+chosen.name+' status='+(attempt===1?'PASS':'PASS_AFTER_RETRY'));
      record('gemini',true,'live_actionable_repair_schema_passed',model);
      put('validated_gemini_model',model);
      return;
     }
     const status='HTTP_'+response.status+(response.ok?'_invalid_json':'');
     const preview=response.ok?' response_shape='+repairShape(output):'';
     console.log('GEMINI_MODEL_PROBE model='+chosen.name+' attempt='+attempt+' status='+status+preview);
     if(response.status===503&&attempt===1){await new Promise(resolve=>setTimeout(resolve,500));continue;}
     attempts.push(chosen.name+':'+status);
     completed=true;
     break;
    }catch(error){
     const status=error?.name==='TimeoutError'?'TIMEOUT':'NETWORK_OR_PROVIDER_ERROR';
     console.log('GEMINI_MODEL_PROBE model='+chosen.name+' attempt='+attempt+' status='+status);
     if(attempt===1&&status==='TIMEOUT'){await new Promise(resolve=>setTimeout(resolve,500));continue;}
     attempts.push(chosen.name+':'+status);
     completed=true;
     break;
    }
   }
   if(!completed)attempts.push(chosen.name+':NO_RESULT');
  }
  record('gemini',false,'all_text_flash_models_failed; '+attempts.join(', '));
 }catch(error){record('gemini',false,'model_discovery_error_'+String(error?.message||'unknown'));}
}
async function openai(){
 const key=process.env.OPENAI_API_KEY?.trim();
 if(process.env.OPENAI_ENABLE_FALLBACK!=='true')return record('openai',false,'disabled_by_config');
 if(!key)return record('openai',false,'missing_key');
 const model=process.env.OPENAI_MODEL?.trim()||'gpt-4.1-mini';
 try{
  const response=await fetchT('https://api.openai.com/v1/chat/completions',{
   method:'POST',
   headers:{Authorization:'Bearer '+key,'Content-Type':'application/json'},
   body:JSON.stringify({model,messages:[{role:'system',content:'Return strict JSON only, matching the complete-source repair schema.'},{role:'user',content:orcaRouterRepairPrompt}],response_format:{type:'json_object'},temperature:0,max_completion_tokens:1024})
  },45000);
  const payload=await response.json().catch(()=>({}));
  const output=chatText(payload);
  if(response.ok&&validRepair(output)){
   put('openai_healthy','true');
   put('validated_openai_model',typeof payload.model==='string'?payload.model:model);
   return record('openai',true,'live_actionable_repair_schema_passed',typeof payload.model==='string'?payload.model:model);
  }
  const error=typeof payload?.error?.message==='string'?safeDiagnosticPreview(payload.error.message):'';
  record('openai',false,'HTTP_'+response.status+(error?'; '+error:''),model);
 }catch(error){record('openai',false,error?.name==='TimeoutError'?'TIMEOUT':'network_or_provider_error',model);}
}

async function groqSingleKey(){
 const k=process.env.GROQ_API_KEY?.trim();
 if(!k)return record('groq',false,'missing_key');
 try{
  const l=await fetchT('https://api.groq.com/openai/v1/models',{headers:{Authorization:'Bearer '+k}});
  const d=await l.json().catch(()=>({}));
  if(!l.ok)return record('groq',false,'model_list_http_'+l.status);
  const available=(d.data||[]).filter(x=>x.active!==false&&typeof x.id==='string'&&!/(whisper|embedding|tts|speech|audio)/i.test(x.id)).map(x=>x.id);
  const candidates=buildGroqPreflightCandidates(process.env.GROQ_MODEL,available);
  if(!candidates.length)return record('groq',false,'no_chat_model');
  const attempts=[];
  for(let index=0;index<candidates.length;index++){
   const model=candidates[index];
   try{
    const r=await fetchT('https://api.groq.com/openai/v1/chat/completions',{method:'POST',headers:{Authorization:'Bearer '+k,'Content-Type':'application/json'},body:JSON.stringify({model,messages:[{role:'system',content:'Return strict JSON matching the complete-source Astrocade repair schema.'},{role:'user',content:orcaRouterRepairPrompt}],response_format:{type:'json_object'},temperature:0,max_tokens:512})});
    const rateHeaders = [
     ['requests_remaining','x-ratelimit-remaining-requests'],
     ['requests_limit','x-ratelimit-limit-requests'],
     ['requests_reset','x-ratelimit-reset-requests'],
     ['tokens_remaining','x-ratelimit-remaining-tokens'],
     ['tokens_limit','x-ratelimit-limit-tokens'],
     ['tokens_reset','x-ratelimit-reset-tokens'],
    ].map(([label,name]) => [label,r.headers.get(name)]).filter(([,value]) => value !== null);
    if(rateHeaders.length){
     const detail=rateHeaders.map(([label,value])=>label+'='+String(value).replace(/[\\r\\n]/g,'').slice(0,64)).join('; ');
     console.log('GROQ_RATE_LIMIT_HEADERS model='+model+' '+detail);
     if(summary)fs.appendFileSync(summary,'\\nGroq rate-limit snapshot ('+model+'): '+detail+'.\\n');
    }else{
     console.log('GROQ_RATE_LIMIT_HEADERS model='+model+' unavailable_on_response');
    }
    const p=await r.json().catch(()=>({}));
    const output=chatText(p);
    if(r.ok&&validRepair(output)){
     record('groq',true,'live_actionable_repair_schema_passed',model);
     put('validated_groq_model',model);
     return;
    }
    const message=typeof p?.error?.message==='string'?p.error.message:'';
    const modelSpecific=isModelSpecificGroqRateLimit(r.status,message);
    const retryable=r.status===404||r.status>=500||modelSpecific||(r.status===200&&!validRepair(output))||(r.status===400&&/model|terms acceptance|max_tokens|context_window|failed_generation|response.?format|json/i.test(message));
    const detail=r.status===200
     ? 'HTTP_200_invalid_repair_json; shape='+repairShape(output)
     : 'HTTP_'+r.status+'; '+safeDiagnosticPreview(message||'provider_error');
    attempts.push(model+':'+detail);
    console.log('GROQ_MODEL_PROBE model='+model+' status=HTTP_'+r.status+' model_specific_rate_limit='+String(modelSpecific)+' retryable='+String(retryable));
    if(!retryable||index===candidates.length-1)break;
   }catch(error){
    const detail=error?.name==='TimeoutError'?'TIMEOUT':(error?.name||'network_or_provider_error');
    attempts.push(model+':'+detail);
    console.log('GROQ_MODEL_PROBE model='+model+' status='+detail);
    if(index===candidates.length-1)break;
   }
  }
  record('groq',false,'all_candidate_models_failed; '+attempts.join(' | '),candidates[0]);
 }catch(e){record('groq',false,e?.name==='TimeoutError'?'timeout':'network_or_provider_error');}
}

async function groq(){
 const original=process.env.GROQ_API_KEY;
 const keys=[...new Set([original,process.env.GROQ_API_KEY1,process.env.GROQ_API_KEY2,process.env.GROQ_API_KEY3].map(value=>String(value||'').trim()).filter(Boolean))];
 if(!keys.length)return record('groq',false,'missing_key');
 const outcomes=[];
 for(let index=0;index<keys.length;index++){
  process.env.GROQ_API_KEY=keys[index];
  const before=results.length;
  await groqSingleKey();
  const outcome=results[results.length-1];
  if(outcome?.p==='groq'){
   outcomes.push({slot:index+1,ok:outcome.ok===true,detail:outcome.detail,model:outcome.model});
   results.splice(before);
   console.log('GROQ_KEY_PROBE key_slot='+String(index+1)+' outcome='+(outcome.ok?'healthy':'unavailable')+' configured_key_slots='+String(keys.length));
  }else{
   outcomes.push({slot:index+1,ok:false,detail:'probe_result_missing'});
   results.splice(before);
   console.log('GROQ_KEY_PROBE key_slot='+String(index+1)+' outcome=unavailable configured_key_slots='+String(keys.length)+' reason=probe_result_missing');
  }
 }
 process.env.GROQ_API_KEY=original;
 const healthy=outcomes.filter(item=>item.ok);
 const failed=outcomes.filter(item=>!item.ok);
 console.log('GROQ_KEY_PROBE_SUMMARY configured_key_slots='+String(keys.length)+' healthy_key_slots='+String(healthy.length)+' unavailable_key_slots='+String(failed.length));
 if(healthy.length){
  const selected=healthy[0];
  put('validated_groq_model',selected.model||'');
  record('groq',true,'individually_probed_key_slots='+String(keys.length)+'; healthy_key_slots='+healthy.map(item=>item.slot).join(',')+'; unavailable_key_slots='+failed.map(item=>item.slot).join(','),selected.model);
 }else{
  record('groq',false,'all_configured_keys_failed; '+failed.map(item=>'key_slot_'+String(item.slot)+':'+String(item.detail||'unavailable')).join(' | '));
 }
}
async function theta(){
 const k=process.env.THETA_API_KEY?.trim(),model=process.env.THETA_MODEL?.trim();
 if(process.env.THETA_ENABLE_FALLBACK!=='true')return record('theta',false,'disabled_by_config');
 if(!k)return record('theta',false,'missing_api_key');
 if(!model)return record('theta',false,'missing_model');
 let client;
 const bounded=(promise,ms,label)=>new Promise((resolve,reject)=>{const timer=setTimeout(()=>reject(new Error(label+'_timeout')),ms);Promise.resolve(promise).then(value=>{clearTimeout(timer);resolve(value);},error=>{clearTimeout(timer);reject(error);});});
 try{
  const {Client}=await import('@modelcontextprotocol/sdk/client/index.js');
  const {StreamableHTTPClientTransport}=await import('@modelcontextprotocol/sdk/client/streamableHttp.js');
  client=new Client({name:'astrocade-provider-preflight',version:'1.0.0'});
  const transport=new StreamableHTTPClientTransport(new URL(process.env.THETA_MCP_URL?.trim()||'https://controller.thetaedgecloud.com/mcp'),{requestInit:{headers:{Authorization:'Bearer '+k}}});
  await bounded(client.connect(transport),10000,'connect');
  const tools=await bounded(client.listTools(),10000,'list_tools');
  if(!tools.tools.some(t=>t.name==='list_services'))return record('theta',false,'list_services_tool_missing',model);
  if(!tools.tools.some(t=>t.name==='infer'))return record('theta',false,'infer_tool_missing',model);
  const listing=await bounded(client.callTool({name:'list_services',arguments:{category:'text'}}),15000,'list_services');
  const listingText=JSON.stringify(listing?.structuredContent??listing?.content??listing);
  const normalizeServiceName=(value)=>String(value||'').toLowerCase().replace(/[^a-z0-9]+/g,'');
  const configuredService=normalizeServiceName(model);
  const catalogAliasesRaw=[...listingText.matchAll(/\(([^)]+)\)/g)].map(match=>String(match[1]).trim()).filter(Boolean);
  const matchedAlias=catalogAliasesRaw.find(alias=>normalizeServiceName(alias)===configuredService);
  const serviceFound=listingText.toLowerCase().includes(model.toLowerCase())||Boolean(matchedAlias);
  if(listing?.isError||!serviceFound){
   const preview=listingText.slice(0,1200);
   return record('theta',false,'configured_service_not_found_in_live_service_catalog; configured_normalized='+configuredService+'; available_aliases='+catalogAliasesRaw.join(',')+'; catalog_preview='+preview,model);
  }
  const resolvedModel=matchedAlias??model;
  const result=await bounded(client.callTool({name:'infer',arguments:{service:resolvedModel,input:{messages:[{role:'system',content:'Return strict JSON matching the complete-source Astrocade repair schema. Do not include reasoning or markdown.'},{role:'user',content:orcaRouterRepairPrompt}],max_tokens:768,temperature:0},wait:60}}),65000,'inference');
  const responseText=deepText(result?.structuredContent??result?.content??result);
  const output=normalizeJson(responseText);
  if(result?.isError||!validRepair(String(output).trim())){
   return record('theta',false,'inference_failed_or_invalid_json; isError='+(result?.isError?'true':'false')+'; response_shape='+repairShape(responseText)+'; response_preview='+safeDiagnosticPreview(responseText),model);
  }
  record('theta',true,'live_actionable_repair_schema_passed',resolvedModel);
  put('validated_theta_model',resolvedModel);
 }catch(e){record('theta',false,String(e?.message||'').includes('_timeout')?'timeout':'connection_or_inference_error',model);}
 finally{try{await client?.close();}catch{}}
}
async function cohere() {
 const model=process.env.COHERE_MODEL?.trim()||'command-a-03-2025';
 put('cohere_http_status','0');
 put('validated_cohere_model','');
 if(process.env.COHERE_ENABLE_FALLBACK!=='true') return record('cohere',false,'disabled_by_config_trial_key_not_used',model);
 const key=process.env.COHERE_API_KEY?.trim();
 if(!key) return record('cohere',false,'missing_key',model);
 try {
  const response=await fetchT('https://api.cohere.com/v2/chat',{
   method:'POST',
   headers:{Authorization:'Bearer '+key,'Content-Type':'application/json',Accept:'application/json','X-Client-Name':'Astrocade QA Automation'},
   body:JSON.stringify({
    model,
    messages:[
     {role:'system',content:'Return strict JSON only, matching the requested complete-source repair schema.'},
     {role:'user',content:orcaRouterRepairPrompt}
    ],
    response_format:{type:'json_object'},
    temperature:0,
    max_tokens:512
   })
  },65000);
  put('cohere_http_status',String(response.status));
  const payload=await response.json().catch(()=>({}));
  const content=deepText(payload?.message?.content);
  if(!response.ok||!validRepair(content)){
   return record('cohere',false,'HTTP_'+response.status+'_or_invalid_repair_schema; response_shape='+repairShape(content),model);
  }
  put('validated_cohere_model',safeOutput(typeof payload.model==='string'?payload.model:model));
  return record('cohere',true,'live_actionable_repair_schema_passed',model);
 } catch(error) {
  return record('cohere',false,error?.name==='TimeoutError'?'timeout':'connection_or_inference_error',model);
 }
}
async function firecrawlAuxiliary() {
 const keys = [
  ['FIRECRAWL_API_KEY', process.env.FIRECRAWL_API_KEY],
  ['FIRECRAWL_API_KEY1', process.env.FIRECRAWL_API_KEY1],
  ['FIRECRAWL_API_KEY2', process.env.FIRECRAWL_API_KEY2],
 ].filter(([, value]) => typeof value === 'string' && value.trim());
 if (!keys.length) {
  put('firecrawl_healthy', 'false');
  return record('firecrawl', false, 'no_auxiliary_credentials_configured');
 }
 const attempts = [];
 for (const [keyName, keyValue] of keys) {
  try {
   const response = await fetchT('https://api.firecrawl.dev/v2/search', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + keyValue, 'Content-Type': 'application/json' },
    body: JSON.stringify({
     query: 'GitHub Actions workflow_dispatch official documentation',
     limit: 1,
     sources: [{ type: 'web' }],
     lane: 'instant',
     safe: true,
     highlights: true
    })
   }, 20000);
   const payload = await response.json().catch(() => ({}));
   const results = Array.isArray(payload?.data?.web) ? payload.data.web : [];
   if (response.ok && payload.success !== false && results.length > 0) {
    put('firecrawl_healthy', 'true');
    put('firecrawl_validated_key_name', keyName);
    console.log('FIRECRAWL_AUXILIARY_PROBE status=PASS key=' + keyName + ' references=' + results.length);
    return record('firecrawl', true, 'live_auxiliary_search_passed; references=' + results.length);
   }
   const detail = 'HTTP_' + response.status + (results.length ? '' : '_no_results');
   attempts.push(keyName + ':' + detail);
   console.log('FIRECRAWL_AUXILIARY_PROBE key=' + keyName + ' status=' + detail);
  } catch (error) {
   const detail = error?.name === 'TimeoutError' ? 'TIMEOUT' : (error?.name || 'request_failed');
   attempts.push(keyName + ':' + detail);
   console.log('FIRECRAWL_AUXILIARY_PROBE key=' + keyName + ' status=' + detail);
  }
 }
 put('firecrawl_healthy', 'false');
 return record('firecrawl', false, 'all_auxiliary_search_keys_unavailable; ' + attempts.join(' | '));
}

// Sequential live probes prove the approved Cloudflare-first fallback order; Firecrawl is tested separately as auxiliary research.
await cloudflare(); await gemini(); await openai(); await cohere(); await groq(); await theta(); await orcarouter(); await firecrawlAuxiliary();
for(const p of ['cloudflare','gemini','openai','cohere','groq','theta','orcarouter']){const x=results.find(r=>r.p===p);put(p+'_healthy',x?.ok?'true':'false');}
const order=['cloudflare','gemini','openai','cohere','groq','theta','orcarouter'], healthy=order.filter(p=>results.find(x=>x.p===p)?.ok);
const orcarouterHealthy=results.find(x=>x.p==='orcarouter')?.ok===true;
put('orcarouter_proof',orcarouterHealthy?'PASS':'FAIL');
const firecrawlHealthy=results.find(x=>x.p==='firecrawl')?.ok===true; const lines=['### Live repair-provider preflight','','| Priority | Provider | Status | Detail |','|---:|---|---|---|',...order.map((p,i)=>{const x=results.find(r=>r.p===p);return '| '+(i+1)+' | '+p+' | '+(x?.ok?'HEALTHY':'UNAVAILABLE')+' | '+(x?.detail||'not checked')+' |';}),'','OrcaRouter final-fallback repair-schema proof: '+(orcarouterHealthy?'PASS':'FAIL')+'.','Configured order: '+order.join(' → ')+'. Healthy providers: '+(healthy.join(' → ')||'none')+'. Only live-probe-passing providers may be used.','Firecrawl auxiliary live-search probe: '+(firecrawlHealthy?'PASS':'FAIL')+'.'];
fs.appendFileSync(summary,lines.join('\n')+'\n');
if(!healthy.length){console.warn('::warning::No repair provider passed the actionable repair-schema preflight. Continue deterministic source diagnostics and Chromium gameplay tests; AI-assisted repair calls will be skipped and no unverified changes will be saved.');}
console.log('OPENAI_REPAIR_PROVIDER_PROOF='+(results.find(x=>x.p==='openai')?.ok?'PASS':'FAIL'));
console.log('ORCAROUTER_FINAL_FALLBACK_PROOF='+(orcarouterHealthy?'PASS':'FAIL'));
console.log('REPAIR_PROVIDER_ORDER='+order.join(' -> '));
console.log('REPAIR_PROVIDER_AVAILABLE_ORDER='+healthy.join(' -> '));