import { Hono } from 'hono';
import { dashboard } from './dashboard';
import { validateChat } from './chat-validation';
import { badUpstream, MAX_RESPONSE, projectJson, projectSse } from './output';
import type { Outcome, Usage } from './output';
import type { Env } from './shared';
import { checkLimit, digest, Problem, problems, readJson, source } from './shared';
import type { CredentialFamily, Registry, Route } from './providers';
import { getPrice, reserveQuote, reserveRequest, settleRequest } from './billing';

// The same joined snapshot is the only source of routing authority for chat and model listing.
const routeFrom=`FROM api_keys k JOIN users u ON u.id=k.user_id
  LEFT JOIN customer_settings s ON s.user_id=u.id
  LEFT JOIN customer_provider_assignments a ON a.user_id=u.id AND a.provider_id=s.active_provider_id
  LEFT JOIN providers p ON p.id=a.provider_id
  LEFT JOIN provider_models m ON m.provider_id=p.id AND m.enabled=1`;
const routeSelect=`SELECT k.id AS keyId,u.id AS customerId,k.revoked_at AS revoked,u.status,
  p.id AS providerId,p.adapter,p.available,m.public_model AS model,m.upstream_model AS upstreamModel,m.credential_family AS credentialFamily`;
type Row={keyId:string;customerId:string;revoked:number|null;status:string;providerId:string|null;adapter:string|null;available:number|null;model:string|null;upstreamModel:string|null;credentialFamily:CredentialFamily|null};
function authorize(row:Row|null|undefined): asserts row is Row & {providerId:string;adapter:string} {
  if (!row || row.revoked!==null) throw problems.unauthorized();
  if (row.status!=='active') throw new Problem(403,'account_unavailable','The account is not active.');
  if (!row.providerId || !row.adapter || row.available!==1) throw new Problem(403,'provider_unavailable','Select an available provider in the dashboard.');
}
async function authenticate(req:Request,env:Env) {
  await checkLimit(env.GATEWAY_SOURCE,source(req));
  if (new URL(req.url).search) throw problems.invalid();
  const token=req.headers.get('Authorization')?.match(/^Bearer (fak_[0-9a-f]{64})$/i)?.[1];
  if (!token) throw problems.unauthorized();
  return {hash:await digest(token),token};
}
function providerStatus(code:number): never {
  if (code===429) throw new Problem(429,'upstream_rate_limit','The upstream is rate limited. Try again later.');
  if (code===408||code===504) throw new Problem(504,'upstream_timeout','The upstream request timed out.');
  throw badUpstream();
}

