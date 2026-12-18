import test from 'node:test';
import assert from 'node:assert/strict';
import { generateWithThetaFallback, ThetaProviderError } from './thetaFallback.ts';
const catalog={body:{services:[{alias:'glm-5-3-flash',state:'public',default_prediction:'chat',predictions:{chat:{input_vars:{messages:{type:'array'}}}}}]}};
test('Theta sends no request unless free inference is confirmed',async()=>{
 let calls=0;
 await assert.rejects(()=>generateWithThetaFallback({apiKey:'test',systemInstruction:'sys',contents:'hello',freeInferenceConfirmed:false,fetchImpl:(async()=>{calls++;return new Response('{}');}) as typeof fetch}), (error:unknown)=>error instanceof ThetaProviderError && error.quotaLimited);
 assert.equal(calls,0);
});
test('Theta discovers GLM Flash and returns the model output',async()=>{
 const calls:Array<{url:string;init?:RequestInit}>=[];
 const fake=(async(input:RequestInfo|URL,init?:RequestInit)=>{const url=String(input);calls.push({url,init});if(url.endsWith('/service/list'))return new Response(JSON.stringify(catalog));return new Response(JSON.stringify({body:{infer_requests:[{state:'success',output:{text:'{"canSafelyRepair":false}'}}]}}));}) as typeof fetch;
 const result=await generateWithThetaFallback({apiKey:'test',systemInstruction:'Return JSON',contents:'Check the bug',freeInferenceConfirmed:true,fetchImpl:fake});
 assert.equal(result.model,'glm-5-3-flash');assert.equal(result.result,'{"canSafelyRepair":false}');assert.equal(calls.length,2);
});
test('Theta credit exhaustion is surfaced without retrying',async()=>{
 let calls=0;const fake=(async()=>{calls++;return calls===1?new Response(JSON.stringify(catalog)):new Response('{"message":"credits exhausted"}',{status:402});}) as typeof fetch;
 await assert.rejects(()=>generateWithThetaFallback({apiKey:'test',systemInstruction:'sys',contents:'hello',freeInferenceConfirmed:true,fetchImpl:fake}),(error:unknown)=>error instanceof ThetaProviderError && error.quotaLimited);
 assert.equal(calls,2);
});