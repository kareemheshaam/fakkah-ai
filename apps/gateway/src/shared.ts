import type { PasswordHasher } from './password';

export interface Env {
  DB: D1Database;
  PASSWORD_HASHER: DurableObjectNamespace<PasswordHasher>;
  AUTH_SOURCE: RateLimit;
  AUTH_ACCOUNT: RateLimit;
  GATEWAY_SOURCE: RateLimit;
  GATEWAY_CUSTOMER: RateLimit;
  SIDRUNE_API_KEY?: string;
  SIDRUNE_MODEL_KEYS?: string;
  ROOT_BOOTSTRAP_SECRET: string;
}

export class Problem extends Error {
  constructor(readonly status: 400|401|402|403|404|409|413|429|500|502|503|504,
    readonly code: string, message: string) { super(message); }
}
export const problems = {
  invalid: () => new Problem(400, 'invalid_request', 'The request contains unsupported or invalid parameters.'),
  unauthorized: () => new Problem(401, 'invalid_credentials', 'Valid credentials are required.'),
  unavailable: () => new Problem(503, 'service_unavailable', 'The service is temporarily unavailable.'),
  rate: () => new Problem(429, 'rate_limit_exceeded', 'Too many requests. Try again later.'),
};
export const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
export async function readJson(req: Request, max: number): Promise<Record<string, unknown>> {
  if (req.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json') throw problems.invalid();
  if (Number(req.headers.get('content-length')) > max) throw new Problem(413, 'request_too_large', 'The request is too large.');
  if (!req.body) throw problems.invalid();
  const reader = req.body.getReader();
  const decoder = new TextDecoder('utf-8', {fatal: true, ignoreBOM: false});
  let result = '', size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > max) {
        void reader.cancel().catch(() => {});
        throw new Problem(413, 'request_too_large', 'The request is too large.');
      }
      result += decoder.decode(value, {stream: true});
    }
    const body: unknown = JSON.parse(result + decoder.decode());
    if (!isObject(body)) throw problems.invalid();
    return body;
  } catch (error) { if (error instanceof Problem) throw error; throw problems.invalid(); }
  finally { reader.releaseLock(); }
}
export const randomToken = (prefix: string) => prefix + toHex(crypto.getRandomValues(new Uint8Array(32)));
export const toHex = (value: Uint8Array) => Array.from(value, ch => ch.toString(16).padStart(2,'0')).join('');
export async function digest(value: string) {
  return toHex(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))));
}
export function source(req: Request) { return req.headers.get('CF-Connecting-IP') ?? 'unknown'; }
export async function checkLimit(binding: RateLimit, key: string) {
  if (!(await binding.limit({key})).success) throw problems.rate();
}
export const loopbackOrigin = (url: URL) => url.protocol === 'http:' && url.hostname === '127.0.0.1';
