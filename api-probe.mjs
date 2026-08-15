#!/usr/bin/env node
/**
 * API Probe - 通用多协议 API 测活工具
 * 双模式:简洁(协议+base+key+model) / 专业(自定义请求)
 * 用法:
 *   node api-probe.mjs --help
 *   node api-probe.mjs --list                      # 列出预设
 *   node api-probe.mjs --provider huoshan-openai --key sk-xxx
 *   node api-probe.mjs --base URL --key KEY --type openai-chat --model xxx
 *   node api-probe.mjs --serve                     # 启动本地 UI 服务
 *   node api-probe.mjs --pro-test --method POST --url ... --headers '{}' --body '{}'
 */
import http from 'node:http';
import dns from 'node:dns/promises';
import fs from 'node:fs';
import { isIP } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_TIMEOUT_MS = 30000;
const MAX_TIMEOUT_MS = 120000;
const MAX_CLIENT_BODY_BYTES = 2 * 1024 * 1024;
const MAX_REQUEST_BODY_BYTES = 2 * 1024 * 1024;
const MAX_RESPONSE_BODY_BYTES = 4 * 1024 * 1024;
const MAX_LOCAL_RESPONSE_BYTES = 8 * 1024 * 1024;
const MAX_ACTIVE_LOCAL_OPERATIONS = 8;

function isHttpSuccess(status) {
  return Number.isInteger(status) && status >= 200 && status < 300;
}

function normalizeTimeout(timeoutMs) {
  const n = Number(timeoutMs);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_TIMEOUT_MS;
  return Math.min(Math.max(Math.floor(n), 1), MAX_TIMEOUT_MS);
}

function createDeadline(timeoutMs) {
  return Date.now() + normalizeTimeout(timeoutMs);
}

function remainingTimeout(deadline) {
  return Math.max(1, Math.min(MAX_TIMEOUT_MS, deadline - Date.now()));
}

function hasHeader(headers, name) {
  const wanted = String(name).toLowerCase();
  return Object.keys(headers || {}).some(k => String(k).toLowerCase() === wanted);
}

function normalizeHeaders(headers) {
  if (!headers || typeof headers !== 'object' || Array.isArray(headers)) {
    throw new Error('请求头必须是 JSON 对象');
  }
  const out = {};
  for (const [name, value] of Object.entries(headers)) {
    if (value === null || value === undefined) continue;
    if (typeof value === 'object') throw new Error('请求头值必须是字符串或数字');
    const headerName = String(name);
    if (!/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(headerName)) {
      throw new Error('请求头名称无效');
    }
    out[headerName] = String(value);
  }
  return out;
}

// ============ 配置加载 ============
function loadProviders() {
  const cfgPath = path.join(__dirname, 'providers.json');
  try {
    const raw = fs.readFileSync(cfgPath, 'utf8');
    const cfg = JSON.parse(raw);
    return Array.isArray(cfg.providers) ? cfg.providers : [];
  } catch (e) {
    console.error('[warn] 读取 providers.json 失败:', e.message);
    return [];
  }
}

// ============ 认证头构建 ============
function buildAuthHeaders(auth, apiKey, extraHeaders = {}) {
  const headers = { ...(extraHeaders && typeof extraHeaders === 'object' ? extraHeaders : {}) };
  const key = apiKey === null || apiKey === undefined ? '' : String(apiKey);
  const type = String(auth?.type || 'bearer').toLowerCase();
  if (type === 'bearer') {
    if (key) headers['Authorization'] = 'Bearer ' + key;
  } else if (type === 'x-api-key' || type === 'api-key') {
    if (key) headers['x-api-key'] = key;
  } else if (type === 'x-goog-api-key' || type === 'google-api-key') {
    if (key) headers['x-goog-api-key'] = key;
  } else if (type === 'none') {
    // 无认证(如本地 Ollama)
  } else if (type === 'custom' && Array.isArray(auth.headers)) {
    for (const h of auth.headers) {
      if (!h || typeof h !== 'object' || Array.isArray(h)) continue;
      const name = Object.keys(h)[0];
      if (!name) continue;
      let val = h[name];
      if (typeof val === 'string') val = val.replace(/\{key\}/g, key);
      if (val !== null && val !== undefined) headers[name] = String(val);
    }
  }
  return headers;
}

function buildGeminiAuthHeaders(auth, apiKey, extraHeaders = {}) {
  // Gemini 的 key 放在 x-goog-api-key 请求头，避免出现在 URL、日志和返回对象中。
  // 兼容现有 providers.json 中 gemini 的 auth.type=none 配置。
  const type = String(auth?.type || '').toLowerCase();
  const effectiveAuth = type === 'none'
    ? (apiKey ? { type: 'x-goog-api-key' } : auth)
    : (auth || { type: 'x-goog-api-key' });
  return buildAuthHeaders(effectiveAuth, apiKey, extraHeaders);
}

// ============ base url 归一化 ============
function normBase(b) {
  return (b || '').trim().replace(/\/+$/, '');
}

function parameterFailure(message) {
  return {
    status: 0,
    ok: false,
    errorMessage: message,
    classification: { label: '参数错误', level: 'err' },
  };
}

function validateBaseUrl(baseUrl) {
  const base = normBase(baseUrl);
  if (!base) return { error: 'Base URL 不能为空' };
  let parsed;
  try { parsed = new URL(base); }
  catch { return { error: 'Base URL 不是有效地址' }; }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return { error: 'Base URL 只允许 http:// 或 https://' };
  if (parsed.username || parsed.password) return { error: 'Base URL 不允许携带用户名或密码' };
  return { base };
}

// ============ 协议请求构造 ============
function buildRequest(protocol, baseUrl, apiKey, model, prompt, auth) {
  prompt = prompt || 'hi';
  const base = normBase(baseUrl);
  switch (protocol) {
    case 'openai-chat': {
      return {
        url: base + '/chat/completions',
        method: 'POST',
        headers: buildAuthHeaders(auth || { type: 'bearer' }, apiKey, {
          'Content-Type': 'application/json',
        }),
        body: JSON.stringify({
          model,
          messages: [{ role: 'user', content: prompt }],
          max_tokens: 16,
          temperature: 0,
        }),
      };
    }
    case 'openai-responses': {
      return {
        url: base + '/responses',
        method: 'POST',
        headers: buildAuthHeaders(auth || { type: 'bearer' }, apiKey, {
          'Content-Type': 'application/json',
        }),
        body: JSON.stringify({
          model,
          input: prompt,
          max_output_tokens: 16,
          temperature: 0,
        }),
      };
    }
    case 'anthropic': {
      return {
        url: base + '/messages',
        method: 'POST',
        headers: buildAuthHeaders(auth || { type: 'x-api-key' }, apiKey, {
          'Content-Type': 'application/json',
          'anthropic-version': '2023-06-01',
        }),
        body: JSON.stringify({
          model,
          max_tokens: 16,
          temperature: 0,
          messages: [{ role: 'user', content: prompt }],
        }),
      };
    }
    case 'gemini': {
      return {
        url: base + '/models/' + encodeURIComponent(model) + ':generateContent',
        method: 'POST',
        headers: buildGeminiAuthHeaders(auth, apiKey, { 'Content-Type': 'application/json' }),
        body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }] }),
      };
    }
    default:
      throw new Error('未知协议: ' + protocol);
  }
}

// ============ 通用请求发送 ============
class BodyLimitError extends Error {
  constructor(message, code) {
    super(message);
    this.code = code;
  }
}

async function readResponseText(resp, maxBytes, ctrl) {
  const contentLength = Number(resp.headers.get('content-length'));
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    ctrl.abort();
    throw new BodyLimitError('上游响应超过大小限制', 'RESPONSE_TOO_LARGE');
  }
  if (!resp.body) return '';
  const reader = resp.body.getReader();
  const decoder = new TextDecoder();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      total += part.value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        ctrl.abort();
        throw new BodyLimitError('上游响应超过大小限制', 'RESPONSE_TOO_LARGE');
      }
      chunks.push(decoder.decode(part.value, { stream: true }));
    }
    chunks.push(decoder.decode());
    return chunks.join('');
  } finally {
    reader.releaseLock();
  }
}

