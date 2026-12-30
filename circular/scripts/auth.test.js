import { test } from 'node:test';
import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import worker from '../src/adapter.js';

const crypto = webcrypto;
const algorithm = {
  name: 'RSASSA-PKCS1-v1_5',
  modulusLength: 2048,
  publicExponent: new Uint8Array([1, 0, 1]),
  hash: 'SHA-256',
};
const keys = await crypto.subtle.generateKey(algorithm, true, ['sign', 'verify']);
const other = await crypto.subtle.generateKey(algorithm, true, ['sign', 'verify']);
const jwk = { ...await crypto.subtle.exportKey('jwk', keys.publicKey), kid: 'key', alg: 'RS256', use: 'sig' };
const team = 'example.cloudflareaccess.com';
const audience = 'circular-audience';
const config = { ACCESS_TEAM_DOMAIN: team, ACCESS_AUD: audience, OWNER_EMAIL: 'Owner@example.com' };
const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
async function token(claims = {}, key = keys.privateKey) {
  const payload = { iss: `https://${team}`, aud: [audience], email: 'owner@example.com', exp: Math.floor(Date.now() / 1000) + 300, ...claims };
  const data = `${encode({ alg: 'RS256', kid: 'key', typ: 'JWT' })}.${encode(payload)}`;
  const signature = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, new TextEncoder().encode(data));
  return `${data}.${Buffer.from(signature).toString('base64url')}`;
}
async function check(context, cases) {
  const failures = [];
  let certs = 0;
  context.mock.method(globalThis, 'fetch', async input => {
    const url = input instanceof Request ? input.url : String(input);
    assert.equal(url, `https://${team}/cdn-cgi/access/certs`);
    certs++;
    return Response.json({ keys: [jwk] });
  });
  for (const c of cases) {
    let touches = 0;
    let forwards = 0;
    const response = new Response('forwarded', { status: 201 });
    const stub = {
      fetch() {
        forwards++;
        return response;
      },
    };
    const namespace = {
      idFromName() {
        touches++;
        return 'id';
      },
      get() {
        touches++;
        return stub;
      },
    };
    const env = { ...c.env, CIRCULAR: namespace };
    const request = new Request(c.url ?? 'https://service.example/mcp', {
      method: c.method ?? 'POST',
      headers: c.jwt === undefined ? {} : { 'cf-access-jwt-assertion': c.jwt },
    });
    const result = await worker.fetch(request, env);
    const passed = c.allow
      ? result === response && forwards === 1 && touches === 2
      : (c.status === undefined ? [401, 403].includes(result.status) : result.status === c.status) && touches === 0 && forwards === 0;
    if (!passed) {
      const expected = c.allow ? 'DO response, 2 DO accesses, 1 forward' : `${c.status ?? '401/403'}, no DO access`;
      failures.push(`${c.name}: status=${result.status}, DO accesses=${touches}, forwards=${forwards}; expected ${expected}`);
    }
  }
  return { failures, certs };
}

test('AC3: valid assertion fetches certificates and forwards', async context => {
  const result = await check(context, [{ name: 'valid array audience', env: config, jwt: await token(), allow: true }]);
  if (!result.certs) result.failures.push('certificate endpoint was not requested');
  assert.deepEqual(result.failures, []);
});

test('redirected certificates are refused with Workers-compatible fetch options', async context => {
  const calls = [];
  let touches = 0;
  context.mock.method(globalThis, 'fetch', async (url, init) => {
    calls.push([url, init]);
    if (init?.redirect === 'error') throw new TypeError('unsupported redirect mode');
    return new Response(JSON.stringify({ keys: [jwk] }), {
      status: 302,
      headers: { Location: 'https://other.example/certs' },
    });
  });
  const namespace = {
    idFromName() { touches++; },
    get() { touches++; },
  };
  const request = new Request('https://service.example/mcp', {
    method: 'POST',
    headers: { 'cf-access-jwt-assertion': await token() },
  });
  const result = await worker.fetch(request, { ...config, CIRCULAR: namespace });
  assert.deepEqual(calls, [[`https://${team}/cdn-cgi/access/certs`, { redirect: 'manual' }]]);
  assert.equal(result.status, 403);
  assert.equal(touches, 0);
});

test('AC1: missing access configuration denies before routing', async context => {
  const jwt = await token();
  const cases = [
    { name: 'both absent', env: {}, jwt },
    { name: 'both empty', env: { ACCESS_TEAM_DOMAIN: '', ACCESS_AUD: '' }, jwt },
    { name: 'team absent', env: { ACCESS_AUD: audience }, jwt },
    { name: 'team empty', env: { ...config, ACCESS_TEAM_DOMAIN: '' }, jwt },
    { name: 'team empty on other path', env: { ...config, ACCESS_TEAM_DOMAIN: '' }, jwt, url: 'https://service.example/other' },
    { name: 'audience absent', env: { ACCESS_TEAM_DOMAIN: team }, jwt, method: 'GET' },
    { name: 'audience empty', env: { ...config, ACCESS_AUD: '' }, jwt },
  ];
  assert.deepEqual((await check(context, cases)).failures, []);
});

