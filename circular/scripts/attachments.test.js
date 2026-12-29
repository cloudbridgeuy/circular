import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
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

const MEBIBYTE = 1024 * 1024;

function setup() {
  const database = new DatabaseSync(':memory:');
  const objects = new Map();
  const touches = { durableObject: 0, r2: 0, puts: 0 };
  const bucket = {
    async put(key, value) {
      touches.r2++;
      touches.puts++;
      objects.set(key, new Uint8Array(await new Response(value).arrayBuffer()));
    },
    async get(key) {
      touches.r2++;
      const stored = objects.get(key);
      if (!stored) return null;
      return {
        size: stored.length,
        body: new Response(stored.slice()).body,
        arrayBuffer: async () => stored.slice().buffer,
        bytes: async () => stored.slice(),
      };
    },
    async delete(key) {
      touches.r2++;
      objects.delete(key);
    },
  };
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
  const env = { LOCAL_ACCESS_BYPASS: '1', ATTACHMENTS: bucket };
  const durableObject = new Circular({ storage }, env);
  env.CIRCULAR = {
    idFromName: name => name,
    get() {
      touches.durableObject++;
      return durableObject;
    },
  };
  const post = (name, args, url = 'http://localhost/mcp') => worker.fetch(new Request(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  }), env);
  const call = async (name, args) => {
    const response = await post(name, args);
    const reply = await response.json();
    return { status: response.status, ...reply };
  };
  const succeed = async (name, args) => {
    const reply = await call(name, args);
    assert.equal(reply.result?.isError ?? false, false, `${name}: ${JSON.stringify(reply).slice(0, 300)}`);
    assert.ok(reply.result, `${name}: ${JSON.stringify(reply).slice(0, 300)}`);
    return reply.result.structuredContent;
  };
  const refuse = async (name, args, message) => {
    const reply = await call(name, args);
    assert.equal(reply.result?.isError, true, `${name}: ${JSON.stringify(reply).slice(0, 300)}`);
    assert.match(JSON.stringify(reply.result), message);
  };
  const storedRows = () => database
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('attachments', 'attachment_seq')")
    .all()
    .reduce((total, { name }) => total + database.prepare(`SELECT COUNT(*) AS count FROM ${name}`).get().count, 0);
  const openTicket = async () => {
    await succeed('create_team', { key: 'BLD', name: 'Builders' });
    await succeed('create_ticket', { team: 'BLD', title: 'Attach' });
  };
  return { objects, touches, bucket, post, call, succeed, refuse, storedRows, openTicket };
}

const upload = (bytes, extra = {}) => ({
  ticket: 'BLD-1',
  filename: 'data.bin',
  content_base64: Buffer.from(bytes).toString('base64'),
  ...extra,
});
const digest = bytes => createHash('sha256').update(bytes).digest('hex');

test('binary content survives the round trip byte for byte', async () => {
  const { objects, succeed, openTicket } = setup();
  await openTicket();
  const bytes = Buffer.concat([Buffer.from([0, 255, 0, 128, 10, 13]), Buffer.from(Array.from({ length: 256 }, (_, i) => i)), randomBytes(MEBIBYTE)]);
  const attached = await succeed('attach_file', upload(bytes, { size: 1, sha256: '0'.repeat(64) }));
  assert.equal(attached.id, 'ATT-1');
  assert.equal(attached.key, 'tickets/BLD-1/ATT-1');
  assert.equal(attached.size, bytes.length);
  assert.equal(attached.sha256, digest(bytes));
  assert.equal(attached.content_base64, undefined);
  assert.ok(Buffer.from(objects.get(attached.key)).equals(bytes));
  const listed = await succeed('list_attachments', { ticket: 'BLD-1' });
  assert.deepEqual(listed.attachments, [attached]);
  const read = await succeed('get_attachment', { id: 'ATT-1' });
  assert.ok(Buffer.from(read.content_base64, 'base64').equals(bytes));
  assert.equal(digest(Buffer.from(read.content_base64, 'base64')), read.sha256);
});

test('oversize and invalid uploads write nothing and other requests keep the 64 KiB limit', async () => {
  const { touches, succeed, refuse, post, storedRows, openTicket } = setup();
  await openTicket();
  await refuse('attach_file', upload(Buffer.alloc(5 * MEBIBYTE + 1)), /5 MiB/);
  for (const content_base64 of ['not base64!', 'QQ', 'QQ=A', 'Q===']) {
    await refuse('attach_file', { ...upload([]), content_base64 }, /base64/);
  }
  assert.equal((await post('attach_file', upload(Buffer.alloc(6 * MEBIBYTE)))).status, 413);
  assert.equal((await post('create_team', { key: 'OPS', name: 'x'.repeat(65536) })).status, 413);
  assert.equal((await post('add_comment', { ticket: 'BLD-1', body: 'attach_file'.repeat(6000) })).status, 413);
  assert.equal(touches.puts, 0);
  assert.equal(storedRows(), 0);
  const largest = await succeed('attach_file', upload(Buffer.alloc(5 * MEBIBYTE)));
  assert.equal(largest.id, 'ATT-1');
  assert.equal(largest.size, 5 * MEBIBYTE);
});

test('deleting an attachment removes its R2 object and it can no longer be read', async () => {
  const { objects, succeed, refuse, openTicket } = setup();
  await openTicket();
  const { id, key } = await succeed('attach_file', upload(Buffer.from('gone soon')));
  assert.ok(objects.has(key));
  await succeed('delete_attachment', { id });
  assert.equal(objects.has(key), false);
  await refuse('get_attachment', { id }, /attachment ATT-1 does not exist/);
});

test('a failed R2 put leaves no attachment behind', async () => {
  const { bucket, call, succeed, openTicket } = setup();
  await openTicket();
  let attempts = 0;
  bucket.put = async () => {
    attempts++;
    throw new Error('R2 unavailable');
  };
  const reply = await call('attach_file', upload(Buffer.from('lost')));
  assert.equal(attempts, 1);
  assert.ok(reply.error || reply.result?.isError);
  assert.deepEqual((await succeed('list_attachments', { ticket: 'BLD-1' })).attachments, []);
});

test('an unauthenticated attachment request is refused before the Durable Object or R2', async () => {
  const { touches, post } = setup();
  for (const [name, args] of [['attach_file', upload([1])], ['get_attachment', { id: 'ATT-1' }], ['delete_attachment', { id: 'ATT-1' }]]) {
    assert.equal((await post(name, args, 'https://circular.example/mcp')).status, 403);
  }
  assert.equal(touches.durableObject, 0);
  assert.equal(touches.r2, 0);
});
