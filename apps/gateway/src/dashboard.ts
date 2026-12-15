import { Hono } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import { checkLimit, digest, loopbackOrigin, Problem, problems, randomToken, readJson, source } from './shared';
import type { Env } from './shared';
import type { Context } from 'hono';
import { fetchCatalog, keysFromEnv, publicCatalogError } from './catalog';
import { resolveHeldRequest } from './billing';
import { RESALE_MARKUP_PERCENT } from './pricing';

const COOKIE_AGE=8*60*60;
const cookieOptions=(req:Request)=>({path:'/',httpOnly:true,secure:!loopbackOrigin(new URL(req.url)),sameSite:'Lax' as const});
const cookieName=(req:Request)=>cookieOptions(req).secure?'__Host-fakkah_session':'fakkah_session_dev';
const router=new Hono<{Bindings:Env}>();
type Ctx=Context<{Bindings:Env}>;
const success=(c:Ctx,token:string)=>setCookie(c,cookieName(c.req.raw),token,{...cookieOptions(c.req.raw),maxAge:COOKIE_AGE});

router.use('*',async(c,next)=>{
  c.header('Cache-Control','no-store');
  if (!['GET','HEAD'].includes(c.req.method)&&c.req.header('Origin')!==new URL(c.req.url).origin) throw new Problem(403,'invalid_origin','Dashboard requests must come from this site.');
  await next();
});
function passwordInput(emailValue:unknown,passwordValue:unknown) {
  const email=typeof emailValue==='string'?emailValue.trim().toLowerCase():'';
  if (email.length>254||!/^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(email)||typeof passwordValue!=='string'||passwordValue.length===0||
      new TextEncoder().encode(passwordValue).length>256||Array.from(passwordValue).length<15) throw new Problem(400,'invalid_credentials','Enter a valid email and a password with at least 15 characters.');
  return {email,password:passwordValue};
}
async function hasher(c:Ctx) {
  const ns=c.env.PASSWORD_HASHER;
  return ns.get(ns.idFromName('password-v1'));
}
async function sessionToken() {
  const token=randomToken('fks_');
  return {token,hash:await digest(token),expiry:Date.now()+COOKIE_AGE*1000};
}
async function issueKey() {
  const key=randomToken('fak_');
  return {key,id:crypto.randomUUID(),hash:await digest(key),prefix:key.slice(0,12),created:Date.now()};
}
async function bootstrapState(c:Ctx) {
  const roots=await c.env.DB.prepare("SELECT COUNT(*) AS n FROM users WHERE role='root'").first<number>('n');
  return {ready:(roots??0)>0};
}
async function createAccount(c:Ctx,email:string,password:string,role:'customer'|'root') {
  let passwordHash:string;
  try {passwordHash=await (await hasher(c)).hash(password);} catch {throw problems.unavailable();}
  const [session,key]=await Promise.all([sessionToken(),issueKey()]);
  const user=crypto.randomUUID(),now=Date.now(),db=c.env.DB;
  const stmts=[
    db.prepare('INSERT INTO users (id,email,password_hash,created_at,role) VALUES (?,?,?,?,?)').bind(user,email,passwordHash,now,role),
    db.prepare('INSERT INTO sessions VALUES (?,?,?)').bind(session.hash,user,session.expiry),
    db.prepare('INSERT INTO api_keys (id,user_id,token_hash,prefix,label,created_at) VALUES (?,?,?,?,?,?)').bind(key.id,user,key.hash,key.prefix,'Managed API key',key.created),
    db.prepare('INSERT INTO wallets (user_id,balance_microusd,updated_at) VALUES (?,0,?)').bind(user,now),
  ];
  if (role==='customer') stmts.push(
    db.prepare('INSERT INTO customer_provider_assignments VALUES (?,?)').bind(user,'sidrune'),
    db.prepare('INSERT INTO customer_settings (user_id,active_provider_id) VALUES (?,?)').bind(user,'sidrune'),
  );
  try {await db.batch(stmts);} catch(error) {
    if (error instanceof Error&&/UNIQUE constraint failed: users.email/i.test(error.message)) throw new Problem(409,'registration_unavailable','An account with that email already exists.');
    throw problems.unavailable();
  }
  success(c,session.token);
  return c.json({key:key.key},201);
}
async function current(c:Ctx) {
  const token=getCookie(c,cookieName(c.req.raw));
  if (!token||!/^fks_[a-f0-9]{64}$/.test(token)) throw problems.unauthorized();
  const hash=await digest(token);
  const user=await c.env.DB.prepare(`SELECT u.id,u.email,u.status,u.role FROM sessions s JOIN users u ON u.id=s.user_id
    WHERE s.token_hash=? AND s.expires_at>? AND u.status='active'`).bind(hash,Date.now()).first<{id:string;email:string;status:string;role:'customer'|'root'}>();
  if (!user) throw problems.unauthorized();
  return {...user,hash};
}
async function root(c:Ctx) {
  const user=await current(c);
  if (user.role!=='root') throw new Problem(403,'root_required','Root administrator access is required.');
  return user;
}
async function secureEqual(a:string,b:string) {
  const [x,y]=await Promise.all([digest(a),digest(b)]);
  let diff=0;for(let i=0;i<x.length;i++)diff|=x.charCodeAt(i)^y.charCodeAt(i);
  return diff===0;
}
router.get('/auth/setup-status',async c=>c.json(await bootstrapState(c)));
router.post('/auth/bootstrap-root',async c=>{
  await checkLimit(c.env.AUTH_SOURCE,source(c.req.raw));
  const body=await readJson(c.req.raw,4096);
  const {email,password}=passwordInput(body.email,body.password);
  const supplied=typeof body.bootstrap_secret==='string'?body.bootstrap_secret:'';
  const configured=c.env.ROOT_BOOTSTRAP_SECRET??'';
  if (!/^[\x21-\x7e]{32,256}$/.test(configured)||!await secureEqual(supplied,configured)) throw problems.unauthorized();
  if ((await bootstrapState(c)).ready) throw new Problem(409,'setup_already_complete','Initial setup is already complete.');
  return createAccount(c,email,password,'root');
});
async function credentials(c:Ctx) {
  await checkLimit(c.env.AUTH_SOURCE,source(c.req.raw));
  const body=await readJson(c.req.raw,4096);
  const {email,password}=passwordInput(body.email,body.password);
  await checkLimit(c.env.AUTH_ACCOUNT,await digest(email));
  return {email,password,hasher:await hasher(c)};
}
router.post('/auth/register',async c=>{
  const {email,password}=await credentials(c);
  const ready=await c.env.DB.prepare("SELECT p.available,ps.instructions FROM providers p LEFT JOIN payment_settings ps ON ps.id=1 WHERE p.id='sidrune'").first<{available:number;instructions:string|null}>();
  if (ready?.available!==1||!ready.instructions?.trim()) throw new Problem(503,'registration_closed','Customer registration will open after provider models and payment instructions are configured.');
  return createAccount(c,email,password,'customer');
});
router.post('/auth/login',async c=>{
  const {email,password,hasher:hashing}=await credentials(c);
  const user=await c.env.DB.prepare('SELECT id,password_hash,status FROM users WHERE email=?').bind(email).first<{id:string;password_hash:string;status:string}>();
  let valid:boolean;try {valid=await hashing.verify(password,user?.password_hash??null);} catch {throw problems.unavailable();}
  if (!valid||user?.status!=='active') throw problems.unauthorized();
  const session=await sessionToken(),db=c.env.DB,old=getCookie(c,cookieName(c.req.raw));
  const writes=old&&/^fks_[a-f0-9]{64}$/.test(old)?[db.prepare('DELETE FROM sessions WHERE token_hash=?').bind(await digest(old))]:[];
  const result=await db.batch([...writes,db.prepare(`INSERT INTO sessions SELECT ?,id,? FROM users WHERE id=? AND status='active' AND password_hash=?`)
    .bind(session.hash,session.expiry,user.id,user.password_hash)]);
  if (result.at(-1)?.meta.changes!==1) throw problems.unauthorized();
  success(c,session.token);return c.json({ok:true});
});
router.post('/auth/logout',async c=>{
  const token=getCookie(c,cookieName(c.req.raw));
  if(token&&/^fks_[a-f0-9]{64}$/.test(token)) await c.env.DB.prepare('DELETE FROM sessions WHERE token_hash=?').bind(await digest(token)).run();
  deleteCookie(c,cookieName(c.req.raw),cookieOptions(c.req.raw));return c.json({ok:true});
});

