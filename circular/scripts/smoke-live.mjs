#!/usr/bin/env node
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { parseArgs } from 'node:util';

const USAGE = `Usage: npm run test:smoke:live -- [options]

Smoke-tests a deployed or local Circular MCP server.

Without --url, requests go through the mcptools gateway upstream "circular",
using its stored login. With --url, the script speaks HTTP to that endpoint.

  --url <url>               MCP endpoint, such as http://127.0.0.1:8787/mcp
  --header "Name: value"    extra request header for --url; repeatable
  --local-bypass            skip the 401 check; loopback targets only
  --expected-version <v>    expected server version (default: package.json)
  --concurrency <n>         parallel calls per burst (default 20)
  --rounds <n>              number of bursts (default 1)
  --json                    print the summary as JSON
  --help                    show this text`;

const REQUEST_TIMEOUT_MS = 30000;
const WARMUP_CALLS = 3;
const SEQUENTIAL_CALLS = 10;
const PROTOCOL_VERSION = '2025-06-18';
const INITIALIZE = {
  protocolVersion: PROTOCOL_VERSION,
  capabilities: {},
  clientInfo: { name: 'circular-smoke', version: '0' },
};

const shape = (required = [], optional = []) => ({ required: required.sort(), optional: optional.sort() });
const EXPECTED_TOOLS = {
  create_team: shape(['key', 'name']),
  list_teams: shape([], ['after']),
  get_team: shape(['key']),
  update_team: shape(['key', 'name']),
  create_ticket: shape(['team', 'title'], ['description', 'project', 'ticket_type', 'priority', 'due_date', 'score', 'parent']),
  get_ticket: shape(['number']),
  update_ticket: shape(['number'], ['title', 'description', 'status', 'project', 'ticket_type', 'priority', 'due_date', 'score', 'parent']),
  list_tickets: shape([], ['team', 'project', 'ticket_type', 'status', 'priority', 'due_before', 'due_after', 'sort', 'after', 'parent', 'query', 'ready', 'open']),
  create_project: shape(['key', 'name'], ['description']),
  get_project: shape(['key']),
  update_project: shape(['key'], ['name', 'description']),
  list_projects: shape([], ['after']),
  create_ticket_type: shape(['name']),
  list_history: shape([], ['ticket', 'team', 'project', 'ticket_type', 'persona', 'after']),
  read_ledger: shape([], ['after']),
  list_ticket_types: shape([], ['after']),
  rename_ticket_type: shape(['name', 'new_name']),
  delete_ticket_type: shape(['name']),
  create_document: shape(['title'], ['body', 'project', 'ticket']),
  get_document: shape(['id'], ['offset', 'limit']),
  update_document: shape(['id'], ['title', 'body', 'append']),
  list_documents: shape([], ['project', 'ticket', 'after']),
  delete_document: shape(['id']),
  add_comment: shape(['ticket', 'body']),
  edit_comment: shape(['id', 'body']),
  delete_comment: shape(['id']),
  list_comments: shape(['ticket'], ['after']),
  add_blocker: shape(['ticket', 'blocker']),
  remove_blocker: shape(['ticket', 'blocker']),
  list_blockers: shape(['ticket']),
  completion_graph: shape(['ticket'], ['after']),
  attach_file: shape(['ticket', 'filename', 'content_base64'], ['content_type']),
  list_attachments: shape(['ticket'], ['after']),
  get_attachment: shape(['id']),
  delete_attachment: shape(['id']),
  register_persona: shape(['name', 'type', 'permission', 'client_id']),
  list_personas: shape([], ['after']),
  revoke_persona: shape(['name']),
};

function expect(condition, message) {
  if (!condition) throw new Error(message);
}

function positiveInteger(flag, value) {
  const number = Number(value);
  expect(Number.isSafeInteger(number) && number > 0, `${flag} needs a positive integer`);
  return number;
}

function parseHeaders(lines) {
  const headers = new Headers();
  for (const line of lines) {
    const colon = line.indexOf(':');
    try {
      expect(colon > 0, 'no colon');
      headers.append(line.slice(0, colon).trim(), line.slice(colon + 1).trim());
    } catch {
      throw new Error('--header needs the form "Name: value"');
    }
  }
  return headers;
}

