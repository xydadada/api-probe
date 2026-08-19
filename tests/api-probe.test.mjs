import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import { once } from 'node:events';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  buildRequest,
  fetchModelList,
  probeBalance,
  runProTest,
  runSimpleTest,
  resolveCliConfig,
  sendRaw,
  startServer,
} from '../api-probe.mjs';

let server;
let apiServer;
let origin;
let apiOrigin;
let responseMode = 'valid';
let lastRequestHeaders = {};
let requestCount = 0;
let responseSecret = '';

before(async () => {
  server = http.createServer((req, res) => {
    requestCount++;
    lastRequestHeaders = req.headers;
    res.setHeader('Content-Type', 'application/json');
    if (responseMode === 'models-error') {
      res.statusCode = 503;
      res.end(JSON.stringify({ error: { message: 'temporary unavailable' } }));
      return;
    }
    if (responseMode === 'business-error') {
      res.end(JSON.stringify({ error: { code: 'bad_request', message: 'rejected' } }));
      return;
    }
    if (responseMode === 'large-response') {
      res.setHeader('Content-Type', 'text/plain');
      res.end('x'.repeat(4 * 1024 * 1024 + 1));
      return;
    }
    if (responseMode === 'redirect') {
      res.statusCode = 302;
      res.setHeader('Location', `${origin}/redirect-target`);
      res.end();
      return;
    }
    if (responseMode === 'invalid-json') {
      res.end('{broken-json');
      return;
    }
    if (responseMode === 'slow') {
      setTimeout(() => res.end(JSON.stringify({ choices: [{ message: { content: 'late' } }] })), 80);
      return;
    }
    if (responseMode === 'balance-secret') {
      res.end(JSON.stringify({ data: { name: responseSecret, total_granted: 10, total_used: 2 } }));
      return;
    }
    if (responseMode === 'ranked-errors') {
      res.statusCode = req.url.startsWith('/v1/') ? 401 : 404;
      res.end(JSON.stringify({ error: { message: res.statusCode === 401 ? 'invalid key' : 'missing route' } }));
      return;
    }
    res.end(JSON.stringify({
      model: 'test-model',
      choices: [{ message: { content: 'ok' } }],
      usage: { total_tokens: 2 },
    }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${server.address().port}`;
  apiServer = startServer(0);
  if (!apiServer.listening) await once(apiServer, 'listening');
  apiOrigin = `http://127.0.0.1:${apiServer.address().port}`;
});

after(async () => {
  if (apiServer) await new Promise(resolve => apiServer.close(resolve));
  if (server) await new Promise(resolve => server.close(resolve));
});

test('Gemini key uses a header and never appears in the URL', () => {
  const key = 'test-secret-key-1234';
  const request = buildRequest('gemini', 'https://example.invalid/v1beta', key, 'gemini-test', 'hi');
  assert.equal(request.url.includes(key), false);
  assert.equal(request.headers['x-goog-api-key'], key);
});

test('provider auth=none does not add a bearer header', () => {
  const request = buildRequest('openai-chat', origin, 'ignored-key', 'test-model', 'hi', { type: 'none' });
  assert.equal(Object.hasOwn(request.headers, 'Authorization'), false);
});

test('simple test accepts a valid response without returning the API key', async () => {
  responseMode = 'valid';
  const key = 'test-secret-key-5678';
  const result = await runSimpleTest({
    protocol: 'openai-chat',
    baseUrl: `${origin}/v1`,
    apiKey: key,
    model: 'test-model',
    prompt: 'hi',
  });
  assert.equal(result.ok, true);
  assert.equal(result.content, 'ok');
  assert.equal(JSON.stringify(result).includes(key), false);
  assert.equal(Object.hasOwn(result, 'secrets'), false);
});

test('HTTP 200 with an error object is not reported as success', async () => {
  responseMode = 'business-error';
  const result = await runSimpleTest({
    protocol: 'openai-chat',
    baseUrl: `${origin}/v1`,
    apiKey: 'throwaway-test-key',
    model: 'test-model',
    prompt: 'hi',
  });
  assert.equal(result.ok, false);
  assert.equal(result.errorMessage, 'rejected');
});

test('simple mode validates parameters before any network request', async () => {
  requestCount = 0;
  const invalidBase = await runSimpleTest({ protocol: 'openai-chat', baseUrl: 'file:///tmp/api', model: 'test-model' });
  const invalidProtocol = await runSimpleTest({ protocol: 'unknown', baseUrl: origin, model: 'test-model' });
  const missingModel = await runSimpleTest({ protocol: 'openai-chat', baseUrl: origin, model: '' });
  assert.equal(invalidBase.classification.label, '参数错误');
  assert.equal(invalidProtocol.classification.label, '参数错误');
  assert.equal(missingModel.classification.label, '参数错误');
  assert.equal(requestCount, 0);
});

test('credential-bearing probes do not follow redirects', async () => {
  responseMode = 'redirect';
  requestCount = 0;
  const result = await runSimpleTest({
    protocol: 'openai-chat', baseUrl: `${origin}/v1`, apiKey: 'redirect-test-key', model: 'test-model',
  });
  assert.equal(result.ok, false);
  assert.equal(result.status, 302);
  assert.equal(requestCount, 1);
});

test('the most informative failed attempt is returned', async () => {
  responseMode = 'ranked-errors';
  const result = await runSimpleTest({ protocol: 'openai-chat', baseUrl: origin, apiKey: 'bad-key', model: 'test-model' });
  assert.equal(result.ok, false);
  assert.equal(result.status, 401);
  assert.equal(result.errorMessage, 'invalid key');
});

test('invalid JSON and timeouts receive useful classifications', async () => {
  responseMode = 'invalid-json';
  const invalid = await runSimpleTest({ protocol: 'openai-chat', baseUrl: `${origin}/v1`, model: 'test-model' });
  assert.equal(invalid.ok, false);
  assert.match(invalid.errorMessage, /JSON/);

  responseMode = 'slow';
  const timedOut = await runSimpleTest({ protocol: 'openai-chat', baseUrl: `${origin}/v1`, model: 'test-model', timeoutMs: 10 });
  assert.equal(timedOut.ok, false);
  assert.equal(timedOut.classification.label, '超时');
});

test('balance results sanitize secrets from parsed and raw fields', async () => {
  responseMode = 'balance-secret';
  responseSecret = 'balance-secret-key-1234';
  const result = await probeBalance({ baseUrl: origin, apiKey: responseSecret });
  assert.equal(result.ok, true);
  assert.equal(JSON.stringify(result).includes(responseSecret), false);
});

test('model-list errors preserve the real upstream status', async () => {
  responseMode = 'models-error';
  const result = await fetchModelList({
    protocol: 'openai-chat',
    baseUrl: origin,
    apiKey: 'throwaway-test-key',
  });
  assert.equal(result.ok, false);
  assert.equal(result.status, 503);
});

test('professional mode rejects loopback targets before sending a request', async () => {
  const result = await runProTest({ method: 'GET', url: `${origin}/private` });
  assert.equal(result.ok, false);
  assert.match(String(result.errorMessage || result.error || ''), /内网|本机|loopback|不允许|安全/i);
});

test('outbound request and response size limits are enforced', async () => {
  const tooLargeRequest = await sendRaw(origin, 'POST', {}, 'x'.repeat(2 * 1024 * 1024 + 1));
  assert.equal(tooLargeRequest.ok, false);
  assert.equal(tooLargeRequest.isRequestTooLarge, true);

  responseMode = 'large-response';
  const tooLargeResponse = await runSimpleTest({
    protocol: 'openai-chat',
    baseUrl: `${origin}/v1`,
    apiKey: 'throwaway-test-key',
    model: 'test-model',
  });
  assert.equal(tooLargeResponse.ok, false);
  assert.match(String(tooLargeResponse.errorMessage), /大小限制/);
});

test('saved browser profiles do not persist API keys', () => {
  const html = fs.readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  const currentForm = html.match(/function currentForm\(\)\s*\{([\s\S]*?)\n\s*\}/)?.[1] || '';
  assert.equal(/apiKey\s*:/.test(currentForm), false);
});

test('frontend script compiles and every referenced element ID exists once', () => {
  const html = fs.readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  const script = html.match(/<script>([\s\S]*?)<\/script>/)?.[1];
  assert.ok(script, 'inline script should exist');
  assert.doesNotThrow(() => new Function(script));

  const ids = [...html.matchAll(/\bid="([^"]+)"/g)].map(match => match[1]);
  assert.equal(new Set(ids).size, ids.length, 'element IDs should be unique');
  const references = [...script.matchAll(/\$\('([^']+)'\)/g)].map(match => match[1]);
  const missing = [...new Set(references.filter(id => !ids.includes(id)))];
  assert.deepEqual(missing, []);
});

test('frontend branding assets exist and use valid image containers', () => {
  const html = fs.readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  const logo = fs.readFileSync(new URL('../public/assets/api-probe-logo.png', import.meta.url));
  const favicon = fs.readFileSync(new URL('../public/assets/favicon-64.png', import.meta.url));
  const icon = fs.readFileSync(new URL('../public/assets/api-probe.ico', import.meta.url));

  assert.ok(html.includes('/assets/api-probe-logo.png'));
  assert.ok(html.includes('/assets/favicon-64.png'));
  assert.ok(html.includes('/assets/api-probe.ico'));
  assert.deepEqual([...logo.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
  assert.deepEqual([...favicon.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
  assert.deepEqual([...icon.subarray(0, 4)], [0, 0, 1, 0]);
});

test('provider presets have unique IDs and supported protocol/auth values', () => {
  const root = JSON.parse(fs.readFileSync(new URL('../providers.json', import.meta.url), 'utf8'));
  assert.equal(root.version, 2);
  assert.ok(Array.isArray(root.providers));
  assert.ok(root.providers.length > 0);

  const ids = root.providers.map(provider => provider.id);
  assert.equal(new Set(ids).size, ids.length, 'provider IDs should be unique');
  const protocols = new Set(['openai-chat', 'openai-responses', 'anthropic', 'gemini', 'auto']);
  const authTypes = new Set(['bearer', 'x-api-key', 'api-key', 'x-goog-api-key', 'google-api-key', 'none', 'custom']);
  for (const provider of root.providers) {
    assert.ok(provider.id && provider.name, 'provider identity is required');
    assert.ok(provider.description, provider.id + ' description is required');
    assert.ok(provider.defaultModel, provider.id + ' defaultModel is required');
    assert.ok(provider.baseUrl, provider.id + ' baseUrl is required');
    assert.ok(protocols.has(provider.protocol), provider.id + ' protocol');
    assert.ok(provider.auth && authTypes.has(provider.auth.type), provider.id + ' auth');
    if (provider.auth.type === 'custom') assert.ok(Array.isArray(provider.auth.headers), provider.id + ' custom auth headers');
    const url = new URL(provider.baseUrl);
    assert.ok(url.protocol === 'http:' || url.protocol === 'https:', provider.id + ' URL protocol');
  }
});

test('provider presets contain no embedded credentials', () => {
  const root = JSON.parse(fs.readFileSync(new URL('../providers.json', import.meta.url), 'utf8'));

  const credentialKeys = /(^|[-_])(key|token|secret|password|cookie|authorization)$/i;
  const credentialPatterns = [
    /sk-[A-Za-z0-9_-]{12,}/,              // OpenAI-style API keys
    /gh[pousr]_[A-Za-z0-9_]{20,}/,        // GitHub tokens
    /AIza[0-9A-Za-z_-]{20,}/,             // Google API keys
    /xox[baprs]-[A-Za-z0-9-]{10,}/,       // Slack tokens
    /eyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}/, // JWTs
    /Bearer\s+[A-Za-z0-9._~+/-]{12,}/i,
  ];

  const walk = (value, path, insideHeaderMap) => {
    if (typeof value === 'string') {
      for (const pattern of credentialPatterns) {
        assert.equal(pattern.test(value), false, `${path} looks like a credential value`);
      }
      return;
    }
    if (Array.isArray(value)) {
      value.forEach((item, index) => walk(item, `${path}[${index}]`, insideHeaderMap));
      return;
    }
    if (value && typeof value === 'object') {
      for (const [key, child] of Object.entries(value)) {
        if (!insideHeaderMap) {
          assert.equal(credentialKeys.test(key), false, `${path}.${key} is a credential field`);
        }
        walk(child, `${path}.${key}`, key === 'headers');
      }
    }
  };

  walk(root, 'providers.json', false);
});

test('local server serves branded assets with correct types and HEAD support', async () => {
  const cases = [
    ['/assets/api-probe-logo.png', 'image/png', [137, 80, 78, 71]],
    ['/assets/favicon-64.png', 'image/png', [137, 80, 78, 71]],
    ['/assets/api-probe.ico', 'image/x-icon', [0, 0, 1, 0]],
    ['/favicon.ico', 'image/x-icon', [0, 0, 1, 0]],
  ];
  for (const [pathname, contentType, magic] of cases) {
    const response = await fetch(apiOrigin + pathname);
    assert.equal(response.status, 200, pathname);
    assert.equal(response.headers.get('content-type'), contentType);
    const bytes = new Uint8Array(await response.arrayBuffer());
    assert.deepEqual([...bytes.subarray(0, 4)], magic);

    const head = await fetch(apiOrigin + pathname, { method: 'HEAD' });
    assert.equal(head.status, 200, pathname + ' HEAD');
    assert.ok(Number(head.headers.get('content-length')) > 0);
    assert.equal((await head.arrayBuffer()).byteLength, 0);
  }
});

test('local page supports GET and HEAD but rejects state-changing methods', async () => {
  const page = await fetch(apiOrigin + '/');
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-type'), /^text\/html/);
  assert.match(await page.text(), /<title>API Probe/);

  const head = await fetch(apiOrigin + '/', { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.ok(Number(head.headers.get('content-length')) > 0);
  assert.equal((await head.arrayBuffer()).byteLength, 0);

  const post = await fetch(apiOrigin + '/', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
  });
  assert.equal(post.status, 405);
  assert.equal(post.headers.get('allow'), 'GET, HEAD');
});

test('local API applies provider auth and never echoes the key', async () => {
  responseMode = 'valid';
  lastRequestHeaders = {};
  const key = 'local-api-secret-key';
  const response = await fetch(`${apiOrigin}/api/test`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      providerId: 'ollama',
      baseUrl: `${origin}/v1`,
      model: 'test-model',
      apiKey: key,
    }),
  });
  const result = await response.json();
  assert.equal(response.status, 200);
  assert.equal(result.ok, true);
  assert.equal(Object.hasOwn(lastRequestHeaders, 'authorization'), false);
  assert.equal(JSON.stringify(result).includes(key), false);
});

test('local API uses non-2xx statuses for business failures', async () => {
  responseMode = 'business-error';
  const response = await fetch(`${apiOrigin}/api/test`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      protocol: 'openai-chat',
      baseUrl: `${origin}/v1`,
      model: 'test-model',
      apiKey: 'throwaway-test-key',
    }),
  });
  const result = await response.json();
  assert.equal(response.status, 422);
  assert.equal(result.ok, false);
});

test('local API rejects invalid JSON and unsupported content types', async () => {
  const invalidJson = await fetch(`${apiOrigin}/api/test`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{not-json',
  });
  assert.equal(invalidJson.status, 400);

  const wrongType = await fetch(`${apiOrigin}/api/test`, {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain' },
    body: '{}',
  });
  assert.equal(wrongType.status, 415);
});

test('local API rejects oversized request bodies', async () => {
  const response = await fetch(`${apiOrigin}/api/test`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ padding: 'x'.repeat(2 * 1024 * 1024) }),
  });
  assert.equal(response.status, 413);
});