router.get('/dashboard',async c=>{
  const user=await current(c),db=c.env.DB;
  const [providerRows,keys,requests,wallet,orders,settings]=await db.batch([
    db.prepare(`SELECT p.public_slug AS slug,p.display_name AS name,p.available,cs.active_provider_id=p.id AS active,m.public_model AS model
      FROM customer_provider_assignments a JOIN providers p ON p.id=a.provider_id LEFT JOIN customer_settings cs ON cs.user_id=a.user_id
      LEFT JOIN provider_models m ON m.provider_id=p.id AND m.enabled=1 WHERE a.user_id=? ORDER BY m.public_model`).bind(user.id),
    db.prepare('SELECT id,prefix,label,created_at,revoked_at FROM api_keys WHERE user_id=? ORDER BY created_at DESC LIMIT 5').bind(user.id),
    db.prepare(`SELECT r.id,p.display_name AS provider,r.public_model AS model,r.started_at,r.finished_at,r.status,r.input_tokens,r.output_tokens,r.total_tokens,
        r.charged_microusd,r.billing_state FROM api_requests r JOIN providers p ON p.id=r.provider_id WHERE r.user_id=? ORDER BY r.started_at DESC,r.id DESC LIMIT 25`).bind(user.id),
    db.prepare('SELECT balance_microusd,updated_at FROM wallets WHERE user_id=?').bind(user.id),
    db.prepare('SELECT id,requested_cents,received_cents,status,created_at,settled_at FROM topup_orders WHERE user_id=? ORDER BY created_at DESC LIMIT 30').bind(user.id),
    db.prepare('SELECT instructions,support_contact FROM payment_settings WHERE id=1'),
  ]);
  const providerMap=new Map<string,{slug:string;name:string;available:boolean;active:boolean;models:string[]}>();
  for(const row of (providerRows?.results??[]) as {slug:string;name:string;available:number;active:number|null;model:string|null}[]){
    let p=providerMap.get(row.slug);if(!p){p={slug:row.slug,name:row.name,available:!!row.available,active:!!row.active,models:[]};providerMap.set(row.slug,p);}
    if(row.model)p.models.push(row.model);
  }
  const walletRow=wallet?.results?.[0] as {balance_microusd:number;updated_at:number}|undefined;
  const payment=settings?.results?.[0] as {instructions:string;support_contact:string}|undefined;
  return c.json({email:user.email,role:user.role,status:user.status,balance_microusd:walletRow?.balance_microusd??0,
    providers:[...providerMap.values()],keys:keys?.results??[],requests:requests?.results??[],orders:orders?.results??[],payment:payment??null});
});
router.post('/dashboard/providers/active',async c=>{
  const user=await current(c);const body=await readJson(c.req.raw,1024);
  if(Object.keys(body).length!==1||body.provider!=='sidrune') throw problems.invalid();
  const result=await c.env.DB.prepare(`INSERT INTO customer_settings (user_id,active_provider_id)
    SELECT a.user_id,p.id FROM customer_provider_assignments a JOIN providers p ON p.id=a.provider_id JOIN users u ON u.id=a.user_id
    JOIN sessions s ON s.user_id=u.id WHERE a.user_id=? AND p.public_slug='sidrune' AND p.available=1 AND u.status='active' AND s.token_hash=? AND s.expires_at>?
    ON CONFLICT(user_id) DO UPDATE SET active_provider_id=excluded.active_provider_id`).bind(user.id,user.hash,Date.now()).run();
  if(result.meta.changes!==1)throw new Problem(403,'provider_not_available','Sidrune models are not available for this account yet.');
  return c.json({ok:true});
});
router.post('/dashboard/keys/rotate',async c=>{
  const user=await current(c);await checkLimit(c.env.GATEWAY_CUSTOMER,user.id);
  const key=await issueKey(),now=Date.now(),db=c.env.DB;
  const rows=await db.batch([
    db.prepare('UPDATE api_keys SET revoked_at=COALESCE(revoked_at,?) WHERE user_id=? AND revoked_at IS NULL').bind(now,user.id),
    db.prepare(`INSERT INTO api_keys (id,user_id,token_hash,prefix,label,created_at)
      SELECT ?,u.id,?,?, 'Managed API key',? FROM users u JOIN sessions s ON s.user_id=u.id
      WHERE u.id=? AND u.status='active' AND s.token_hash=? AND s.expires_at>?`).bind(key.id,key.hash,key.prefix,now,user.id,user.hash,now),
  ]);
  if(rows[1]?.meta.changes!==1)throw problems.unavailable();
  return c.json({key:key.key},201);
});
router.post('/dashboard/topups',async c=>{
  const user=await current(c);await checkLimit(c.env.GATEWAY_CUSTOMER,user.id);
  const body=await readJson(c.req.raw,1024),cents=body.requested_cents;
  if(Object.keys(body).length!==1||typeof cents!=='number'||!Number.isSafeInteger(cents)||cents<100||cents>100000)throw problems.invalid();
  const payment=await c.env.DB.prepare('SELECT instructions FROM payment_settings WHERE id=1').first<{instructions:string}>();
  if(!payment?.instructions.trim())throw new Problem(503,'payments_unavailable','Top-up requests are temporarily unavailable.');
  const id=crypto.randomUUID(),now=Date.now();
  try {await c.env.DB.prepare(`INSERT INTO topup_orders(id,user_id,requested_cents,created_at) VALUES(?,?,?,?)`).bind(id,user.id,cents,now).run();}
  catch(error){if(error instanceof Error&&/topup_orders_one_pending_per_user|UNIQUE constraint failed: topup_orders.user_id/i.test(error.message))throw new Problem(409,'topup_already_pending','You already have a pending top-up request. Contact support if it needs to be cancelled.');throw problems.unavailable();}
  return c.json({id,requested_cents:cents,status:'pending'},201);
});