function parseResponseJson(text, contentType) {
  if (!text) return { json: null, parseError: false };
  const looksJson = /(?:^|\/)json(?:;|$)/i.test(contentType || '') || /^\s*[\[{]/.test(text);
  if (!looksJson) return { json: null, parseError: false };
  try {
    return { json: JSON.parse(text), parseError: false };
  } catch {
    return { json: null, parseError: true };
  }
}

async function sendRaw(url, method, headers, body, timeoutMs, options = {}) {
  const effectiveTimeout = normalizeTimeout(timeoutMs);
  const signal = options && options.signal;
  const secrets = options && Array.isArray(options.secrets) ? options.secrets : [];
  let requestBody = body;
  if (requestBody !== null && requestBody !== undefined && typeof requestBody !== 'string') {
    try { requestBody = JSON.stringify(requestBody); } catch { requestBody = null; }
  }
  if (requestBody !== null && requestBody !== undefined && Buffer.byteLength(String(requestBody), 'utf8') > MAX_REQUEST_BODY_BYTES) {
    return {
      status: 0, ok: false, text: '', json: null, elapsedMs: 0, url,
      error: '请求体超过大小限制', isRequestTooLarge: true,
    };
  }
  let safeHeaders;
  try {
    safeHeaders = normalizeHeaders(headers || {});
  } catch (e) {
    return { status: 0, ok: false, text: '', json: null, elapsedMs: 0, url, error: e.message || '请求头无效' };
  }

  const ctrl = new AbortController();
  let timedOut = false;
  let cancelled = Boolean(signal && signal.aborted);
  const onAbort = () => { cancelled = true; ctrl.abort(); };
  if (signal) {
    if (signal.aborted) ctrl.abort();
    else signal.addEventListener('abort', onAbort, { once: true });
  }
  const timer = setTimeout(() => { timedOut = true; ctrl.abort(); }, effectiveTimeout);
  const t0 = Date.now();
  try {
    const resp = await fetch(url, {
      method: String(method || 'GET').toUpperCase(),
      headers: safeHeaders,
      body: requestBody || undefined,
      signal: ctrl.signal,
      redirect: options && options.redirect ? options.redirect : 'follow',
    });
    let text;
    try {
      text = await readResponseText(resp, MAX_RESPONSE_BODY_BYTES, ctrl);
    } catch (e) {
      if (e && e.code === 'RESPONSE_TOO_LARGE') {
        return {
          status: resp.status, ok: false, text: '', json: null,
          elapsedMs: Date.now() - t0, url, error: e.message,
          isResponseTooLarge: true,
        };
      }
      throw e;
    }
    const parsed = parseResponseJson(text, resp.headers.get('content-type') || '');
    return {
      status: resp.status, ok: resp.ok, text, json: parsed.json,
      parseError: parsed.parseError, elapsedMs: Date.now() - t0, url,
    };
  } catch (e) {
    const aborted = e && e.name === 'AbortError';
    const message = timedOut
      ? ('请求超时(' + effectiveTimeout + 'ms)')
      : cancelled
        ? '客户端已取消请求'
        : (e && e.message ? e.message : '网络错误');
    return {
      status: 0, ok: false, text: '', json: null, elapsedMs: Date.now() - t0,
      url,
      error: sanitize(message, secrets),
      isTimeout: timedOut || (aborted && !cancelled),
      isCancelled: cancelled && !timedOut,
    };
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onAbort);
  }
}

// ============ 密钥脱敏 ============
function maskSecret(secret) {
  if (!secret || secret.length === 0) return '';
  if (secret.length <= 8) return '[redacted]';
  return secret.slice(0, 4) + '...' + secret.slice(-4);
}
function sanitize(text, secrets) {
  if (text === null || text === undefined) return text;
  let out = String(text);
  for (const s of secrets || []) {
    if (s && typeof s === 'string' && s.length > 0) {
      const variants = new Set([s]);
      try { variants.add(encodeURIComponent(s)); } catch {}
      for (const variant of variants) out = out.split(variant).join(maskSecret(s));
    }
  }
  return out;
}
function sanitizeValue(value, secrets, seen = new WeakSet()) {
  if (typeof value === 'string') return sanitize(value, secrets);
  if (value === null || typeof value !== 'object') return value;
  if (seen.has(value)) return '[circular]';
  seen.add(value);
  if (Array.isArray(value)) return value.map(v => sanitizeValue(v, secrets, seen));
  const out = {};
  for (const [key, val] of Object.entries(value)) {
    out[sanitize(key, secrets)] = sanitizeValue(val, secrets, seen);
  }
  return out;
}

// ============ 响应解析 ============
function responseBusinessError(json) {
  if (!json || typeof json !== 'object' || Array.isArray(json)) return null;
  if (json.error) {
    const error = typeof json.error === 'object' ? json.error : { message: String(json.error) };
    return {
      code: error.code ?? null,
      type: error.type ?? null,
      message: error.message || error.detail || String(json.error),
    };
  }
  if (json.success === false || json.ok === false) {
    return { code: json.code ?? null, type: json.type ?? null, message: json.message || json.detail || '上游返回业务失败' };
  }
  if (typeof json.code === 'number' && json.code >= 400) {
    return { code: json.code, type: null, message: json.message || json.msg || '上游返回业务失败' };
  }
  if (typeof json.status === 'number' && json.status >= 400) {
    return { code: json.status, type: null, message: json.message || json.msg || '上游返回业务失败' };
  }
  return null;
}

function hasExpectedProtocolResponse(protocol, json) {
  if (protocol === null || protocol === undefined) return true;
  if (!json || typeof json !== 'object' || Array.isArray(json)) return false;
  if (protocol === 'openai-chat') return Array.isArray(json.choices) && json.choices.length > 0;
  if (protocol === 'openai-responses') return typeof json.output_text === 'string' || (Array.isArray(json.output) && json.output.length > 0);
  if (protocol === 'anthropic') return Array.isArray(json.content) && json.content.length > 0;
  if (protocol === 'gemini') return Array.isArray(json.candidates) && json.candidates.length > 0;
  return true;
}

function extractResult(protocol, resp, secrets = []) {
  const businessError = responseBusinessError(resp.json);
  const httpOk = isHttpSuccess(resp.status) && !resp.error && !resp.isResponseTooLarge && !resp.isRequestTooLarge;
  const shapeOk = hasExpectedProtocolResponse(protocol, resp.json);
  const ok = httpOk && !businessError && shapeOk;
  const out = {
    status: resp.status,
    ok,
    httpOk,
    elapsedMs: resp.elapsedMs,
    url: sanitize(resp.url, secrets),
    model: null,
    content: '',
    usage: null,
    errorCode: null,
    errorType: null,
    errorMessage: null,
    raw: sanitize(resp.text, secrets),
    rawJson: sanitizeValue(resp.json, secrets),
  };
  const j = resp.json;
  if (j && !resp.error) {
    out.model = j.model || j.id || (j.data && j.data[0] && j.data[0].id) || null;
    if (protocol === 'openai-chat') {
      const c = j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content;
      out.content = Array.isArray(c) ? c.map(x => (x && typeof x.text === 'string' ? x.text : '')).join('') : (typeof c === 'string' ? c : '');
    } else if (protocol === 'openai-responses') {
      if (typeof j.output_text === 'string') out.content = j.output_text;
      else {
        out.content = (Array.isArray(j.output) ? j.output : []).flatMap(o => (Array.isArray(o.content) ? o.content : [])
          .filter(x => x && x.type === 'output_text' && typeof x.text === 'string').map(x => x.text)).join('');
      }
    } else if (protocol === 'anthropic') {
      out.content = (Array.isArray(j.content) ? j.content : []).filter(b => b && b.type === 'text' && typeof b.text === 'string').map(b => b.text).join('');
    } else if (protocol === 'gemini') {
      out.content = (Array.isArray(j.candidates) ? j.candidates : []).flatMap(c => (c && c.content && Array.isArray(c.content.parts) ? c.content.parts : [])
        .filter(p => p && typeof p.text === 'string').map(p => p.text)).join('');
    }
    out.usage = j.usage || j.usageMetadata || null;
  }
  if (businessError) {
    out.errorCode = businessError.code;
    out.errorType = businessError.type;
    out.errorMessage = sanitize(businessError.message, secrets);
  } else if (resp.parseError) {
    out.errorMessage = '响应 JSON 解析失败';
  } else if (httpOk && !shapeOk && protocol !== null && protocol !== undefined) {
    out.errorMessage = '上游返回了非预期响应格式';
  }
  if (resp.error) {
    out.errorMessage = sanitize(resp.error, secrets);
  }
  out.model = typeof out.model === 'string' ? sanitize(out.model, secrets) : null;
  out.content = sanitize(out.content, secrets);
  out.usage = sanitizeValue(out.usage, secrets);
  return out;
}

// ============ 报错分类 ============
function classifyStatus(status, isTimeout, success = false, businessError = false, parseError = false, isCancelled = false, isTooLarge = false) {
  if (isCancelled) return { label: '已取消', level: 'err' };
  if (isTimeout) return { label: '超时', level: 'err' };
  if (isTooLarge) return { label: '响应/请求过大', level: 'err' };
  if (status === 0) return { label: '网络错误', level: 'err' };
  if (status >= 200 && status < 300) {
    if (success) return { label: '成功', level: 'ok' };
    if (businessError) return { label: '业务错误 (HTTP ' + status + ')', level: 'err' };
    if (parseError) return { label: '响应解析失败 (HTTP ' + status + ')', level: 'err' };
    return { label: '响应格式无效 (HTTP ' + status + ')', level: 'err' };
  }
  if (status === 401) return { label: '认证失败 (key 无效)', level: 'err' };
  if (status === 403) return { label: '禁止访问 (地域/权限限制)', level: 'err' };
  if (status === 404) return { label: '端点不存在 (base url 可能不对)', level: 'warn' };
  if (status === 429) return { label: '请求频率超限', level: 'err' };
  if (status >= 500) return { label: '上游服务器错误', level: 'err' };
  return { label: 'HTTP ' + status, level: 'warn' };
}

// ============ 余额/用量探测 ============
// 安全取对象
function asRecord(v) {
  return (typeof v === 'object' && v !== null && !Array.isArray(v)) ? v : null;
}
// 从多个候选 key 取数值
function numberField(rec, keys) {
  for (const k of keys) {
    const v = rec[k];
    if (typeof v === 'number' && Number.isFinite(v)) return v;
    if (typeof v === 'string' && v.trim()) { const n = Number(v); if (Number.isFinite(n)) return n; }
  }
  return null;
}
// 从多个候选 key 取字符串
function stringField(rec, keys) {
  for (const k of keys) {
    const v = rec[k];
    if (typeof v === 'string' && v.trim()) return v;
  }
  return undefined;
}
// 到期时间规范化: Unix<=0 => 永不过期
function normalizeExpiresAt(v) {
  const unix = typeof v === 'number' ? v : (typeof v === 'string' ? Number(v) : null);
  if (unix === null || !Number.isFinite(unix)) return { expiresAt: null, expiresAtUnix: null, neverExpires: false };
  if (unix <= 0) return { expiresAt: null, expiresAtUnix: null, neverExpires: true };
  return { expiresAt: new Date(unix * 1000).toISOString(), expiresAtUnix: unix, neverExpires: false };
}
// 通用余额字段映射
function parseBalanceRecord(rec) {
  const balance = numberField(rec, ['total_granted', 'total_quota', 'quota', 'balance', 'credit', 'credits']);
  const used = numberField(rec, ['total_used', 'used_quota', 'used', 'usage']);
  const remaining = numberField(rec, ['total_available', 'remaining', 'remain', 'remaining_quota', 'available']);
  if (balance === null && used === null && remaining === null) return null;
  const exp = normalizeExpiresAt(rec.expires_at ?? rec.expired_at ?? rec.expire_time ?? rec.expiration_time);
  return {
    tokenName: stringField(rec, ['name', 'token_name', 'key_name']) || null,
    balance, used, remaining,
    expiresAt: exp.expiresAt, expiresAtUnix: exp.expiresAtUnix, neverExpires: exp.neverExpires,
  };
}
// 健康状态判定
function determineHealth(status, isTimeout, authFailed, matched) {
  if (matched) return { status: 'healthy', message: '连接正常' };
  if (authFailed) return { status: 'error', message: '认证失败 (key 无效)' };
  if (isTimeout) return { status: 'warning', message: '请求超时' };
  if (status === 0) return { status: 'error', message: '网络连接失败' };
  return { status: 'unknown', message: '未识别该网关的余额接口' };
}
// 结构化错误分析 (timeout/unauthorized/invalid_response/network_error/unknown)
function analyzeError(message) {
  const m = String(message || '');
  if (/超时|timeout/i.test(m)) return { type: 'timeout', message: '请求超时，请检查网络或稍后重试' };
  if (/401|未授权|unauthorized|key 无效|认证/i.test(m)) return { type: 'unauthorized', message: 'API Key 无效或未授权，请检查 Key' };
  if (/404|不存在|not found/i.test(m)) return { type: 'invalid_response', message: '接口不存在，检查 base url 是否正确' };
  if (/网络|连接|network|fetch/i.test(m)) return { type: 'network_error', message: '网络连接失败，请检查网络' };
  return { type: 'unknown', message: m || '未知错误' };
}

// ============ 简洁模式: 测试 ============
// 为某协议生成候选请求(处理 base 带不带 /v1 的多路径容错)
function candidateRequests(protocol, base, apiKey, model, prompt, auth) {
  const list = [];
  const hasV1 = /\/v1$/.test(base);
  const mk = (u) => buildRequest(protocol, u, apiKey, model, prompt, auth);

  switch (protocol) {
    case 'openai-chat':
    case 'openai-responses':
      // 先按原样拼, 若 base 不带 /v1 再补一个 /v1 候选
      list.push(mk(base));
      if (!hasV1) list.push(mk(base + '/v1'));
      break;
    case 'anthropic':
      // anthropic 必须是 /v1/messages: base 带 /v1 直接用, 否则补
      list.push(hasV1 ? mk(base) : mk(base + '/v1'));
      break;
    default:
      list.push(mk(base));
  }
  return list;
}

function failurePriority(result, resp) {
  const status = Number(resp && resp.status);
  if (status === 401 || status === 403) return 100;
  if (status === 429) return 90;
  if (responseBusinessError(resp && resp.json)) return 80;
  if (status === 400 || status === 409 || status === 422) return 75;
  if (status >= 500) return 70;
  if (resp && resp.isTimeout) return 60;
  if (status === 0) return 50;
  if (status === 404 || status === 405 || (status >= 300 && status < 400)) return 10;
  return result && result.errorMessage ? 40 : 20;
}

async function runSimpleTest({ protocol, baseUrl, apiKey, model, prompt, auth, timeoutMs, signal }) {
  const checked = validateBaseUrl(baseUrl);
  if (checked.error) return parameterFailure(checked.error);
  const supported = new Set(['auto', 'openai-chat', 'openai-responses', 'anthropic', 'gemini']);
  if (!supported.has(protocol)) return parameterFailure('不支持的协议: ' + String(protocol || ''));
  if (!String(model || '').trim()) return parameterFailure('模型名称不能为空');
  const base = checked.base;
  const protos = protocol === 'auto' ? ['openai-chat', 'openai-responses', 'anthropic'] : [protocol];
  const secrets = apiKey ? [String(apiKey)] : [];
  const attempts = [];
  let best = null;
  let bestPriority = -1;
  const deadline = createDeadline(timeoutMs);

  for (const proto of protos) {
    const reqs = candidateRequests(proto, base, apiKey, model, prompt, auth);
    for (const req of reqs) {
      const resp = await sendRaw(req.url, req.method, req.headers, req.body, remainingTimeout(deadline), { signal, secrets, redirect: 'manual' });
      const result = extractResult(proto, resp, secrets);
      const cls = classifyStatus(resp.status, resp.isTimeout, result.ok, Boolean(responseBusinessError(resp.json)), resp.parseError, resp.isCancelled, resp.isResponseTooLarge || resp.isRequestTooLarge);
      result.protocol = proto;
      result.classification = cls;
      attempts.push({ protocol: proto, url: sanitize(req.url, secrets), status: resp.status, classification: cls.label });

      if (result.ok) { best = result; break; }
      const priority = failurePriority(result, resp);
      if (!best || priority > bestPriority) {
        best = result;
        bestPriority = priority;
      }
    }
    if (best && best.ok) break;
  }

  const final = best || { status: 0, ok: false, classification: classifyStatus(0, false) };
  return Object.assign({}, final, { attempts, protocol: final.protocol || protocol });
}

// ============ 专业模式: 自定义请求 ============
function ipv4Number(address) {
  const parts = String(address).split('.');
  if (parts.length !== 4 || parts.some(x => !/^\d+$/.test(x))) return null;
  const nums = parts.map(Number);
  if (nums.some(x => x < 0 || x > 255)) return null;
  return (((nums[0] * 256 + nums[1]) * 256 + nums[2]) * 256 + nums[3]);
}

function ipv6Number(address) {
  let value = String(address).toLowerCase().split('%')[0];
  if (value.includes('.')) {
    const index = value.lastIndexOf(':');
    const v4 = ipv4Number(value.slice(index + 1));
    if (index < 0 || v4 === null) return null;
    const high = ((v4 >>> 16) & 0xffff).toString(16);
    const low = (v4 & 0xffff).toString(16);
    value = value.slice(0, index + 1) + high + ':' + low;
  }
  const halves = value.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - left.length - right.length;
  if (missing < 0 || (halves.length === 1 && missing !== 0)) return null;
  const groups = [...left, ...Array(missing).fill('0'), ...right];
  if (groups.length !== 8 || groups.some(x => !/^[0-9a-f]{1,4}$/.test(x))) return null;
  return groups.reduce((out, group) => (out << 16n) + BigInt(parseInt(group, 16)), 0n);
}

function ipv6InCidr(address, network, prefix) {
  const value = ipv6Number(address);
  const base = ipv6Number(network);
  if (value === null || base === null) return false;
  if (prefix === 0) return true;
  return (value >> BigInt(128 - prefix)) === (base >> BigInt(128 - prefix));
}

function isBlockedIp(address) {
  const text = String(address).toLowerCase().split('%')[0];
  if (isIP(text) === 4) {
    const n = ipv4Number(text);
    if (n === null) return true;
    const octets = text.split('.').map(Number);
    const [a, b, c] = octets;
    return a === 0 || a === 10 || a === 127 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && (b === 168 || (b === 0 && c === 0) || (b === 0 && c === 2))) ||
      (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) ||
      (a === 203 && b === 0 && c === 113) ||
      (n === ipv4Number('100.100.100.200')) || a >= 224;
  }
  if (isIP(text) !== 6) return true;
  if (text.startsWith('::ffff:')) return isBlockedIp(text.slice(7));
  return ipv6InCidr(text, '::', 128) || ipv6InCidr(text, '::1', 128) ||
    ipv6InCidr(text, 'fc00::', 7) || ipv6InCidr(text, 'fe80::', 10) ||
    ipv6InCidr(text, 'ff00::', 8);
}