export function createApp<E extends Env>(registry:Registry<E>,deadlineMs=20_000) {
  const app=new Hono<{Bindings:E}>();
  const adapterFor=(name:string)=>Object.hasOwn(registry,name)?registry[name]:undefined;
  app.use('*',async(c,next)=>{
    c.header('Cache-Control','no-store');c.header('X-Content-Type-Options','nosniff');
    c.header('Referrer-Policy','no-referrer');
    await next();
  });
  app.onError((error,c)=>{
    const e=error instanceof Problem?error:problems.unavailable();
    if (e.status===429) c.header('Retry-After','60');
    if (e.status===401 && c.req.path.startsWith('/v1/')) c.header('WWW-Authenticate','Bearer');
    const type=e.status>=500?'server_error':e.status===401?'authentication_error':e.status===429?'rate_limit_error':'invalid_request_error';
    return c.json({error:{message:e.message,type,code:e.code,param:null}},e.status);
  });
  app.notFound(c=>c.json({error:{message:'Not found.',type:'invalid_request_error',code:'not_found',param:null}},404));
  app.route('/api',dashboard);
  app.get('/v1/models',async c=>{
    const {hash}=await authenticate(c.req.raw,c.env);
    const {results}=await c.env.DB.prepare(`${routeSelect} ${routeFrom} WHERE k.token_hash=? ORDER BY m.public_model`).bind(hash).all<Row>();
    const row=results[0]; authorize(row);
    await checkLimit(c.env.GATEWAY_CUSTOMER,row.customerId);
    if (!adapterFor(row.adapter)) throw problems.unavailable();
    return c.json({object:'list',data:results.flatMap(r=>r.model?[{id:r.model,object:'model',created:0,owned_by:'fakkah'}]:[])});
  });
  app.post('/v1/chat/completions',async c=>{
    const req=c.req.raw,env=c.env;
    const {hash,token}=await authenticate(req,env);
    const chat=validateChat(await readJson(req,16*1024));
    const row=await env.DB.prepare(`${routeSelect} ${routeFrom} AND m.public_model=? WHERE k.token_hash=?`).bind(chat.model,hash).first<Row>();
    authorize(row);
    await checkLimit(env.GATEWAY_CUSTOMER,row.customerId);
    if (!row.model || !row.upstreamModel) throw new Problem(404,'model_not_found','The model is not available on the selected provider.');
    const adapter=adapterFor(row.adapter);
    if (!adapter) throw problems.unavailable();
    const route:Route=Object.freeze({customerId:row.customerId,keyId:row.keyId,providerId:row.providerId,model:row.model,upstreamModel:row.upstreamModel,credentialFamily:row.credentialFamily??'GPT'});
    const id=`chatcmpl-${crypto.randomUUID()}`, started=Date.now();
    const price=await getPrice(env.DB,route.model);
    const outputTokenCeiling=chat.max_tokens??chat.max_completion_tokens??4096;
    const inputTokenCeiling=Math.max(1,new TextEncoder().encode(JSON.stringify(chat)).byteLength);
    const reserveMicrousd=reserveQuote(price,inputTokenCeiling,outputTokenCeiling);
    await reserveRequest(env.DB,{id,userId:route.customerId,keyId:route.keyId,providerId:route.providerId,model:route.model,
      startedAt:started,reserveMicrousd,inputTokenCeiling,outputTokenCeiling});
    c.header('X-Request-Id',id);
    const upstream=new AbortController();
    let finished=false, timedOut=false, disconnected=false;
    let resolveDone:()=>void=()=>{};
    const done=new Promise<void>(resolve=>{resolveDone=resolve;});
    const cleanup=()=>{clearTimeout(timer);req.signal.removeEventListener('abort',disconnect);};
    const finish=async(status:Outcome,usage:Usage|null=null)=>{
      if (finished) return;
      finished=true; cleanup();
      try { await settleRequest(env.DB,{id,outcome:status,finishedAt:Date.now(),usage,price}); }
      catch { console.warn('request_settlement_failed'); }
      resolveDone();
    };
    const disconnect=()=>{disconnected=true;upstream.abort('client_disconnected');finish('cancelled');};
    const timer=setTimeout(()=>{timedOut=true;upstream.abort('deadline');finish('timeout');},deadlineMs);
    req.signal.addEventListener('abort',disconnect,{once:true});
    if (req.signal.aborted) disconnect();
    c.executionCtx.waitUntil(done);
    const classify=()=>timedOut?'timeout':disconnected?'cancelled':'upstream_error';
    const base={id,model:route.model,created:Math.floor(started/1000)};
    try {
      upstream.signal.throwIfAborted();
      const literals=[token,route.providerId,route.upstreamModel,...(adapter.protectedLiterals?.(env)??[])];
      const upstreamChat={...chat,model:route.upstreamModel,max_tokens:outputTokenCeiling};
      delete upstreamChat.max_completion_tokens;
      if (chat.stream) upstreamChat.stream_options={include_usage:true};
      const response=await adapter.forwardRequest({chat:upstreamChat,route,env,request:req,signal:upstream.signal});
      // Reject late results even if the adapter races with cancellation.
      upstream.signal.throwIfAborted();
      const discard=()=>{if (response.body) void response.body.cancel().catch(()=>{});};
      if (!response.ok || response.redirected) {discard(); providerStatus(response.status);}
      const kind=response.headers.get('Content-Type')?.split(';')[0]?.trim().toLowerCase();
      if (!response.body || Number(response.headers.get('Content-Length'))>MAX_RESPONSE ||
         kind!==(chat.stream?'text/event-stream':'application/json')) {discard();throw badUpstream();}
      if (chat.stream) {
        return c.body(projectSse(response.body,base,literals,chat.stream_options?.include_usage===true,{
          stop: reason=>upstream.abort(reason),signal:upstream.signal,finish,classify,
        }),200,{'Content-Type':'text/event-stream; charset=utf-8','Cache-Control':'no-store, no-transform'});
      }
      const result=await projectJson(response.body,base,literals);
      upstream.signal.throwIfAborted();
      finish('completed',result.usage);
      return c.json(result.payload);
    } catch (error) {
      const kind=timedOut?'timeout':disconnected?'cancelled':error instanceof Problem
        ? error.status===429?'rate_limited':error.status===504?'timeout':error.status<500?'rejected':'upstream_error':'upstream_error';
      finish(kind);upstream.abort(kind);
      if (kind==='timeout') throw new Problem(504,'upstream_timeout','The upstream request timed out.');
      if (error instanceof Problem) throw error;
      throw badUpstream();
    }
  });
  return app;
}