test('local API rejects poisoned hosts, cross-site origins, and wrong methods', async () => {
  const parsed = new URL(apiOrigin);
  const poisonedStatus = await new Promise((resolve, reject) => {
    const request = http.request({
      host: '127.0.0.1', port: Number(parsed.port), path: '/api/providers', method: 'GET', headers: { Host: 'attacker.example' },
    }, response => { response.resume(); response.on('end', () => resolve(response.statusCode)); });
    request.on('error', reject);
    request.end();
  });
  assert.equal(poisonedStatus, 403);

  const crossSite = await fetch(`${apiOrigin}/api/providers`, { headers: { Origin: 'https://attacker.example' } });
  assert.equal(crossSite.status, 403);

  const wrongMethod = await fetch(`${apiOrigin}/api/providers`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  assert.equal(wrongMethod.status, 405);
  assert.equal(wrongMethod.headers.get('allow'), 'GET');
});

test('local API caps concurrent paid operations', async () => {
  responseMode = 'slow';
  const requests = Array.from({ length: 9 }, () => fetch(`${apiOrigin}/api/test`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ protocol: 'openai-chat', baseUrl: `${origin}/v1`, model: 'test-model' }),
  }));
  const responses = await Promise.all(requests);
  const statuses = responses.map(response => response.status);
  await Promise.all(responses.map(response => response.text()));
  assert.equal(statuses.filter(status => status === 429).length, 1);
  assert.equal(statuses.filter(status => status === 200).length, 8);
});