function isBlockedHostname(hostname) {
  const host = String(hostname || '').toLowerCase().replace(/\.$/, '');
  return !host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') ||
    host.endsWith('.internal') || host === 'metadata' || host === 'metadata.google.internal' ||
    host === 'metadata.azure.com' || host === 'instance-data' || host === 'instance-data.ec2.internal';
}

function lookupHost(hostname, timeoutMs, signal) {
  return new Promise((resolve, reject) => {
    let done = false;
    const finish = (error, addresses) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      if (error) reject(error); else resolve(addresses);
    };
    const onAbort = () => finish(new Error('客户端已取消请求'));
    const timer = setTimeout(() => finish(new Error('DNS 解析超时')), normalizeTimeout(timeoutMs));
    if (signal) {
      if (signal.aborted) return onAbort();
      signal.addEventListener('abort', onAbort, { once: true });
    }
    dns.lookup(hostname, { all: true, verbatim: true })
      .then(addresses => finish(null, addresses || []))
      .catch(() => finish(new Error('DNS 解析失败')));
  });
}

async function assertSafeProUrl(url, timeoutMs, signal) {
  let parsed;
  try { parsed = new URL(url); } catch { throw new Error('专业模式 URL 无效'); }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('专业模式只允许 http:// 或 https://');
  }
  if (parsed.username || parsed.password) throw new Error('专业模式 URL 不允许携带用户信息');
  const hostname = parsed.hostname.replace(/^\[|\]$/g, '');
  if (isBlockedHostname(hostname)) throw new Error('专业模式禁止访问本机或云元数据地址');
  if (isIP(hostname)) {
    if (isBlockedIp(hostname)) throw new Error('专业模式禁止访问本机/内网、回环、链路本地或云元数据地址');
    return parsed;
  }
  const addresses = await lookupHost(hostname, timeoutMs, signal);
  if (!addresses.length || addresses.some(item => isBlockedIp(item.address))) {
    throw new Error('专业模式目标域名解析到受限地址');
  }
  return parsed;
}

