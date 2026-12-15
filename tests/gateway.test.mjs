import { after,before,test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp,readFile,realpath,rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join,relative,sep } from 'node:path';
import { unstable_startWorker,getPlatformProxy } from 'wrangler';
import OpenAI from 'openai';

process.env.WRANGLER_SEND_METRICS='false';
const rootEmail='root@example.test',customerEmail='ada@example.test';
const rootPassword='synthetic root password, never reuse';
const password='synthetic customer password, never reuse';
const rootSecret='fixture-root-bootstrap-secret-long-enough-32chars';
let temp,worker,proxy,db,origin;

before(async()=>{
  temp=await mkdtemp(join(await realpath(tmpdir()),'fakkah-tests-'));
  proxy=await getPlatformProxy({configPath:'tests/wrangler.worker.jsonc',persist:{path:join(temp,'v3')},remoteBindings:false,envFiles:[]});
  db=proxy.env.DB;
  for(const file of ['0001_gateway.sql','0002_wallet_catalog.sql','0003_single_active_key.sql','0004_multi_model_keys.sql']){
    const sql=await readFile(`migrations/${file}`,'utf8');
    await db.batch(sql.trim().split(';').filter(s=>s.trim()).map(s=>db.prepare(s)));
  }
  await db.batch([
    db.prepare("UPDATE providers SET available=1 WHERE id='sidrune'"),
    db.prepare("INSERT INTO provider_models(provider_id,public_model,upstream_model) VALUES('sidrune','demo-chat','demo-chat')"),
    db.prepare("INSERT INTO model_catalog(model_id,input_price_microusd_per_million,output_price_microusd_per_million,cache_read_price_microusd_per_million,cache_write_price_microusd_per_million,group_rate_milli,margin_percent,enabled,synced_at) VALUES('demo-chat',1000000,2000000,100000,1000000,300,20,1,0)"),
  ]);
  worker=await unstable_startWorker({config:'tests/wrangler.worker.jsonc',dev:{server:{hostname:'127.0.0.1',port:0},remote:false,persist:temp}});
  await worker.ready;origin=(await worker.url).origin;
});
after(async()=>{
  try{await worker?.dispose();}finally{await proxy?.dispose();}
  if(temp){const base=await realpath(tmpdir()),target=await realpath(temp),rel=relative(base,target);if(!rel.startsWith('fakkah-tests-')||rel.includes(sep))throw Error('Unsafe test cleanup target');await rm(target,{recursive:true,force:true,maxRetries:4,retryDelay:100});}
});
async function call(path,{method='GET',cookie,body,headers={}}={}){
  return fetch(`${origin}${path}`,{method,headers:{...(!['GET','HEAD'].includes(method)?{Origin:origin}:{}),...(cookie?{Cookie:cookie}:{}),...(body!==undefined?{'Content-Type':'application/json'}:{}),...headers},...(body!==undefined?{body:JSON.stringify(body)}:{})});
}
async function expect(response,status){assert.equal(response.status,status,await response.clone().text());return response;}
const cookieOf=response=>response.headers.get('Set-Cookie')?.split(';')[0];
const clientFor=key=>new OpenAI({apiKey:key,baseURL:`${origin}/v1`,timeout:15000,maxRetries:0});

