import type { GroqFallbackRequest, GroqFallbackResult } from './groqFallback.ts';
export class CloudflareProviderError extends Error {
 readonly status:number; readonly quotaLimited:boolean; readonly authError:boolean;
 constructor(status:number,message:string){super(message.replace(/Bearer\s+[^\s]+/gi,'Bearer [redacted]').slice(0,500));this.name='CloudflareProviderError';this.status=status;this.quotaLimited=status===429||/quota|rate.?limit|neurons/i.test(message);this.authError=status===401||status===403;}
}
function extractChatText(payload:Record<string,unknown>):string{const choices=Array.isArray(payload.choices)?payload.choices:[];const first=choices[0]&&typeof choices[0]==='object'?choices[0] as Record<string,unknown>:{};const message=first.message&&typeof first.message==='object'?first.message as Record<string,unknown>:{};if(typeof message.content==='string')return message.content.trim();if(Array.isArray(message.content))return message.content.map(item=>item&&typeof item==='object'&&typeof (item as Record<string,unknown>).text==='string'?(item as Record<string,unknown>).text:'').join('').trim();const result=payload.result&&typeof payload.result==='object'?payload.result as Record<string,unknown>:{};const nestedChoices=Array.isArray(result.choices)?result.choices:[];const nestedMessage=nestedChoices[0]&&typeof nestedChoices[0]==='object'?(nestedChoices[0] as Record<string,unknown>).message as Record<string,unknown>|undefined:undefined;if(typeof nestedMessage?.content==='string')return nestedMessage.content.trim();const response=result.response;if(typeof response==='string')return response.trim();if(response&&typeof response==='object'){const nested=(response as Record<string,unknown>).choices;if(Array.isArray(nested)){const m=(nested[0] as Record<string,unknown>|undefined)?.message as Record<string,unknown>|undefined;if(typeof m?.content==='string')return m.content.trim();}}return '';}
function normalizeJsonText(value:string):string{const trimmed=value.trim().replace(/^```(?:json)?\s*/i,'').replace(/\s*```$/,'').trim();try{JSON.parse(trimmed);return trimmed;}catch{}const start=trimmed.indexOf('{'),end=trimmed.lastIndexOf('}');if(start>=0&&end>start){const candidate=trimmed.slice(start,end+1);try{JSON.parse(candidate);return candidate;}catch{}}return '';}
function validCloudflareModel(model:string):boolean{const parts=model.split('/');return parts.length===3&&parts[0]==='@cf'&&/^[A-Za-z0-9._-]+$/.test(parts[1])&&/^[A-Za-z0-9._-]+$/.test(parts[2]);}
function textOf(value:unknown):string{if(typeof value==='string')return value;if(Array.isArray(value))return value.map(textOf).filter(Boolean).join('\\n');if(value&&typeof value==='object'){const x=value as Record<string,unknown>;if(typeof x.text==='string')return x.text;if(Array.isArray(x.parts))return x.parts.map(textOf).filter(Boolean).join('\\n');}return '';}
export async function generateWithCloudflareFallback<T=string>(request:GroqFallbackRequest):Promise<GroqFallbackResult<T>>{
 const account=process.env.CLOUDFLARE_ACCOUNT_ID?.trim(),token=process.env.CLOUDFLARE_API_TOKEN?.trim(),model=process.env.CLOUDFLARE_MODEL?.trim()||'@cf/zai-org/glm-4.7-flash';
 if(!account||!token)throw new CloudflareProviderError(401,'Cloudflare account ID or API token is missing.');
 const items=Array.isArray(request.contents)?request.contents:[request.contents];
 const messages:Array<{role:string;content:string}>=[{role:'system',content:request.systemInstruction}];
 for(const item of items){const rec=item&&typeof item==='object'?item as Record<string,unknown>:{};const content=textOf(rec.parts??rec.content??item);if(content)messages.push({role:rec.role==='model'||rec.role==='assistant'?'assistant':'user',content});}
 if(messages.length===1)messages.push({role:'user',content:'Respond to the system instruction.'});
 if(!validCloudflareModel(model))throw new CloudflareProviderError(400,'Cloudflare model ID must use the @cf/vendor/model format.');
 const controller=new AbortController(),timeout=request.timeoutMs??120000,timer=setTimeout(()=>controller.abort(),timeout);
 try{
  const response=await fetch('https://api.cloudflare.com/client/v4/accounts/'+encodeURIComponent(account)+'/ai/run/'+model,{
   method:'POST',
   headers:{Authorization:'Bearer '+token,'Content-Type':'application/json',Accept:'application/json','cf-aig-gateway-id':'default'},
   body:JSON.stringify({model,messages,max_tokens:request.maxTokens??4096,temperature:0,...(request.jsonMode?{response_format:{type:'json_object'}}:{})}),
   signal:controller.signal
  });
  const payload=await response.json().catch(()=>({})) as Record<string,unknown>;
  if(!response.ok||payload.success===false){
   const error=payload.error&&typeof payload.error==='object'?payload.error as Record<string,unknown>:{};
   const errors=Array.isArray(payload.errors)?payload.errors as Array<Record<string,unknown>>:[];
   const message=typeof error.message==='string'?error.message:typeof errors[0]?.message==='string'?String(errors[0].message):'Cloudflare Workers AI failed (HTTP '+response.status+').';
   throw new CloudflareProviderError(response.status||502,message);
  }
  const raw=extractChatText(payload);
  const result=request.jsonMode?normalizeJsonText(raw):raw;
  if(!result)throw new CloudflareProviderError(502,'Cloudflare returned no usable completion text.');
  request.validateResult?.(result);
  return {model:typeof payload.model==='string'?payload.model:model,result:result as T};
 }catch(error){
  if(controller.signal.aborted)throw new CloudflareProviderError(504,'Cloudflare timed out after '+timeout+'ms.');
  if(error instanceof CloudflareProviderError)throw error;
  throw new CloudflareProviderError(503,error instanceof Error?error.message:String(error));
 }finally{clearTimeout(timer);}
}