async function runProTest({ method, url, headers, body, apiKey, model, timeoutMs, extractPath, signal }) {
  method = String(method || 'GET').toUpperCase();
  apiKey = apiKey === null || apiKey === undefined ? '' : String(apiKey);
  model = model === null || model === undefined ? '' : String(model);
  const secrets = apiKey ? [apiKey] : [];
  const replace = value => String(value).replace(/\{key\}/g, apiKey).replace(/\{model\}/g, model);
  const finalUrl = replace(url || '');
  const parameterError = message => ({
    status: 0, ok: false, url: sanitize(finalUrl, secrets),
    errorMessage: message, classification: { label: '参数错误', level: 'err' },
  });
  if (!/^[A-Z][A-Z0-9_$-]*$/.test(method)) return parameterError('专业模式 HTTP 方法无效');
  let parsedUrl;
  try {
    parsedUrl = await assertSafeProUrl(finalUrl, timeoutMs, signal);
  } catch (e) {
    const label = /禁止|受限/.test(e.message || '') ? '禁止访问' : '参数错误';
    return { ...parameterError(e.message || '专业模式 URL 无效'), classification: { label, level: 'err' } };
  }

  let finalHeaders;
  if (typeof headers === 'string') {
    try { finalHeaders = JSON.parse(headers || '{}'); } catch { return parameterError('请求头 JSON 无效'); }
  } else {
    finalHeaders = headers || {};
  }
  if (!finalHeaders || typeof finalHeaders !== 'object' || Array.isArray(finalHeaders)) return parameterError('请求头必须是 JSON 对象');
  const replacedHeaders = {};
  try {
    for (const [name, value] of Object.entries(finalHeaders)) {
      if (value === null || value === undefined) continue;
      if (typeof value === 'object') return parameterError('请求头值必须是字符串或数字');
      replacedHeaders[name] = replace(value);
    }
    finalHeaders = normalizeHeaders(replacedHeaders);
  } catch (e) {
    return parameterError(e.message || '请求头无效');
  }

  let finalBody = null;
  const bodyIsObject = body !== null && body !== undefined && typeof body === 'object';
  if (body !== null && body !== undefined && body !== '') {
    try { finalBody = replace(typeof body === 'string' ? body : JSON.stringify(body)); } catch { return parameterError('请求体无法序列化'); }
    if (!hasHeader(finalHeaders, 'content-type')) {
      finalHeaders['Content-Type'] = bodyIsObject ? 'application/json; charset=utf-8' : 'text/plain; charset=utf-8';
    }
  }
  if ((method === 'GET' || method === 'HEAD') && finalBody) return parameterError('GET/HEAD 请求不允许携带请求体');

  const resp = await sendRaw(parsedUrl.toString(), method, finalHeaders, finalBody, timeoutMs, {
    signal, secrets, redirect: 'manual',
  });
  const result = extractResult(null, resp, secrets);
  result.classification = classifyStatus(resp.status, resp.isTimeout, result.ok, Boolean(responseBusinessError(resp.json)), resp.parseError, resp.isCancelled, resp.isResponseTooLarge || resp.isRequestTooLarge);
  result.url = sanitize(finalUrl, secrets);
  if (extractPath && resp.json) result.extracted = sanitizeValue(extractByPath(resp.json, extractPath), secrets);
  return result;
}

// 按点路径从 JSON 提取值 (支持数组下标, 如 "choices.0.message.content")
function extractByPath(obj, path) {
  const parts = String(path).split('.');
  let cur = obj;
  for (const p of parts) {
    if (cur === null || cur === undefined) return undefined;
    cur = cur[p];
  }
  return cur;
}

// ============ 模型列表 ============
function parseModelList(protocol, json) {
  if (responseBusinessError(json)) return null;
  if (protocol === 'gemini') {
    if (!json || !Array.isArray(json.models)) return null;
    return json.models.map(m => (m && (m.name || m.id))).filter(x => typeof x === 'string' && x);
  }
  if (json && Array.isArray(json.data)) {
    return json.data.map(m => (typeof m === 'string' ? m : m && m.id)).filter(x => typeof x === 'string' && x);
  }
  if (json && Array.isArray(json.models)) {
    return json.models.map(m => (typeof m === 'string' ? m : m && (m.id || m.name))).filter(x => typeof x === 'string' && x);
  }
  return null;
}

