import { test } from 'node:test';
import assert from 'node:assert/strict';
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

function setup() {
  const database = new DatabaseSync(':memory:');
  const objects = new Map();
  const fault = { historyInsert: false, hits: 0 };
  const bucket = {
    async put(key, value) {
      objects.set(key, new Uint8Array(await new Response(value).arrayBuffer()));
    },
    async delete(key) {
      objects.delete(key);
    },
  };
  const sql = {
    exec(statement, ...params) {
      if (fault.historyInsert && /insert\b[\s\S]*\bticket_history\b/i.test(statement)) {
        fault.hits++;
        throw new Error('forced history failure');
      }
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
  env.CIRCULAR = { idFromName: name => name, get: () => durableObject };
  const send = async (message, headers = {}) => {
    const response = await worker.fetch(new Request('http://localhost/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(message),
    }), env);
    return response.json();
  };
  const request = (name, args) => ({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
  const call = (name, args) => send(request(name, args));
  const succeed = async (name, args) => {
    const reply = await call(name, args);
    assert.equal(reply.result?.isError ?? false, false, `${name}: ${JSON.stringify(reply).slice(0, 300)}`);
    assert.ok(reply.result, `${name}: ${JSON.stringify(reply).slice(0, 300)}`);
    return reply.result.structuredContent;
  };
  const refused = reply => assert.equal(reply.result?.isError, true, JSON.stringify(reply).slice(0, 300));
  const history = async () => {
    const found = [];
    let after;
    do {
      const page = await succeed('list_ticket_history', { ticket: 'BLD-1', after });
      found.push(...page.entries.map(({ action, comment, attachment }) => [action, comment ?? attachment].filter(Boolean).join(' ')));
      after = page.after;
    } while (after);
    return found;
  };
  const openTicket = async () => {
    await succeed('create_team', { key: 'BLD', name: 'Builders' });
    await succeed('create_ticket', { team: 'BLD', title: 'Original' });
  };
  return { bucket, fault, send, request, call, succeed, refused, history, openTicket };
}

const upload = () => ({ ticket: 'BLD-1', filename: 'data.txt', content_base64: Buffer.from('data').toString('base64') });

test('a ticket change whose history cannot be saved is refused and undone', async () => {
  const { fault, call, succeed, refused, history, openTicket } = setup();
  await openTicket();
  fault.historyInsert = true;
  refused(await call('update_ticket', { number: 'BLD-1', title: 'Changed' }));
  assert.ok(fault.hits > 0);
  fault.historyInsert = false;
  assert.equal((await succeed('get_ticket', { number: 'BLD-1' })).title, 'Original');
  assert.deepEqual(await history(), ['created']);
  await succeed('update_ticket', { number: 'BLD-1', title: 'Changed' });
  assert.deepEqual(await history(), ['created', 'changed']);
});

test('a new ticket or comment whose history cannot be saved is refused and undone', async () => {
  const { fault, call, succeed, refused, history, openTicket } = setup();
  await openTicket();
  fault.historyInsert = true;
  refused(await call('create_ticket', { team: 'BLD', title: 'Lost' }));
  refused(await call('add_comment', { ticket: 'BLD-1', body: 'Lost' }));
  fault.historyInsert = false;
  assert.deepEqual((await succeed('list_tickets', {})).tickets.map(ticket => ticket.number), ['BLD-1']);
  assert.deepEqual((await succeed('list_comments', { ticket: 'BLD-1' })).comments, []);
  assert.equal((await succeed('create_ticket', { team: 'BLD', title: 'Kept' })).number, 'BLD-2');
  await succeed('add_comment', { ticket: 'BLD-1', body: 'Kept' });
  assert.deepEqual(await history(), ['created', 'comment_added CMT-1']);
});

test('a failed upload leaves added and removed entries and earlier entries survive', async () => {
  const { bucket, call, succeed, history, openTicket } = setup();
  await openTicket();
  await succeed('add_comment', { ticket: 'BLD-1', body: 'Before' });
  await succeed('attach_file', upload());
  const put = bucket.put;
  let attempts = 0;
  bucket.put = async () => {
    attempts++;
    throw new Error('R2 unavailable');
  };
  const reply = await call('attach_file', upload());
  assert.equal(attempts, 1);
  assert.equal(reply.result?.isError, true);
  assert.deepEqual((await succeed('list_attachments', { ticket: 'BLD-1' })).attachments.map(found => found.id), ['ATT-1']);
  const earlier = ['created', 'comment_added CMT-1', 'attachment_added ATT-1'];
  const discarded = [...earlier, 'attachment_added ATT-2', 'attachment_deleted ATT-2'];
  assert.deepEqual(await history(), discarded);
  bucket.put = put;
  const { id } = await succeed('attach_file', upload());
  assert.deepEqual(await history(), [...discarded, `attachment_added ${id}`]);
});

test('a client cannot erase the added entry of an attachment', async () => {
  const { send, request, succeed, history, openTicket } = setup();
  await openTicket();
  const claims = { undo: true, undo_upload: true, upload_failed: true, compensate: true };
  const headers = { 'x-circular-undo': '1', 'x-circular-upload-failed': '1', 'x-circular-caller': JSON.stringify(claims) };
  const attempts = [
    id => [request('delete_attachment', { id, ...claims })],
    id => [{ ...request('delete_attachment', { id }), ...claims }],
    id => {
      const message = request('delete_attachment', { id });
      return [{ ...message, params: { ...message.params, ...claims, _meta: claims } }];
    },
    id => [request('delete_attachment', { id }), headers],
  ];
  const expected = ['created'];
  for (const attempt of attempts) {
    const { id } = await succeed('attach_file', upload());
    const reply = await send(...attempt(id));
    expected.push(`attachment_added ${id}`);
    if (reply.result && !reply.result.isError) expected.push(`attachment_deleted ${id}`);
    assert.deepEqual(await history(), expected);
  }
});