async function parseOptions() {
  const { values } = parseArgs({
    options: {
      url: { type: 'string' },
      header: { type: 'string', multiple: true, default: [] },
      'local-bypass': { type: 'boolean', default: false },
      'expected-version': { type: 'string' },
      concurrency: { type: 'string', default: '20' },
      rounds: { type: 'string', default: '1' },
      json: { type: 'boolean', default: false },
      help: { type: 'boolean', default: false },
    },
  });
  if (values.help) return null;
  expect(values.url || values.header.length === 0, '--header needs --url');
  const manifest = await readFile(new URL('../package.json', import.meta.url), 'utf8');
  const url = new URL(values.url ?? await gatewayUrl());
  const loopback = url.hostname === '127.0.0.1' || url.hostname === 'localhost';
  expect(!values['local-bypass'] || loopback, '--local-bypass is only for loopback targets');
  return {
    url,
    direct: values.url !== undefined,
    headers: parseHeaders(values.header),
    localBypass: values['local-bypass'],
    expectedVersion: values['expected-version'] ?? JSON.parse(manifest).version,
    concurrency: positiveInteger('--concurrency', values.concurrency),
    rounds: positiveInteger('--rounds', values.rounds),
    json: values.json,
  };
}

async function gatewayUrl() {
  const path = execFileSync('mcptools', ['config', 'path'], { encoding: 'utf8' }).trim();
  const config = await readFile(path, 'utf8');
  const block = config.split('[[gateway.upstreams]]').find(part => /^\s*prefix\s*=\s*"circular"/m.test(part));
  const url = block?.match(/^\s*url\s*=\s*"([^"]+)"/m)?.[1];
  expect(url, 'mcptools has no gateway upstream "circular" with a url; use --url');
  return url;
}

function post(url, headers, method, params) {
  const merged = new Headers(headers);
  merged.set('content-type', 'application/json');
  merged.set('accept', 'application/json, text/event-stream');
  return fetch(url, {
    method: 'POST',
    headers: merged,
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    redirect: 'manual',
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
}

function unwrap(reply) {
  expect(!reply.error, `JSON-RPC error ${reply.error?.code}: ${reply.error?.message}`);
  expect(reply.result, 'reply has no result');
  return reply.result;
}

function toolOutcome(result) {
  return {
    isError: result.isError === true,
    text: result.content?.[0]?.text ?? '',
    data: result.structuredContent,
  };
}

function httpClient({ url, headers }) {
  const request = async (method, params) => {
    const response = await post(url, headers, method, params);
    const body = await response.text();
    expect(response.status === 200, `HTTP ${response.status} from ${method}`);
    return unwrap(JSON.parse(body));
  };
  return {
    async serverInfo() {
      return (await request('initialize', INITIALIZE)).serverInfo;
    },
    async tools() {
      const { tools } = await request('tools/list', {});
      return Object.fromEntries(tools.map(({ name, inputSchema }) => {
        const required = inputSchema.required ?? [];
        const optional = Object.keys(inputSchema.properties ?? {}).filter(key => !required.includes(key));
        return [name, shape([...required], optional)];
      }));
    },
    async call(name, args) {
      return toolOutcome(await request('tools/call', { name, arguments: args }));
    },
    close() {},
  };
}

async function gatewayClient() {
  const child = spawn('mcptools', ['mcp', 'stdio'], { detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
  const pending = new Map();
  let skipped = false;
  let dead = null;
  let lastId = 0;
  const die = reason => {
    dead ??= new Error(reason);
    for (const { reject } of pending.values()) reject(dead);
    pending.clear();
  };
  child.on('error', () => die('could not start mcptools'));
  child.on('exit', () => die('mcptools bridge exited'));
  child.stdin.on('error', () => die('mcptools bridge closed its input'));
  createInterface({ input: child.stderr }).on('line', line => {
    skipped ||= line.includes('skipping upstream circular');
  });
  createInterface({ input: child.stdout }).on('line', line => {
    let reply;
    try {
      reply = JSON.parse(line);
    } catch {
      return;
    }
    pending.get(reply.id)?.resolve(reply);
  });
  const send = message => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
  const request = (method, params) => new Promise((resolve, reject) => {
    if (dead) return reject(dead);
    const id = ++lastId;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`timed out on ${method}`));
    }, REQUEST_TIMEOUT_MS);
    pending.set(id, {
      resolve: reply => {
        clearTimeout(timer);
        pending.delete(id);
        resolve(reply);
      },
      reject: error => {
        clearTimeout(timer);
        reject(error);
      },
    });
    send({ id, method, params });
  }).then(unwrap);
  const close = () => {
    child.stdin.end();
    child.kill();
  };
  try {
    await request('initialize', INITIALIZE);
    send({ method: 'notifications/initialized' });
  } catch (error) {
    close();
    throw error;
  }
  const meta = async (name, args) => toolOutcome(await request('tools/call', { name, arguments: args }));
  const reachable = () => expect(!skipped, 'mcptools cannot reach circular; try: mcptools gateway login circular');
  return {
    serverInfo: null,
    async tools() {
      reachable();
      const outcome = await meta('find_tools', { domain: 'circular' });
      expect(!outcome.isError, outcome.text);
      const { tools } = outcome.data ?? JSON.parse(outcome.text);
      return Object.fromEntries(tools.map(({ name, declaration }) => {
        const body = declaration.match(/interface \w+Input \{([\s\S]*?)\n?\}/)?.[1] ?? '';
        const fields = [...body.matchAll(/^\s*(\w+)(\??):/gm)];
        return [
          name.replace(/^circular_/, ''),
          shape(
            fields.filter(field => !field[2]).map(field => field[1]),
            fields.filter(field => field[2]).map(field => field[1]),
          ),
        ];
      }));
    },
    async call(name, args) {
      reachable();
      return meta('call_tool', { name: `circular_${name}`, input: args, allowWrites: true });
    },
    close,
  };
}

