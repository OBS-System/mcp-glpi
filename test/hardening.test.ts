/**
 * Hardening for unattended AI use: tool allowlist, private-by-default
 * entries, API path and redirect guards, filtered session, strict read-only.
 */

import { strict as assert } from 'node:assert';
import { createServer, type RequestListener } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, mock, test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { ConfigError } from '../src/config.js';
import { GlpiClient } from '../src/glpi-client.js';
import { GlpiHttp } from '../src/http.js';
import { ALL_TOOLS, createMcpServer, parseServerOptions } from '../src/server.js';
import { RESOURCES, RESOURCE_TEMPLATES } from '../src/resources.js';

const realFetch = global.fetch;
afterEach(() => {
  global.fetch = realFetch;
});

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });

interface Call {
  method: string;
  path: string;
  body?: { input: Record<string, unknown> };
}

function fakeGlpi(answer: (path: string) => unknown = () => ({ id: 1 })): Call[] {
  const calls: Call[] = [];
  // @ts-expect-error overriding global fetch
  global.fetch = mock.fn(async (url: string, init?: RequestInit) => {
    const path = new URL(url).pathname.replace(/^\/apirest\.php\//, '');
    if (path === 'initSession') return json({ session_token: 's' });
    calls.push({ method: init?.method ?? 'GET', path, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    return json(answer(path));
  });
  return calls;
}

async function connect(env: Record<string, string> = {}) {
  const glpi = new GlpiClient({ url: 'https://glpi.test', userToken: 'u', maxRetries: 0 });
  const server = createMcpServer({ client: glpi, options: parseServerOptions(env) });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test', version: '0' });
  await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
  const call = async (name: string, args: Record<string, unknown>) =>
    (await client.callTool({ name, arguments: args })) as CallToolResult;
  return { client, call, close: () => client.close() };
}

const textOf = (r: CallToolResult) => (r.content[0] as { text: string }).text;

// ---- GLPI_ALLOWED_TOOLS --------------------------------------------------------

test('GLPI_ALLOWED_TOOLS registers only the named tools, core and v3 aliases included', async () => {
  const calls = fakeGlpi();
  const { client, close } = await connect({ GLPI_ALLOWED_TOOLS: 'glpi_get_ticket, glpi_add_followup' });
  assert.deepEqual((await client.listTools()).tools.map((t) => t.name).sort(), ['glpi_add_followup', 'glpi_get_ticket']);
  for (const [name, args] of [
    ['glpi_delete_ticket', { id: 1 }],
    ['glpi_search_v2', { itemtype: 'User' }],
    ['glpi_delete_computer', { id: 1, force: true }],
  ] as const) {
    await assert.rejects(client.callTool({ name, arguments: args }), /GLPI_ALLOWED_TOOLS/, name);
  }
  assert.equal(calls.length, 0);
  await close();
});

test('GLPI_ALLOWED_TOOLS narrows the other filters, never widens them', async () => {
  const { client, close } = await connect({
    GLPI_ALLOWED_TOOLS: 'glpi_get_ticket,glpi_add_followup,glpi_get_user',
    GLPI_READ_ONLY: '1',
    GLPI_TOOLSETS: 'tickets',
  });
  assert.deepEqual((await client.listTools()).tools.map((t) => t.name), ['glpi_get_ticket']);
  await close();
});

test('GLPI_ALLOWED_TOOLS also closes the resources', async () => {
  const uris = async (allowed: string) => {
    const { client, close } = await connect({ GLPI_ALLOWED_TOOLS: allowed });
    const fixed = (await client.listResources()).resources.map((r) => r.uri);
    const templates = (await client.listResourceTemplates()).resourceTemplates.map((t) => t.uriTemplate);
    await close();
    return [...fixed, ...templates].sort();
  };
  assert.deepEqual(await uris('glpi_add_followup'), []);
  assert.deepEqual(await uris('glpi_get_ticket'), [], 'the ticket resource includes the timeline');
  assert.deepEqual(await uris('glpi_get_ticket,glpi_get_ticket_timeline'), ['glpi://ticket/{id}']);

  const known = new Set(ALL_TOOLS.map((t) => t.name));
  for (const r of [...RESOURCES, ...RESOURCE_TEMPLATES]) for (const t of r.tools) assert.ok(known.has(t), `${r.name}: ${t}`);
});

test('GLPI_ALLOWED_TOOLS: unknown, v3 or empty values are configuration errors', () => {
  const parse = (v: string) => () => parseServerOptions({ GLPI_ALLOWED_TOOLS: v });
  assert.throws(parse('glpi_get_tickt'), (e) => e instanceof ConfigError && /unknown tool "glpi_get_tickt"/.test(e.message));
  assert.throws(parse('glpi_delete_computer'), /allow glpi_delete_item instead/);
  assert.throws(parse(' , '), ConfigError);
  assert.equal(parseServerOptions({}).allowedTools, undefined);
});

// ---- GLPI_READ_ONLY ------------------------------------------------------------

test('GLPI_READ_ONLY refuses a value it does not know instead of allowing writes', () => {
  for (const v of ['ja', 'enabled', '2']) assert.throws(() => parseServerOptions({ GLPI_READ_ONLY: v }), ConfigError, v);
  for (const v of ['1', 'TRUE', ' yes ', 'on']) assert.equal(parseServerOptions({ GLPI_READ_ONLY: v }).readOnly, true, v);
  for (const v of ['', '0', 'false', 'no', 'off']) assert.equal(parseServerOptions({ GLPI_READ_ONLY: v }).readOnly, false, v);
});

// ---- private by default ----------------------------------------------------------

test('followups and tasks are private unless is_private is false', async () => {
  const calls = fakeGlpi();
  const { call, close } = await connect();
  const sent = async (name: string, args: Record<string, unknown>) => {
    calls.length = 0;
    const res = await call(name, args);
    assert.notEqual(res.isError, true, textOf(res));
    return calls.find((c) => c.method === 'POST')!.body!.input.is_private;
  };
  assert.equal(await sent('glpi_add_followup', { ticket_id: 1, content: 'x' }), 1);
  assert.equal(await sent('glpi_add_followup', { ticket_id: 1, content: 'x', is_private: false }), 0);
  assert.equal(await sent('glpi_add_task', { ticket_id: 1, content: 'x' }), 1);
  assert.equal(await sent('glpi_add_task', { ticket_id: 1, content: 'x', is_private: false }), 0);
  // The generic tool is no way around it.
  const followup = { itemtype: 'Ticket', items_id: 1, content: 'x' };
  assert.equal(await sent('glpi_create_item', { itemtype: 'ITILFollowup', input: followup }), 1);
  assert.equal(await sent('glpi_create_item', { itemtype: 'ITILFollowup', input: { ...followup, is_private: 0 } }), 0);
  assert.equal(await sent('glpi_create_item', { itemtype: 'TicketTask', input: { tickets_id: 1, content: 'x' } }), 1);
  await close();
});

// ---- API path and redirects --------------------------------------------------------

test('an itemtype cannot leave its API endpoint', async () => {
  const calls = fakeGlpi();
  const { call, close } = await connect();
  for (const itemtype of ['../killSession', '%2e%2e/killSession', '..\\killSession', 'Ticket?x=1', 'Ticket#', 'Ticket/1', 'Ticket\n']) {
    for (const name of ['glpi_search_v2', 'glpi_count', 'glpi_list_search_options']) {
      await assert.rejects(call(name, { itemtype }), /must be a GLPI class name/, `${name} ${itemtype}`);
    }
  }
  const http = new GlpiHttp({ url: 'https://glpi.test', userToken: 'u' });
  for (const path of ['search/../killSession', '../index.php', 'search/%2e%2e/killSession', '/Ticket', 'Ticket//1']) {
    await assert.rejects(http.request(path), /Invalid GLPI API path/, path);
  }
  assert.equal(calls.length, 0);
  await close();
});

test('redirects are not followed, so the tokens stay on the configured host', async () => {
  const listen = async (handler: RequestListener) => {
    const server = createServer(handler);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    return { port: (server.address() as AddressInfo).port, close: () => new Promise((r) => server.close(r)) };
  };
  let foreign = 0;
  let requests = 0;
  const other = await listen((_req, res) => {
    foreign++;
    res.end('{}');
  });
  const glpi = await listen((req, res) => {
    if (req.url!.startsWith('/moved/')) {
      res.writeHead(301, { location: `http://127.0.0.1:${other.port}/` }).end();
    } else if (req.url!.endsWith('/initSession')) {
      res.end('{"session_token":"s"}');
    } else {
      requests++;
      res.writeHead(302, { location: `http://127.0.0.1:${other.port}/x?secret=1` }).end();
    }
  });
  try {
    const http = new GlpiHttp({ url: `http://127.0.0.1:${glpi.port}`, userToken: 'u', appToken: 'a' });
    const expected = (e: Error) => /redirect \(HTTP 302\)/.test(e.message) && /GLPI_URL/.test(e.message) && !/secret/.test(e.message);
    await assert.rejects(http.request('Ticket'), expected);
    await assert.rejects(http.request('Ticket', { method: 'POST', json: {} }), expected);
    assert.equal(requests, 2, 'not retried');
    await assert.rejects(new GlpiHttp({ url: `http://127.0.0.1:${glpi.port}/moved`, userToken: 'u' }).initSession(), /redirect \(HTTP 301\)/);
    assert.equal(foreign, 0);
  } finally {
    await glpi.close();
    await other.close();
  }
});

// ---- session info ------------------------------------------------------------------

test('glpi_get_session_info verbose leaves out session id and tokens', async () => {
  fakeGlpi((path) =>
    path === 'getFullSession'
      ? { session: { glpiID: 7, glpiname: 'ki', glpigroups: [4], valid_id: 'SECRET', glpicsrftokens: { SECRET: 1 }, anything_else: 'SECRET' } }
      : {}
  );
  const { call, close } = await connect();
  const out = textOf(await call('glpi_get_session_info', { verbose: true }));
  assert.doesNotMatch(out, /SECRET/);
  assert.deepEqual(JSON.parse(out).session, { glpiID: 7, glpiname: 'ki', glpigroups: [4] });
  await close();
});
