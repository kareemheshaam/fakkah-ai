import type { CredentialFamily } from './providers';
import type { Env } from './shared';
import { Problem } from './shared';

const PLAZA='https://cn.sidrune.ai/api/v1/model-plaza/public';
const MODELS='https://cn.sidrune.ai/v1/models';
const MILLION=1_000_000_000_000;
const GROUPS:ReadonlyArray<{family:CredentialFamily;name:string}>=Object.freeze([
  {family:'GPT',name:'GPT-Pro优选'}, {family:'CLAUDE',name:'Claude-Kiro'},
  {family:'DEEPSEEK',name:'Deepseek'}, {family:'GLM',name:'GLM'},
  {family:'KIMI',name:'Kimi'}, {family:'GEMINI',name:'Gemini-逆'}, {family:'GROK',name:'Grok'},
]);
export interface CatalogModel { id:string; input:number; output:number; cacheRead:number; cacheWrite:number; groupRateMilli:number; family:CredentialFamily; group:string; }
export interface CatalogSnapshot { group:string; groupId:number; groupRate:number; digest:string; fetchedAt:number; models:CatalogModel[]; }
const isObject=(v:unknown):v is Record<string,unknown>=>typeof v==='object'&&v!==null&&!Array.isArray(v);
function providerTokenPrice(value:unknown):number {
  if (value===null||value===undefined) return 0;
  if (typeof value!=='number'||!Number.isFinite(value)||value<0||value*MILLION>Number.MAX_SAFE_INTEGER) throw new Error('invalid_price');
  return Math.round(value*MILLION);
}
async function json(url:string,init?:RequestInit):Promise<unknown> {
  const response=await fetch(url,{...init,redirect:'manual',signal:AbortSignal.timeout(12_000),headers:{Accept:'application/json',...init?.headers}});
  if (response.redirected || response.status>=300&&response.status<400) {await response.body?.cancel();throw new Error('provider_catalog_unavailable');}
  if (!response.ok) {await response.body?.cancel();throw new Error('provider_catalog_unavailable');}
  try{return await response.json();}catch{throw new Error('provider_catalog_invalid');}
}
function parseKeys(raw:string|undefined,legacy:string|undefined):Partial<Record<CredentialFamily,string>> {
  const result:Partial<Record<CredentialFamily,string>>={};
  if (raw) {
    let value:unknown;
    try { value=JSON.parse(raw); } catch {
      for (const line of raw.split(/\r?\n/).map(item=>item.trim()).filter(Boolean)) {
        const separator=line.indexOf('=');
        if (separator<1) throw new Error('provider_catalog_unavailable');
        const family=line.slice(0,separator).trim().toUpperCase() as CredentialFamily;
        if (!GROUPS.some(item=>item.family===family)) throw new Error('provider_catalog_unavailable');
        result[family]=line.slice(separator+1).trim();
      }
    }
    if (value!==undefined) {
      if (!isObject(value)) throw new Error('provider_catalog_unavailable');
      for (const {family} of GROUPS) if (typeof value[family]==='string') result[family]=value[family] as string;
    }
  }
  if (legacy && !result.GPT) result.GPT=legacy;
  if (!Object.values(result).every(key=>/^[\x21-\x7e]{16,512}$/.test(key??''))) throw new Error('provider_catalog_unavailable');
  return result;
}
export function keysFromEnv(env:Env) { return parseKeys(env.SIDRUNE_MODEL_KEYS,env.SIDRUNE_API_KEY); }
export async function fetchCatalog(keys:Partial<Record<CredentialFamily,string>>):Promise<CatalogSnapshot> {
  const plazaBody=await json(PLAZA);
  const plaza=isObject(plazaBody)&&isObject(plazaBody.data)?plazaBody.data:plazaBody;
  if (!isObject(plaza)||!Array.isArray(plaza.groups)||!Array.isArray(plaza.pricing)) throw new Error('provider_catalog_invalid');
  const plazaGroups=plaza.groups as unknown[];
  const plazaPricing=plaza.pricing as unknown[];
  const selected=GROUPS.map(({family,name})=>({family,name,group:plazaGroups.find((entry:unknown)=>isObject(entry)&&entry.name===name)}));
  if (selected.some(item=>!isObject(item.group)||!isObject(item.group.model_allowlist)||item.group.model_allowlist.enabled!==true)) throw new Error('provider_group_changed');
  const results=await Promise.all(selected.map(async item=>{
    const key=keys[item.family];
    if (!key) throw new Error('provider_catalog_unavailable');
    const body=await json(MODELS,{headers:{Authorization:`Bearer ${key}`}});
    const available=isObject(body)&&Array.isArray(body.data)?body.data:[];
    return {item,available:new Set(available.flatMap((entry:unknown)=>isObject(entry)&&typeof entry.id==='string'?[entry.id]:[]))};
  }));
  const models:CatalogModel[]=[];
  for (const {item,available} of results) {
    const group=item.group as Record<string,unknown>;
    const idList=isObject(group.model_allowlist)?group.model_allowlist.models:undefined;
    if (!Array.isArray(idList)||typeof group.id!=='number'||typeof group.effective_rate_multiplier!=='number') throw new Error('provider_catalog_invalid');
    const ids=[...new Set(idList.filter((id:unknown):id is string=>typeof id==='string'&&available.has(id)))].sort();
    for (const id of ids) {
      const price=plazaPricing.find((entry:unknown)=>isObject(entry)&&entry.name===id&&Array.isArray(entry.group_ids)&&entry.group_ids.includes(group.id));
      if (!isObject(price)) throw new Error('provider_model_price_missing');
      const mode=typeof price.billing_mode==='string'?price.billing_mode.toLowerCase():'';
      if (mode==='image'||mode==='video'||/(image|video|banana|audio|speech|tts|embedding|embed|transcri)/i.test(id)) continue;
      if (mode!=='token') throw new Error('provider_model_billing_unsupported');
      models.push({id,input:providerTokenPrice(price.input_price),output:providerTokenPrice(price.output_price),cacheRead:providerTokenPrice(price.cache_read_price),cacheWrite:providerTokenPrice(price.cache_write_price),groupRateMilli:Math.round((group.effective_rate_multiplier as number)*1000),family:item.family,group:item.name});
    }
  }
  if (!models.length) throw new Error('provider_catalog_empty');
  const canonical=JSON.stringify({models});
  const digest=new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(canonical)));
  const hex=Array.from(digest,b=>b.toString(16).padStart(2,'0')).join('');
  return {group:`${selected.length} Sidrune groups`,groupId:0,groupRate:0,digest:hex,fetchedAt:Date.now(),models};
}
export function publicCatalogError(error:unknown):Problem {
  const code=error instanceof Error?error.message:'';
  if (code==='provider_group_changed') return new Problem(409,'provider_group_changed','One of the approved provider groups changed. The catalog was not applied.');
  if (code==='provider_catalog_empty') return new Problem(503,'provider_catalog_empty','No eligible text models are currently available.');
  return new Problem(503,'provider_catalog_unavailable','The provider catalog could not be verified. No changes were applied.');
}