async function succeed(client, name, args) {
  const outcome = await client.call(name, args);
  expect(!outcome.isError, `${name} failed: ${outcome.text}`);
  return outcome.data ?? JSON.parse(outcome.text);
}

async function refuse(client, name, args, reason) {
  const outcome = await client.call(name, args);
  expect(outcome.isError, `${name} accepted invalid input`);
  expect(reason.test(outcome.text), `${name} refused with an unexpected message: ${outcome.text}`);
}

async function ticketTypes(client) {
  const names = [];
  let after;
  do {
    const page = await succeed(client, 'list_ticket_types', after === undefined ? {} : { after });
    names.push(...page.types);
    after = page.after;
  } while (after !== undefined);
  return names;
}

function latencyStats(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  const at = fraction => sorted[Math.max(0, Math.ceil(fraction * sorted.length) - 1)];
  const round = value => value === undefined ? null : Math.round(value * 10) / 10;
  return { min: round(sorted[0]), p50: round(at(0.5)), p95: round(at(0.95)), max: round(sorted.at(-1)) };
}

async function stress(client, { concurrency, rounds }) {
  const phases = { warmup: [], sequential: [], concurrent: [] };
  const errors = [];
  let calls = 0;
  const timed = async phase => {
    calls++;
    const start = performance.now();
    try {
      await succeed(client, 'list_teams', {});
      phases[phase].push(performance.now() - start);
    } catch (error) {
      errors.push(error.cause?.code ? `${error.message} (${error.cause.code})` : error.message);
    }
  };
  for (let i = 0; i < WARMUP_CALLS; i++) await timed('warmup');
  for (let i = 0; i < SEQUENTIAL_CALLS; i++) await timed('sequential');
  for (let i = 0; i < rounds; i++) {
    await Promise.all(Array.from({ length: concurrency }, () => timed('concurrent')));
  }
  return {
    calls,
    errorCount: errors.length,
    errors: [...new Set(errors)].slice(0, 5),
    latencyMs: Object.fromEntries(Object.entries(phases).map(([phase, samples]) => [phase, latencyStats(samples)])),
  };
}

async function crud(client, check, interrupted) {
  const name = `Smoke-${Date.now()}-${randomBytes(2).toString('hex')}`;
  const renamed = `${name}-r`;
  const own = type => type === '' || type.toLowerCase().startsWith(name.toLowerCase());
  const proceed = () => expect(!interrupted(), 'interrupted');
  let before;
  try {
    await check('crud: create, rename, list', async () => {
      proceed();
      await succeed(client, 'create_ticket_type', { name });
      proceed();
      await succeed(client, 'rename_ticket_type', { name, new_name: renamed });
      before = await ticketTypes(client);
      expect(before.includes(renamed), `${renamed} is missing after rename`);
      expect(!before.includes(name), `${name} is still listed after rename`);
    });
    await check('invalid input is refused with zero writes', async () => {
      proceed();
      expect(before, 'skipped because create or rename failed');
      const existing = before.find(type => !own(type));
      await refuse(client, 'create_ticket_type', { name: '' }, /must not be blank/);
      await refuse(client, 'create_ticket_type', { name: name.padEnd(51, 'x') }, /at most 50 characters/);
      await refuse(client, 'create_ticket_type', { name: renamed.toUpperCase() }, /already exists/);
      await refuse(client, 'create_ticket_type', {}, /need a string name|missing|required/i);
      if (existing) await refuse(client, 'rename_ticket_type', { name: renamed, new_name: existing }, /already exists/);
      await refuse(client, 'delete_ticket_type', { name: `${name}-absent` }, /does not exist/);
      const after = await ticketTypes(client);
      expect(JSON.stringify(after) === JSON.stringify(before), 'ticket types changed after refused calls');
    });
    await check('crud: delete and confirm absent', async () => {
      proceed();
      await succeed(client, 'delete_ticket_type', { name: renamed });
      expect(!(await ticketTypes(client)).includes(renamed), `${renamed} is still listed after delete`);
    });
  } finally {
    await check(`cleanup: no ${name} types remain`, async () => {
      let failure;
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          for (const type of (await ticketTypes(client)).filter(own)) {
            await succeed(client, 'delete_ticket_type', { name: type });
          }
          const left = (await ticketTypes(client)).filter(own);
          expect(left.length === 0, `left behind: ${left.join(', ')}`);
          return;
        } catch (error) {
          failure = error;
        }
      }
      throw new Error(`delete any ${name}* ticket type by hand: ${failure.message}`);
    });
  }
}

