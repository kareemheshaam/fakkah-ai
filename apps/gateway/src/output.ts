import { isObject, Problem } from './shared';
export interface Usage {prompt_tokens:number;completion_tokens:number;total_tokens:number;cacheReadTokens:number;cacheWriteTokens:number}
export const MAX_RESPONSE=128*1024;
const MAX_EVENT=32*1024;
const encoder=new TextEncoder();
const finishes=new Set(['stop','length','content_filter']);
export const badUpstream=()=>new Problem(502,'upstream_error','The upstream could not complete the request.');
const tokenCount=(v:unknown):v is number=>typeof v==='number' && Number.isSafeInteger(v) && v>=0;
export function usageOf(v:unknown): Usage|null {
  if (!isObject(v)) return null;
  const {prompt_tokens,completion_tokens,total_tokens}=v;
  if (!tokenCount(prompt_tokens)||!tokenCount(completion_tokens)||!tokenCount(total_tokens)||total_tokens!==prompt_tokens+completion_tokens) return null;
  const details=isObject(v.prompt_tokens_details)?v.prompt_tokens_details:{};
  const cached=details.cached_tokens??details.cache_read_tokens??0;
  const cacheWrite=details.cache_write_tokens??v.cache_creation_input_tokens??0;
  if (!tokenCount(cached)||!tokenCount(cacheWrite)||cached+cacheWrite>prompt_tokens) return null;
  return {prompt_tokens,completion_tokens,total_tokens,cacheReadTokens:cached,cacheWriteTokens:cacheWrite};
}
const clientUsage=(u:Usage)=>({prompt_tokens:u.prompt_tokens,completion_tokens:u.completion_tokens,total_tokens:u.total_tokens});

// Hold back only possible prefixes of protected literals, never a whole stream.
const asciiLower=(s:string)=>s.replace(/[A-Z]/g,ch=>ch.toLowerCase());
export function textGuard(literals:string[]) {
  const terms=[...new Set(literals.filter(Boolean).map(asciiLower))].sort((a,b)=>b.length-a.length);
  let carry='';
  return (fragment:string,final=false)=>{
    let text=carry+fragment, result='';
    carry='';
    while (text) {
      const lower=asciiLower(text);
      const match=terms.map(t=>({t,i:lower.indexOf(t)})).filter(m=>m.i>=0).sort((a,b)=>a.i-b.i)[0];
      if (match) {result+=text.slice(0,match.i)+'[redacted]';text=text.slice(match.i+match.t.length);continue;}
      if (!final) {
        let hold=0;
        for (const term of terms) for (let i=Math.min(term.length-1,lower.length);i>hold;i--) {
          if (lower.endsWith(term.slice(0,i))) {hold=i;break;}
        }
        if (hold) {carry=text.slice(-hold);text=text.slice(0,-hold);}
      }
      result+=text;break;
    }
    return result;
  };
}
function parseObject(text:string):Record<string,unknown> {
  let data:unknown;
  try { data=JSON.parse(text); } catch { throw badUpstream(); }
  if (!isObject(data) || data.error!==undefined) throw badUpstream();
  return data;
}
export async function projectJson(body:ReadableStream<Uint8Array>,base:object,literals:string[]) {
  const reader=body.getReader(), decoder=new TextDecoder('utf-8',{fatal:true,ignoreBOM:false});
  let text='', length=0;
  try {
    for (;;) {
      const {done,value}=await reader.read();
      if (done) break;
      length+=value.byteLength;
      if (length>MAX_RESPONSE) { void reader.cancel().catch(()=>{});throw badUpstream(); }
      text+=decoder.decode(value,{stream:true});
    }
  } finally {reader.releaseLock();}
  const data=parseObject(text+decoder.decode());
  if (!Array.isArray(data.choices)||data.choices.length!==1) throw badUpstream();
  const choice:unknown=data.choices[0];
  if (!isObject(choice)||!isObject(choice.message)||choice.message.role!=='assistant'||
      !(typeof choice.message.content==='string'||choice.message.content===null)||typeof choice.finish_reason!=='string'||!finishes.has(choice.finish_reason)) throw badUpstream();
  const guard=textGuard(literals);
  const content=typeof choice.message.content==='string'?guard(choice.message.content,true):null;
  const usage=usageOf(data.usage);
  return {usage,payload:{...base,object:'chat.completion',choices:[{index:0,message:{role:'assistant',content},finish_reason:choice.finish_reason}],...(usage?{usage:clientUsage(usage)}:{})}};
}