test('CLI JSON listing is parseable and invalid ports fail cleanly', () => {
  const cli = fileURLToPath(new URL('../api-probe.mjs', import.meta.url));
  const listing = spawnSync(process.execPath, [cli, '--list', '--json'], { encoding: 'utf8' });
  assert.equal(listing.status, 0);
  const parsed = JSON.parse(listing.stdout);
  assert.equal(parsed.ok, true);
  assert.equal(Array.isArray(parsed.providers), true);

  const invalidPort = spawnSync(process.execPath, [cli, '--serve', '--port', '0'], { encoding: 'utf8' });
  assert.equal(invalidPort.status, 1);
  assert.match(invalidPort.stderr, /端口/);
});

test('npm bin wrapper exposes the CLI help', () => {
  const wrapper = fileURLToPath(new URL('../bin/api-probe.js', import.meta.url));
  const result = spawnSync(process.execPath, [wrapper, '--help'], { encoding: 'utf8' });
  assert.equal(result.status, 0);
  assert.match(result.stdout, /API Probe/);
  assert.equal(result.stderr, '');
});

test('GitHub Action metadata exposes stable CI inputs and invokes the local CLI', () => {
  const metadata = fs.readFileSync(new URL('../action.yml', import.meta.url), 'utf8');
  assert.match(metadata, /^name: API Probe - LLM Endpoint Health Check$/m);
  assert.match(metadata, /^  timeout-ms:$/m);
  assert.match(metadata, /API_PROBE_TIMEOUT_MS: \$\{\{ inputs\.timeout-ms \}\}/);
  assert.match(metadata, /node "\$GITHUB_ACTION_PATH\/api-probe\.mjs"/);
  assert.match(metadata, /--timeout "\$API_PROBE_TIMEOUT_MS" --json/);
});

