import { after,before,test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { getPlatformProxy } from 'wrangler';
import OpenAI from 'openai';
import { createApp } from '../apps/gateway/src/app.ts';
import { digest } from '../apps/gateway/src/shared.ts';
import { sidruneAdapter, SMOKE_ORIGIN, SMOKE_PROMPT } from '../apps/gateway/src/local/sidrune-adapter.ts';

process.env.WRANGLER_SEND_METRICS='false';
const account='customer-fixture', key='fak_'+'a'.repeat(64), keyHash=await digest(key);
const token='fixture-upstream-token-not-real';
const base={model:'demo-chat',messages:[{role:'user',content:'synthetic'}]};
const pass={limit:async()=>({success:true})};
let proxy,db;
before(async()=>{
  proxy=await getPlatformProxy({configPath:'tests/wrangler.d1.json',persist:false,remoteBindings:false,envFiles:[]});
  db=proxy.env.DB;
  for(const file of ['0001_gateway.sql','0002_wallet_catalog.sql','0003_single_active_key.sql','0004_multi_model_keys.sql']){
    const sql=await readFile(`migrations/${file}`,'utf8');
    await db.batch(sql.trim().split(';').filter(s=>s.trim()).map(s=>db.prepare(s)));
  }
  await db.batch([
    db.prepare(`INSERT INTO users (id,email,password_hash,created_at) VALUES (?,'test@example.test','fixture',0)`).bind(account),
    db.prepare(`INSERT INTO api_keys(id,user_id,token_hash,prefix,label,created_at) VALUES ('key-1',?,?,'fixture','Test',0)`).bind(account,keyHash),
    db.prepare(`INSERT INTO customer_provider_assignments VALUES (?,'internal-a')`).bind(account),
    db.prepare(`INSERT INTO customer_settings VALUES (?,'internal-a')`).bind(account),
    db.prepare(`UPDATE providers SET available=1 WHERE id='internal-a'`),
    db.prepare(`INSERT INTO wallets(user_id,balance_microusd,updated_at) VALUES (?,10000000,0)`).bind(account),
    db.prepare(`INSERT INTO model_catalog(model_id,input_price_microusd_per_million,output_price_microusd_per_million,cache_read_price_microusd_per_million,cache_write_price_microusd_per_million,group_rate_milli,margin_percent,enabled,synced_at) VALUES('demo-chat',1000000,2000000,100000,1000000,1000,20,1,0)`),
    db.prepare(`CREATE TABLE local_dispatch_allowance (id INTEGER PRIMARY KEY CHECK(id=1),user_id TEXT NOT NULL REFERENCES users(id),used_at INTEGER) STRICT`),
    db.prepare(`INSERT INTO local_dispatch_allowance VALUES (1,?,NULL)`).bind(account),
  ]);
});
after(async()=>{await proxy?.dispose();});
const mockEnv=()=>({DB:db,AUTH_SOURCE:pass,AUTH_ACCOUNT:pass,GATEWAY_SOURCE:pass,GATEWAY_CUSTOMER:pass});
function start(adapter,deadline) {
  const app=createApp({'mock-a':adapter},deadline), pending=[];
  const env=mockEnv();
  const invoke=(input,init)=>app.fetch(new Request(input,init),env,{waitUntil(p){pending.push(p);}});
  const client=new OpenAI({apiKey:key,baseURL:'http://127.0.0.1:8787/v1',maxRetries:0,fetch:invoke});
  return {client,pending,env,invoke};
}
const response=(content,usage)=>Response.json({id:'hidden',provider:'internal-a',model:'mock-a-model',choices:[{message:{role:'assistant',content},finish_reason:'stop'}],usage},
  {headers:{'X-Upstream-Secret':token,'Set-Cookie':`secret=${token}`,'Location':'https://private.invalid'}});
const chunk=(delta,reason=null)=>({id:'hidden',provider:'internal-a',model:'mock-a-model',choices:[{delta,finish_reason:reason}]});
const frame=data=>`data: ${typeof data==='string'?data:JSON.stringify(data)}\r\n\r\n`;
const entry=(id)=>db.prepare('SELECT status,total_tokens FROM api_requests WHERE id=?').bind(id).first();

test('cancellation at the Worker boundary aborts the adapter, cancels the reader, and stores unknown usage',async()=>{
  let signalAborted=false,readerCancelled=false;
  const {client,pending}=start({async forwardRequest({signal}){
    signal.addEventListener('abort',()=>{signalAborted=true;},{once:true});
    return new Response(new ReadableStream({start(c){c.enqueue(new TextEncoder().encode(frame(chunk({role:'assistant',content:'First'}))));},
      cancel(){readerCancelled=true;}}),{headers:{'Content-Type':'text/event-stream'}});
  }});
  const abort=new AbortController();
  const stream=await client.chat.completions.create({...base,stream:true,stream_options:{include_usage:true}},{signal:abort.signal});
  const iterator=stream[Symbol.asyncIterator]();
  const first=await iterator.next();
  assert.equal(first.value.choices[0].delta.content,'First');
  abort.abort(); await iterator.return();await Promise.all(pending);
  assert.equal(signalAborted,true);assert.equal(readerCancelled,true);
  assert.deepEqual(await entry(first.value.id),{status:'cancelled',total_tokens:null});
});

test('projects JSON and fragmented SSE without disclosing upstream headers, private fields or known literals',async()=>{
  let calls=0;
  const {invoke,pending}=start({protectedLiterals:()=>[token,'private.invalid'],async forwardRequest({chat}){
    calls++;assert.equal(chat.model,'mock-a-model');
    if (!chat.stream) return response(`text ${token} https://private.invalid ${key}`,{prompt_tokens:4,completion_tokens:2,total_tokens:7});
    const encoder=new TextEncoder();const bytes=encoder.encode([
      frame(chunk({role:'assistant',content:'héllo '+token.slice(0,11)})),frame(chunk({content:token.slice(11)+' private.'})),
      frame(chunk({content:'invalid'})),frame(chunk({},'stop')),frame({choices:[],usage:{prompt_tokens:4,completion_tokens:3,total_tokens:7}}),frame('[DONE]'),
    ].join(''));
    return new Response(new ReadableStream({start(c){for(let i=0;i<bytes.length;i+=13)c.enqueue(bytes.slice(i,i+13));c.close();}}),{headers:{'Content-Type':'text/event-stream','Set-Cookie':token}});
  }});
  const req=body=>invoke('http://127.0.0.1:8787/v1/chat/completions',{method:'POST',headers:{'Content-Type':'application/json',Authorization:`Bearer ${key}`},body:JSON.stringify(body)});
  const json=await req(base);assert.equal(json.status,200);assert.equal(json.headers.get('set-cookie'),null);assert.equal(json.headers.get('x-upstream-secret'),null);assert.equal(json.headers.get('location'),null);
  const rendered=await json.json();assert.equal(rendered.model,'demo-chat');assert.equal(rendered.usage,undefined);
  assert.equal(rendered.choices[0].message.content,'text [redacted] https://[redacted] [redacted]');
  const sse=await req({...base,stream:true,stream_options:{include_usage:true}});
  const text=await sse.text();assert.ok(!text.includes(token));assert.ok(!text.includes('private.invalid'));assert.equal(sse.headers.get('Set-Cookie'),null);
  const frames=text.split('\n\n').filter(Boolean).slice(0,-1).map(x=>JSON.parse(x.slice(6)));
  assert.equal(frames.map(x=>x.choices[0]?.delta.content??'').join(''),'héllo [redacted] [redacted]');
  assert.equal(frames.at(-1).usage.total_tokens,7);assert.equal(calls,2);
  await Promise.all(pending);
  assert.equal((await entry(rendered.id)).total_tokens,null);
});

test('does not retry redirects, provider errors, or timeouts, and exposes safe errors only',async()=>{
  for (const [kind,status,rowStatus] of [['redirect',502,'upstream_error'],['limited',429,'rate_limited'],['timeout',504,'timeout'],['throw',502,'upstream_error']]) {
    let calls=0;
    const {invoke,pending}=start({async forwardRequest({signal}){
      calls++;
      if(kind==='redirect')return new Response(null,{status:302,headers:{Location:'https://private.invalid'}});
      if(kind==='limited')return new Response(token,{status:429,headers:{'X-Secret':token}});
      if(kind==='throw')throw new Error(token);
      await new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(signal.reason),{once:true}));
      throw Error('unreachable');
    }},40);
    const res=await invoke('http://127.0.0.1:8787/v1/chat/completions',{method:'POST',headers:{Authorization:`Bearer ${key}`,'Content-Type':'application/json'},body:JSON.stringify(base)});
    assert.equal(res.status,status);assert.ok(!(await res.text()).includes(token));assert.equal(res.headers.get('location'),null);assert.equal(res.headers.get('x-secret'),null);assert.equal(calls,1);
    await Promise.all(pending);assert.deepEqual(await entry(res.headers.get('x-request-id')),{status:rowStatus,total_tokens:null});
  }
});

