import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, open, rm, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join, isAbsolute } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const [stockExe, patchedExe] = process.argv.slice(2);
assert(stockExe && patchedExe && isAbsolute(stockExe) && isAbsolute(patchedExe), 'Pass absolute stock and patched executable paths');
const local = fileURLToPath(new URL('../.local/', import.meta.url));
await mkdir(local, { recursive: true });
const dir = await mkdtemp(join(local, 'upgrade-'));
const secret = () => randomBytes(32).toString('hex');
const password = () => 'P0c!a' + secret().slice(0, 30);
const runSecret = secret();
const relayPort = 32000 + randomBytes(2).readUInt16BE() % 12000;
const origin = `http://127.0.0.1:${relayPort}`;
const log = await open(join(dir, 'process.log'), 'wx', 0o600);
const base = Object.fromEntries(['SystemRoot','WINDIR','PATH','TEMP','TMP'].flatMap((k) => process.env[k] ? [[k,process.env[k]]] : []));
const runtimeEnv = {
  ...base, HOST:'127.0.0.1',PORT:String(relayPort),
  ...(process.env.FAKKAH_TEST_SQL_DSN?{SQL_DSN:process.env.FAKKAH_TEST_SQL_DSN}:{SQLITE_PATH:join(dir,'local.db')}),
  ...(process.env.FAKKAH_TEST_REDIS_CONN_STRING?{REDIS_CONN_STRING:process.env.FAKKAH_TEST_REDIS_CONN_STRING}:{}),
  SESSION_SECRET:runSecret,CRYPTO_SECRET:secret(),DEBUG:'false',TRUSTED_PROXIES:'none',DEFAULT_LANGUAGE:'en',
  BATCH_UPDATE_ENABLED:'false',ERROR_LOG_ENABLED:'false',
};
let server;
const failures=[];
const check=(name)=>console.log('PASS '+name);
async function start(exe, manual) {
  server=spawn(exe,['--log-dir',join(dir,'logs')],{cwd:dir,windowsHide:true,stdio:['ignore',log.fd,log.fd],env:{...runtimeEnv,FAKKAH_MANUAL_MODE:manual?'true':'false'}});
  await once(server,'spawn');
  let status;
  for(let i=0;i<75&&!status;i++) {
    if(server.exitCode!==null) throw Error('Gateway exited during startup');
    try {status=(await request('/api/status')).data?.data} catch {await sleep(250)}
  }
  assert(status,'Gateway status did not become ready');
  return status;
}
async function stop() {
  if(server&&server.exitCode===null&&server.signalCode===null) {const exited=once(server,'exit');server.kill();await exited}
}
async function request(path,{method='GET',body,headers={}}={}) {
  const r=await fetch(origin+path,{method,redirect:'error',signal:AbortSignal.timeout(15000),headers:{'Accept-Language':'en',...(body===undefined?{}:{'Content-Type':'application/json'}),...headers},body:body===undefined?undefined:JSON.stringify(body)});
  const text=await r.text(); let data; try{data=JSON.parse(text)}catch{}
  return {status:r.status,data,text,headers:r.headers};
}
const expect=(r,label)=>{assert.equal(r.status,200,label+' HTTP');assert.equal(r.data?.success,true,label+' success');return r.data.data};
async function login(account){const d=expect(await request('/api/user/login',{method:'POST',body:account}),'login');return {id:d.user.id,account,headers:{Authorization:'Bearer '+d.access_token,'New-Api-User':String(d.user.id)}}}
async function api(actor,path,method='GET',body){return expect(await request(path,{method,body,headers:actor.headers}),method+' '+path)}

try {
  const stock=await start(stockExe,false);
  assert(stock.version==='v1.0.0-rc.52');
  const adminAccount={username:'upgradeadmin',password:password()};
  expect(await request('/api/setup',{method:'POST',body:{...adminAccount,confirmPassword:adminAccount.password,SelfUseModeEnabled:false,DemoSiteEnabled:false}}),'stock setup');
  let admin=await login(adminAccount);
  for(const [key,value] of Object.entries({RegisterEnabled:false,PasswordRegisterEnabled:false,QuotaForNewUser:777777})) await api(admin,'/api/option/','PUT',{key,value:String(value)});
  const customerAccount={username:'upgradecustomer',password:password()};
  expect(await request('/api/user/',{method:'POST',body:{...customerAccount,role:1},headers:admin.headers}),'stock customer creation');
  let customer=await login(customerAccount);
  const before=await api(customer,'/api/user/self');
  assert.equal(before.quota,777777);
  check('Stock rc.52 setup and existing customer created');
  await stop();

  const patched=await start(patchedExe,true);
  assert(patched.fakkah_manual_mode&&patched.version.endsWith('-fakkah-manual'));
  admin=await login(adminAccount);
  customer=await login(customerAccount);
  assert.equal((await api(customer,'/api/user/self')).quota,before.quota);
  assert.equal(customer.id,before.id??customer.id);
  await api(admin,'/api/fakkah/admin/payment-settings','PUT',{
    instructions:'Synthetic transfer instructions for the upgrade test.',
    support_contact:'support@example.invalid',
  });
  const order=await api(customer,'/api/fakkah/orders','POST',{requested_cents:100});
  assert.equal(order.status,'pending');
  check('Patched startup migrated stock rc.52 database and preserved existing users');
  await stop();

  const restarted=await start(patchedExe,true);
  assert(restarted.fakkah_manual_mode);
  customer=await login(customerAccount);
  assert.equal((await api(customer,'/api/user/self')).quota,before.quota);
  const history=await api(customer,'/api/fakkah/orders');
  assert(history.orders.some((row)=>row.id===order.id&&row.status==='pending'));
  check('Second patched startup preserved upgraded wallet schema and order data');
} catch(error) {
  failures.push(error?.message||'check failed');
  console.error('FAIL '+failures[0]);
  process.exitCode=1;
} finally {
  await stop();
  await log.close();
  const result={runtime:'native',database:process.env.FAKKAH_TEST_SQL_DSN?.startsWith('postgres')?'PostgreSQL':process.env.FAKKAH_TEST_SQL_DSN?'MySQL':'SQLite',
    redis:Boolean(process.env.FAKKAH_TEST_REDIS_CONN_STRING),stock:'v1.0.0-rc.52',result:failures.length?'FAIL':'PASS',failures};
  await writeFile(join(dir,'upgrade-results.json'),JSON.stringify(result,null,2)+'\n');
  console.log('Results: '+join(dir,'upgrade-results.json'));
  if(!process.env.FAKKAH_KEEP_UPGRADE_DIR) await rm(dir,{recursive:true,force:true});
}

