import type { Usage } from './output';
import type { D1Database } from '@cloudflare/workers-types';
import { Problem, problems } from './shared';
import { RESALE_MARKUP_PERCENT } from './pricing';

const MILLION=1_000_000n;
const GROUP_DENOMINATOR=1_000n;
type Price={input_price_microusd_per_million:number;output_price_microusd_per_million:number;
  cache_read_price_microusd_per_million:number;cache_write_price_microusd_per_million:number;
  group_rate_milli:number;markup_percent:number};
export interface Reservation {
  id:string;userId:string;keyId:string;providerId:string;model:string;startedAt:number;
  reserveMicrousd:number;inputTokenCeiling:number;outputTokenCeiling:number;
}
export type BillingOutcome='completed'|'cancelled'|'timeout'|'upstream_error'|'rate_limited'|'rejected';

function ceilDiv(n:bigint,d:bigint) { return (n+d-1n)/d; }
function safeInteger(n:bigint) {
  if (n<0n||n>BigInt(Number.MAX_SAFE_INTEGER)) throw problems.unavailable();
  return Number(n);
}
export function priceUsage(price:Price,usage:Usage) {
  const prompt=BigInt(usage.prompt_tokens),completion=BigInt(usage.completion_tokens);
  const cached=BigInt(usage.cacheReadTokens??0),cacheWrite=BigInt(usage.cacheWriteTokens??0);
  if (cached+cacheWrite>prompt) throw problems.unavailable();
  const uncached=prompt-cached-cacheWrite;
  const providerCost=uncached*BigInt(price.input_price_microusd_per_million)+
    cached*BigInt(price.cache_read_price_microusd_per_million)+
    cacheWrite*BigInt(price.cache_write_price_microusd_per_million)+
    completion*BigInt(price.output_price_microusd_per_million);
  const amount=ceilDiv(providerCost*BigInt(price.group_rate_milli)*BigInt(100+price.markup_percent),MILLION*GROUP_DENOMINATOR);
  return safeInteger(amount);
}
export function reserveQuote(price:Price,inputTokenCeiling:number,outputTokenCeiling:number) {
  if (!Number.isSafeInteger(inputTokenCeiling)||inputTokenCeiling<1||!Number.isSafeInteger(outputTokenCeiling)||outputTokenCeiling<1) throw problems.invalid();
  const inputRate=BigInt(Math.max(price.input_price_microusd_per_million,price.cache_write_price_microusd_per_million));
  const providerCost=BigInt(inputTokenCeiling)*inputRate+BigInt(outputTokenCeiling)*BigInt(price.output_price_microusd_per_million);
  const amount=ceilDiv(providerCost*BigInt(price.group_rate_milli)*BigInt(100+price.markup_percent),MILLION*GROUP_DENOMINATOR);
  return safeInteger(amount);
}
export async function getPrice(db:D1Database,model:string) {
  const price=await db.prepare(`SELECT input_price_microusd_per_million,output_price_microusd_per_million,
      cache_read_price_microusd_per_million,cache_write_price_microusd_per_million,group_rate_milli,margin_percent AS markup_percent
    FROM model_catalog WHERE model_id=? AND enabled=1`).bind(model).first<Price>();
  if (!price) throw new Problem(404,'model_not_found','That model is not available.');
  return price;
}

export async function reserveRequest(db:D1Database,r:Reservation) {
  const rows=await db.batch([
    db.prepare(`UPDATE wallets SET balance_microusd=balance_microusd-?,updated_at=?
      WHERE user_id=? AND balance_microusd>=?`).bind(r.reserveMicrousd,r.startedAt,r.userId,r.reserveMicrousd),
    db.prepare(`INSERT INTO api_requests (id,user_id,api_key_id,provider_id,public_model,started_at,status,reserved_microusd,billing_state)
      SELECT ?,?,?,?,?,?,'pending',?,'reserved' WHERE changes()=1`)
      .bind(r.id,r.userId,r.keyId,r.providerId,r.model,r.startedAt,r.reserveMicrousd),
    db.prepare(`INSERT INTO wallet_ledger (id,user_id,delta_microusd,event_kind,request_id,created_at)
      SELECT ?,?,-?,'request_reserve',?,? WHERE EXISTS(SELECT 1 FROM api_requests WHERE id=? AND billing_state='reserved')`)
      .bind(crypto.randomUUID(),r.userId,r.reserveMicrousd,r.id,r.startedAt,r.id),
  ]);
  if (rows[0]?.meta.changes!==1) throw new Problem(402,'insufficient_balance','Your available balance is too low for this request.');
}