export type Outcome='completed'|'cancelled'|'timeout'|'upstream_error'|'rate_limited'|'rejected';
export interface StreamLifecycle {
  stop:(reason:unknown)=>void;
  finish:(outcome:Outcome,usage?:Usage|null)=>Promise<void>|void;
  signal:AbortSignal;
  classify:()=>Outcome;
}
export function projectSse(body:ReadableStream<Uint8Array>,base:object,literals:string[],includeUsage:boolean,life:StreamLifecycle) {
  const reader=body.getReader(), decoder=new TextDecoder('utf-8',{fatal:true,ignoreBOM:false});
  const guard=textGuard(literals);
  const chunk={...base,object:'chat.completion.chunk'};
  let buffer='', total=0, dataLines:string[]=[], eventSize=0, pendingUsage:Usage|null=null;
  let closed=false, terminal=false, seenChoice=false, conflictingUsage=false;
  const stopReader=(reason:unknown)=>{void reader.cancel(reason).catch(()=>{});};
  let controller:ReadableStreamDefaultController<Uint8Array>;
  const abort=()=>{
    if (closed) return;
    closed=true;
    stopReader(life.signal.reason);
    life.finish(life.classify());
    controller.error(badUpstream());
  };
  const event=(value:unknown)=>`data: ${JSON.stringify(value)}\n\n`;
  const choice=(delta:object,finish_reason:string|null)=>event({...chunk,choices:[{index:0,delta,finish_reason}]});
  function nextLine():string|null {
    const newline=buffer.search(/[\r\n]/);
    if (newline<0 || (buffer[newline]==='\r' && newline===buffer.length-1)) return null;
    const line=buffer.slice(0,newline);
    buffer=buffer.slice(newline+(buffer[newline]==='\r'&&buffer[newline+1]==='\n'?2:1));
    return line;
  }
  function project(text:string) {
    if (text==='[DONE]') {
      if (!seenChoice || !terminal) throw badUpstream();
      return {done:true,out:(includeUsage&&pendingUsage?event({...chunk,choices:[],usage:clientUsage(pendingUsage)}):'')+'data: [DONE]\n\n'};
    }
    const data=parseObject(text);
    if (!Array.isArray(data.choices)||data.choices.length>1) throw badUpstream();
    const usage=usageOf(data.usage);
    if (usage && !conflictingUsage) {
      if (pendingUsage && (pendingUsage.prompt_tokens!==usage.prompt_tokens || pendingUsage.completion_tokens!==usage.completion_tokens ||
          pendingUsage.cacheReadTokens!==usage.cacheReadTokens || pendingUsage.cacheWriteTokens!==usage.cacheWriteTokens)) {
        pendingUsage=null;conflictingUsage=true;
      } else pendingUsage=usage;
    }
    if (!data.choices.length) return {done:false,out:''};
    const c:unknown=data.choices[0];
    if (terminal || !isObject(c)||!isObject(c.delta)) throw badUpstream();
    seenChoice=true;
    const {role,content}=c.delta;
    if (c.delta.tool_calls!==undefined || c.delta.function_call!==undefined || (role!==undefined && role!=='assistant') ||
          (content!==undefined && content!==null && typeof content!=='string')) throw badUpstream();
    const reason=c.finish_reason;
    if (reason!==null && (typeof reason!=='string'||!finishes.has(reason))) throw badUpstream();
    terminal=typeof reason==='string';
    const cleaned=guard(typeof content==='string'?content:'',terminal);
    const out=cleaned||role==='assistant'||terminal ? choice({...(role==='assistant'?{role}:{}),...(cleaned?{content:cleaned}:{})},reason as string|null) : '';
    return {done:false,out};
  }
  return new ReadableStream<Uint8Array>({
    start(c) {
      controller=c;
      if (life.signal.aborted) abort(); else life.signal.addEventListener('abort',abort,{once:true});
    },
    async pull(c) {
      try {
        while (!closed) {
          const line=nextLine();
          if (line===null) {
            if (buffer.length>MAX_EVENT) throw badUpstream();
            const {done,value}=await reader.read();
            if (closed) return;
            if (done) throw badUpstream();
            total+=value.byteLength;
            if (total>MAX_RESPONSE) throw badUpstream();
            buffer+=decoder.decode(value,{stream:true});continue;
          }
          eventSize+=line.length+1;
          if (eventSize>MAX_EVENT) throw badUpstream();
          if (line!=='') {if (line.startsWith('data:')) dataLines.push(line.slice(5).replace(/^ /,''));continue;}
          const data=dataLines.join('\n');
          dataLines=[];eventSize=0;
          if (!data) continue;
          const {done,out}=project(data);
          if (done) {
            await life.finish('completed',pendingUsage);
            if (closed) return;
            closed=true;life.signal.removeEventListener('abort',abort);stopReader('completed');
            if (out) c.enqueue(encoder.encode(out));
            c.close();return;
          }
          if (out) c.enqueue(encoder.encode(out));
          if (out) return;
        }
      } catch {
        if (closed) return;
        closed=true;life.signal.removeEventListener('abort',abort);life.stop('invalid_stream');stopReader('invalid_stream');
        life.finish('upstream_error');
        c.enqueue(encoder.encode(event({error:{message:'The upstream stream ended unexpectedly.',type:'server_error',code:'upstream_error',param:null}})));
        c.close();
      }
    },
    cancel(reason) {
      if (closed) return;
      closed=true;life.signal.removeEventListener('abort',abort);life.finish('cancelled');life.stop(reason);stopReader(reason);
    },
  },{highWaterMark:0});
}

