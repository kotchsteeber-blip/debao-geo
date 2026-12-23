'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const api = require('../api-client.js');

const config = {
  endpoint: 'https://example.test/v1/', key: 'fake-test-key', model: 'mock-model',
};
const messages = [{ role: 'user', content: 'test' }];
const encoder = new TextEncoder();
const sseHeaders = { 'Content-Type': 'text/event-stream; charset=utf-8' };
const part = (text, reason = null) => JSON.stringify({
  choices: [{ delta: { content: text }, finish_reason: reason }],
});
const sse = (data, newline = '\n') => 'data: ' + data + newline + newline;

test('default request policy cuts supplier header stalls to 15 seconds and preserves generation windows', () => {
  assert.deepEqual(api.requestTimeouts, { headers: 15000, first: 60000, idle: 25000, total: 180000 });
});

function expectRequest(fetchImpl, overrides = {}, rawConfig = config) {
  return api.request(rawConfig, { messages, maxTokens: 256, fetchImpl, ...overrides });
}
function bytes(text, headers = sseHeaders) {
  return new Response(new ReadableStream({
    start(controller) {
      for (const byte of encoder.encode(text)) controller.enqueue(Uint8Array.of(byte));
      controller.close();
    },
  }), { headers });
}
function hungFetch(signal) {
  return new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
}

test('model discovery stays on the supplier and derives profiles without exposing credentials', async () => {
  const result = await api.listModels({ endpoint: 'https://example.test/gateway/v1/chat/completions/?api-version=2025-01&unused=x', key: config.key }, {
    fetchImpl: async (url, request) => {
      assert.equal(url, 'https://example.test/gateway/v1/models?api-version=2025-01');
      assert.equal(request.method, 'GET');
      assert.equal(request.redirect, 'error');
      assert.equal(request.credentials, 'omit');
      assert.equal(request.headers.Authorization, 'Bearer ' + config.key);
      assert.equal(request.body, undefined);
      return Response.json({data: [
        {id:'deepseek-v4.1-flash', context_length:1000000},
        {id:'gpt-5.2'},
        {id:'gpt-5.2'},
        {id:'gateway-compact', supports_streaming:false, supported_parameters:['max_completion_tokens'], top_provider:{max_completion_tokens:128}},
        {id:'text-embedding-3-small'}, {id:'vision-image-gen', architecture:{output_modalities:['image']}},
        {}, {id:'\n'}, null,
      ]});
    },
  });
  assert.deepEqual(result, {excluded:2, models:[
    {id:'deepseek-v4.1-flash', stream:true, tokenField:'max_tokens', outputLimit:null, basis:'default'},
    {id:'gpt-5.2', stream:true, tokenField:'max_completion_tokens', outputLimit:null, basis:'family'},
    {id:'gateway-compact', stream:false, tokenField:'max_completion_tokens', outputLimit:128, basis:'provider'},
  ]});
});

test('model discovery handles unknown paths, empty catalogs, oversized bodies, auth, CORS and cancellation', async () => {
  const models = (fetchImpl, options = {}) => api.listModels(config, {fetchImpl, ...options});
  assert.throws(() => api.modelListEndpoint('https://example.test/custom/endpoint'), {code:'modelsRoute'});
  assert.deepEqual(await models(async () => Response.json({models:[]})), {models:[], excluded:0});
  assert.deepEqual((await models(async () => Response.json({models:['catalog-model']}))).models.map(x=>x.id), ['catalog-model']);
  await assert.rejects(models(async () => Response.json({message:config.key})), {code:'modelsProtocol'});
  await assert.rejects(models(async () => new Response(' '.repeat(4 * 1024 * 1024 + 1))), {code:'modelsSize'});
  for (const [status, code] of [[404,'modelsRoute'],[401,'authentication'],[429,'rate']]) {
    await assert.rejects(models(async () => new Response(config.key,{status})), error => error.code === code && !error.message.includes(config.key));
  }
  await assert.rejects(models(async () => { throw TypeError(config.key); }), {code:'network'});
  const hang = (_, options) => hungFetch(options.signal);
  await assert.rejects(models(hang, {timeout:10}), {code:'modelsTimeout'});
  const controller = new AbortController();
  const pending = models(hang, {signal:controller.signal});
  controller.abort();
  await assert.rejects(pending, {code:'cancelled'});
});