export async function settleRequest(db:D1Database,input:{id:string;outcome:BillingOutcome;finishedAt:number;usage:Usage|null;price:Price}) {
  const {id,outcome,finishedAt,usage,price}=input;
  const held=await db.prepare(`SELECT user_id,reserved_microusd FROM api_requests WHERE id=? AND status='pending' AND billing_state='reserved'`)
    .bind(id).first<{user_id:string;reserved_microusd:number}>();
  if (!held) return;
  let charged=outcome==='completed'&&usage?priceUsage(price,usage):null;
  if (charged!==null&&charged>held.reserved_microusd) charged=null;
  const state=charged===null?'review':'settled';
  const status=outcome==='completed'?'completed':outcome;
  const usageJson=usage?JSON.stringify({prompt_tokens:usage.prompt_tokens,completion_tokens:usage.completion_tokens,total_tokens:usage.total_tokens,
    cache_read_tokens:usage.cacheReadTokens??0,cache_write_tokens:usage.cacheWriteTokens??0}):null;
  const release=charged===null?0:held.reserved_microusd-charged;
  const rows=await db.batch([
    db.prepare(`UPDATE api_requests SET status=?,finished_at=?,input_tokens=?,output_tokens=?,total_tokens=?,usage_json=?,charged_microusd=?,billing_state=?
      WHERE id=? AND status='pending' AND billing_state='reserved'`)
      .bind(status,finishedAt,usage?.prompt_tokens??null,usage?.completion_tokens??null,usage?.total_tokens??null,usageJson,charged,state,id),
    db.prepare(`UPDATE wallets SET balance_microusd=balance_microusd+?,updated_at=? WHERE user_id=? AND changes()=1 AND ? > 0`)
      .bind(release,finishedAt,held.user_id,release),
    db.prepare(`INSERT INTO wallet_ledger (id,user_id,delta_microusd,event_kind,request_id,created_at)
      SELECT ?,?,?,'request_release',?,? WHERE changes()=1`)
      .bind(crypto.randomUUID(),held.user_id,release,id,finishedAt),
  ]);
  if (rows[0]?.meta.changes!==1) return;
}

export async function resolveHeldRequest(db:D1Database,id:string,charge:number,at:number) {
  if (!Number.isSafeInteger(charge)||charge<0) throw problems.invalid();
  const current=await db.prepare(`SELECT user_id,reserved_microusd FROM api_requests WHERE id=? AND billing_state='review'`).bind(id)
    .first<{user_id:string;reserved_microusd:number}>();
  if (!current||charge>current.reserved_microusd) throw new Problem(409,'hold_unavailable','That held request cannot be resolved with this amount.');
  const release=current.reserved_microusd-charge;
  const rows=await db.batch([
    db.prepare(`UPDATE api_requests SET billing_state='settled',charged_microusd=? WHERE id=? AND billing_state='review' AND reserved_microusd=?`)
      .bind(charge,id,current.reserved_microusd),
    db.prepare(`UPDATE wallets SET balance_microusd=balance_microusd+?,updated_at=? WHERE user_id=? AND changes()=1 AND ? > 0`)
      .bind(release,at,current.user_id,release),
    db.prepare(`INSERT INTO wallet_ledger (id,user_id,delta_microusd,event_kind,request_id,created_at)
      SELECT ?,?,?,'request_release',?,? WHERE changes()=1`)
      .bind(crypto.randomUUID(),current.user_id,release,id,at),
  ]);
  if (rows[0]?.meta.changes!==1) throw new Problem(409,'hold_unavailable','That held request was already resolved.');
  return {charged_microusd:charge,released_microusd:release};
}
