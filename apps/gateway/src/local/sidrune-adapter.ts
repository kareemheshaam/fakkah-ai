import type { Env } from '../shared';
import { Problem } from '../shared';
import type { ProviderAdapter } from '../providers';

export const SMOKE_ORIGIN='http://127.0.0.1:8788';
const endpoint='https://global.sidrune.ai/v1/chat/completions';
export const SMOKE_PROMPT='Reply with the word hello.';
export interface SmokeEnv extends Env {SIDRUNE_API_KEY:string;SIDRUNE_MODEL:string;SIDRUNE_TOKEN_FIELD:string}
export function isLoopbackRequest(req:Request) {
  return new URL(req.url).origin===SMOKE_ORIGIN && req.headers.get('host')==='127.0.0.1:8788'
    && (req.headers.get('origin')===null || req.headers.get('origin')===SMOKE_ORIGIN);
}
export function sidruneAdapter(egress:typeof fetch=fetch):ProviderAdapter<SmokeEnv> {
  return {
    protectedLiterals:env=>[env.SIDRUNE_API_KEY,'global.sidrune.ai'],
    async forwardRequest({chat,env,request,route,signal}) {
      const field=env.SIDRUNE_TOKEN_FIELD;
      const key=env.SIDRUNE_API_KEY;
      if (!isLoopbackRequest(request) || !/^[\x21-\x7e]{16,512}$/.test(key??'') || !env.SIDRUNE_MODEL ||
        (field!=='max_tokens'&&field!=='max_completion_tokens')) throw new Problem(403,'smoke_unavailable','The local smoke test is not configured.');
      if (route.providerId!=='local-sidrune' || chat.model!==env.SIDRUNE_MODEL || chat.stream===true ||
          chat[field]!==8 || Object.keys(chat).some(k=>!['model','messages','stream',field].includes(k)) || chat.messages.length!==1 ||
          chat.messages[0]?.role!=='user' || chat.messages[0].content!==SMOKE_PROMPT) {
        throw new Problem(400,'smoke_request_mismatch','Use the fixed local smoke request.');
      }
      signal.throwIfAborted();
      const used=await env.DB.prepare(`UPDATE local_dispatch_allowance SET used_at=? WHERE id=1 AND user_id=? AND used_at IS NULL RETURNING id`)
        .bind(Date.now(),route.customerId).first<{id:number}>();
      if (!used) throw new Problem(409,'smoke_allowance_unavailable','No local dispatch allowance remains.');
      signal.throwIfAborted();
      return egress(endpoint,{method:'POST',redirect:'manual',signal,headers:{Authorization:`Bearer ${key}`,'Content-Type':'application/json',Accept:'application/json'},
        body:JSON.stringify({model:env.SIDRUNE_MODEL,messages:[{role:'user',content:SMOKE_PROMPT}],[field]:8,stream:false})});
    },
  };
}