test('AC2: invalid assertions deny before Durable Object lookup', async context => {
  const cases = [
    { name: 'missing' },
    { name: 'malformed', jwt: 'not-a-jwt' },
    { name: 'wrong audience', jwt: await token({ aud: ['wrong'] }) },
    { name: 'wrong issuer', jwt: await token({ iss: 'https://wrong.example' }) },
    { name: 'expired', jwt: await token({ exp: 1 }) },
    { name: 'missing expiry', jwt: await token({ exp: undefined }) },
    { name: 'bad signature', jwt: await token({}, other.privateKey) },
  ].map(c => ({ ...c, env: config }));
  assert.deepEqual((await check(context, cases)).failures, []);
});

test('missing or whitespace-only owner email denies before Durable Object lookup', async context => {
  const jwt = await token();
  const cases = [
    { name: 'missing', env: { ACCESS_TEAM_DOMAIN: team, ACCESS_AUD: audience }, jwt, status: 403 },
    { name: 'whitespace', env: { ...config, OWNER_EMAIL: '   ' }, jwt, status: 403 },
  ];
  assert.deepEqual((await check(context, cases)).failures, []);
});

test('different email denies before Durable Object lookup', async context => {
  const cases = [{ name: 'different email', env: config, jwt: await token({ email: 'other@example.com' }), status: 403 }];
  assert.deepEqual((await check(context, cases)).failures, []);
});

test('absent email claim denies before Durable Object lookup', async context => {
  const cases = [{ name: 'absent email', env: config, jwt: await token({ email: undefined }), status: 403 }];
  assert.deepEqual((await check(context, cases)).failures, []);
});

test('AC4: bypass is restricted to explicitly flagged loopback', async context => {
  const cases = [
    { name: 'localhost', url: 'http://localhost/mcp', env: { LOCAL_ACCESS_BYPASS: '1' }, allow: true },
    { name: 'IPv4 loopback', url: 'http://127.0.0.1/mcp', env: { LOCAL_ACCESS_BYPASS: '1' }, allow: true },
    { name: 'no flag', url: 'http://localhost/mcp', env: {} },
    { name: 'false flag', url: 'http://127.0.0.1/mcp', env: { LOCAL_ACCESS_BYPASS: '0' } },
    { name: 'remote', url: 'https://service.example/mcp', env: { LOCAL_ACCESS_BYPASS: '1' } },
    { name: 'lookalike', url: 'https://localhost.example/mcp', env: { LOCAL_ACCESS_BYPASS: '1' } },
  ];
  const result = await check(context, cases);
  const wrangler = JSON.parse(await readFile(new URL('../wrangler.jsonc', import.meta.url), 'utf8'));
  if ('LOCAL_ACCESS_BYPASS' in (wrangler.vars ?? {})) result.failures.push('deployment config contains bypass');
  assert.deepEqual(result.failures, []);
});

for (const [method, path] of [['GET', '/'], ['HEAD', '/'], ['GET', '/style.css'], ['GET', '/script.js']]) {
  test(`unauthenticated ${method} ${path} forwards the original request to assets`, async () => {
    const request = new Request(`https://service.example${path}`, { method });
    const response = new Response('asset');
    let forwarded;
    const env = {
      ASSETS: { fetch(input) { forwarded = input; return response; } },
      get CIRCULAR() { throw new Error('CIRCULAR touched'); },
      get ATTACHMENTS() { throw new Error('ATTACHMENTS touched'); },
    };
    assert.equal(await worker.fetch(request, env), response, `${method} ${path}`);
    assert.equal(forwarded, request, `${method} ${path}`);
  });
}

test('unauthenticated MCP and non-read requests deny before accessing bindings', async () => {
  for (const [method, path] of [['GET', '/mcp'], ['POST', '/mcp'], ['HEAD', '/mcp'], ['GET', '/mcp/other'], ['POST', '/'], ['PUT', '/index.html'], ['DELETE', '/']]) {
    const env = {
      get ASSETS() { throw new Error('ASSETS touched'); },
      get CIRCULAR() { throw new Error('CIRCULAR touched'); },
      get ATTACHMENTS() { throw new Error('ATTACHMENTS touched'); },
    };
    const response = await worker.fetch(new Request(`https://service.example${path}`, { method }), env);
    assert.equal(response.status, 403, `${method} ${path}`);
  }
});

test('missing assets binding denies static reads', async () => {
  const env = {
    get CIRCULAR() { throw new Error('CIRCULAR touched'); },
    get ATTACHMENTS() { throw new Error('ATTACHMENTS touched'); },
  };
  const response = await worker.fetch(new Request('https://service.example/'), env);
  assert.equal(response.status, 403);
});

