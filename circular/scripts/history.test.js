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
  const fault = { historyInsert: false, allowed: 0, hits: 0 };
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
      if (fault.historyInsert && /insert\b[\s\S]*\bledger\b/i.test(statement) && fault.allowed-- <= 0) {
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
  const callAsUser = async (name, args) => {
    const response = await durableObject.fetch(new Request('http://localhost/mcp', {
      method: 'POST',
      headers: { 'X-Circular-Caller': encodeURIComponent(JSON.stringify({ type: 'user', name: 'owner@example.com' })) },
      body: JSON.stringify(request(name, args)),
    }));
    return response.json();
  };
  const everyTable = () => {
    const tables = database.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all();
    return Object.fromEntries(tables.map(({ name }) => [name, database.prepare(`SELECT * FROM "${name}"`).all()]));
  };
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
      const page = await succeed('list_history', { ticket: 'BLD-1', after });
      found.push(...page.entries.map(({ action, comment, attachment }) => [action, comment ?? attachment].filter(Boolean).join(' ')));
      after = page.after;
    } while (after);
    return found;
  };
  const openTicket = async () => {
    await succeed('create_team', { key: 'BLD', name: 'Builders' });
    await succeed('create_ticket', { team: 'BLD', title: 'Original' });
  };
  return { database, everyTable, callAsUser, bucket, fault, send, request, call, succeed, refused, history, openTicket };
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

async function changesAreUndone(circular, changes, allowances = [0]) {
  const { fault, everyTable, call, refused } = circular;
  for (const [name, args, run = call] of changes) {
    const before = everyTable();
    for (const allowed of allowances) {
      Object.assign(fault, { historyInsert: true, allowed, hits: 0 });
      refused(await run(name, args));
      assert.equal(fault.hits, 1, name);
      assert.deepEqual(everyTable(), before, name);
    }
    fault.historyInsert = false;
    const reply = await run(name, args);
    assert.equal(reply.result?.isError ?? false, false, JSON.stringify(reply).slice(0, 300));
    assert.ok(everyTable().ledger.length > before.ledger.length, name);
  }
}

test('a team change that cannot be recorded is undone', async () => {
  const circular = setup();
  await circular.succeed('list_ticket_types', {});
  await changesAreUndone(circular, [
    ['create_team', { key: 'BLD', name: 'Builders' }],
    ['update_team', { key: 'BLD', name: 'Makers' }],
  ]);
});

test('a project change that cannot be recorded is undone', async () => {
  const circular = setup();
  await circular.succeed('list_ticket_types', {});
  await changesAreUndone(circular, [
    ['create_project', { key: 'site', name: 'Site', description: 'Public pages' }],
    ['update_project', { key: 'site', name: 'Website', description: 'All pages' }],
  ]);
});

test('a project document change that cannot be recorded is undone', async () => {
  const circular = setup();
  await circular.succeed('create_project', { key: 'site', name: 'Site' });
  await changesAreUndone(circular, [
    ['create_document', { project: 'site', title: 'Plan', body: 'First' }],
    ['update_document', { id: 'DOC-1', title: 'Final plan', body: ' and second', append: true }],
    ['delete_document', { id: 'DOC-1' }],
  ]);
});

test('a ticket type change that cannot be recorded is undone', async () => {
  const circular = setup();
  await circular.succeed('list_ticket_types', {});
  await changesAreUndone(circular, [
    ['create_ticket_type', { name: 'Chore' }],
    ['rename_ticket_type', { name: 'Chore', new_name: 'Upkeep' }],
    ['delete_ticket_type', { name: 'Upkeep' }],
  ]);
});

test('a ticket type rename that fails after its first entry is undone everywhere', async () => {
  const circular = setup();
  await circular.openTicket();
  await circular.succeed('update_ticket', { number: 'BLD-1', ticket_type: 'Bug' });
  await circular.succeed('create_ticket', { team: 'BLD', title: 'Second', ticket_type: 'Bug' });
  await changesAreUndone(circular, [['rename_ticket_type', { name: 'Bug', new_name: 'Defect' }]], [1, 2]);
});

test('a persona change that cannot be recorded is undone', async () => {
  const circular = setup();
  await circular.succeed('list_ticket_types', {});
  const scout = { name: 'Scout', type: 'agent', permission: 'read-write', client_id: 'scout.access' };
  await changesAreUndone(circular, [
    ['register_persona', scout, circular.callAsUser],
    ['revoke_persona', { name: 'Scout' }, circular.callAsUser],
  ]);
});

