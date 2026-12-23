import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { memorySkillFiles, SkillsExtension } from '@modelcontextprotocol/server/ext/skills';
import { createMcpServerPresentation, McpProtocol } from '../dist/mcpProtocol.js';
import { connectClient } from './inMemoryClient.mjs';

const SSE_DATA_RE = /^data: (.+)$/m;

const protocol = new McpProtocol();
const serverPresentation = createMcpServerPresentation('Acme Cars', 'https://admin.acme.example/backoffice');

const SKILL_URI = 'skill://adminforth/fetch-data/SKILL.md';
const SKILL_FILE = '---\nname: fetch-data\ndescription: Find records.\n---\n\nFetch rules.\n';
const skills = await SkillsExtension.load(memorySkillFiles({ 'fetch-data/SKILL.md': SKILL_FILE }), { prefix: 'adminforth' });

const modernMeta = {
  'io.modelcontextprotocol/protocolVersion': '2026-07-28',
  'io.modelcontextprotocol/clientCapabilities': {},
  'io.modelcontextprotocol/clientInfo': { name: 'Codex', version: '1.0.0' },
};

async function send(body, {
  headers = {},
  listTools = () => [],
  callTool = async () => ({ output: null, isError: false }),
} = {}) {
  const request = new Request('https://admin.acme.example/backoffice/adminapi/v1/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
  });
  const response = await protocol.handle(request, body, { ...serverPresentation, skills, listTools, callTool });
  const text = await response.text();
  const json = response.headers.get('content-type').startsWith('text/event-stream')
    ? text.match(SSE_DATA_RE)[1]
    : text;
  return { status: response.status, body: JSON.parse(json) };
}

function callTool(name, arguments_, output) {
  return send(
    { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: arguments_ } },
    { callTool: async () => ({ output, isError: false }) },
  );
}

test('identifies an admin panel by brand and URL', () => {
  const presentation = createMcpServerPresentation('Internal CRM', 'https://crm.example/');

  assert.equal(presentation.serverInfo.title, 'Internal CRM Admin Panel');
  assert.equal(presentation.serverInfo.description, 'AdminForth admin panel for "Internal CRM" at https://crm.example/.');
  assert.equal(presentation.serverInfo.websiteUrl, 'https://crm.example/');
  assert.match(presentation.instructions, /AdminForth admin panel for "Internal CRM" at https:\/\/crm.example\//);
});

test('serves deterministic modern tools/list results', async () => {
  const response = await send(
    { jsonrpc: '2.0', id: 1, method: 'tools/list', params: { _meta: modernMeta } },
    {
      headers: { 'mcp-protocol-version': '2026-07-28', 'mcp-method': 'tools/list' },
      listTools: () => [{ name: 'get_resource', inputSchema: { type: 'object', properties: {} } }],
    },
  );

  assert.equal(response.status, 200);
  assert.equal(response.body.result.resultType, 'complete');
  assert.equal(response.body.result.cacheScope, 'private');
  assert.equal(response.body.result.tools[0].name, 'get_resource');
  assert.equal(
    response.body.result._meta['io.modelcontextprotocol/serverInfo'].title,
    'Acme Cars Admin Panel',
  );
});

test('rejects mismatched modern request headers', async () => {
  const response = await send(
    { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_resource', arguments: {}, _meta: modernMeta } },
    { headers: { 'mcp-protocol-version': '2026-07-28', 'mcp-method': 'tools/call', 'mcp-name': 'wrong_tool' } },
  );

  assert.equal(response.status, 400);
  assert.equal(response.body.error.code, -32020);
});

test('supports legacy initialize and tool calls', async () => {
  const initialize = await send({
    jsonrpc: '2.0',
    id: 'init',
    method: 'initialize',
    params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'Codex', version: '1.0.0' } },
  });
  assert.equal(initialize.body.result.protocolVersion, '2025-06-18');
  assert.equal(initialize.body.result.serverInfo.title, 'Acme Cars Admin Panel');
  assert.equal(initialize.body.result.serverInfo.websiteUrl, 'https://admin.acme.example/backoffice');
  assert.match(initialize.body.result.instructions, /admin panel for "Acme Cars" at https:\/\/admin\.acme\.example\/backoffice/);

  const call = await callTool('get_resource', { resourceId: 'cars' }, { resourceId: 'cars' });
  assert.match(call.body.result.content[0].text, /cars/);
  assert.equal(call.body.result.isError, false);
});