test('the Durable Object gets the verified caller and never a caller the client sent', async context => {
  context.mock.method(globalThis, 'fetch', async () => Response.json({ keys: [jwk] }));
  const fake = encodeURIComponent(JSON.stringify({ type: 'user', name: 'mallory@example.com' }));
  const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  const forward = async (url, env, headers) => {
    const forwarded = [];
    const namespace = {
      idFromName: () => 'id',
      get: () => ({ fetch(request) { forwarded.push(request); return new Response('forwarded', { status: 201 }); } }),
    };
    const request = new Request(url, { method: 'POST', headers: { 'X-Circular-Caller': fake, ...headers }, body });
    const response = await worker.fetch(request, { ...env, CIRCULAR: namespace });
    assert.equal(response.status, 201);
    assert.equal(forwarded.length, 1);
    assert.equal(forwarded[0].method, 'POST');
    assert.equal(await forwarded[0].text(), body);
    return forwarded[0].headers.get('X-Circular-Caller');
  };
  const jwt = await token({ email: ' Owner@Example.COM ' });
  const signed = await forward('https://service.example/mcp', config, { 'cf-access-jwt-assertion': jwt });
  assert.deepEqual(JSON.parse(decodeURIComponent(signed)), { type: 'user', name: 'owner@example.com' });
  const bypass = { ...config, LOCAL_ACCESS_BYPASS: '1' };
  assert.equal(await forward('http://localhost/mcp', bypass, {}), null);
  assert.equal(await forward('http://127.0.0.1/mcp', bypass, { 'cf-access-jwt-assertion': jwt }), null);
});

test('a service token is forwarded as the token caller and any other identity is refused', async context => {
  const serviceToken = { email: undefined, sub: '', common_name: 'scout.access' };
  const past = Math.floor(Date.now() / 1000) - 10;
  const env = { ...config, OWNER_EMAIL: '  Owner@Example.COM ' };
  const identities = [
    ['both claims with the owner email', { common_name: 'scout.access' }],
    ['both claims with another email', { common_name: 'scout.access', email: 'other@example.com' }],
    ['neither claim', { email: undefined }],
    ['both claims empty', { email: '', common_name: '' }],
    ['empty common_name alone', { email: undefined, common_name: '' }],
    ['blank common_name', { ...serviceToken, common_name: '   ' }],
    ['numeric common_name', { ...serviceToken, common_name: 5 }],
    ['array common_name', { ...serviceToken, common_name: ['scout.access'] }],
    ['null common_name', { ...serviceToken, common_name: null }],
    ['null email with common_name', { ...serviceToken, email: null }],
    ['numeric email with common_name', { ...serviceToken, email: 5 }],
    ['blank email with common_name', { ...serviceToken, email: '   ' }],
    ['numeric common_name with owner email', { common_name: 5 }],
    ['blank common_name with owner email', { common_name: '   ' }],
    ['wrong audience', { ...serviceToken, aud: ['wrong'] }],
    ['wrong issuer', { ...serviceToken, iss: 'https://wrong.example' }],
    ['expired', { ...serviceToken, exp: past }],
    ['not yet valid', { ...serviceToken, nbf: past + 600 }],
  ];
  const cases = await Promise.all(identities.map(async ([name, claims]) => ({ name, env, jwt: await token(claims), status: 403 })));
  cases.push({ name: 'bad signature', env, jwt: await token(serviceToken, other.privateKey), status: 403 });
  const jwt = await token(serviceToken);
  cases.push({ name: 'OWNER_EMAIL missing', env: { ACCESS_TEAM_DOMAIN: team, ACCESS_AUD: audience }, jwt, status: 403 });
  cases.push({ name: 'OWNER_EMAIL blank', env: { ...config, OWNER_EMAIL: '   ' }, jwt, status: 403 });
  const { failures } = await check(context, cases);

  const fake = encodeURIComponent(JSON.stringify({ type: 'user', name: 'owner@example.com' }));
  const forwardedCaller = async claims => {
    let header;
    const namespace = {
      idFromName: () => 'id',
      get: () => ({ fetch(request) { header = request.headers.get('X-Circular-Caller'); return new Response('forwarded', { status: 201 }); } }),
    };
    const request = new Request('https://service.example/mcp', {
      method: 'POST',
      headers: { 'X-Circular-Caller': fake, 'cf-access-jwt-assertion': await token(claims) },
    });
    const response = await worker.fetch(request, { ...env, CIRCULAR: namespace });
    return response.status === 201 ? JSON.parse(decodeURIComponent(header)) : response.status;
  };
  const service = { type: 'token', client_id: 'scout.access', owner: 'owner@example.com' };
  const user = { type: 'user', name: 'owner@example.com' };
  for (const [name, claims, expected] of [
    ['service token without email', serviceToken, service],
    ['service token with empty email', { ...serviceToken, email: '' }, service],
    ['owner with empty common_name', { common_name: '' }, user],
  ]) {
    const actual = await forwardedCaller(claims);
    if (!isDeepStrictEqual(actual, expected)) failures.push(`${name}: got ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`);
  }
  assert.deepEqual(failures, []);
});