async function fetchModelList({ baseUrl, apiKey, protocol, auth, timeoutMs, signal }) {
  protocol = protocol || 'openai-chat';
  const checked = validateBaseUrl(baseUrl);
  if (checked.error) return parameterFailure(checked.error);
  const supported = new Set(['auto', 'openai-chat', 'openai-responses', 'anthropic', 'gemini']);
  if (!supported.has(protocol)) return parameterFailure('不支持的协议: ' + String(protocol));
  const base = checked.base;
  const secrets = apiKey ? [String(apiKey)] : [];
  const deadline = createDeadline(timeoutMs);
  if (protocol === 'anthropic') {
    return { ok: false, status: 0, errorMessage: 'Anthropic 协议标准上没有 /models 列表接口, 请用 OpenAI 协议', classification: { label: '不支持', level: 'warn' } };
  }
  if (protocol === 'gemini') {
    const url = base + '/models';
    const resp = await sendRaw(url, 'GET', buildGeminiAuthHeaders(auth, apiKey, { 'Accept': 'application/json' }), null, remainingTimeout(deadline), { signal, secrets, redirect: 'manual' });
    const models = parseModelList(protocol, resp.json);
    const businessError = responseBusinessError(resp.json);
    const ok = isHttpSuccess(resp.status) && !resp.error && !resp.parseError && !resp.isResponseTooLarge && models !== null && !businessError;
    return {
      ok, status: resp.status, models: ok ? models : undefined, elapsedMs: resp.elapsedMs,
      url: sanitize(url, secrets),
      errorMessage: ok ? undefined : sanitize(businessError?.message || 'Gemini 模型列表获取失败', secrets),
      classification: classifyStatus(resp.status, resp.isTimeout, ok, Boolean(businessError), resp.parseError, resp.isCancelled, resp.isResponseTooLarge),
    };
  }
  const candidates = [base + '/models'];
  if (!/\/v1$/.test(base)) candidates.push(base + '/v1/models');
  let last = null;
  for (const url of candidates) {
    const resp = await sendRaw(url, 'GET', buildAuthHeaders(auth || { type: 'bearer' }, apiKey, { 'Accept': 'application/json' }), null, remainingTimeout(deadline), { signal, secrets, redirect: 'manual' });
    last = { resp, url };
    const models = parseModelList(protocol, resp.json);
    const businessError = responseBusinessError(resp.json);
    const ok = isHttpSuccess(resp.status) && !resp.error && !resp.parseError && !resp.isResponseTooLarge && models !== null && !businessError;
    if (ok) {
      return { ok: true, status: resp.status, models, elapsedMs: resp.elapsedMs, url: sanitize(url, secrets), classification: classifyStatus(resp.status, false, true) };
    }
    if (resp.status === 401 || resp.status === 403) break;
  }
  const resp = last && last.resp;
  const url = last && last.url;
  const businessError = resp && responseBusinessError(resp.json);
  return {
    ok: false,
    status: resp ? resp.status : 0,
    elapsedMs: resp ? resp.elapsedMs : 0,
    url: sanitize(url, secrets),
    errorMessage: sanitize(businessError?.message || (resp && resp.error) || '该网关不支持 /models 接口, 建议改用发消息测连通', secrets),
    classification: classifyStatus(resp ? resp.status : 0, resp && resp.isTimeout, false, Boolean(businessError), resp && resp.parseError, resp && resp.isCancelled, resp && (resp.isResponseTooLarge || resp.isRequestTooLarge)),
  };
}

// ============ 余额/用量探测主函数 ============
async function probeBalance({ baseUrl, apiKey, userId, timeoutMs, signal }) {
  const checked = validateBaseUrl(baseUrl);
  if (checked.error) return { ...parameterFailure(checked.error), health: { status: 'error', message: checked.error } };
  const base = checked.base;
  const secrets = [apiKey];
  const deadline = createDeadline(timeoutMs);
  // 基础认证头 (New API 家族支持可选 userId 头)
  const baseHeaders = (withUser) => {
    const h = { 'Authorization': 'Bearer ' + apiKey, 'Accept': 'application/json' };
    if (withUser && userId) { h['New-API-User'] = String(userId); h['Veloera-User'] = String(userId); }
    return h;
  };
  // 探测路径: 每项 { path, platform, kind }
  const paths = [
    { path: '/api/usage/token', platform: 'New API', kind: 'token' },
    { path: '/v1/usage', platform: 'Sub2API', kind: 'token' },
    { path: '/dashboard/billing/credit_grants', platform: 'OpenAI Billing', kind: 'openai' },
    { path: '/v1/dashboard/billing/credit_grants', platform: 'OpenAI Billing', kind: 'openai' },
    { path: '/api/user/self', platform: 'New API', kind: 'user' },
    { path: '/api/user/token', platform: 'New API', kind: 'user' },
    { path: '/api/status', platform: '站点状态', kind: 'status' },
  ];
  let lastAuth = false;
  let lastTimeout = false;
  let lastStatus = 0;
  const attempts = [];

  for (const p of paths) {
    const url = base + p.path;
    const resp = await sendRaw(url, 'GET', baseHeaders(p.kind === 'user'), null, remainingTimeout(deadline), { signal, secrets, redirect: 'manual' });
    const attempt = { path: p.path, status: resp.status };
    attempts.push(attempt);
    lastStatus = resp.status;
    if (resp.isTimeout) { lastTimeout = true; continue; }
    if (resp.status === 401 || resp.status === 403) { lastAuth = true; continue; }
    if (resp.status === 404 || resp.status === 405) continue;
    if (!resp.ok) continue;

    const j = resp.json;
    if (!j) continue;

    // status 接口: 提取价格信息
    if (p.kind === 'status') {
      const data = asRecord(j.data) || j;
      const price = numberField(data, ['price', 'stripe_unit_price', 'PaymentUSDRate']);
      if (price !== null) {
        return sanitizeValue({
          ok: true, platform: p.platform, sourcePath: p.path, kind: 'price',
          price, tokenName: null, balance: null, used: null, remaining: null,
          expiresAt: null, neverExpires: null, health: { status: 'healthy', message: '站点正常' },
          attempts, raw: j,
        }, secrets);
      }
      continue;
    }

    // user 接口 (New API): data.quota
    if (p.kind === 'user') {
      const data = asRecord(j.data) || asRecord(j);
      const quota = data ? numberField(data, ['quota', 'balance', 'total_available', 'remaining']) : null;
      const username = data ? stringField(data, ['username', 'name']) : null;
      if (quota !== null) {
        return sanitizeValue({
          ok: true, platform: p.platform, sourcePath: p.path, kind: 'user',
          tokenName: username, balance: quota, used: null, remaining: quota,
          expiresAt: null, neverExpires: null, health: { status: 'healthy', message: '账号正常' },
          attempts, raw: j,
        }, secrets);
      }
      // 若 quota 为空, 继续尝试从通用记录解析
      const rec = parseBalanceRecord(data || {});
      if (rec) {
        return sanitizeValue({
          ok: true, platform: p.platform, sourcePath: p.path, kind: 'user',
          tokenName: rec.tokenName || username, balance: rec.balance, used: rec.used, remaining: rec.remaining,
          expiresAt: rec.expiresAt, expiresAtUnix: rec.expiresAtUnix, neverExpires: rec.neverExpires,
          health: { status: 'healthy', message: '账号正常' }, attempts, raw: j,
        }, secrets);
      }
      continue;
    }

    // token/openai 接口: 从 root/data/data.user/data.token 解析
    const root = asRecord(j);
    if (!root) continue;
    const candidates = [root];
    const data = asRecord(root.data); if (data) candidates.push(data);
    const user = asRecord(data && data.user ? data.user : root.user); if (user) candidates.push(user);
    const token = asRecord(data && data.token ? data.token : root.token); if (token) candidates.push(token);
    let matched = null;
    for (const rec of candidates) {
      const r = parseBalanceRecord(rec);
      if (r) { matched = r; break; }
    }
    if (matched) {
      return sanitizeValue({
        ok: true, platform: p.platform, sourcePath: p.path, kind: 'token',
        tokenName: matched.tokenName, balance: matched.balance, used: matched.used, remaining: matched.remaining,
        expiresAt: matched.expiresAt, expiresAtUnix: matched.expiresAtUnix, neverExpires: matched.neverExpires,
        health: { status: 'healthy', message: '余额查询成功' }, attempts, raw: j,
      }, secrets);
    }
  }

  const health = determineHealth(lastStatus, lastTimeout, lastAuth, false);
  const err = analyzeError(lastAuth ? '认证失败' : (lastTimeout ? '超时' : '未识别余额接口'));
  return {
    ok: false, platform: null, sourcePath: null, kind: null,
    tokenName: null, balance: null, used: null, remaining: null,
    expiresAt: null, neverExpires: null, health, error: err, attempts,
  };
}

// ============ 批量测试 ============
async function runBatchTest({ protocol, baseUrl, apiKey, models, prompt, auth, timeoutMs, signal }) {
  if (!Array.isArray(models)) return { ...parameterFailure('模型列表必须是数组'), results: [], total: 0 };
  const list = models.filter(model => typeof model === 'string').map(model => model.trim()).filter(Boolean).slice(0, 20);
  if (!list.length) return { ...parameterFailure('至少需要一个模型名称'), results: [], total: 0 };
  const results = new Array(list.length).fill(null); // 按输入顺序占位
  const concurrency = 3;
  let idx = 0;
  async function worker() {
    while (true) {
      const i = idx++; // 取固定下标
      if (i >= list.length) break;
      const model = list[i];
      const r = await runSimpleTest({ protocol, baseUrl, apiKey, model, prompt, auth, timeoutMs, signal });
      results[i] = { // 写入对应位置, 保证顺序
        model,
        ok: r.ok,
        status: r.status,
        elapsedMs: r.elapsedMs,
        content: (r.content || '').slice(0, 200),
        errorMessage: r.errorMessage || null,
        protocol: r.protocol,
      };
    }
  }
  const workers = [];
  for (let i = 0; i < Math.min(concurrency, list.length); i++) workers.push(worker());
  await Promise.all(workers);
  return { ok: true, results: results.filter(Boolean), total: results.length };
}