test('production flows: bootstrap, registration gate, wallet settlement, one managed key, and chat billing',async()=>{
  const html=await fetch(`${origin}/`);assert.equal(html.status,200);assert.match(await html.text(),/Fakkah/);
  assert.match(html.headers.get('content-security-policy'),/frame-ancestors 'none'/);
  await expect(await call('/api/auth/register',{method:'POST',body:{email:customerEmail,password}}),503);
  const root=await expect(await call('/api/auth/bootstrap-root',{method:'POST',body:{email:rootEmail,password:rootPassword,bootstrap_secret:rootSecret}}),201);
  const rootCookie=cookieOf(root);assert.ok(rootCookie);
  await expect(await call('/api/auth/bootstrap-root',{method:'POST',body:{email:'second-root@example.test',password:rootPassword,bootstrap_secret:rootSecret}}),409);
  await expect(await call('/api/admin/payment-settings',{method:'PUT',cookie:rootCookie,body:{instructions:'Send USD to the listed account.',support_contact:'support@example.test'}}),200);
  const registered=await expect(await call('/api/auth/register',{method:'POST',body:{email:customerEmail,password}}),201);
  const customerCookie=cookieOf(registered),{key}=await registered.json();assert.match(key,/^fak_[0-9a-f]{64}$/);
  const account=await db.prepare("SELECT u.id,u.password_hash,k.token_hash FROM users u JOIN api_keys k ON k.user_id=u.id WHERE u.email=?").bind(customerEmail).first();
  assert.match(account.password_hash,/^scrypt-v1\$[a-f0-9]{32}\$[a-f0-9]{64}$/);
  const keyHash=Buffer.from(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(key))).toString('hex');assert.equal(account.token_hash,keyHash);
  await db.prepare('UPDATE wallets SET balance_microusd=10000000 WHERE user_id=?').bind(account.id).run();

  const customer=clientFor(key);assert.deepEqual((await customer.models.list()).data.map(m=>m.id),['demo-chat']);
  const result=await customer.chat.completions.create({model:'demo-chat',messages:[{role:'user',content:'fixture'}],max_tokens:16});
  assert.match(result.choices[0].message.content,/Aurora fixture/);
  const request=await db.prepare('SELECT status,billing_state,total_tokens,charged_microusd FROM api_requests WHERE id=?').bind(result.id).first();
  assert.equal(request.status,'completed');assert.equal(request.billing_state,'settled');assert.equal(request.total_tokens,10);assert.ok(request.charged_microusd>0);
  const balance=await db.prepare('SELECT balance_microusd FROM wallets WHERE user_id=?').bind(account.id).first('balance_microusd');assert.ok(balance<10_000_000);
  await db.prepare('UPDATE wallets SET balance_microusd=0 WHERE user_id=?').bind(account.id).run();
  await expect(await call('/v1/chat/completions',{method:'POST',headers:{Authorization:`Bearer ${key}`},body:{model:'demo-chat',messages:[{role:'user',content:'no balance'}]}}),402);
  await db.prepare('UPDATE wallets SET balance_microusd=? WHERE user_id=?').bind(balance,account.id).run();

  const topup=await expect(await call('/api/dashboard/topups',{method:'POST',cookie:customerCookie,body:{requested_cents:1000}}),201);
  const order=await topup.json();
  await expect(await call('/api/dashboard/topups',{method:'POST',cookie:customerCookie,body:{requested_cents:500}}),409);
  await expect(await call(`/api/admin/orders/${order.id}/settle`,{method:'POST',cookie:rootCookie,body:{action:'full',transfer_reference:'BANK-REFERENCE-001'}}),200);
  const credited=await db.prepare('SELECT balance_microusd FROM wallets WHERE user_id=?').bind(account.id).first('balance_microusd');assert.equal(credited,balance+10_000_000);
  assert.equal(await db.prepare("SELECT COUNT(*) FROM wallet_ledger WHERE order_id=? AND event_kind='topup'").bind(order.id).first('COUNT(*)'),1);
  await expect(await call(`/api/admin/orders/${order.id}/settle`,{method:'POST',cookie:rootCookie,body:{action:'full',transfer_reference:'BANK-REFERENCE-001'}}),409);
  const partialOrder=await (await expect(await call('/api/dashboard/topups',{method:'POST',cookie:customerCookie,body:{requested_cents:1000}}),201)).json();
  await expect(await call(`/api/admin/orders/${partialOrder.id}/settle`,{method:'POST',cookie:rootCookie,body:{action:'partial',received_cents:850,transfer_reference:'BANK-REFERENCE-002'}}),200);
  const afterPartial=await db.prepare('SELECT balance_microusd FROM wallets WHERE user_id=?').bind(account.id).first('balance_microusd');assert.equal(afterPartial,credited+8_500_000);
  assert.equal(await db.prepare("SELECT delta_microusd FROM wallet_ledger WHERE order_id=? AND event_kind='topup'").bind(partialOrder.id).first('delta_microusd'),8_500_000);

  const dashboard=await (await call('/api/dashboard',{cookie:customerCookie})).json();
  assert.equal(dashboard.role,'customer');assert.equal(dashboard.balance_microusd,afterPartial);assert.equal(dashboard.providers[0].models[0],'demo-chat');
  assert.ok(!JSON.stringify(dashboard).includes(key));
  const rotated=await expect(await call('/api/dashboard/keys/rotate',{method:'POST',cookie:customerCookie,body:{}}),201);
  const replacement=(await rotated.json()).key;assert.match(replacement,/^fak_[0-9a-f]{64}$/);
  await assert.rejects(customer.models.list(),{status:401});
  assert.equal((await clientFor(replacement).models.list()).data.length,1);
  assert.equal(await db.prepare('SELECT COUNT(*) FROM api_keys WHERE user_id=? AND revoked_at IS NULL').bind(account.id).first('COUNT(*)'),1);
  await expect(await call('/api/admin/dashboard',{cookie:customerCookie}),403);
  const admin=await (await call('/api/admin/dashboard',{cookie:rootCookie})).json();assert.equal(admin.pending_orders.length,0);assert.equal(admin.models.length,1);
  await expect(await call('/api/auth/logout',{method:'POST',cookie:rootCookie}),200);
  await expect(await call('/api/admin/dashboard',{cookie:rootCookie}),401);
});
