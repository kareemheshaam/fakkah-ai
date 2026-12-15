import type { Env } from './shared';
export interface Chat {
  model:string;
  messages:{role:'system'|'user'|'assistant'|'developer';content:string}[];
  stream?:boolean;
  stream_options?:{include_usage:boolean};
  max_tokens?:number;
  max_completion_tokens?:number;
  temperature?:number;
  top_p?:number;
  n?:1;
  stop?:string|string[];
  frequency_penalty?:number;
  presence_penalty?:number;
}
export interface Route {
  readonly customerId:string;
  readonly keyId:string;
  readonly providerId:string;
  readonly model:string;
  readonly upstreamModel:string;
  readonly credentialFamily?:CredentialFamily;
}
export type CredentialFamily='GPT'|'CLAUDE'|'DEEPSEEK'|'GLM'|'KIMI'|'GEMINI'|'GROK';
export interface ProviderAdapter<E extends Env=Env> {
  forwardRequest(input: {chat:Chat;route:Route;request:Request;env:E;signal:AbortSignal}): Promise<Response>;
  protectedLiterals?(env:E): string[];
}
export type Registry<E extends Env> = Readonly<Record<string,ProviderAdapter<E>>>;
const encoder=new TextEncoder();
const fixtureUsage={prompt_tokens:7,completion_tokens:3,total_tokens:10};
function mock(name:string): ProviderAdapter {
  return {async forwardRequest({chat,signal}) {
    const limit=chat.max_tokens!==undefined ? ` · max_tokens=${chat.max_tokens}` : chat.max_completion_tokens!==undefined ? ` · max_completion_tokens=${chat.max_completion_tokens}` : '';
    const text=`${name} fixture${limit}`;
    const base={id:'private-upstream-id',created:1700000000,model:chat.model};
    if (!chat.stream) return Response.json({...base,object:'chat.completion',choices:[{index:0,message:{role:'assistant',content:`${text}.`},finish_reason:'stop'}],usage:fixtureUsage});
    let index=0;
    const make=(delta:Record<string,unknown>,reason:string|null=null)=>({...base,object:'chat.completion.chunk',choices:[{index:0,delta,finish_reason:reason}]});
    const chunks:unknown[]=[make({role:'assistant',content:text}),make({content:'.'}),make({},'stop')];
    if (chat.stream_options?.include_usage) chunks.push({...base,object:'chat.completion.chunk',choices:[],usage:fixtureUsage});
    chunks.push('[DONE]');
    return new Response(new ReadableStream<Uint8Array>({
      async pull(c) {
        if (signal.aborted) {c.error(signal.reason);return;}
        if (index===1) await new Promise<void>((resolve,reject)=>{
          const abort=()=>{clearTimeout(timer);reject(signal.reason);};
          const timer=setTimeout(()=>{signal.removeEventListener('abort',abort);resolve();},650);
          signal.addEventListener('abort',abort,{once:true});
        });
        if (signal.aborted) {c.error(signal.reason);return;}
        const item=chunks[index++];
        c.enqueue(encoder.encode(`data: ${typeof item==='string'?item:JSON.stringify(item)}\n\n`));
        if (index===chunks.length) c.close();
      },
    }),{headers:{'Content-Type':'text/event-stream'}});
  }};
}
export const mocks=Object.freeze({'mock-a':mock('Aurora'),'mock-b':mock('Beacon')});

const SIDRUNE_ENDPOINT='https://cn.sidrune.ai/v1/chat/completions';
const families:CredentialFamily[]=['GPT','CLAUDE','DEEPSEEK','GLM','KIMI','GEMINI','GROK'];
function sidruneKeys(env:Env):Partial<Record<CredentialFamily,string>> {
  let parsed:unknown={};
  if (env.SIDRUNE_MODEL_KEYS) {
    try { parsed=JSON.parse(env.SIDRUNE_MODEL_KEYS); }
    catch {
      parsed={};
      for (const line of env.SIDRUNE_MODEL_KEYS.split(/\r?\n/).map(item=>item.trim()).filter(Boolean)) {
        const separator=line.indexOf('=');
        if (separator<1) throw new Error('invalid_provider_keys');
        (parsed as Record<string,string>)[line.slice(0,separator).trim().toUpperCase()]=line.slice(separator+1).trim();
      }
    }
  }
  const result:Partial<Record<CredentialFamily,string>>={};
  if (parsed && typeof parsed==='object' && !Array.isArray(parsed)) {
    for (const family of families) {
      const value=(parsed as Record<string,unknown>)[family];
      if (typeof value==='string') result[family]=value;
    }
  }
  if (env.SIDRUNE_API_KEY && !result.GPT) result.GPT=env.SIDRUNE_API_KEY;
  return result;
}
export const sidrune:ProviderAdapter<Env>={
  protectedLiterals:env=>[...Object.values(sidruneKeys(env)),'cn.sidrune.ai'],
  async forwardRequest({chat,env,signal,route}){
    let keys:Partial<Record<CredentialFamily,string>>;
    try {keys=sidruneKeys(env);} catch {throw new Error('provider_unavailable');}
    const selected=keys[route.credentialFamily??'GPT'];
    if (!selected || !/^[\x21-\x7e]{16,512}$/.test(selected)) throw new Error('provider_unavailable');
    const response=await fetch(SIDRUNE_ENDPOINT,{method:'POST',redirect:'manual',signal,
      headers:{Authorization:`Bearer ${selected}`,'Content-Type':'application/json',Accept:chat.stream?'text/event-stream':'application/json'},
      body:JSON.stringify(chat)});
    if (response.status>=300&&response.status<400) {await response.body?.cancel();throw new Error('provider_redirect_rejected');}
    return response;
  },
};