// ============ 用户模型列表 (New API 专用) ============
async function fetchUserModels({ baseUrl, apiKey, timeoutMs, signal }) {
  const checked = validateBaseUrl(baseUrl);
  if (checked.error) return parameterFailure(checked.error);
  const base = checked.base;
  const secrets = [apiKey];
  // 先试 New API 的 /api/user/models
  const url = base + '/api/user/models';
  const resp = await sendRaw(url, 'GET', buildAuthHeaders({ type: 'bearer' }, apiKey, { 'Accept': 'application/json' }), null, timeoutMs, { signal, secrets, redirect: 'manual' });
  if (resp.ok) {
    const j = resp.json;
    const models = Array.isArray(j && j.data) ? j.data.map(x => (typeof x === 'string' ? x : (x && x.id))).filter(Boolean)
      : Array.isArray(j) ? j.map(x => (typeof x === 'string' ? x : (x && x.id))).filter(Boolean)
      : [];
    if (models.length) return { ok: true, status: resp.status, models, elapsedMs: resp.elapsedMs, source: 'api/user/models' };
  }
  // 回退到标准 /models
  const fallback = await fetchModelList({ baseUrl: base, apiKey, timeoutMs, signal });
  if (fallback.ok) return { ...fallback, source: 'v1/models' };
  return {
    ...fallback,
    ok: false,
    status: fallback.status || resp.status || 0,
    errorMessage: fallback.errorMessage || '该网关不支持模型列表接口',
    classification: fallback.classification || { label: '不支持', level: 'warn' },
  };
}

// ============ CLI 入口 ============
function printHelp() {
  console.log([
    '',
    'API Probe - 通用多协议 API 测活工具',
    '',
    '用法:',
    '  node api-probe.mjs --list                      # 列出预设 provider',
    '  node api-probe.mjs --provider <id> --key <k> [--model <m>] [--prompt <p>]',
    '  node api-probe.mjs --base <url> --key <k> --type <t> [--model <m>]',
    '  node api-probe.mjs --models --base <url> --key <k>      # 获取模型列表',
    '  node api-probe.mjs --balance --base <url> --key <k>     # 查询余额/用量',
    '  node api-probe.mjs --batch --base <url> --key <k> --batch-models "m1,m2"   # 批量测试',
    '  node api-probe.mjs --user-models --base <url> --key <k> # New API 用户模型',
    '  node api-probe.mjs --pro-test --method POST --url <u> --headers "<json>" --body "<json>"',
    '  node api-probe.mjs --serve                                # 启动本地 UI 服务',
    '  node api-probe.mjs --help',
    '',
    '参数:',
    '  --list                 列出所有预设 provider',
    '  --provider <id>        使用预设(见 providers.json)',
    '  --base <url>           base url(简洁模式)',
    '  --key <key>            API key',
    '  --type <t>             协议: openai-chat | openai-responses | anthropic | gemini | auto',
    '  --model <m>            模型名',
    '  --prompt <p>           测试 prompt(默认 "hi")',
    '  --models               获取模型列表',
    '  --balance              查询余额/用量 (New API/Sub2API/OpenAI Billing)',
    '  --userId <n>           New API 家族用户 ID(可选, 配合 --balance)',
    '  --batch                批量测试多个模型',
    '  --user-models          获取 New API 用户可用模型列表',
    '  --pro-test             专业模式: 自定义请求（禁止访问本机/内网地址）',
    '  --method <m>           专业模式 HTTP 方法 (GET/POST/PUT/PATCH/DELETE)',
    '  --url <u>              专业模式完整 URL',
    '  --headers "<json>"     专业模式请求头 (JSON)',
    '  --body "<json>"        专业模式请求体 (JSON)',
    '  --key2 <k>             专业模式 key(替换 {key} 占位符)',
    '  --model2 <m>           专业模式 model(替换 {model} 占位符)',
    '  --json                 输出 JSON',
    '  --timeout <ms>         请求超时时间 (1-120000，默认 30000)',
    '  --serve                启动本地 UI 服务',
    '  --port <n>             服务端口(默认 8765)',
    '',
    '环境变量(命令行参数优先):',
    '  API_PROBE_BASE_URL     base url(回退 OPENAI_BASE_URL)',
    '  API_PROBE_API_KEY      API key(回退 OPENAI_API_KEY)',
    '  API_PROBE_PROTOCOL     协议',
    '  API_PROBE_MODEL        模型名',
    ''
  ].join('\n'));
}

function arg(args, name) {
  const i = args.indexOf(name);
  if (i < 0 || i + 1 >= args.length) return null;
  const value = args[i + 1];
  return typeof value === 'string' && !value.startsWith('--') ? value : null;
}
function has(args, name) {
  return args.indexOf(name) >= 0;
}

function resolveCliConfig(args, env = process.env, provider = null) {
  const cliArgs = Array.isArray(args) ? args : [];
  const environment = env && typeof env === 'object' ? env : {};
  const environmentValue = (envNames) => {
    for (const name of envNames) {
      const candidate = environment[name];
      if (typeof candidate === 'string' && candidate.trim() !== '') return candidate;
    }
    return null;
  };
  const value = (option, providerField, envNames) => {
    const explicit = arg(cliArgs, option);
    if (explicit !== null) return explicit;
    if (providerField && provider && provider[providerField] !== null && provider[providerField] !== undefined) {
      return provider[providerField];
    }
    return environmentValue(envNames);
  };

  return {
    baseUrl: value('--base', 'baseUrl', ['API_PROBE_BASE_URL', 'OPENAI_BASE_URL']),
    apiKey: value('--key', null, ['API_PROBE_API_KEY', 'OPENAI_API_KEY']),
    protocol: value('--type', 'protocol', ['API_PROBE_PROTOCOL']),
    model: value('--model', 'defaultModel', ['API_PROBE_MODEL']),
  };
}

