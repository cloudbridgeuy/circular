import { test } from 'node:test';
import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { DatabaseSync } from 'node:sqlite';

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'cloudflare:workers') return { url: specifier, shortCircuit: true };
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === 'cloudflare:workers') {
      const source = 'export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }';
      return { format: 'module', source, shortCircuit: true };
    }
    if (url.endsWith('.wasm')) {
      const encoded = readFileSync(new URL(url)).toString('base64');
      const source = `export default new WebAssembly.Module(Buffer.from('${encoded}', 'base64'));`;
      return { format: 'module', source, shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});

const { default: worker, Circular } = await import('../src/worker.js');

const algorithm = {
  name: 'RSASSA-PKCS1-v1_5',
  modulusLength: 2048,
  publicExponent: new Uint8Array([1, 0, 1]),
  hash: 'SHA-256',
};
const keys = await webcrypto.subtle.generateKey(algorithm, true, ['sign', 'verify']);
const jwk = { ...await webcrypto.subtle.exportKey('jwk', keys.publicKey), kid: 'key', alg: 'RS256', use: 'sig' };
const team = 'example.cloudflareaccess.com';
const audience = 'circular-audience';
const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');

async function token(identity = { email: 'Owner@Example.com' }) {
  const payload = { iss: `https://${team}`, aud: [audience], ...identity, exp: Math.floor(Date.now() / 1000) + 300 };
  const data = `${encode({ alg: 'RS256', kid: 'key', typ: 'JWT' })}.${encode(payload)}`;
  const signature = await webcrypto.subtle.sign('RSASSA-PKCS1-v1_5', keys.privateKey, new TextEncoder().encode(data));
  return `${data}.${Buffer.from(signature).toString('base64url')}`;
}

function setup() {
  const database = new DatabaseSync(':memory:');
  const sql = {
    exec(statement, ...params) {
      const prepared = database.prepare(statement);
      prepared.setReturnArrays(true);
      const rows = prepared.all(...params);
      return { raw: () => ({ toArray: () => rows }) };
    },
  };
  const storage = {
    sql,
    transactionSync(run) {
      database.exec('BEGIN');
      try {
        const result = run();
        database.exec('COMMIT');
        return result;
      } catch (error) {
        database.exec('ROLLBACK');
        throw error;
      }
    },
  };
  const env = { ACCESS_TEAM_DOMAIN: team, ACCESS_AUD: audience, OWNER_EMAIL: 'owner@example.com' };
  const durableObject = new Circular({ storage }, env);
  env.CIRCULAR = { idFromName: name => name, get: () => durableObject };
  return env;
}

test('a signed login is recorded as the comment author whatever identity the client sends', async context => {
  context.mock.method(globalThis, 'fetch', async () => Response.json({ keys: [jwk] }));
  const env = setup();
  const jwt = await token();
  const fake = { type: 'user', name: 'mallory@example.com' };
  const succeed = async (name, args) => {
    const response = await worker.fetch(new Request('https://service.example/mcp', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'cf-access-jwt-assertion': jwt,
        'X-Circular-Caller': encodeURIComponent(JSON.stringify(fake)),
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    }), env);
    assert.equal(response.status, 200, name);
    const reply = await response.json();
    assert.ok(reply.result, `${name}: ${JSON.stringify(reply).slice(0, 300)}`);
    assert.equal(reply.result.isError ?? false, false, `${name}: ${JSON.stringify(reply).slice(0, 300)}`);
    return reply.result.structuredContent;
  };
  await succeed('create_team', { key: 'BLD', name: 'Builders' });
  await succeed('create_ticket', { team: 'BLD', title: 'Sign' });
  await succeed('add_comment', { ticket: 'BLD-1', body: 'Signed', author: fake });
  const { comments } = await succeed('list_comments', { ticket: 'BLD-1' });
  assert.deepEqual(comments.map(comment => comment.body), ['Signed']);
  assert.deepEqual(comments[0].author, { type: 'user', name: 'owner@example.com' });
});

test('a registered service token comments as its persona until the owner revokes it', async context => {
  context.mock.method(globalThis, 'fetch', async () => Response.json({ keys: [jwk] }));
  const env = setup();
  const owner = await token();
  const service = await token({ common_name: 'scribe.access', sub: '' });
  const send = async (jwt, name, args) => {
    const response = await worker.fetch(new Request('https://service.example/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'cf-access-jwt-assertion': jwt },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    }), env);
    assert.equal(response.status, 200, name);
    return response.json();
  };
  const succeed = async (jwt, name, args) => {
    const reply = await send(jwt, name, args);
    assert.equal(reply.result?.isError ?? false, false, `${name}: ${JSON.stringify(reply).slice(0, 300)}`);
    return reply.result.structuredContent;
  };
  await succeed(owner, 'create_team', { key: 'BLD', name: 'Builders' });
  await succeed(owner, 'create_ticket', { team: 'BLD', title: 'Sign' });
  await succeed(owner, 'register_persona', { name: 'Scribe', type: 'agent', permission: 'read-write', client_id: 'scribe.access' });
  const added = await succeed(service, 'add_comment', { ticket: 'BLD-1', body: 'From the persona' });
  assert.deepEqual(added.author, { type: 'agent', name: 'Scribe' });
  await succeed(owner, 'revoke_persona', { name: 'Scribe' });
  const refused = await send(service, 'add_comment', { ticket: 'BLD-1', body: 'After revocation' });
  assert.equal(refused.result, undefined);
  assert.equal(refused.error?.message, 'this service token has no access');
  const { comments } = await succeed(owner, 'list_comments', { ticket: 'BLD-1' });
  assert.deepEqual(comments.map(comment => comment.body), ['From the persona']);
});
