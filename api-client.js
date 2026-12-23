(function (root) {
  'use strict';

  const messages = {
    config: '请填写 API 地址、模型名称和密钥。',
    endpoint: '请输入 HTTPS 的 OpenAI Chat Completions 地址。请勿把密钥写进网址。',
    network: '浏览器无法完成请求。请检查网络、HTTPS、接口重定向，以及服务商是否允许本站跨域访问（CORS）。',
    authentication: 'API 拒绝了鉴权或访问。请检查密钥、模型权限与账号状态。',
    route: '没有找到接口或模型。请核对 Chat Completions 路径和模型名称。',
    rate: '接口限流或额度不足。请检查服务商额度，稍等后手动重试。',
    upstream: '服务商暂时无法响应。请查看服务商状态，稍后手动重试。',
    request: '接口拒绝了请求参数。请核对模型和输出上限参数，或切换响应模式。',
    http: '服务商拒绝了请求。请根据 HTTP 状态码检查服务商控制台。',
    protocol: '接口返回了无法识别的内容。请确认使用 OpenAI Chat Completions 接口，或尝试完整响应模式。',
    empty: '服务商没有返回可用的正文。请检查模型是否支持当前模式，或切换为完整响应。',
    interrupted: '数据流在收到完成标记前中断。已接收的内容可能不完整。',
    filtered: '服务商拦截了正文。请检查其内容政策，并修改输入后重试。',
    rejected: '模型服务在响应过程中返回错误。请查看服务商控制台。',
    headers: '15 秒内未收到接口响应。请检查网络、接口地址和服务商状态，再手动重试。',
    first: '接口已响应，但迟迟没有返回正文。可试用快速模型，或切换响应模式。',
    idle: '正文接收中断太久。请检查网关缓冲或模型服务状态。',
    total: '已达到单次请求总时限。可缩短篇幅或使用较快的模型。',
    cancelled: '已停止等待生成。',
    modelsConfig: '请先填写 API 地址和对应的密钥。已有配置在地址不变时可沿用密钥。',
    modelsRoute: '服务商未开放标准模型列表，或当前地址无法推导列表接口。可手动填写模型 ID。',
    modelsProtocol: '服务商返回了无法识别的模型列表。可手动填写模型 ID。',
    modelsTimeout: '读取模型列表超时。可重试或手动填写模型 ID。',
    modelsSize: '服务商返回的模型列表过大。请在服务商控制台查询并手动填写模型 ID。',
  };

  class ApiError extends Error {
    constructor(code, status) {
      super(messages[code] + (status ? `（HTTP ${status}）` : ''));
      this.name = 'ApiError';
      this.code = code;
      if (status) this.status = status;
    }
  }

  // Fail promptly when a supplier never returns response headers, while keeping
  // longer first-token and streaming windows for healthy, slower models.
  const requestTimeouts = Object.freeze({ headers: 15000, first: 60000, idle: 25000, total: 180000 });

  function normalizeEndpoint(value) {
    let endpoint;
    try { endpoint = new URL(value.trim()); } catch { throw new ApiError('endpoint'); }
    const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(endpoint.hostname);
    if ((endpoint.protocol !== 'https:' && !(loopback && endpoint.protocol === 'http:')) ||
        endpoint.username || endpoint.password || endpoint.hash ||
        [...endpoint.searchParams.keys()].some(key => /key|token|secret|auth/i.test(key))) {
      throw new ApiError('endpoint');
    }
    if (endpoint.pathname === '/') endpoint.pathname = '/v1/chat/completions';
    else if (/\/v1\/?$/.test(endpoint.pathname)) endpoint.pathname = endpoint.pathname.replace(/\/$/, '') + '/chat/completions';
    return endpoint.href;
  }

  function validateConfig(config) {
    const endpoint = String(config.endpoint || '').trim();
    const key = String(config.key || '').trim();
    const model = String(config.model || '').trim();
    if (!endpoint || !key || !model) throw new ApiError('config');
    const outputLimit = tokenLimit(config.outputLimit);
    return {
      endpoint: normalizeEndpoint(endpoint), key, model,
      stream: config.stream !== false,
      tokenField: config.tokenField === 'max_completion_tokens' ? 'max_completion_tokens' : 'max_tokens',
      ...(outputLimit ? { outputLimit } : {}),
    };
  }

  function tokenLimit(value) {
    return Number.isSafeInteger(value) && value > 0 && value <= 10000000 ? value : null;
  }

  function modelListEndpoint(endpoint) {
    const url = new URL(normalizeEndpoint(String(endpoint || '')));
    if (!/\/chat\/completions\/?$/.test(url.pathname)) throw new ApiError('modelsRoute');
    url.pathname = url.pathname.replace(/\/chat\/completions\/?$/, '/models');
    for (const key of [...url.searchParams.keys()]) {
      if (key !== 'api-version') url.searchParams.delete(key);
    }
    return url.href;
  }

  function modelOptions(id, metadata = {}) {
    const fields = [metadata.tokenField, metadata.token_field, metadata.capabilities?.token_field];
    const params = Array.isArray(metadata.supported_parameters) ? metadata.supported_parameters : [];
    const explicit = fields.find(x => x === 'max_tokens' || x === 'max_completion_tokens');
    const hasMax = params.includes('max_tokens');
    const hasCompletion = params.includes('max_completion_tokens');
    const openAI = /^(?:openai\/)?(?:o[1-9](?:-|$)|gpt-5(?:[.-]|$))/i.test(id);
    const tokenField = explicit || (hasMax !== hasCompletion
      ? (hasCompletion ? 'max_completion_tokens' : 'max_tokens')
      : (openAI ? 'max_completion_tokens' : 'max_tokens'));
    const stream = [metadata.supports_streaming, metadata.capabilities?.streaming]
      .find(x => typeof x === 'boolean');
    const outputLimit = [metadata.max_output_tokens, metadata.max_completion_tokens,
      metadata.top_provider?.max_completion_tokens, metadata.capabilities?.max_output_tokens]
      .map(tokenLimit).find(Boolean) || null;
    return { stream: stream !== false, tokenField, outputLimit,
      basis: explicit || hasMax !== hasCompletion || typeof stream === 'boolean' || outputLimit ? 'provider' : openAI ? 'family' : 'default' };
  }

  function writingModel(id, metadata) {
    const out = metadata.architecture?.output_modalities || metadata.output_modalities;
    if (Array.isArray(out) && out.length && !out.some(x => String(x).toLowerCase() === 'text')) return false;
    return !/(?:^|[\/_-])(?:embeddings?|rerank(?:er)?|moderation|dall-e|gpt-image|whisper|tts|transcribe|realtime|text-to-speech|text-to-image)(?:[\/_-]|$)/i.test(id);
  }

  async function boundedJson(response, maxBytes, sizeError = 'modelsSize') {
    if (!response.body) throw new ApiError('modelsProtocol');
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let bytes = 0;
    let body = '';
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        bytes += value.byteLength;
        if (bytes > maxBytes) throw new ApiError(sizeError);
        body += decoder.decode(value, { stream: true });
      }
      try { return JSON.parse(body + decoder.decode()); } catch { throw new ApiError('modelsProtocol'); }
    } finally {
      reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  }

  async function listModels(config, { signal, timeout = 12000, fetchImpl = fetch } = {}) {
    const key = String(config.key || '').trim();
    if (!key || !String(config.endpoint || '').trim()) throw new ApiError('modelsConfig');
    const url = modelListEndpoint(config.endpoint);
    if (signal?.aborted) throw new ApiError('cancelled');
    const control = new AbortController();
    let expired = false;
    const cancel = () => control.abort();
    signal?.addEventListener('abort', cancel, { once: true });
    const timer = setTimeout(() => { expired = true; cancel(); }, timeout);
    try {
      const response = await fetchImpl(url, {
        method: 'GET', credentials: 'omit', redirect: 'error', cache: 'no-store', signal: control.signal,
        headers: { Authorization: `Bearer ${key}`, Accept: 'application/json' },
      });
      if (!response.ok) {
        response.body?.cancel().catch(() => {});
        if ([404, 405, 501].includes(response.status)) throw new ApiError('modelsRoute', response.status);
        throw httpError(response.status);
      }
      const payload = await boundedJson(response, 4 * 1024 * 1024);
      if (control.signal.aborted) throw new ApiError('cancelled');
      const entries = Array.isArray(payload?.data) ? payload.data : Array.isArray(payload?.models)
        ? payload.models : Array.isArray(payload) ? payload : null;
      if (!entries || payload?.error) throw new ApiError('modelsProtocol');
      const seen = new Set();
      const models = [];
      let excluded = 0;
      for (const entry of entries) {
        const raw = typeof entry === 'string' ? entry : entry?.id;
        if (typeof raw !== 'string' || /[\x00-\x1f\x7f]/.test(raw)) continue;
        const id = raw.trim();
        if (!id || id.length > 512 || seen.has(id)) continue;
        seen.add(id);
        const metadata = typeof entry === 'object' && entry ? entry : {};
        if (!writingModel(id, metadata)) { excluded++; continue; }
        models.push({ id, ...modelOptions(id, metadata) });
      }
      return { models, excluded };
    } catch (error) {
      if (expired) throw new ApiError('modelsTimeout');
      if (signal?.aborted) throw new ApiError('cancelled');
      throw error instanceof ApiError ? error : new ApiError('network');
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', cancel);
    }
  }

  async function rejectedSetting(response, config) {
    if (![400, 422].includes(response.status) || !/json/i.test(response.headers.get('content-type') || '')) return null;
    try {
      const { error } = await boundedJson(response, 16384);
      if (error?.code === 'unsupported_parameter' && error.param === config.tokenField) return 'tokenField';
      if (['unsupported_parameter', 'unsupported_value'].includes(error?.code) && error.param === 'stream' && config.stream) return 'stream';
    } catch { /* Keep the original sanitized HTTP error. */ }
    return null;
  }

  function httpError(status) {
    if (status === 401 || status === 403) return new ApiError('authentication', status);
    if (status === 404) return new ApiError('route', status);
    if (status === 429 || status === 402) return new ApiError('rate', status);
    if (status === 400 || status === 422) return new ApiError('request', status);
    if (status >= 500) return new ApiError('upstream', status);
    return new ApiError('http', status);
  }

  function contentText(content) {
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) return content.map(part => (
      part?.type === 'text' && typeof part.text === 'string' ? part.text : ''
    )).join('');
    return '';
  }

  // SSE records may span several data lines, reads and UTF-8 code points.
  function createSseParser(onEvent) {
    let buffer = '';
    let data = [];
    let eventType = '';
    function dispatch() {
      const value = data.join('\n');
      const type = eventType;
      data = [];
      eventType = '';
      if (value || type === 'error') onEvent(value, type);
    }
    function line(value) {
      if (!value) return dispatch();
      if (value.startsWith(':')) return;
      const colon = value.indexOf(':');
      const field = colon < 0 ? value : value.slice(0, colon);
      const text = colon < 0 ? '' : value.slice(colon + 1).replace(/^ /, '');
      if (field === 'data') data.push(text);
      if (field === 'event') eventType = text;
    }
    return function push(text, final = false) {
      buffer += text;
      let start = 0;
      for (let i = 0; i < buffer.length; i++) {
        const ch = buffer[i];
        if (ch !== '\r' && ch !== '\n') continue;
        if (ch === '\r' && i === buffer.length - 1 && !final) break;
        line(buffer.slice(start, i));
        if (ch === '\r' && buffer[i + 1] === '\n') i++;
        start = i + 1;
      }
      buffer = buffer.slice(start);
      if (final) {
        if (buffer) line(buffer);
        buffer = '';
        dispatch();
      }
    };
  }

  async function request(rawConfig, { messages: prompt, maxTokens, signal, onStatus, onChunk, timeouts, detectCompatibility = false, fetchImpl = fetch } = {}) {
    const config = validateConfig(rawConfig);
    const limits = { ...requestTimeouts, ...timeouts };
    const control = new AbortController();
    const started = Date.now();
    let headersMs = null;
    let firstTextMs = null;
    let reader;
    let stageTimer;
    let abortError;
    let fullText = '';
    let finishReason = null;
    let complete = false;
    let refusal = false;
    let reasoningSeen = false;
    const stop = code => {
      if (!abortError) abortError = new ApiError(code);
      control.abort();
    };
    const stage = code => {
      clearTimeout(stageTimer);
      stageTimer = setTimeout(() => stop(code), limits[code]);
    };
    const cancel = () => stop('cancelled');
    const totalTimer = setTimeout(() => stop('total'), limits.total);
    if (signal?.aborted) cancel();
    signal?.addEventListener('abort', cancel, { once: true });
    const metrics = () => ({ headersMs, firstTextMs, totalMs: Date.now() - started });

    function append(text) {
      if (!text) return;
      fullText += text;
      if (!fullText.trim()) return;
      if (firstTextMs === null) {
        firstTextMs = Date.now() - started;
        onStatus?.('writing', metrics());
      }
      stage('idle');
      onChunk?.(fullText, metrics());
    }
    function readChoice(data, streaming) {
      if (data?.error) throw new ApiError('rejected');
      const choice = data?.choices?.[0];
      if (!choice) return;
      const message = streaming ? (choice.delta || choice.message) : choice.message;
      if (message?.refusal) refusal = true;
      if (message?.reasoning_content || message?.reasoning || message?.reasoning_details?.length) reasoningSeen = true;
      append(contentText(message?.content));
      if (choice.finish_reason) {
        finishReason = choice.finish_reason;
        complete = true;
      }
    }

    try {
      if (abortError) throw abortError;
      stage('headers');
      onStatus?.('connecting', metrics());
      const response = await fetchImpl(config.endpoint, {
        method: 'POST',
        credentials: 'omit',
        redirect: 'error',
        signal: control.signal,
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${config.key}`,
          'Accept': config.stream ? 'text/event-stream, application/json' : 'application/json',
        },
        body: JSON.stringify({
          model: config.model, messages: prompt, stream: config.stream,
          [config.tokenField]: config.outputLimit ? Math.min(maxTokens, config.outputLimit) : maxTokens,
        }),
      });
      headersMs = Date.now() - started;
      if (!response.ok) {
        const failure = httpError(response.status);
        if (detectCompatibility) failure.setting = await rejectedSetting(response, config);
        response.body?.cancel().catch(() => {});
        throw failure;
      }
      stage('first');
      onStatus?.('waiting', metrics());
      const type = (response.headers.get('content-type') || '').toLowerCase();
      const isSse = type.includes('text/event-stream');
      const isJson = /(?:\/|\+)json\b/.test(type);
      let mode = 'json';
      if (isSse) {
        mode = 'sse';
        if (!response.body) throw new ApiError('protocol');
        reader = response.body.getReader();
        const decoder = new TextDecoder();
        const parse = createSseParser((value, eventType) => {
          if (complete) return;
          if (eventType === 'error') throw new ApiError('rejected');
          if (value.trim() === '[DONE]') { complete = true; return; }
          let data;
          try { data = JSON.parse(value); } catch { throw new ApiError('protocol'); }
          readChoice(data, true);
        });
        while (!complete) {
          const { done, value } = await reader.read();
          if (done) { parse(decoder.decode(), true); break; }
          parse(decoder.decode(value, { stream: true }));
        }
        if (!complete && fullText.trim()) throw new ApiError('interrupted');
      } else if (isJson || (!type && !config.stream)) {
        let data;
        try { data = await response.json(); } catch (error) {
          if (abortError) throw abortError;
          if (error instanceof SyntaxError) throw new ApiError('protocol');
          throw error;
        }
        readChoice(data, false);
      } else {
        response.body?.cancel().catch(() => {});
        throw new ApiError('protocol');
      }
      if (refusal || finishReason === 'content_filter') throw new ApiError('filtered');
      if (!fullText.trim()) throw new ApiError('empty');
      return { text: fullText.trim(), mode, finishReason, metrics: metrics() };
    } catch (error) {
      const result = abortError || (error instanceof ApiError ? error : new ApiError('network'));
      if (result.code !== 'filtered' && fullText.trim()) result.partial = fullText.trim();
      if (finishReason) result.finishReason = finishReason;
      if (reasoningSeen) result.reasoningSeen = true;
      result.metrics = metrics();
      throw result;
    } finally {
      clearTimeout(stageTimer);
      clearTimeout(totalTimer);
      signal?.removeEventListener('abort', cancel);
      if (reader) {
        reader.cancel().catch(() => {});
        reader.releaseLock();
      }
    }
  }

  const api = { ApiError, normalizeEndpoint, validateConfig, modelListEndpoint, listModels, modelOptions, request, requestTimeouts };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.DebaoApi = api;
})(globalThis);
