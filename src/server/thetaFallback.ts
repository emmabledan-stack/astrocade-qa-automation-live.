import { sanitizeDiagnosticText } from '../lib/mcpSafety.ts';
export class ThetaProviderError extends Error {
  readonly status: number; readonly quotaLimited: boolean; readonly authError: boolean;
  constructor(status: number, message: string) { super(sanitizeDiagnosticText(message)); this.name='ThetaProviderError'; this.status=status; this.quotaLimited=status===402||status===429; this.authError=status===401||status===403; }
}
export async function generateWithThetaFallback<T=string>(request: { systemInstruction:string; contents:unknown; timeoutMs?:number; apiKey?:string; serviceAlias?:string; freeInferenceConfirmed?:boolean; fetchImpl?:typeof fetch }): Promise<{model:string;result:T}> {
  const key=(request.apiKey ?? process.env.THETA_API_KEY)?.trim();
  if(!key) throw new ThetaProviderError(401,'THETA_API_KEY is not configured.');
  const free=request.freeInferenceConfirmed ?? process.env.THETA_FREE_INFERENCE_CONFIRMED?.toLowerCase()==='true';
  if(!free) throw new ThetaProviderError(402,'Theta is connected but disabled: free inference has not been confirmed. No paid request was sent.');
  const fetcher=request.fetchImpl ?? globalThis.fetch;
  const base=(process.env.THETA_API_BASE_URL || 'https://ondemand.thetaedgecloud.com').replace(/\/$/,'');
  const controller=new AbortController(); const timer=setTimeout(()=>controller.abort(),request.timeoutMs ?? 70000);
  const headers={Authorization:`Bearer ${key}`,'Content-Type':'application/json',Accept:'application/json'};
  async function read(res:Response):Promise<Record<string,unknown>> { const raw=await res.text(); let data:unknown; try {data=JSON.parse(raw);} catch {throw new ThetaProviderError(res.status||502,'Theta returned non-JSON.');} if(!res.ok){const x=data as Record<string,unknown>;throw new ThetaProviderError(res.status,String(x.message||x.error||`Theta HTTP ${res.status}`));} return data as Record<string,unknown>; }
  try {
    const catalog=await read(await fetcher(`${base}/service/list`,{headers,signal:controller.signal}));
    const catalogBody=catalog.body as Record<string,unknown>; const services=Array.isArray(catalogBody?.services)?catalogBody.services:[];
    const wanted=request.serviceAlias || process.env.THETA_SERVICE_ALIAS;
    const svc=services.find(v=>{if(!v||typeof v!=='object')return false;const s=v as Record<string,unknown>;return s.state==='public' && (wanted?s.alias===wanted:/glm.*5.*3.*flash|glm.*flash/i.test(String(s.alias||'')));}) as Record<string,unknown>|undefined;
    if(!svc) throw new ThetaProviderError(503,'No public GLM Flash service found. Set THETA_SERVICE_ALIAS to the exact service alias.');
    const predictions=svc.predictions as Record<string,Record<string,unknown>>; const prediction=predictions?.[String(svc.default_prediction)];
    const vars=prediction?.input_vars as Record<string,unknown> || {}; const keys=Object.keys(vars);
    const msgKey=keys.find(k=>/messages|conversation/i.test(k)); const promptKey=keys.find(k=>/prompt|text|input/i.test(k));
    const raw=request.contents; const userText=typeof raw==='string'?raw:Array.isArray(raw)?raw.map(v=>typeof v==='string'?v:(v&&typeof v==='object'?String((v as Record<string,unknown>).text||''):'' )).join('\n'):String(raw??'');
    const messages=[{role:'system',content:request.systemInstruction},{role:'user',content:userText}];
    const input=msgKey?{[msgKey]:messages}:promptKey?{[promptKey]:messages.map(m=>m.content).join('\n\n')}:null;
    if(!input) throw new ThetaProviderError(422,'Theta model input schema has no supported messages or prompt field.');
    const result=await read(await fetcher(`${base}/infer_request/${encodeURIComponent(String(svc.alias))}?wait=60`,{method:'POST',headers,signal:controller.signal,body:JSON.stringify({input,prediction:svc.default_prediction})}));
    const rb=result.body as Record<string,unknown>; const jobs=Array.isArray(rb?.infer_requests)?rb.infer_requests:[]; const job=jobs[0] as Record<string,unknown>|undefined;
    if(job?.state==='error') throw new ThetaProviderError(402,String(job.error||'Theta inference failed or credits are unavailable.'));
    if(job?.state!=='success') throw new ThetaProviderError(504,'Theta inference did not complete within 60 seconds.');
    const output=job.output as Record<string,unknown>; const answer=String(output?.text||output?.response||'').trim();
    if(!answer) throw new ThetaProviderError(502,'Theta returned no text output.'); return {model:String(svc.alias),result:answer as T};
  } catch(error) { if(error instanceof ThetaProviderError) throw error; if(controller.signal.aborted) throw new ThetaProviderError(504,'Theta request timed out.'); throw new ThetaProviderError(503,error instanceof Error?error.message:String(error)); } finally {clearTimeout(timer);}
}