async function run(options) {
  const checks = [];
  const record = (name, status, detail) => checks.push({ name, status, ...(detail && { detail }) });
  const check = async (name, body) => {
    try {
      record(name, 'pass', await body());
    } catch (error) {
      record(name, 'fail', error.cause?.code ? `${error.message} (${error.cause.code})` : error.message);
    }
  };
  let interrupted = false;
  const interrupt = () => { interrupted = true; };
  process.on('SIGINT', interrupt);
  process.on('SIGTERM', interrupt);

  if (options.localBypass) {
    record('unauthenticated POST is refused with 401', 'skip', '--local-bypass');
  } else {
    await check('unauthenticated POST is refused with 401', async () => {
      const response = await post(options.url, {}, 'initialize', INITIALIZE);
      await response.body?.cancel();
      expect(response.status === 401, `HTTP ${response.status}`);
    });
  }

  let client;
  let latency;
  await check('connect', async () => {
    client = options.direct ? httpClient(options) : await gatewayClient();
  });
  if (client) {
    try {
      if (client.serverInfo) {
        await check(`initialize reports circular ${options.expectedVersion}`, async () => {
          const info = await client.serverInfo();
          expect(info?.name === 'circular' && info?.version === options.expectedVersion, `got ${info?.name} ${info?.version}`);
        });
      } else {
        record(`initialize reports circular ${options.expectedVersion}`, 'skip', 'VERSION NOT VERIFIED: mcptools hides serverInfo; use --url with --header');
      }
      await check('tools/list matches expected tools and parameters', async () => {
        const actual = await client.tools();
        const names = [...new Set([...Object.keys(EXPECTED_TOOLS), ...Object.keys(actual)])];
        const wrong = names.filter(name => JSON.stringify(actual[name]) !== JSON.stringify(EXPECTED_TOOLS[name]));
        expect(wrong.length === 0, `mismatched tools: ${wrong.join(', ')}`);
      });
      await check('latency and stress', async () => {
        latency = await stress(client, options);
        expect(latency.errorCount === 0, `${latency.errorCount} of ${latency.calls} calls failed: ${latency.errors.join('; ')}`);
      });
      await crud(client, check, () => interrupted);
    } finally {
      client.close();
    }
  }
  return {
    ok: !interrupted && checks.every(({ status }) => status !== 'fail'),
    target: `${options.url.origin}${options.url.pathname}`,
    transport: options.direct ? 'http' : 'mcptools',
    checks,
    latency,
  };
}

function report({ ok, target, transport, checks, latency }) {
  const lines = [`Circular smoke test: ${target} via ${transport}`];
  for (const { name, status, detail } of checks) {
    lines.push(`${status.toUpperCase()}  ${name}${detail ? ` (${detail})` : ''}`);
  }
  if (latency) {
    for (const [phase, { min, p50, p95, max }] of Object.entries(latency.latencyMs)) {
      lines.push(`${phase}: min=${min} p50=${p50} p95=${p95} max=${max} ms`);
    }
    lines.push(`calls=${latency.calls} errors=${latency.errorCount}`);
  }
  lines.push(ok ? 'RESULT: PASS' : 'RESULT: FAIL');
  return lines.join('\n');
}

try {
  const options = await parseOptions();
  if (options) {
    const summary = await run(options);
    console.log(options.json ? JSON.stringify(summary, null, 2) : report(summary));
    process.exitCode = summary.ok ? 0 : 1;
  } else {
    console.log(USAGE);
  }
} catch (error) {
  console.error(`smoke-live: ${error.message}`);
  process.exitCode = 2;
}