test('a ticket change that cannot be recorded leaves every table as it was', async () => {
  const circular = setup();
  await circular.openTicket();
  await circular.succeed('create_ticket', { team: 'BLD', title: 'Blocker' });
  await changesAreUndone(circular, [
    ['create_ticket', { team: 'BLD', title: 'Third' }],
    ['update_ticket', { number: 'BLD-1', title: 'Changed', description: 'More' }],
    ['add_blocker', { ticket: 'BLD-1', blocker: 'BLD-2' }],
    ['remove_blocker', { ticket: 'BLD-1', blocker: 'BLD-2' }],
    ['add_comment', { ticket: 'BLD-1', body: 'First' }],
    ['edit_comment', { id: 'CMT-1', body: 'Second' }],
    ['delete_comment', { id: 'CMT-1' }],
    ['create_document', { ticket: 'BLD-1', title: 'Plan', body: 'First' }],
    ['update_document', { id: 'DOC-1', body: 'Second' }],
    ['delete_document', { id: 'DOC-1' }],
    ['attach_file', upload()],
    ['delete_attachment', { id: 'ATT-1' }],
  ]);
});

const FORGERIES = [
  "UPDATE ledger SET action = 'forged'",
  'DELETE FROM ledger',
  "INSERT OR REPLACE INTO ledger SELECT position, change, version, entity, key, at, author_type, author_name, granted_by, 'forged', detail FROM ledger LIMIT 1",
  "UPDATE ledger_text SET chunk = 'forged'",
  'DELETE FROM ledger_text',
  "INSERT OR REPLACE INTO ledger_text SELECT position, name, part, 'forged' FROM ledger_text LIMIT 1",
];

async function historyCannotChange({ database, everyTable, succeed }) {
  await succeed('update_ticket', { number: 'BLD-1', description: 'Recorded' });
  const { ledger, ledger_text: texts } = everyTable();
  assert.ok(ledger.length > 0 && texts.length > 0);
  const outcomes = FORGERIES.map(statement => {
    try {
      database.exec(statement);
      return `${statement}: accepted`;
    } catch (error) {
      return `${statement}: ${error.errcode === 1811 ? 'refused' : error.message}`;
    }
  });
  assert.deepEqual(outcomes, FORGERIES.map(statement => `${statement}: refused`));
  assert.deepEqual(everyTable().ledger, ledger);
  assert.deepEqual(everyTable().ledger_text, texts);
  await succeed('update_ticket', { number: 'BLD-1', title: 'Later' });
  const later = everyTable().ledger;
  assert.deepEqual(later.slice(0, ledger.length), ledger);
  assert.equal(later.length, ledger.length + 1);
}

test('the database refuses to change history', async () => {
  const circular = setup();
  await circular.openTicket();
  await historyCannotChange(circular);
});

test('the database refuses to change history after an upgrade from a version without a ledger', async () => {
  const circular = setup();
  await circular.openTicket();
  for (const name of Object.keys(circular.everyTable()).filter(name => name.startsWith('ledger'))) {
    circular.database.exec(`DROP TABLE ${name}`);
  }
  await historyCannotChange(circular);
});

test('text search and comment lists look comments up by ticket instead of scanning them all', async () => {
  const { database, succeed, openTicket } = setup();
  await openTicket();
  await succeed('add_comment', { ticket: 'BLD-1', body: 'needle' });
  const ran = new Set();
  const prepare = database.prepare.bind(database);
  database.prepare = statement => {
    ran.add(statement);
    return prepare(statement);
  };
  assert.equal((await succeed('list_tickets', { query: 'needle' })).tickets.length, 1);
  assert.equal((await succeed('list_comments', { ticket: 'BLD-1' })).comments.length, 1);
  database.prepare = prepare;
  const steps = [...ran]
    .filter(statement => statement.startsWith('SELECT') && statement.includes('FROM comments'))
    .flatMap(statement => prepare(`EXPLAIN QUERY PLAN ${statement}`).all().map(step => step.detail))
    .filter(detail => /\bcomments\b/.test(detail));
  assert.ok(steps.length > 0);
  assert.deepEqual(steps.filter(detail => detail.startsWith('SCAN')), []);
});