test('an incomplete upstream stream does not report partial usage as completed',async()=>{
  const {invoke,pending}=start({async forwardRequest(){
    return new Response([frame(chunk({role:'assistant',content:'First'})),
      frame({choices:[],usage:{prompt_tokens:2,completion_tokens:1,total_tokens:3}})].join(''),{headers:{'Content-Type':'text/event-stream'}});
  }});
  const res=await invoke('http://127.0.0.1:8787/v1/chat/completions',{method:'POST',headers:{Authorization:`Bearer ${key}`,'Content-Type':'application/json'},
    body:JSON.stringify({...base,stream:true,stream_options:{include_usage:true}})});
  const text=await res.text();
  assert.match(text,/upstream_error/);assert.doesNotMatch(text,/\[DONE\]|total_tokens/);
  await Promise.all(pending);
  assert.deepEqual(await entry(res.headers.get('x-request-id')),{status:'upstream_error',total_tokens:null});
});
test('Sidrune uses an exact endpoint and races a one-shot account allowance without real egress',async()=>{
  const calls=[];
  const adapter=sidruneAdapter(async (url,opts)=>{calls.push({url,opts});throw Error('synthetic connection failure');});
  const path='/v1/chat/completions';
  const request=(origin,host='127.0.0.1:8788',crossOrigin)=>new Request(origin+path,{headers:{host,...(crossOrigin?{origin:crossOrigin}:{})}});
  const env={...mockEnv(),SIDRUNE_API_KEY:token,SIDRUNE_MODEL:'internal-test-model',SIDRUNE_TOKEN_FIELD:'max_tokens'};
  const chat={model:env.SIDRUNE_MODEL,messages:[{role:'user',content:SMOKE_PROMPT}],max_tokens:8};
  const args={chat,env,route:{customerId:account,providerId:'local-sidrune'},signal:new AbortController().signal};
  for (const outside of [request('http://localhost:8788'),request(SMOKE_ORIGIN,'not-loopback.invalid'),request(SMOKE_ORIGIN,'127.0.0.1:8788','https://outside.invalid')]) {
    await assert.rejects(adapter.forwardRequest({...args,request:outside}),{status:403});
  }
  await assert.rejects(adapter.forwardRequest({...args,request:request(SMOKE_ORIGIN),chat:{...chat,stream:true}}),{status:400});
  await assert.rejects(adapter.forwardRequest({...args,request:request(SMOKE_ORIGIN),route:{...args.route,customerId:'wrong'}}),{status:409});
  const results=await Promise.allSettled([1,2].map(()=>adapter.forwardRequest({...args,request:request(SMOKE_ORIGIN)})));
  assert.equal(calls.length,1);assert.ok(results.some(r=>r.reason?.status===409));assert.ok(results.some(r=>r.reason?.message==='synthetic connection failure'));
  assert.equal(calls[0].url,'https://global.sidrune.ai/v1/chat/completions');
  assert.equal(calls[0].opts.redirect,'manual');assert.equal(calls[0].opts.headers.Authorization,`Bearer ${token}`);
  assert.equal(JSON.parse(calls[0].opts.body).max_tokens,8);
  await assert.rejects(adapter.forwardRequest({...args,request:request(SMOKE_ORIGIN)}),{status:409});
  assert.ok(await db.prepare('SELECT used_at FROM local_dispatch_allowance WHERE id=1').first('used_at'));
});