test('reports the installed package version in serverInfo', async () => {
  const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const initialize = await send({
    jsonrpc: '2.0',
    id: 'init',
    method: 'initialize',
    params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'Codex', version: '1.0.0' } },
  });
  assert.equal(initialize.body.result.serverInfo.version, version);
});

test('serves skills through the Skills extension to modern and legacy clients', async () => {
  const modern = (method, params = {}) => send(
    { jsonrpc: '2.0', id: 1, method, params: { ...params, _meta: modernMeta } },
    { headers: { 'mcp-protocol-version': '2026-07-28', 'mcp-method': method, ...(params.uri && { 'mcp-name': params.uri }) } },
  );

  const discover = await modern('server/discover');
  assert.ok(discover.body.result.capabilities.extensions['io.modelcontextprotocol/skills']);
  assert.equal(discover.body.result.capabilities.resources.listChanged, false);
  const list = await modern('skills/list');
  assert.deepEqual(list.body.result.skills.map((skill) => skill.uri), [SKILL_URI]);
  assert.equal(list.body.result.ttlMs, 0);
  assert.equal(list.body.result.cacheScope, 'private');
  const get = await modern('skills/get', { uri: SKILL_URI });
  assert.deepEqual(get.body.result.skill.frontmatter, { name: 'fetch-data', description: 'Find records.' });
  const read = await modern('resources/read', { uri: SKILL_URI });
  assert.equal(read.body.result.contents[0].text, SKILL_FILE);

  // answered at once instead of an endless stream
  const listen = await modern('subscriptions/listen', { notifications: { resourcesListChanged: true } });
  assert.equal(listen.status, 200);

  const legacyRead = await send({ jsonrpc: '2.0', id: 1, method: 'resources/read', params: { uri: SKILL_URI } });
  assert.equal(legacyRead.body.result.contents[0].text, SKILL_FILE);
});

test('serializes tool output as compact JSON, dropping values JSON cannot hold', async () => {
  const call = await callTool('get_resource', { resourceId: 'cars' }, {
    resource: { resourceId: 'cars', hook: async () => {}, missing: undefined, columns: [{ name: 'id' }] },
  });

  assert.equal(call.body.result.content[0].text, '{"resource":{"resourceId":"cars","columns":[{"name":"id"}]}}');
  assert.equal('structuredContent' in call.body.result, false);
});

test('passes string tool output as is', async () => {
  const call = await callTool('fetch_skill', { skillName: 'fetch-data' }, '# Fetch data\n');

  assert.equal(call.body.result.content[0].text, '# Fetch data\n');
});

test('negotiates the latest legacy version when the requested version is unsupported', async () => {
  const response = await send({
    jsonrpc: '2.0',
    id: 'init',
    method: 'initialize',
    params: { protocolVersion: '2023-01-01', capabilities: {}, clientInfo: { name: 'Codex', version: '1.0.0' } },
  });

  assert.equal(response.body.result.protocolVersion, '2025-11-25');
});

test('answers a tool call whose handler returns nothing', async () => {
  const call = await callTool('start_custom_action', {}, undefined);

  assert.equal(call.body.result.isError, false);
  assert.equal(call.body.result.content[0].text, 'null');
});

test('serves an in-memory connection and aborts the tool call the client cancels', async () => {
  const signals = [];
  const client = await connectClient(await protocol.open({
    ...serverPresentation,
    skills,
    listTools: () => [{ name: 'slow', inputSchema: { type: 'object' } }],
    callTool: (name, arguments_, signal) => new Promise((resolve) => {
      signals.push(signal);
      signal.addEventListener('abort', () => resolve({ output: null, isError: true }));
    }),
  }));
  assert.equal(client.initialize.serverInfo.title, 'Acme Cars Admin Panel');
  assert.deepEqual((await client.call('tools/list')).tools.map((tool) => tool.name), ['slow']);

  const { id } = client.request('tools/call', { name: 'slow', arguments: {} });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(signals[0].aborted, false);
  await client.cancel(id);
  assert.equal(signals[0].aborted, true);
});