router.get('/admin/dashboard',async c=>{
  await root(c);const db=c.env.DB;
  const [orders,holds,models,settings]=await db.batch([
    db.prepare(`SELECT o.id,u.email,o.requested_cents,o.created_at FROM topup_orders o JOIN users u ON u.id=o.user_id WHERE o.status='pending' ORDER BY o.created_at`),
    db.prepare(`SELECT r.id,u.email,r.public_model,r.status,r.started_at,r.reserved_microusd,r.input_tokens,r.output_tokens,r.usage_json
      FROM api_requests r JOIN users u ON u.id=r.user_id WHERE r.billing_state='review' ORDER BY r.started_at LIMIT 100`),
    db.prepare('SELECT model_id,input_price_microusd_per_million,output_price_microusd_per_million,enabled,synced_at FROM model_catalog ORDER BY model_id'),
    db.prepare('SELECT instructions,support_contact,updated_at FROM payment_settings WHERE id=1'),
  ]);
  return c.json({pending_orders:orders?.results??[],held_requests:holds?.results??[],models:models?.results??[],payment_settings:settings?.results?.[0]??null});
});
router.put('/admin/payment-settings',async c=>{
  const actor=await root(c),body=await readJson(c.req.raw,4096);
  const instructions=typeof body.instructions==='string'?body.instructions.trim():'';
  const support=typeof body.support_contact==='string'?body.support_contact.trim():'';
  if(Object.keys(body).length!==2||!instructions||instructions.length>2500||!support||support.length>200)throw problems.invalid();
  await c.env.DB.prepare(`INSERT INTO payment_settings(id,instructions,support_contact,updated_at,updated_by) VALUES(1,?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET instructions=excluded.instructions,support_contact=excluded.support_contact,updated_at=excluded.updated_at,updated_by=excluded.updated_by`)
    .bind(instructions,support,Date.now(),actor.id).run();
  await c.env.DB.prepare(`INSERT INTO admin_audit(id,actor_id,action,target_id,details_json,created_at) VALUES(?,?,?,?,?,?)`)
    .bind(crypto.randomUUID(),actor.id,'payment_settings_updated','1',JSON.stringify({instructions_length:instructions.length}),Date.now()).run();
  return c.json({ok:true});
});
router.post('/admin/orders/:id/settle',async c=>{
  const actor=await root(c),body=await readJson(c.req.raw,1024),action=body.action;
  const ref=typeof body.transfer_reference==='string'?body.transfer_reference.trim().toUpperCase():'';
  if(!/^[A-Z0-9][A-Z0-9 ._/-]{2,127}$/.test(ref))throw problems.invalid();
  const order=await c.env.DB.prepare(`SELECT requested_cents FROM topup_orders WHERE id=? AND status='pending'`).bind(c.req.param('id')).first<{requested_cents:number}>();
  if(!order)throw new Problem(409,'order_unavailable','That top-up order is no longer pending.');
  let received:number;
  if(action==='full'&&Object.keys(body).length===2)received=order.requested_cents;
  else if(action==='partial'&&Object.keys(body).length===3&&typeof body.received_cents==='number'&&Number.isSafeInteger(body.received_cents)&&body.received_cents>0&&body.received_cents<order.requested_cents)received=body.received_cents;
  else throw problems.invalid();
  const id=c.req.param('id'),now=Date.now(),receivedMicros=received*10_000;
  let rows;
  try {rows=await c.env.DB.batch([
    c.env.DB.prepare(`UPDATE topup_orders SET status='settled',received_cents=?,transfer_reference=?,settled_at=?,settled_by=? WHERE id=? AND status='pending'`)
      .bind(received,ref,now,actor.id,id),
    c.env.DB.prepare(`UPDATE wallets SET balance_microusd=balance_microusd+?,updated_at=? WHERE user_id=(SELECT user_id FROM topup_orders WHERE id=? AND status='settled' AND transfer_reference=?) AND changes()=1`)
      .bind(receivedMicros,now,id,ref),
    c.env.DB.prepare(`INSERT INTO wallet_ledger(id,user_id,delta_microusd,event_kind,order_id,transfer_reference,created_at)
      SELECT ?,user_id,?,'topup',id,transfer_reference,? FROM topup_orders WHERE id=? AND status='settled' AND transfer_reference=? AND changes()=1`)
      .bind(crypto.randomUUID(),receivedMicros,now,id,ref),
    c.env.DB.prepare(`INSERT INTO admin_audit(id,actor_id,action,target_id,details_json,created_at)
      SELECT ?,?,'topup_settled',id,?,? FROM topup_orders WHERE id=? AND status='settled' AND transfer_reference=?`)
      .bind(crypto.randomUUID(),actor.id,JSON.stringify({received_cents:received,transfer_reference:ref}),now,id,ref),
  ]);} catch(error) {
    if(error instanceof Error&&/UNIQUE constraint failed/.test(error.message))throw new Problem(409,'transfer_reference_used','That transfer reference has already been used.');
    throw problems.unavailable();
  }
  if(rows[0]?.meta.changes!==1||rows[1]?.meta.changes!==1||rows[2]?.meta.changes!==1)throw new Problem(409,'order_unavailable','That top-up order could not be settled.');
  const balance=await c.env.DB.prepare('SELECT balance_microusd FROM wallets WHERE user_id=(SELECT user_id FROM topup_orders WHERE id=?)').bind(id).first<number>('balance_microusd');
  return c.json({id,received_cents:received,balance_microusd:balance??0});
});
router.post('/admin/orders/:id/cancel',async c=>{
  const actor=await root(c),id=c.req.param('id'),now=Date.now();
  const rows=await c.env.DB.batch([
    c.env.DB.prepare("UPDATE topup_orders SET status='cancelled',settled_by=? WHERE id=? AND status='pending'").bind(actor.id,id),
    c.env.DB.prepare(`INSERT INTO admin_audit(id,actor_id,action,target_id,details_json,created_at)
      SELECT ?,?,'topup_cancelled',id,'{}',? FROM topup_orders WHERE id=? AND status='cancelled' AND changes()=1`).bind(crypto.randomUUID(),actor.id,now,id),
  ]);
  if(rows[0]?.meta.changes!==1)throw new Problem(409,'order_unavailable','That top-up order is no longer pending.');
  return c.json({id,status:'cancelled'});
});
router.post('/admin/requests/:id/resolve',async c=>{
  const actor=await root(c),body=await readJson(c.req.raw,1024);
  if(Object.keys(body).length!==1||typeof body.charge_microusd!=='number')throw problems.invalid();
  const now=Date.now(),result=await resolveHeldRequest(c.env.DB,c.req.param('id'),body.charge_microusd,now);
  await c.env.DB.prepare(`INSERT INTO admin_audit(id,actor_id,action,target_id,details_json,created_at) VALUES(?,?,?,?,?,?)`)
    .bind(crypto.randomUUID(),actor.id,'held_request_resolved',c.req.param('id'),JSON.stringify(result),now).run();
  return c.json(result);
});
async function getCatalog(c:Ctx) {
  try {return await fetchCatalog(keysFromEnv(c.env));} catch(error){
    console.error('catalog_sync_failed',error instanceof Error?error.message:'unknown_error');
    throw publicCatalogError(error);
  }
}
router.get('/admin/catalog/preview',async c=>{
  await root(c);const catalog=await getCatalog(c);
  return c.json({...catalog,markupPercent:RESALE_MARKUP_PERCENT,models:catalog.models.map(m=>({id:m.id,family:m.family,group:m.group,
    provider_input_usd_per_million:m.input/1_000_000,provider_output_usd_per_million:m.output/1_000_000,
    resale_input_usd_per_million:m.input*m.groupRateMilli/1000*(100+RESALE_MARKUP_PERCENT)/100/1_000_000,
    resale_output_usd_per_million:m.output*m.groupRateMilli/1000*(100+RESALE_MARKUP_PERCENT)/100/1_000_000}))});
});
router.post('/admin/catalog/apply',async c=>{
  const actor=await root(c),body=await readJson(c.req.raw,1024);
  if(Object.keys(body).length!==1||typeof body.digest!=='string'||!/^[a-f0-9]{64}$/.test(body.digest))throw problems.invalid();
  const catalog=await getCatalog(c);
  if(catalog.digest!==body.digest)throw new Problem(409,'catalog_changed','The Sidrune catalog changed after preview. Preview it again before applying.');
  const db=c.env.DB,now=Date.now();
  const disabledModels=new Set((await db.prepare('SELECT model_id FROM model_catalog WHERE enabled=0').all<{model_id:string}>()).results.map(row=>row.model_id));
  const statements=[db.prepare("DELETE FROM provider_models WHERE provider_id='sidrune'"),db.prepare('UPDATE model_catalog SET enabled=0')];
  for(const model of catalog.models){
    const enabled=disabledModels.has(model.id)?0:1;
    statements.push(db.prepare(`INSERT INTO model_catalog(model_id,input_price_microusd_per_million,output_price_microusd_per_million,
      cache_read_price_microusd_per_million,cache_write_price_microusd_per_million,group_rate_milli,margin_percent,enabled,synced_at)
      VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(model_id) DO UPDATE SET input_price_microusd_per_million=excluded.input_price_microusd_per_million,
      output_price_microusd_per_million=excluded.output_price_microusd_per_million,cache_read_price_microusd_per_million=excluded.cache_read_price_microusd_per_million,
      cache_write_price_microusd_per_million=excluded.cache_write_price_microusd_per_million,group_rate_milli=excluded.group_rate_milli,margin_percent=excluded.margin_percent,enabled=excluded.enabled,synced_at=excluded.synced_at`)
      .bind(model.id,model.input,model.output,model.cacheRead,model.cacheWrite,model.groupRateMilli,RESALE_MARKUP_PERCENT,enabled,now));
    statements.push(db.prepare(`INSERT INTO provider_models(provider_id,public_model,upstream_model,credential_family,enabled) VALUES('sidrune',?,?,?,?)`)
      .bind(model.id,model.id,model.family,enabled));
  }
  statements.push(db.prepare("UPDATE providers SET available=1 WHERE id='sidrune'"));
  statements.push(db.prepare(`INSERT INTO admin_audit(id,actor_id,action,target_id,details_json,created_at) VALUES(?,?,?,?,?,?)`)
    .bind(crypto.randomUUID(),actor.id,'sidrune_catalog_applied',String(catalog.groupId),JSON.stringify({digest:catalog.digest,model_count:catalog.models.length,group:catalog.group}),now));
  await db.batch(statements);
  return c.json({ok:true,group:catalog.group,model_count:catalog.models.length,digest:catalog.digest});
});

export {router as dashboard};