async function main() {
  const args = process.argv.slice(2);
  const providers = loadProviders();
  const asJson = has(args, '--json');
  const timeoutMs = arg(args, '--timeout') ?? process.env.API_PROBE_TIMEOUT_MS;

  if (args.length === 0 || has(args, '--help') || has(args, '-h')) {
    printHelp();
    return;
  }

  if (has(args, '--list')) {
    if (asJson) {
      console.log(JSON.stringify({ ok: true, providers }, null, 2));
      return;
    }
    console.log('可用的预设 provider:');
    for (const p of providers) {
      console.log('  ' + String(p.id).padEnd(18) + ' ' + String(p.name).padEnd(22) + ' [' + p.protocol + '] ' + p.baseUrl);
    }
    console.log('');
    console.log('自定义: 编辑 providers.json 添加任意第三方, 或用 --base/--key/--type 直接指定。');
    return;
  }

  if (has(args, '--serve')) {
    const port = Number(arg(args, '--port') || 8765);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      console.error('端口必须是 1-65535 之间的整数');
      process.exit(1);
    }
    startServer(port);
    return;
  }

  if (has(args, '--pro-test')) {
    const result = await runProTest({
      method: arg(args, '--method') || 'GET',
      url: arg(args, '--url') || '',
      headers: arg(args, '--headers') || {},
      body: arg(args, '--body') || null,
      apiKey: arg(args, '--key2') || '',
      model: arg(args, '--model2') || '',
      timeoutMs,
    });
    if (asJson) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      printResult(result);
    }
    process.exit(result.ok ? 0 : 1);
    return;
  }

  const providerId = arg(args, '--provider');
  let provider = null;
  if (providerId) {
    provider = providers.find(p => p.id === providerId);
    if (!provider) { console.error('未知 provider: ' + providerId + ' (用 --list 查看)'); process.exit(1); }
  }
  const providerNeedsKey = !(provider && provider.auth && provider.auth.type === 'none');
  const cliConfig = resolveCliConfig(args, process.env, provider);

  if (has(args, '--models')) {
    const base = cliConfig.baseUrl ?? (provider && provider.baseUrl);
    const key = cliConfig.apiKey ?? '';
    if (!base || (providerNeedsKey && !key)) { console.error('需要 --base 和 --key（或使用无认证 provider）'); process.exit(1); }
    const r = await fetchModelList({ baseUrl: base, apiKey: key, protocol: cliConfig.protocol ?? (provider && provider.protocol) ?? 'openai-chat', auth: provider && provider.auth, timeoutMs });
    if (asJson) {
      console.log(JSON.stringify(r, null, 2));
    } else if (r.ok) {
      console.log('✅ 获取到 ' + r.models.length + ' 个模型 (' + r.elapsedMs + 'ms):');
      r.models.forEach(m => console.log('  ' + m));
    } else {
      console.log('❌ ' + (r.errorMessage || r.classification.label));
    }
    process.exit(r.ok ? 0 : 1);
    return;
  }

  if (has(args, '--balance')) {
    const base = cliConfig.baseUrl ?? (provider && provider.baseUrl);
    const key = cliConfig.apiKey;
    if (!base || !key) { console.error('需要 --base 和 --key'); process.exit(1); }
    const r = await probeBalance({ baseUrl: base, apiKey: key, userId: arg(args, '--userId'), timeoutMs });
    if (asJson) {
      console.log(JSON.stringify(r, null, 2));
    } else {
      printBalance(r);
    }
    process.exit(r.ok ? 0 : 1);
    return;
  }

  if (has(args, '--batch')) {
    const base = cliConfig.baseUrl ?? (provider && provider.baseUrl);
    const key = cliConfig.apiKey ?? '';
    const modelsArg = arg(args, '--batch-models');
    if (!base || (providerNeedsKey && !key) || !modelsArg) { console.error('需要 --base、--batch-models 和必要的 --key'); process.exit(1); }
    const models = modelsArg.split(',').map(s => s.trim()).filter(Boolean);
    const type = cliConfig.protocol ?? (provider && provider.protocol) ?? 'auto';
    const r = await runBatchTest({ protocol: type, baseUrl: base, apiKey: key, models, auth: provider && provider.auth, timeoutMs });
    if (asJson) {
      console.log(JSON.stringify(r, null, 2));
    } else {
      console.log('\n批量测试结果 (' + r.results.length + ' 个):');
      for (const item of r.results) {
        const icon = item.ok ? '✅' : '❌';
        console.log('  ' + icon + ' ' + item.model + ' [' + item.protocol + '] HTTP ' + (item.status || '-') + ' · ' + item.elapsedMs + 'ms' + (item.errorMessage ? ' · ' + item.errorMessage : ''));
      }
    }
    process.exit(r.ok && r.results.every(item => item.ok) ? 0 : 1);
    return;
  }

  if (has(args, '--user-models')) {
    const base = cliConfig.baseUrl ?? (provider && provider.baseUrl);
    const key = cliConfig.apiKey;
    if (!base || !key) { console.error('需要 --base 和 --key'); process.exit(1); }
    const r = await fetchUserModels({ baseUrl: base, apiKey: key, timeoutMs });
    if (asJson) {
      console.log(JSON.stringify(r, null, 2));
    } else if (r.ok) {
      console.log('✅ 获取到 ' + r.models.length + ' 个模型 (来源: ' + r.source + '):');
      r.models.forEach(m => console.log('  ' + m));
    } else {
      console.log('❌ ' + (r.errorMessage || '获取失败'));
    }
    process.exit(r.ok ? 0 : 1);
    return;
  }

  const base = cliConfig.baseUrl ?? (provider && provider.baseUrl) ?? '';
  const key = cliConfig.apiKey ?? '';
  const type = cliConfig.protocol ?? (provider && provider.protocol) ?? 'auto';
  const model = cliConfig.model ?? (provider && provider.defaultModel) ?? '';
  const prompt = arg(args, '--prompt') || 'hi';

  if (!base || (providerNeedsKey && !key)) {
    console.error('需要 --base 和 --key (无认证 provider 可省略 --key)');
    process.exit(1);
  }

  const result = await runSimpleTest({ protocol: type, baseUrl: base, apiKey: key, model, prompt, auth: provider && provider.auth, timeoutMs });
  if (asJson) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    printResult(result);
  }
  process.exit(result.ok ? 0 : 1);
}

function printResult(r) {
  const c = r.classification || classifyStatus(r.status, r.isTimeout);
  const icon = c.level === 'ok' ? '✅' : c.level === 'warn' ? '⚠️' : '❌';
  console.log('');
  console.log(icon + ' [' + c.label + '] HTTP ' + (r.status || '-') + ' · ' + r.elapsedMs + 'ms');
  if (r.protocol) console.log('  协议: ' + r.protocol);
  if (r.url) console.log('  URL: ' + r.url);
  if (r.model) console.log('  模型: ' + r.model);
  if (r.content) console.log('  回复: ' + r.content.slice(0, 120));
  if (r.usage) console.log('  tokens: ' + JSON.stringify(r.usage));
  if (r.errorCode || r.errorType || r.errorMessage) {
    console.log('  报错码: ' + ((r.errorCode || '') + ' ' + (r.errorType || '')).trim());
    console.log('  报错: ' + String(r.errorMessage || '').slice(0, 300));
  }
  if (r.attempts && r.attempts.length) {
    console.log('  尝试路径:');
    for (const a of r.attempts) {
      console.log('    [' + a.protocol + '] ' + a.url + ' -> ' + a.status + ' ' + a.classification);
    }
  }
  console.log('');
}

// 打印余额结果
function printBalance(r) {
  const h = r.health || {};
  const healthIcon = h.status === 'healthy' ? '✅' : h.status === 'warning' ? '⚠️' : h.status === 'error' ? '❌' : '❓';
  console.log('');
  console.log(healthIcon + ' 余额查询 [' + (r.platform || '未知') + '] ' + (h.message || ''));
  if (r.ok) {
    if (r.balance !== null && r.balance !== undefined) console.log('  额度: ' + r.balance);
    if (r.used !== null && r.used !== undefined) console.log('  已用: ' + r.used);
    if (r.remaining !== null && r.remaining !== undefined) console.log('  剩余: ' + r.remaining);
    if (r.price !== null && r.price !== undefined) console.log('  价格: ' + r.price);
    if (r.tokenName) console.log('  Token: ' + r.tokenName);
    if (r.neverExpires) console.log('  到期: 永不过期');
    else if (r.expiresAt) console.log('  到期: ' + r.expiresAt);
  } else if (r.error) {
    console.log('  ' + (r.error.message || '查询失败'));
  }
  if (r.attempts && r.attempts.length) {
    console.log('  尝试路径:');
    for (const a of r.attempts) {
      console.log('    ' + a.path + ' -> ' + (a.status || '超时/网络'));
    }
  }
  console.log('');
}