test('advertised output cap limits requests and compatibility rejection is sanitized and opt-in', async () => {
  await expectRequest(async (_, req) => {
    const body = JSON.parse(req.body);
    assert.equal(body.max_completion_tokens, 64);
    assert.equal(body.max_tokens, undefined);
    return Response.json({ choices: [{ message: { content: 'ok' } }] });
  }, {}, {...config, tokenField:'max_completion_tokens', outputLimit:64});
  const fixture = async () => Response.json({error:{code:'unsupported_parameter',param:'max_tokens',message:config.key}}, {status:400});
  await assert.rejects(expectRequest(fixture), error => error.code === 'request' && !error.setting);
  await assert.rejects(expectRequest(fixture, {detectCompatibility:true}), error =>
    error.code === 'request' && error.setting === 'tokenField' && !error.message.includes(config.key));
});
function hungStream(signal, initial = '') {
  return new Response(new ReadableStream({
    start(controller) {
      if (initial) controller.enqueue(encoder.encode(initial));
      signal.addEventListener('abort', () => controller.error(signal.reason));
    },
  }), { headers: sseHeaders });
}

test('normalizes host and /v1, preserves a custom compatible route', () => {
  assert.equal(api.normalizeEndpoint(' https://example.test '), 'https://example.test/v1/chat/completions');
  assert.equal(api.normalizeEndpoint('https://example.test/api/v1/'), 'https://example.test/api/v1/chat/completions');
  assert.equal(api.normalizeEndpoint('https://example.test/special?api-version=1'), 'https://example.test/special?api-version=1');
  for (const endpoint of ['http://example.test/', 'https://user:pass@example.test/',
    'https://example.test/?api_key=secret', 'data:abc', 'https://example.test/#token']) {
    assert.throws(() => api.normalizeEndpoint(endpoint), { code: 'endpoint' });
  }
});

test('SSE handles fragmented UTF-8, CRLF, multi-line data and final DONE without newline', async () => {
  const calls = [];
  const result = await expectRequest(async (url, options) => {
    assert.equal(url, 'https://example.test/v1/chat/completions');
    assert.equal(options.redirect, 'error');
    assert.equal(options.credentials, 'omit');
    assert.equal(JSON.parse(options.body).max_tokens, 256);
    return bytes(': heartbeat\r\n\r\ndata: {\r\ndata: "choices":[{"delta":{"content":"南郊"}}]}\r\n\r\n' +
      sse(part('文章'), '\r\n') + 'data:[DONE]');
  }, { onChunk: text => calls.push(text) });
  assert.deepEqual(calls, ['南郊', '南郊文章']);
  assert.equal(result.text, '南郊文章');
  assert.equal(result.mode, 'sse');
  assert.equal(typeof result.metrics.firstTextMs, 'number');
});

test('DONE and finish_reason each finish without waiting for socket close', async () => {
  for (const suffix of [sse('[DONE]'), sse(part('', 'length'))]) {
    let streamClosed = false;
    const result = await expectRequest(async () => new Response(new ReadableStream({
      start(controller) { controller.enqueue(encoder.encode(sse(part('文章')) + suffix)); },
      cancel() { streamClosed = true; },
    }), { headers: sseHeaders }), { timeouts: { idle: 100 } });
    assert.equal(result.text, '文章');
    assert.equal(result.finishReason, suffix.includes('length') ? 'length' : null);
    assert.equal(streamClosed, true);
  }
});

