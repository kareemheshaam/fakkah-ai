import type { Chat } from './providers';
import { isObject, problems } from './shared';

const allowed=new Set(['model','messages','stream','stream_options','max_tokens','max_completion_tokens','temperature','top_p','n','stop','frequency_penalty','presence_penalty']);
const roles=new Set(['system','developer','user','assistant']);
export function validateChat(body: Record<string,unknown>):Chat {
  const {model,messages,stream,stream_options,max_tokens,max_completion_tokens,n,stop}=body;
  if (Object.keys(body).some(k=>!allowed.has(k)) || typeof model!=='string' || !/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/.test(model) ||
      !Array.isArray(messages) || messages.length<1 || messages.length>64 || messages.some((m:unknown)=>!isObject(m) ||
        Object.keys(m).length!==2 || typeof m.role!=='string' || !roles.has(m.role) || typeof m.content!=='string') ||
      (stream!==undefined && typeof stream!=='boolean') || (n!==undefined && n!==1)) throw problems.invalid();
  if (stream_options!==undefined && (stream!==true || !isObject(stream_options) || Object.keys(stream_options).length!==1 || typeof stream_options.include_usage!=='boolean')) throw problems.invalid();
  if (max_tokens!==undefined && max_completion_tokens!==undefined) throw problems.invalid();
  for (const limit of [max_tokens,max_completion_tokens]) if (limit!==undefined && (typeof limit!=='number' || !Number.isInteger(limit) || limit<1 || limit>4096)) throw problems.invalid();
  const validStop=(s:unknown)=>typeof s==='string' && s.length>0 && s.length<=256;
  if (stop!==undefined && !(validStop(stop) || (Array.isArray(stop) && stop.length>0 && stop.length<=4 && stop.every(validStop)))) throw problems.invalid();
  const ranges={temperature:[0,2],top_p:[0,1],frequency_penalty:[-2,2],presence_penalty:[-2,2]} as const;
  for (const k of Object.keys(ranges) as (keyof typeof ranges)[]) {
    const x=body[k], [min,max]=ranges[k];
    if (x!==undefined && (typeof x!=='number' || !Number.isFinite(x) || x<min || x>max)) throw problems.invalid();
  }
  return body as unknown as Chat;
}