test('CLI configuration gives arguments priority over provider and environment variables', () => {
  const env = {
    API_PROBE_BASE_URL: 'https://api-probe.example/v1',
    OPENAI_BASE_URL: 'https://openai.example/v1',
    API_PROBE_API_KEY: 'api-probe-secret-key',
    OPENAI_API_KEY: 'openai-secret-key',
    API_PROBE_PROTOCOL: 'anthropic',
    API_PROBE_MODEL: 'api-probe-model',
  };
  const provider = {
    baseUrl: 'https://provider.example/v1',
    protocol: 'provider-protocol',
    defaultModel: 'provider-model',
    apiKey: 'provider-key-must-be-ignored',
  };

  assert.deepEqual(resolveCliConfig([], env, provider), {
    baseUrl: 'https://provider.example/v1',
    apiKey: 'api-probe-secret-key',
    protocol: 'provider-protocol',
    model: 'provider-model',
  });
  assert.deepEqual(resolveCliConfig([
    '--base', 'https://argument.example/v1',
    '--key', 'argument-secret-key',
    '--type', 'gemini',
    '--model', 'argument-model',
  ], env, provider), {
    baseUrl: 'https://argument.example/v1',
    apiKey: 'argument-secret-key',
    protocol: 'gemini',
    model: 'argument-model',
  });
  assert.deepEqual(resolveCliConfig([], {
    OPENAI_BASE_URL: 'https://openai-fallback.example/v1',
    OPENAI_API_KEY: 'openai-fallback-key',
  }, provider), {
    baseUrl: 'https://provider.example/v1',
    apiKey: 'openai-fallback-key',
    protocol: 'provider-protocol',
    model: 'provider-model',
  });
  assert.deepEqual(resolveCliConfig(['--base', '--key', 'actual-key'], {}, null), {
    baseUrl: null,
    apiKey: 'actual-key',
    protocol: null,
    model: null,
  });
});