test('accepts a JSON response to a streaming request without making a second request', async () => {
  let calls = 0;
  const result = await expectRequest(async () => {
    calls++;
    return Response.json({ choices: [{ message: { content: [{ type: 'text', text: 'JSON 正文' }] }, finish_reason: 'stop' }] });
  });
  assert.equal(calls, 1);
  assert.equal(result.text, 'JSON 正文');
  assert.equal(result.mode, 'json');
});

test('sends explicit non-streaming mode and alternate token field when selected', async () => {
  await expectRequest(async (url, options) => {
    const body = JSON.parse(options.body);
    assert.equal(body.stream, false);
    assert.equal(body.max_completion_tokens, 256);
    assert.equal(body.max_tokens, undefined);
    assert.equal(body.temperature, undefined);
    return Response.json({ choices: [{ message: { content: '完成' } }] });
  }, {}, { ...config, stream: false, tokenField: 'max_completion_tokens' });
});

test('does not accept empty or reasoning-only content as an article', async () => {
  for (const reply of [
    Response.json({ choices: [{ message: { content: ' ', reasoning_content: 'reasoning' } }] }),
    bytes(sse('{"choices":[{"delta":{"reasoning_content":"reasoning"}}]}') + sse('[DONE]')),
    bytes(sse('[DONE]')),
  ]) {
    await assert.rejects(expectRequest(async () => reply), { code: 'empty' });
  }
});

test('reports malformed responses, upstream stream errors and truncated connections', async () => {
  await assert.rejects(expectRequest(async () => new Response('<html>proxy</html>', {
    headers: { 'Content-Type': 'text/html' },
  })), { code: 'protocol' });
  await assert.rejects(expectRequest(async () => bytes(sse('not-json'))), { code: 'protocol' });
  await assert.rejects(expectRequest(async () => bytes('event: error\ndata: {"error":{}}\n\n')), { code: 'rejected' });
  await assert.rejects(expectRequest(async () => bytes(sse(part('半篇')))),
    { code: 'interrupted', partial: '半篇' });
});

test('content filter errors do not export blocked partial content', async () => {
  await assert.rejects(expectRequest(async () => bytes(sse(part('文字')) + sse(part('', 'content_filter')))),
    error => error.code === 'filtered' && !error.partial);
});

test('HTTP status is actionable without exposing upstream response details', async () => {
  for (const [status, code] of [[400, 'request'], [401, 'authentication'], [403, 'authentication'],
    [404, 'route'], [429, 'rate'], [502, 'upstream']]) {
    await assert.rejects(expectRequest(async () => new Response('fake-secret-should-not-appear', { status })),
      error => error.code === code && error.status === status && !error.message.includes('fake-secret'));
  }
  await assert.rejects(expectRequest(async () => { throw new TypeError('Failed to fetch'); }), { code: 'network' });
});

test('distinguishes headers, first visible text, idle and total deadlines', async () => {
  await assert.rejects(expectRequest((url, { signal }) => hungFetch(signal),
    { timeouts: { headers: 25 } }), { code: 'headers' });
  await assert.rejects(expectRequest(async (url, { signal }) => hungStream(signal, ': heartbeat\n\n'),
    { timeouts: { first: 25 } }), { code: 'first' });
  await assert.rejects(expectRequest(async (url, { signal }) => hungStream(signal, sse(part('已收到'))),
    { timeouts: { idle: 25 } }), { code: 'idle', partial: '已收到' });
  await assert.rejects(expectRequest((url, { signal }) => hungFetch(signal),
    { timeouts: { total: 25 } }), { code: 'total' });
});

test('user cancellation stops waiting and retains the received portion', async () => {
  const abort = new AbortController();
  await assert.rejects(expectRequest(async (url, { signal }) => hungStream(signal, sse(part('片段'))),
    { signal: abort.signal, onChunk: () => abort.abort() }), { code: 'cancelled', partial: '片段' });
});
