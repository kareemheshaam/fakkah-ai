import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
const require=createRequire(import.meta.url);
const childProcess=require('node:child_process');
const original=childProcess.spawn;
let processId;
childProcess.spawn=function(...args){
  const child=original.apply(this,args);
  if(String(args[0]).includes('workerd')) processId=child.pid;
  return child;
};
const {Miniflare}=require('miniflare');
const ts=require('typescript');
const source=await readFile(new URL('../apps/gateway/src/password-crypto.ts',import.meta.url),'utf8');
const compiled=ts.transpileModule(source,{compilerOptions:{module:ts.ModuleKind.ESNext,target:ts.ScriptTarget.ES2023}}).outputText;
const worker=`import { derive } from './password.js';
import { DurableObject } from 'cloudflare:workers';
function run(){return new Response(derive('synthetic-password-used-only-for-benchmark',new Uint8Array(16).fill(7)).toString('hex'));}
export class Hasher extends DurableObject {fetch(){return run();}}
export default {fetch(req,env){const path=new URL(req.url).pathname;return path==='/worker'?run():path==='/baseline'?new Response('baseline'):env.HASH.get(env.HASH.idFromName('synthetic')).fetch(req);}};`;
function stats(pid) {
  if (process.platform==='win32') {
    return JSON.parse(childProcess.execFileSync('powershell.exe',['-NoProfile','-Command',
      `$p=Get-Process -Id ${pid} -ErrorAction Stop; @{cpuMs=$p.TotalProcessorTime.TotalMilliseconds;peakRssMiB=$p.PeakWorkingSet64/1MB}|ConvertTo-Json -Compress`],{encoding:'utf8'}));
  }
  if(process.platform==='linux') {
    const stat=require('node:fs').readFileSync(`/proc/${pid}/stat`,'utf8').split(') ').at(-1).split(' ');
    const hz=Number(childProcess.execFileSync('getconf',['CLK_TCK'],{encoding:'utf8'}));
    const status=require('node:fs').readFileSync(`/proc/${pid}/status`,'utf8');
    return {cpuMs:(Number(stat[11])+Number(stat[12]))*1000/hz,peakRssMiB:Number(status.match(/^VmHWM:\s+(\d+)/m)?.[1])/1024};
  }
  return null;
}
function report(route,times,start,end) {
  const sorted=times.toSorted((a,b)=>a-b);
  console.log(JSON.stringify({route,n:sorted.length,p50WallMs:+sorted[Math.ceil(sorted.length*.5)-1].toFixed(1),
    p95WallMs:+sorted[Math.ceil(sorted.length*.95)-1].toFixed(1),maxWallMs:+sorted.at(-1).toFixed(1),
    meanProcessCpuMs:start&&end?+((end.cpuMs-start.cpuMs)/sorted.length).toFixed(1):null,
    peakProcessRssMiB:end?+end.peakRssMiB.toFixed(1):null}));
}
let expected;
for(const route of ['baseline','worker','durable-object']) {
  const mf=new Miniflare({workers:[{config:{name:'probe',compatibilityDate:'2026-12-08',compatibilityFlags:['nodejs_compat'],
    manifest:{mainModule:'main.js',modules:{'main.js':{type:'esm',contents:worker},'password.js':{type:'esm',contents:compiled}}},
    env:{HASH:{type:'durable-object',worker:'probe',exportName:'Hasher'}},exports:{Hasher:{type:'durable-object',storage:'sqlite'}}}}]});
  try {
    await mf.ready;
    if (!processId) throw Error('workerd process not found.');
    const run=async()=>{
      const t=performance.now();const res=await mf.dispatchFetch(`http://localhost/${route}`);const body=await res.text();
      if (!res.ok) throw Error('Hash runtime probe failed.');
      if (route!=='baseline') {expected??=body;if(expected!==body||!/^[0-9a-f]{64}$/.test(body))throw Error('Unexpected digest.');}
      return performance.now()-t;
    };
    for(let i=0;i<5;i++)await run();
    await sleep(50);
    const before=stats(processId),times=[];
    for(let i=0;i<30;i++)times.push(await run());
    const after=stats(processId);report(route,times,before,after);
    if(route==='durable-object')report('durable-object-8-concurrent',await Promise.all(Array.from({length:8},run)),after,stats(processId));
  }finally{await mf.dispose();}
}