// ============ 本地 HTTP 服务 ============
function startServer(port) {
  const publicDir = path.join(__dirname, 'public');
  const providers = loadProviders();
  const apiPaths = new Set(['/api/providers', '/api/test', '/api/pro-test', '/api/models', '/api/balance', '/api/batch-test', '/api/user-models']);
  const staticAssets = new Map([
    ['/assets/api-probe-logo.png', { file: 'assets/api-probe-logo.png', type: 'image/png' }],
    ['/assets/favicon-64.png', { file: 'assets/favicon-64.png', type: 'image/png' }],
    ['/assets/api-probe.ico', { file: 'assets/api-probe.ico', type: 'image/x-icon' }],
    ['/favicon.ico', { file: 'assets/api-probe.ico', type: 'image/x-icon' }],
  ]);
  let activeOperations = 0;

  const resolveProbeInput = (body) => {
    const b = body && typeof body === 'object' ? body : {};
    const providerId = typeof b.providerId === 'string' ? b.providerId.trim() : '';
    const provider = providerId ? providers.find(item => item.id === providerId) : null;
    if (providerId && !provider) {
      const error = new Error('未知 provider: ' + providerId);
      error.statusCode = 400;
      throw error;
    }
    return {
      baseUrl: b.baseUrl || (provider && provider.baseUrl) || '',
      protocol: b.protocol || (provider && provider.protocol) || 'auto',
      model: b.model || (provider && provider.defaultModel) || '',
      auth: provider && provider.auth,
    };
  };

  const resultStatus = (result) => {
    if (result && result.ok) return 200;
    const label = String(result?.classification?.label || '');
    if (/参数/.test(label)) return 400;
    if (/禁止/.test(label)) return 403;
    if (/过大/.test(label)) return 413;
    if (/超时|取消/.test(label)) return 504;
    const upstream = Number(result && result.status);
    if ([400, 401, 403, 404, 405, 409, 413, 415, 422, 429].includes(upstream)) return upstream;
    return upstream >= 500 && upstream <= 599 ? 502 : 422;
  };

  const server = http.createServer(async (req, res) => {
    const host = String(req.headers.host || '').toLowerCase();
    const origin = String(req.headers.origin || '');
    const fetchSite = String(req.headers['sec-fetch-site'] || '').toLowerCase();
    const localHost = /^(?:127\.0\.0\.1|localhost)(?::\d{1,5})?$/.test(host);
    let localOrigin = true;
    if (origin) {
      try {
        const parsedOrigin = new URL(origin);
        localOrigin = (parsedOrigin.protocol === 'http:' || parsedOrigin.protocol === 'https:') &&
          (parsedOrigin.hostname === '127.0.0.1' || parsedOrigin.hostname === 'localhost');
      } catch { localOrigin = false; }
    }
    if (!localHost || !localOrigin || fetchSite === 'cross-site') {
      res.writeHead(403, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      });
      res.end(JSON.stringify({ ok: false, error: '只允许从本机页面访问 API Probe' }));
      return;
    }
    let pathname;
    try {
      pathname = new URL(req.url, 'http://localhost:' + port).pathname;
    } catch {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ ok: false, error: '请求 URL 无效' }));
      return;
    }

    const readBody = () => new Promise((resolve, reject) => {
      const contentType = String(req.headers['content-type'] || '').toLowerCase();
      if (!contentType.startsWith('application/json')) {
        const error = new Error('API 请求必须使用 application/json');
        error.statusCode = 415;
        req.resume();
        reject(error);
        return;
      }
      const declaredLength = Number(req.headers['content-length']);
      if (Number.isFinite(declaredLength) && declaredLength > MAX_CLIENT_BODY_BYTES) {
        const error = new Error('请求体过大');
        error.statusCode = 413;
        req.resume();
        reject(error);
        return;
      }
      const chunks = [];
      let size = 0;
      let tooLarge = false;
      req.on('data', chunk => {
        if (tooLarge) return;
        size += chunk.length;
        if (size > MAX_CLIENT_BODY_BYTES) {
          tooLarge = true;
          const error = new Error('请求体过大');
          error.statusCode = 413;
          reject(error);
          return;
        }
        chunks.push(chunk);
      });
      req.on('end', () => {
        if (tooLarge) return;
        const data = Buffer.concat(chunks).toString('utf8');
        try { resolve(data ? JSON.parse(data) : {}); }
        catch {
          const error = new Error('请求体不是有效 JSON');
          error.statusCode = 400;
          reject(error);
        }
      });
      req.on('error', reject);
    });

    const sendJson = (obj, status) => {
      if (res.headersSent || res.writableEnded) return;
      let payload = JSON.stringify(obj);
      let finalStatus = status || 200;
      if (Buffer.byteLength(payload) > MAX_LOCAL_RESPONSE_BYTES) {
        payload = JSON.stringify({ ok: false, error: '本地响应过大，已拒绝返回' });
        finalStatus = 502;
      }
      res.writeHead(finalStatus, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      });
      res.end(payload);
    };

    const clientController = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) clientController.abort();
    });

    const countedOperation = pathname.startsWith('/api/') && pathname !== '/api/providers' && req.method === 'POST';
    if (countedOperation && activeOperations >= MAX_ACTIVE_LOCAL_OPERATIONS) {
      return sendJson({ ok: false, error: '同时运行的测试过多，请等待当前请求完成' }, 429);
    }
    if (countedOperation) activeOperations++;

    try {
      if (pathname === '/api/providers' && req.method === 'GET') {
        return sendJson({ ok: true, providers });
      }

      if (pathname === '/api/test' && req.method === 'POST') {
        const b = await readBody();
        const selected = resolveProbeInput(b);
        const r = await runSimpleTest({
          protocol: selected.protocol,
          baseUrl: selected.baseUrl,
          apiKey: b.apiKey || '',
          model: selected.model,
          prompt: b.prompt || 'hi',
          auth: selected.auth,
          timeoutMs: b.timeoutMs,
          signal: clientController.signal,
        });
        return sendJson(r, resultStatus(r));
      }

      if (pathname === '/api/pro-test' && req.method === 'POST') {
        const b = await readBody();
        const r = await runProTest({
          method: b.method || 'GET',
          url: b.url || '',
          headers: b.headers || {},
          body: (b.body === undefined || b.body === null) ? null : b.body,
          apiKey: b.apiKey || '',
          model: b.model || '',
          timeoutMs: b.timeoutMs,
          signal: clientController.signal,
        });
        return sendJson(r, resultStatus(r));
      }

      if (pathname === '/api/models' && req.method === 'POST') {
        const b = await readBody();
        const selected = resolveProbeInput(b);
        const r = await fetchModelList({ baseUrl: selected.baseUrl, apiKey: b.apiKey || '', protocol: selected.protocol, auth: selected.auth, timeoutMs: b.timeoutMs, signal: clientController.signal });
        return sendJson(r, resultStatus(r));
      }

      if (pathname === '/api/balance' && req.method === 'POST') {
        const b = await readBody();
        const r = await probeBalance({ baseUrl: b.baseUrl || '', apiKey: b.apiKey || '', userId: b.userId, timeoutMs: b.timeoutMs, signal: clientController.signal });
        return sendJson(r, resultStatus(r));
      }

      if (pathname === '/api/batch-test' && req.method === 'POST') {
        const b = await readBody();
        const selected = resolveProbeInput(b);
        const r = await runBatchTest({
          protocol: selected.protocol,
          baseUrl: selected.baseUrl,
          apiKey: b.apiKey || '',
          models: Array.isArray(b.models) ? b.models : [],
          prompt: b.prompt || 'hi',
          auth: selected.auth,
          timeoutMs: b.timeoutMs,
          signal: clientController.signal,
        });
        return sendJson(r, resultStatus(r));
      }

      if (pathname === '/api/user-models' && req.method === 'POST') {
        const b = await readBody();
        const r = await fetchUserModels({ baseUrl: b.baseUrl || '', apiKey: b.apiKey || '', timeoutMs: b.timeoutMs, signal: clientController.signal });
        return sendJson(r, resultStatus(r));
      }

      if (apiPaths.has(pathname)) {
        res.setHeader('Allow', pathname === '/api/providers' ? 'GET' : 'POST');
        return sendJson({ ok: false, error: '请求方法不允许' }, 405);
      }

      if (staticAssets.has(pathname)) {
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          res.setHeader('Allow', 'GET, HEAD');
          return sendJson({ ok: false, error: '请求方法不允许' }, 405);
        }
        const asset = staticAssets.get(pathname);
        const file = path.join(publicDir, asset.file);
        if (!fs.existsSync(file)) return sendJson({ ok: false, error: '静态资源缺失' }, 500);
        const stat = fs.statSync(file);
        res.writeHead(200, {
          'Content-Type': asset.type,
          'Content-Length': stat.size,
          'Cache-Control': 'public, max-age=3600',
          'X-Content-Type-Options': 'nosniff',
        });
        if (req.method === 'HEAD') return res.end();
        return fs.createReadStream(file).pipe(res);
      }

      if (pathname === '/' || pathname === '/index.html') {
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          res.setHeader('Allow', 'GET, HEAD');
          return sendJson({ ok: false, error: '请求方法不允许' }, 405);
        }
        const file = path.join(publicDir, 'index.html');
        if (fs.existsSync(file)) {
          const content = fs.readFileSync(file);
          res.writeHead(200, {
            'Content-Type': 'text/html; charset=utf-8',
            'Content-Length': content.length,
            'Cache-Control': 'no-store',
            'X-Content-Type-Options': 'nosniff',
            'X-Frame-Options': 'DENY',
            'Referrer-Policy': 'no-referrer',
            'Content-Security-Policy': "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
          });
          return res.end(req.method === 'HEAD' ? undefined : content);
        }
        return sendJson({ ok: false, error: '缺少 public/index.html' }, 500);
      }

      return sendJson({ ok: false, error: 'Not Found' }, 404);
    } catch (e) {
      return sendJson({ ok: false, error: e.message || '服务器错误' }, e.statusCode || 500);
    } finally {
      if (countedOperation) activeOperations--;
    }
  });

  server.requestTimeout = 15000;
  server.headersTimeout = 15000;
  server.keepAliveTimeout = 5000;
  server.maxHeadersCount = 100;
  server.maxRequestsPerSocket = 100;
  server.maxConnections = 32;

  server.on('error', (error) => {
    console.error('[错误] 本地服务启动失败:', error && error.message ? error.message : error);
    process.exitCode = 1;
  });

  server.listen(port, '127.0.0.1', () => {
    const address = server.address();
    const actualPort = address && typeof address === 'object' ? address.port : port;
    console.log('');
    console.log('✅ API Probe UI 已启动: http://127.0.0.1:' + actualPort);
    console.log('  按 Ctrl+C 停止');
    console.log('');
  });
  return server;
}

// 直接运行时
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  main().catch(e => { console.error(e); process.exit(1); });
}

// 导出核心函数(便于测试与复用)
export {
  loadProviders, buildAuthHeaders, buildRequest, sendRaw, extractResult, classifyStatus,
  maskSecret, sanitize, normBase, runSimpleTest, runProTest, extractByPath,
  fetchModelList, probeBalance, runBatchTest, fetchUserModels,
  numberField, stringField, normalizeExpiresAt, parseBalanceRecord, resolveCliConfig, startServer, main,
};
