import {PublicError} from '../src/public-error.ts';
import {cloudflareEndpoint,deepinfra} from './hosted-config.ts';
export type JsonSchema = Record<string, unknown>;
export type Validation = boolean | {valid: boolean; feedback: string};
export type Validator = (value: unknown) => Validation | Promise<Validation>;
// Cancellation stops new calls and repairs. Funded requests already sent must finish accounting.
export interface ModelProvider { json<T>(system: string, input: unknown, schema: JsonSchema, valid: Validator, signal?: AbortSignal): Promise<T> }

export interface HostedAccounting {
 admit():Promise<void>;
 reserveFree(body:string):Promise<string|null>;
 settleFree(reservation:string,usage:unknown):Promise<void>;
 reserve(body:string):Promise<string>;
 settle(reservation:string,usage:unknown):Promise<void>;
}

export type ModelMessage = {role: string; content: string};
export function validatedProvider(complete:(messages:ModelMessage[],schema:JsonSchema,signal?:AbortSignal)=>Promise<string>):ModelProvider {
 return {async json<T>(system:string,input:unknown,schema:JsonSchema,valid:Validator,signal?:AbortSignal){
  const messages=[{role:'system',content:`${system}\nReturn exactly one JSON object matching this JSON Schema: ${JSON.stringify(schema)}.`},{role:'user',content:JSON.stringify(input)}];
  for(let attempt=0;attempt<2;attempt++){
   signal?.throwIfAborted();
   const content=await complete(messages,schema,signal);
   let feedback='Check field lengths, word limits, required phrasing, and allowed choices.';
   try{const parsed:unknown=JSON.parse(content);const verdict=await valid(parsed);if(verdict===true||(typeof verdict==='object'&&verdict.valid))return parsed as T;if(typeof verdict==='object')feedback=verdict.feedback}catch{/* One constrained repair, then fail closed. */}
   messages.push({role:'assistant',content:String(content).slice(0,6000)},{role:'user',content:`Repair the previous output. Validation issue: ${feedback}. Return only one complete JSON object satisfying the schema and all system constraints.`});
  }
  throw new PublicError('The mist is too thick. Please ask again.');
 }};
}

// The shared/deployed factory deliberately cannot launch a local CLI.
export function provider(env:(key:string)=>string|undefined,maxTokens?:number,timeoutMs=45000,accounting?:HostedAccounting,deadline?:AbortSignal):ModelProvider {
 const mode=env('MODEL_PROVIDER')||'ollama';
 if(!['ollama','hosted'].includes(mode))throw new Error('Unknown model provider.');
 const hosted=mode==='hosted';
 return validatedProvider(async(messages,schema,signal)=>{
    signal=deadline?AbortSignal.any([deadline,...(signal?[signal]:[])]):signal;
    signal?.throwIfAborted();
    async function dispatch(endpoint:string,body:string,key?:string,hold?:{id:string;settle:HostedAccounting['settle']}){
      try{signal?.throwIfAborted()}catch(error){
        if(hold)await hold.settle(hold.id,{prompt_tokens:0,completion_tokens:0});
        throw error;
      }
      const cancel=hold?deadline:signal;
      const response=await fetch(endpoint,{method:'POST',redirect:'error',headers:{'Content-Type':'application/json',...(key?{Authorization:`Bearer ${key}`}:{})},body,signal:AbortSignal.any([AbortSignal.timeout(timeoutMs),...(cancel?[cancel]:[])])});
      if(!response.ok)throw new Error(`Model unavailable (${response.status}).`);
      const raw=await response.json();
      if(hold)await hold.settle(hold.id,raw.result?.usage??raw.usage);
      return raw;
    }
    if(hosted&&accounting){
      await accounting.admit();
      signal?.throwIfAborted();
      if(env('CLOUDFLARE_QUALITY_APPROVED')==='true'){
        if(env('CLOUDFLARE_WORKERS_PLAN')!=='free'||!env('CLOUDFLARE_API_TOKEN'))throw new Error('Cloudflare Free is not configured.');
        const endpoint=cloudflareEndpoint(env('CLOUDFLARE_ACCOUNT_ID')||'');
        const body=JSON.stringify({messages,temperature:0,max_tokens:maxTokens??1200,stream:false,response_format:{type:'json_schema',json_schema:schema}});
        const reservation=await accounting.reserveFree(body);
        if(reservation){
          const raw=await dispatch(endpoint,body,env('CLOUDFLARE_API_TOKEN'),{id:reservation,settle:accounting.settleFree});
          const content=raw.result?.response;
          if(raw.success!==true||(typeof content!=='string'&&(!content||typeof content!=='object'||Array.isArray(content))))throw new Error('Cloudflare response unavailable.');
          return typeof content==='string'?content:JSON.stringify(content);
        }
      }
      if(env('DEEPINFRA_QUALITY_APPROVED')!=='true'||!env('DEEPINFRA_API_KEY'))throw new Error('Public readings are not available yet. Please try again later.');
    }
    let endpoint = `${env('OLLAMA_URL') || 'http://127.0.0.1:11435'}/api/chat`;
    const key = accounting?env('DEEPINFRA_API_KEY'):env('HOSTED_MODEL_KEY'), model = accounting?deepinfra.model:env('HOSTED_MODEL_NAME');
    if (hosted) {
      if (!key || !model || (!accounting&&!env('HOSTED_MODEL_URL'))) throw new Error('Hosted model is not configured.');
      const url = new URL(accounting?deepinfra.url:env('HOSTED_MODEL_URL')!);
      if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) throw new Error('Hosted model requires a clean HTTPS base URL.');
      endpoint = `${url.href.replace(/\/$/, '')}/chat/completions`;
    }
    const body = hosted ? {
      model, messages, temperature: 0, max_tokens: maxTokens ?? 1200, stream: false,
      response_format: {type: 'json_schema', json_schema: {name: 'result', strict: true, schema}},
    } : {model: env('OLLAMA_MODEL') || 'qwen3:4b-instruct-2507-q4_K_M', messages, stream: false, think: false, format: schema, options: {temperature: 0, num_predict: maxTokens ?? 600}};
    signal?.throwIfAborted();
    const serialized=JSON.stringify(body);
    const reservation=hosted&&accounting?await accounting.reserve(serialized):undefined;
    const raw=await dispatch(endpoint,serialized,hosted?key:undefined,reservation&&accounting?{id:reservation,settle:accounting.settle}:undefined);
    return hosted ? raw.choices?.[0]?.message?.content : raw.message?.content;

 });
}

export function requireAiConsent(env:(key:string)=>string|undefined,consent:unknown){
 if(env('MODEL_PROVIDER')==='hosted'&&(!env('HOSTED_MODEL_DISCLOSURE')||consent!==env('HOSTED_MODEL_DISCLOSURE')))throw new PublicError('Please allow sharing with the named AI provider before asking.');
}
