import { spawn } from 'node:child_process';
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { parseEnv } from 'node:util';
import { getPlatformProxy } from 'wrangler';
import OpenAI from 'openai';

const root=resolve(import.meta.dirname,'..');
process.chdir(root);
const config='.local/sidrune/wrangler.json';
const secret='.local/sidrune/secrets.env';
const state='.local/sidrune/state';
const databaseConfig='.local/sidrune/database.json';
const origin='http://127.0.0.1:8788';
const wrangler=resolve('node_modules/wrangler/bin/wrangler.js');
const safeEnv={...process.env,CLOUDFLARE_INCLUDE_PROCESS_ENV:'false',CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV:'false',WRANGLER_SEND_METRICS:'false'};
for (const name of ['SIDRUNE_API_KEY','SIDRUNE_MODEL','SIDRUNE_TOKEN_FIELD','CLOUDFLARE_API_TOKEN','CLOUDFLARE_API_KEY']) delete safeEnv[name];
function cli(args, quiet=false) {
  return new Promise((resolve,reject)=>{
    const child=spawn(process.execPath,[wrangler,...args],{stdio:quiet?'ignore':'inherit',env:safeEnv});
    child.once('error',reject);
    child.once('exit',code=>code===0?resolve():reject(new Error('Local Wrangler command failed.')));
  });
}
async function stopped() {
  try { await fetch(origin,{signal:AbortSignal.timeout(750)}); }
  catch (error) { if (error.cause?.code==='ECONNREFUSED') return; }
  throw new Error('Stop the server on 127.0.0.1:8788 before preparing or arming.');
}
async function generate() {
  const main=JSON.parse(await readFile('wrangler.jsonc','utf8'));
  const local={...main,name:'fakkah-sidrune-local',main:'../../apps/gateway/src/local/index.ts',workers_dev:false,preview_urls:false,
    assets:{...main.assets,directory:'../../apps/dashboard/dist'},
    dev:{ip:'127.0.0.1',port:8788,local_protocol:'http'},
    d1_databases:[{binding:'DB',database_name:'fakkah-sidrune-local',database_id:'00000000-0000-0000-0000-000000000002',migrations_dir:'../../migrations'}]};
  // Refuse deploy even if someone accidentally targets the generated local config.
  local.build={command:'node scripts/local-build-guard.mjs'};
  delete local.$schema;
  await mkdir('.local/sidrune',{recursive:true});
  await writeFile(config,JSON.stringify(local,null,2)+'\n');
  await writeFile(databaseConfig,JSON.stringify({name:'fakkah-sidrune-database',compatibility_date:main.compatibility_date,d1_databases:local.d1_databases}));
}
async function settings() {
  let vars;
  try { vars=parseEnv(await readFile(secret,'utf8')); } catch { throw new Error('Create .local/sidrune/secrets.env as described in the README.'); }
  if (!/^[\x21-\x7e]{16,512}$/.test(vars.SIDRUNE_API_KEY??'') || !/^[\w.:-][\w./:-]{0,127}$/.test(vars.SIDRUNE_MODEL??'') ||
      !['max_tokens','max_completion_tokens'].includes(vars.SIDRUNE_TOKEN_FIELD)) throw new Error('Invalid Sidrune secret configuration. See the README.');
  return vars;
}
async function prepare() {
  await stopped();await generate();
  await cli(['d1','migrations','apply','DB','--config',config,'--local','--persist-to',state]);
  await cli(['d1','execute','DB','--config',config,'--local','--persist-to',state,'--command',`CREATE TABLE IF NOT EXISTS local_dispatch_allowance (
    id INTEGER PRIMARY KEY CHECK (id=1), user_id TEXT NOT NULL REFERENCES users(id), used_at INTEGER
  ) STRICT;`]);
}
async function arm(email) {
  if (!email) throw new Error('Usage: npm run sidrune:arm -- tester@example.com');
  await stopped();
  const {SIDRUNE_MODEL}=await settings();
  await generate();
  const proxy=await getPlatformProxy({configPath:databaseConfig,persist:{path:resolve(state,'v3')},envFiles:[],remoteBindings:false});
  try {
    const db=proxy.env.DB;
    const user=await db.prepare(`SELECT id FROM users WHERE email=? AND status='active'`).bind(email.trim().toLowerCase()).first();
    if (!user) throw new Error('Register the local tester in the dashboard before arming.');
    await db.batch([
      db.prepare(`INSERT INTO providers VALUES ('local-sidrune','sidrune-test','Sidrune smoke test','local-sidrune',1) ON CONFLICT(id) DO NOTHING`),
      db.prepare(`INSERT INTO provider_models(provider_id,public_model,upstream_model) VALUES ('local-sidrune','sidrune-test-chat',?) ON CONFLICT(provider_id,public_model) DO UPDATE SET upstream_model=excluded.upstream_model`).bind(SIDRUNE_MODEL),
      db.prepare(`DELETE FROM customer_provider_assignments WHERE provider_id='local-sidrune' AND user_id<>?`).bind(user.id),
      db.prepare(`INSERT INTO customer_provider_assignments VALUES (?,'local-sidrune') ON CONFLICT DO NOTHING`).bind(user.id),
      db.prepare(`INSERT INTO local_dispatch_allowance VALUES (1,?,NULL) ON CONFLICT(id) DO UPDATE SET user_id=excluded.user_id,used_at=NULL`).bind(user.id),
    ]);
    console.log('Armed exactly one local dispatch. Select Sidrune smoke test in the dashboard.');
  } finally {await proxy.dispose();}
}
async function dev() {
  await settings();await generate();
  // This grant is only for this child invocation; the Worker also enforces the fixed loopback origin.
  safeEnv.FAKKAH_LOCAL_WRANGLER='1';
  // Do not inherit user Wrangler args (remote, tunnel, host, port, or config overrides).
  await cli(['dev','--config',config,'--local','--ip','127.0.0.1','--port','8788','--inspector-port','0',
    '--persist-to',state,'--log-level','none','--env-file',resolve(secret),'--infer-origin-from-routes=false','--show-interactive-dev-session=false'],true);
}
async function smoke() {
  const {SIDRUNE_TOKEN_FIELD}=await settings();
  const apiKey=process.env.LOCAL_PLATFORM_API_KEY;
  if (!/^fak_[a-f0-9]{64}$/.test(apiKey??'')) throw new Error('Set LOCAL_PLATFORM_API_KEY to the local tester’s platform key (not the Sidrune key).');
  const client=new OpenAI({baseURL:`${origin}/v1`,apiKey,maxRetries:0,timeout:25_000});
  try {
    const result=await client.chat.completions.create({model:'sidrune-test-chat',messages:[{role:'user',content:'Reply with the word hello.'}],[SIDRUNE_TOKEN_FIELD]:8,stream:false});
    console.log(`Smoke test succeeded: ${result.choices[0]?.finish_reason??'unknown'}; usage ${result.usage?'reported':'unknown'}.`);
  } catch(error) {throw new Error(`Smoke failed${error instanceof OpenAI.APIError&&error.status?` (HTTP ${error.status})`:''}. Check local dashboard status; do not retry without reviewing the allowance.`);}
}
try {
  const [cmd,email]=process.argv.slice(2);
  if (cmd==='prepare') await prepare();else if(cmd==='arm') await arm(email);else if(cmd==='dev') {
    console.log('Starting isolated Sidrune dashboard on http://127.0.0.1:8788 (runtime logs suppressed).');await dev();
  }else if(cmd==='smoke') await smoke();else throw new Error('Unknown Sidrune command.');
} catch (error) {
  const allowed=/^(Stop the server|Local Wrangler|Create \.local|Invalid Sidrune|Usage:|Register the local|Set LOCAL|Smoke failed|Unknown Sidrune)/;
  console.error(error instanceof Error && allowed.test(error.message)?error.message:'Local Sidrune setup failed. Check the local profile and database, without sharing secrets.');
  process.exitCode=1;
}


