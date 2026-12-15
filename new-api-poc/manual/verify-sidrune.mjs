// Disposable live-provider smoke test. Never print or persist the provider credential.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, open, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const binary = process.argv[2];
assert(process.argv[3] === '--confirm-one-billable-call', 'A fresh provider request can incur an upstream charge; pass --confirm-one-billable-call only when authorized.');
assert(binary?.match(/^[A-Za-z]:\\/), 'Pass an absolute Windows path to the patched executable.');
const local = fileURLToPath(new URL('../.local/', import.meta.url));
const resultsPath = fileURLToPath(new URL('./sidrune-results.json', import.meta.url));
const secretPath = 'D:/fakkah_ai/New Text Document.txt';
const temp = await mkdtemp(join(local, 'sidrune-'));
const password = () => 'P0c!a' + randomBytes(22).toString('hex');
const secret = () => randomBytes(32).toString('hex');
const checks = [];
const port = 30000 + randomBytes(2).readUInt16BE() % 25000;
const origin = 'http://127.0.0.1:' + port;
let server;
let logHandle;
let providerKey;
let root;
let customer;
let resultModel;
let usage;
let streamedText='';
let streamedChunks=0;
let streamDone=false;
let walletBefore;
let walletAfter;
let appVersion;
let stage='read_provider_credential';
let walletFunded;
let failure;
let providerModels=[];
let billingExpressions={};
let pricingSnapshot;
const record = (name, status, detail) => {
  checks.push({name, status, ...(detail ? {detail} : {})});
  console.log(status + ' ' + name + (detail ? ' ' + JSON.stringify(detail) : ''));
};
async function call(base, path, {method='GET',body,headers={}} = {}) {
  let response;
  try {
    response = await fetch(base + path, {
      method, redirect:'error', signal:AbortSignal.timeout(45000),
      headers:{Accept:'application/json','Accept-Language':'en',...(body===undefined?{}:{'Content-Type':'application/json'}),...headers},
      body:body===undefined?undefined:JSON.stringify(body),
    });
    let data;
    const type = response.headers.get('content-type') || '';
    if(type.includes('json')) {
      try {data=await response.json()} catch {throw new Error('invalid_json_response')}
    } else {
      await response.body?.cancel();
      throw new Error('unexpected_content_type')
    }
    return {status:response.status,data,headers:response.headers};
  } catch(error) {
    if(['invalid_json_response','unexpected_content_type'].includes(error.message)) throw error;
    throw new Error('http_request_failed');
  }
}
function data(response, expected=200) {
  if(response.status!==expected || response.data?.success!==true) {
    const error=new Error('api_http_'+response.status);
    error.apiMessage=typeof response.data?.message==='string'?response.data.message:undefined;
    throw error;
  }
  return response.data.data;
}
function auth(token) {return {Authorization:'Bearer '+token}}
async function login(account) {
  const res=data(await call(origin,'/api/user/login',{method:'POST',body:account}));
  const headers={...auth(res.access_token),'New-Api-User':String(res.user.id)};
  return {
    id:res.user.id,account,headers,
    async api(path,method='GET',body,extra={}) {return data(await call(origin,path,{method,body,headers:{...headers,...extra}}))}
  };
}
async function proof(actor,scope) {
  const result=await actor.api('/api/verify','POST',{scope,method:'password',password:actor.account.password});
  assert(result.proof_token);
  return {'X-Security-Proof':result.proof_token};
}
async function balance(actor) {return (await actor.api('/api/user/self')).quota}
try {
  const bytes=await readFile(secretPath);
  const encoding=bytes[0]===255&&bytes[1]===254?'utf-16le':bytes[0]===254&&bytes[1]===255?'utf-16be':'utf-8';
  providerKey=new TextDecoder(encoding,{fatal:true}).decode(bytes).trim();
  assert(/^[\x21-\x7e]{8,512}$/.test(providerKey),'invalid_provider_credential_file');
  stage='verify_provider_model';
  const list=await call('https://cn.sidrune.ai','/v1/models',{headers:auth(providerKey)});
  providerModels=list.data?.data;
  assert.equal(list.status,200);
  assert(Array.isArray(providerModels)&&providerModels.some(m=>m.id==='gpt-5.6-luna'),'requested_model_unavailable');
  const plaza=await call('https://cn.sidrune.ai','/api/v1/model-plaza/public');
  assert.equal(plaza.status,200,'model_plaza_unavailable');
  const plazaData=plaza.data?.data;
  const selectedGroup=plazaData?.groups?.find(group=>group.name==='GPT-Pro优选');
  assert(selectedGroup?.model_allowlist?.enabled&&selectedGroup.effective_rate_multiplier===0.3,'selected_provider_group_rate_changed');
  const allowed=new Set(selectedGroup.model_allowlist.models);
  const providerIds=new Set(providerModels.map(model=>model?.id).filter(id=>typeof id==='string'));
  const available=[...allowed].filter(id=>providerIds.has(id)).sort();
  assert.equal(available.length,16,'expected_all_16_selected_group_models');
  const publicPrices=new Map();
  for(const price of plazaData.pricing||[]) {
    if(!allowed.has(price.name)||(price.group_ids||[]).includes(selectedGroup.id)===false)continue;
    if(!publicPrices.has(price.name))publicPrices.set(price.name,price);
  }
  const sellMultiplier=selectedGroup.effective_rate_multiplier/0.8;
  const usdPerMillion=price=>Number.isFinite(price)?price*1_000_000:0;
  for(const id of available) {
    const price=publicPrices.get(id);
    assert(price,'provider_price_missing_'+id);
    if(price.billing_mode==='token') {
      const factor=selectedGroup.effective_rate_multiplier/0.8;
      const terms=[['p',price.input_price],['c',price.output_price],['cr',price.cache_read_price],['cc',price.cache_write_price]]
        .filter(([,value])=>Number.isFinite(value)&&value>0)
        .map(([variable,value])=>variable+' * '+Number((usdPerMillion(value)*factor).toPrecision(12)));
      assert(terms.length>0,'empty_token_price_'+id);
      billingExpressions[id]='tier("base", '+terms.join(' + ')+')';
    } else if(price.billing_mode==='image') {
      const groupRate=selectedGroup.image_rate_independent?selectedGroup.image_rate_multiplier:selectedGroup.effective_rate_multiplier;
      const factor=groupRate/0.8;
      const intervals=price.intervals||[];
      const amountFor=label=>{
        const tier=intervals.find(item=>item.tier_label===label);
        return Number((Number(tier?.per_request_price??price.per_request_price)*factor).toPrecision(12));
      };
      if(id==='gpt-image-2') {
        const oneK=amountFor('1K'),twoK=amountFor('2K'),fourK=amountFor('4K');
        assert(oneK>0&&twoK>0&&fourK>0,'image_resolution_price_missing');
        // Price tiers are keyed from the validated OpenAI size field; unknown/auto sizes use the 4K ceiling.
        billingExpressions[id]='param("size") == "1024x1024" ? tier("1k", fixed('+oneK+')) * image_count : param("size") == "2048x2048" ? tier("2k", fixed('+twoK+')) * image_count : tier("4k_or_auto", fixed('+fourK+')) * image_count';
      } else {
        const perRequest=Number((Number(price.per_request_price)*factor).toPrecision(12));
        assert(perRequest>0,'image_request_price_missing_'+id);
        billingExpressions[id]='tier("image", fixed('+perRequest+')) * image_count';
      }
    } else {
      throw new Error('unsupported_provider_billing_mode_'+id);
    }
  }
  assert.equal(Object.keys(billingExpressions).length,16,'incomplete_provider_price_catalog');
  pricingSnapshot={provider:'Sidrune',group:selectedGroup.name,groupRate:selectedGroup.effective_rate_multiplier,resellerGrossMargin:0.2,sellMultiplier,models:Object.fromEntries([...publicPrices].filter(([id])=>available.includes(id)).map(([id,p])=>[id,{billing_mode:p.billing_mode,...(p.billing_mode==='token'?{input_usd_per_million:usdPerMillion(p.input_price),output_usd_per_million:usdPerMillion(p.output_price),cache_read_usd_per_million:usdPerMillion(p.cache_read_price),cache_write_usd_per_million:usdPerMillion(p.cache_write_price)}:{per_request_usd:p.per_request_price,tiers:p.intervals?.map(t=>({tier:t.tier_label,usd_per_request:t.per_request_price}))}),fakkah_expression:billingExpressions[id]}]))};
  record('Sidrune enabled model catalog and pricing','PASS',{modelCount:available.length,group:selectedGroup.name,groupRate:selectedGroup.effective_rate_multiplier,resellerGrossMargin:0.2});

  stage='start_isolated_gateway';
  logHandle=await open(join(temp,'process.log'),'wx',0o600);
  stage='spawn_isolated_gateway';
  server=spawn(binary,['--log-dir',join(temp,'logs')],{
    cwd:temp,windowsHide:true,stdio:['ignore',logHandle.fd,logHandle.fd],
    env:{
      SystemRoot:process.env.SystemRoot,WINDIR:process.env.WINDIR,PATH:process.env.PATH,TEMP:process.env.TEMP,TMP:process.env.TMP,
      HOST:'127.0.0.1',PORT:String(port),SQLITE_PATH:join(temp,'local.db'),FAKKAH_MANUAL_MODE:'true',
      SESSION_SECRET:secret(),CRYPTO_SECRET:secret(),DEBUG:'false',TRUSTED_PROXIES:'none',
      DEFAULT_LANGUAGE:'en',BATCH_UPDATE_ENABLED:'false',ERROR_LOG_ENABLED:'false',
    }
  });
  await once(server,'spawn');
  let status;
  for(let i=0;i<70&&!status;i++){
    if(server.exitCode!==null) { stage='gateway_exit_code_'+server.exitCode; throw new Error('local_gateway_failed_to_start'); }
    try {status=data(await call(origin,'/api/status'))} catch {await sleep(300)}
  }
  assert(status?.fakkah_manual_mode&&status.version.endsWith('-fakkah-manual'),'patched_gateway_not_ready');
  appVersion=status.version;
  stage='setup_isolated_gateway';
  const adminAccount={username:'sidruneroot',password:password()};
  data(await call(origin,'/api/setup',{method:'POST',body:{...adminAccount,confirmPassword:adminAccount.password,SelfUseModeEnabled:false,DemoSiteEnabled:false}}));
  root=await login(adminAccount);
  const publicModel='gpt-5.6-luna';
  for(const [key,value] of Object.entries({
    QuotaForNewUser:999999,RegisterEnabled:false,PasswordRegisterEnabled:false,RetryTimes:0,
    ModelRatio:'{}',CompletionRatio:'{}',CacheRatio:'{}',ModelPrice:'{}',LogConsumeEnabled:true,
    'billing_setting.billing_expr':JSON.stringify(billingExpressions),
    'billing_setting.billing_mode':JSON.stringify(Object.fromEntries(Object.keys(billingExpressions).map(id=>[id,'tiered_expr']))),
  })) await root.api('/api/option/','PUT',{key,value:String(value)});

  stage='provision_customer';
  const customerAccount={username:'sidrunecustomer',password:password()};
  await root.api('/api/user/','POST',{...customerAccount,role:1});
  customer=await login(customerAccount);
  walletBefore=await balance(customer);
  assert.equal(walletBefore,0,'customer_did_not_start_at_zero');
  const order=await customer.api('/api/fakkah/orders','POST',{requested_cents:100});
  const reference='SIDRUNE-'+randomBytes(8).toString('hex').toUpperCase();
  const receipt=data(await call(origin,'/api/fakkah/admin/orders/'+order.id+'/settle',{
    method:'POST',headers:root.headers,
    body:{action:'full',transfer_reference:reference}
  }));
  assert.equal(receipt.received_cents,100);
  assert.equal(await balance(customer),status.quota_per_unit);
  walletFunded=status.quota_per_unit;
  const customerKey=(await customer.api('/api/fakkah/key/reveal','POST',{},await proof(customer,'fakkah.key.read'))).key;
  assert(customerKey.startsWith('sk-'));

  stage='configure_sidrune_channel';
  const channel=await root.api('/api/channel/','POST',{mode:'single',channel:{
    type:1,name:'sidrune-live-smoke',base_url:'https://cn.sidrune.ai',key:providerKey,
    models:Object.keys(billingExpressions).sort().join(','),
    group:'default',status:1,priority:10,weight:1,auto_ban:0,
  }});
  record('Sidrune channel creation response',channel.id>0?'PASS':'FAIL',{responseKeys:Object.keys(channel),channelId:Number.isInteger(channel.id)?channel.id:undefined,ids:Array.isArray(channel.ids)?channel.ids:undefined});
  assert(channel.id>0,'provider_channel_creation_failed');
  await root.api('/api/channel/','PUT',{id:channel.id,priority:11});

  stage='verify_public_model_discovery';
  const channelRecord=await root.api('/api/channel/'+channel.id);
  const dashboardModels=await customer.api('/api/user/models');
  const userGroups=await customer.api('/api/user/self/groups');
  const visibleModels=await call(origin,'/v1/models',{headers:auth(customerKey)});
  if(visibleModels.status!==200) throw Object.assign(new Error('customer_model_discovery_http'),{code:'HTTP_'+visibleModels.status});
  const publicIds=Array.isArray(visibleModels.data?.data)?visibleModels.data.data.map(m=>m?.id).filter(id=>typeof id==='string'&&/^[a-z0-9_.:+@/-]+$/i.test(id)):[];
  const missingModels=Object.keys(billingExpressions).filter(id=>!publicIds.includes(id));
  record('Customer model discovery response', 'PASS', {modelCount:publicIds.length,containsAllEnabledModels:missingModels.length===0,missingModels,channelType:channelRecord.type,channelStatus:channelRecord.status,configuredModels:channelRecord.models,channelGroup:channelRecord.group,channelPriority:channelRecord.priority,customerModelList:dashboardModels,customerGroupNames:Object.keys(userGroups)});
  record('All Sidrune enabled models are visible to the customer',missingModels.length===0?'PASS':'FAIL',{modelCount:publicIds.length,missingCount:missingModels.length});

  stage='send_single_paid_completion';
  const streamResponse=await fetch(origin+'/v1/chat/completions',{
    method:'POST',redirect:'error',signal:AbortSignal.timeout(90000),
    headers:{Accept:'text/event-stream','Content-Type':'application/json',...auth(customerKey)},
    body:JSON.stringify({model:publicModel,messages:[{role:'user',content:'Reply with exactly OK.'}],max_tokens:8,stream:true,stream_options:{include_usage:true}}),
  });
  assert.equal(streamResponse.status,200,'stream_http_'+streamResponse.status);
  assert.match(streamResponse.headers.get('content-type')||'',/text\/event-stream/i,'stream_content_type_invalid');
  const streamBody=await streamResponse.text();
  for(const line of streamBody.split(/\r?\n/)) {
    if(!line.startsWith('data:')) continue;
    const payload=line.slice(5).trim();
    if(payload==='[DONE]') {streamDone=true;continue}
    const chunk=JSON.parse(payload);
    streamedChunks++;
    if(typeof chunk.model==='string') resultModel=chunk.model;
    for(const choice of chunk.choices||[]) streamedText+=(choice.delta?.content||'');
    if(chunk.usage) usage=chunk.usage;
  }
  assert(streamDone,'stream_done_marker_missing');
  assert(streamedChunks>0&&streamedText.length>0,'stream_content_missing');
  assert(resultModel,'completion_model_missing');
  walletAfter=await balance(customer);
  for(let i=0;i<50&&walletAfter===status.quota_per_unit;i++){await sleep(30);walletAfter=await balance(customer)}
  assert(walletAfter<status.quota_per_unit,'wallet_not_debited');

  stage='verify_usage_recording';
  let logs;
  for(let i=0;i<50;i++){
    logs=(await customer.api('/api/log/self?p=1&page_size=30')).items;
    if(logs?.some(row=>row.model_name===publicModel))break;
    await sleep(30);
  }
  assert(logs?.some(row=>row.model_name===publicModel),'usage_record_missing');
  const ownRows=logs.filter(row=>row.model_name===publicModel);
  assert(ownRows.every(row=>!row.channel),'customer_log_exposes_channel_id');
  const tokenLogs=await call(origin,'/api/log/token',{headers:auth(customerKey)});
  assert.equal(tokenLogs.status,200,'token_log_http_'+tokenLogs.status);
  assert(tokenLogs.data?.success===true&&Array.isArray(tokenLogs.data.data),'token_log_response_invalid');
  assert(tokenLogs.data.data.every(row=>!row.channel),'token_log_exposes_channel_id');
  const exportResponse=await fetch(origin+'/api/log/self/export',{headers:{...customer.headers,Accept:'application/x-ndjson'}});
  assert.equal(exportResponse.status,200,'log_export_http_'+exportResponse.status);
  const exportText=await exportResponse.text();
  const exported=exportText.split(/\r?\n/).filter(Boolean).map(line=>JSON.parse(line));
  const exportReceipt=exported.pop();
  assert(exportReceipt?.success===true,'log_export_receipt_invalid');
  const exportedOwn=exported.filter(row=>row.model_name===publicModel);
  assert(exportedOwn.length>0&&exportedOwn.every(row=>!row.channel),'log_export_exposes_channel_id');
  record('Customer usage views hide internal channel IDs','PASS',{selfLogRows:ownRows.length,tokenLogRows:tokenLogs.data.data.length,exportedUsageRows:exportedOwn.length});
  record('New API relayed one paid streaming completion to Sidrune', 'PASS', {
    publicModel,reportedResponseModel:resultModel,
    fakkahResellerGrossMargin:0.2,
    responseModelMatchesPublicAlias:resultModel===publicModel,
    streamedChunks,streamDone,streamedText,
    usage:usage&&{
      prompt_tokens:usage.prompt_tokens,completion_tokens:usage.completion_tokens,total_tokens:usage.total_tokens,
      ...(usage.prompt_tokens_details?{prompt_tokens_details:usage.prompt_tokens_details}:{}),
      ...(usage.completion_tokens_details?{completion_tokens_details:usage.completion_tokens_details}:{}),
    },
    walletQuotaDebited:status.quota_per_unit-walletAfter,
    walletQuotaPerUsd:status.quota_per_unit,
    walletEquivalentUsd:(status.quota_per_unit-walletAfter)/status.quota_per_unit,
    usageLogRecorded:true,
  });
  const logFiles=[join(temp,'process.log'),...(await readdir(join(temp,'logs'))).filter(name=>name.endsWith('.log')).map(name=>join(temp,'logs',name))];
  for(const path of logFiles) {
    const content=await readFile(path,'utf8');
    assert(!content.includes(providerKey),'upstream_credential_found_in_log');
  }
  record('Provider credential absent from sampled gateway logs','PASS');
} catch(error) {
  failure=error;
  const bootLog=await readFile(join(temp,'process.log'),'utf8').catch(()=> '');
  const bootDetails=stage.startsWith('gateway_exit_code_')?{exitCode:stage.slice('gateway_exit_code_'.length),logHasPortConflict:/address already in use/i.test(bootLog),logHasDBFailure:/database|sqlite|SQL_DSN/i.test(bootLog),logHasInitFailure:/failed to initialize|fatal/i.test(bootLog)}:{};
  const apiMessage=['setup_isolated_gateway','configure_sidrune_channel'].includes(stage)&&typeof error.apiMessage==='string'
    ?error.apiMessage.replaceAll(providerKey||'\u0000','[redacted]').slice(0,120).replace(/[^A-Za-z0-9_-]+/g,'_')
    :undefined;
  const rawReason=typeof error.message==='string'?error.message.split(/\r?\n/,1)[0]:'check_failed';
  const safeReason=apiMessage||rawReason.replaceAll(providerKey||'\u0000','[redacted]').slice(0,100).replace(/[^A-Za-z0-9_-]+/g,'_');
  record('Live-provider smoke test', 'FAIL', {stage,reason:safeReason,errorCode:typeof error.code==='string'&&/^[A-Za-z0-9_]+$/.test(error.code)?error.code:undefined,...bootDetails});
} finally {
  if(server&&server.exitCode===null&&server.signalCode===null){
    const exited=once(server,'exit');server.kill();await exited;
  }
  if(logHandle)await logHandle.close();
  if(providerKey) {
    const logs=await readFile(join(temp,'process.log'),'utf8').catch(()=> '');
    assert(!logs.includes(providerKey),'provider_credential_found_in_process_log');
  }
  providerKey=undefined;
  await writeFile(resultsPath,JSON.stringify({
    runtime:'Windows / SQLite',provider:'Sidrune',model:'gpt-5.6-luna',
    result:failure?'FAIL':'PASS', ...(appVersion?{fakkahBuild:appVersion}:{}),
    ...(resultModel?{reportedResponseModel:resultModel}:{}),
    fakkahResellerGrossMargin:0.2,
    ...(pricingSnapshot?{pricingSnapshot}:{}),
    ...(usage?{usage:{
      prompt_tokens:usage.prompt_tokens,completion_tokens:usage.completion_tokens,total_tokens:usage.total_tokens,
      ...(usage.prompt_tokens_details?{prompt_tokens_details:usage.prompt_tokens_details}:{}),
      ...(usage.completion_tokens_details?{completion_tokens_details:usage.completion_tokens_details}:{}),
    }}:{}),
    ...(walletFunded!==undefined&&walletAfter!==undefined?{walletQuotaDebited:walletFunded-walletAfter}:{}),
    ...(walletFunded!==undefined&&walletAfter!==undefined?{walletQuotaPerUsd:walletFunded,walletEquivalentUsd:(walletFunded-walletAfter)/walletFunded}:{}),
    checks,
  },null,2)+'\n');
  await rm(temp,{recursive:true,force:true});
  console.log('Disposable local database and provider-key copy removed.');
  console.log('Summary: new-api-poc/manual/sidrune-results.json');
}
if(failure)process.exitCode=1;

