import { createServer } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';

export function fixture({ id, key, control }) {
  if (!['a', 'b'].includes(id) || !key || !control) throw new Error('Missing fixture configuration');
  const model = `model-${id}`;
  const text = `fixture-${id}`;
  let status = 0;
  let delayMs = 0;
  const attempts = [];
  const usage = {
    prompt_tokens: 8, completion_tokens: 4, total_tokens: 12,
    prompt_tokens_details: { cached_tokens: 2 },
    completion_tokens_details: { reasoning_tokens: 1 },
  };
  function matches(candidate = '', secret) {
    const bytes = Buffer.from(candidate);
    const expected = Buffer.from(secret);
    return bytes.length === expected.length && timingSafeEqual(bytes, expected);
  }
  function json(res, code, body) {
    res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(body));
  }
  const error = (res, code, message) => json(res, code, { error: { message, type: 'fixture_error' } });
  async function read(req) {
    let size = 0;
    const chunks = [];
    for await (const chunk of req) {
      size += chunk.length;
      if (size > 64 * 1024) throw new Error('Fixture request too large');
      chunks.push(chunk);
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  }
  return createServer(async (req, res) => {
    try {
      const path = new URL(req.url, 'http://fixture').pathname;
      if (path === '/_fixture') {
        if (!matches(req.headers['x-fixture-control'], control)) return error(res, 403, 'Forbidden');
        if (req.method === 'GET') return json(res, 200, { status, delay_ms: delayMs, attempts });
        if (req.method === 'PUT') {
          const body = await read(req);
          if (body.status !== undefined && ![0, 503].includes(body.status)) return error(res, 400, 'Unknown status');
          if (body.delay_ms !== undefined && (!Number.isInteger(body.delay_ms) || body.delay_ms < 0 || body.delay_ms > 3000)) return error(res, 400, 'Unknown delay');
          if (body.status !== undefined) status = body.status;
          if (body.delay_ms !== undefined) delayMs = body.delay_ms;
          return json(res, 200, { status, delay_ms: delayMs });
        }
        return error(res, 405, 'Method not allowed');
      }
      const authorized = matches(req.headers.authorization, `Bearer ${key}`);
      if (path === '/v1/models' && req.method === 'GET') {
        if (!authorized) return error(res, 401, 'Invalid fixture key');
        return json(res, 200, { object: 'list', data: [{ id: model, object: 'model' }] });
      }
      if (path !== '/v1/chat/completions' || req.method !== 'POST') return error(res, 404, 'Unsupported fixture endpoint');
      const body = await read(req);
      if (attempts.length >= 200) attempts.shift();
      const result = !authorized ? 401 : body?.model !== model ? 400 : status || 200;
      attempts.push({ path, modelMatched: body?.model === model, authorizationMatched: authorized, stream: body?.stream === true, status: result });
      if (result !== 200) return error(res, result, result === 503 ? 'Synthetic upstream unavailable' : 'Fixture request rejected');
      if (delayMs) await sleep(delayMs);
      if (res.destroyed) return;
      const common = { id: `chatcmpl-fixture-${id}`, created: Math.floor(Date.now() / 1000), model };
      if (!body.stream) return json(res, 200, {
        ...common, object: 'chat.completion', usage,
        choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }],
      });
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
      const send = (choices, extra = {}) => res.write(`data: ${JSON.stringify({ ...common, object: 'chat.completion.chunk', choices, ...extra })}\n\n`);
      send([{ index: 0, delta: { role: 'assistant', content: 'fixture-' }, finish_reason: null }]);
      await sleep(25);
      if (res.destroyed) return;
      send([{ index: 0, delta: { content: id }, finish_reason: null }]);
      send([{ index: 0, delta: {}, finish_reason: 'stop' }]);
      if (body.stream_options?.include_usage) send([], { usage });
      res.end('data: [DONE]\n\n');
    } catch {
      if (!res.headersSent) error(res, 400, 'Invalid fixture request');
      else res.end();
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  fixture({ id: process.env.FIXTURE_ID, key: process.env.FIXTURE_KEY, control: process.env.FIXTURE_CONTROL }).listen(3000, '0.0.0.0');
}