test('CLI environment configuration works without network access and never prints API keys', () => {
  const cli = fileURLToPath(new URL('../api-probe.mjs', import.meta.url));
  const envKey = 'env-cli-secret-key-1234';
  const argumentKey = 'argument-cli-secret-key-5678';
  const env = {
    ...process.env,
    API_PROBE_BASE_URL: 'https://offline.invalid/v1',
    API_PROBE_API_KEY: envKey,
    API_PROBE_PROTOCOL: 'env-invalid-protocol',
    API_PROBE_MODEL: 'env-model',
    OPENAI_BASE_URL: 'https://openai-fallback.invalid/v1',
    OPENAI_API_KEY: 'openai-fallback-key',
  };

  const fromEnv = spawnSync(process.execPath, [cli, '--json'], { env, encoding: 'utf8' });
  const envOutput = `${fromEnv.stdout}\n${fromEnv.stderr}`;
  assert.equal(fromEnv.status, 1);
  assert.match(fromEnv.stdout, /env-invalid-protocol/);
  assert.equal(envOutput.includes(envKey), false);

  const fromArguments = spawnSync(process.execPath, [
    cli, '--json',
    '--base', 'https://argument.invalid/v1',
    '--key', argumentKey,
    '--type', 'argument-invalid-protocol',
    '--model', 'argument-model',
  ], { env, encoding: 'utf8' });
  const argumentOutput = `${fromArguments.stdout}\n${fromArguments.stderr}`;
  assert.equal(fromArguments.status, 1);
  assert.match(fromArguments.stdout, /argument-invalid-protocol/);
  assert.equal(argumentOutput.includes('env-invalid-protocol'), false);
  assert.equal(argumentOutput.includes(envKey), false);
  assert.equal(argumentOutput.includes(argumentKey), false);
});
