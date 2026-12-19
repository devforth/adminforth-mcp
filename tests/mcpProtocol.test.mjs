import test from 'node:test';
import assert from 'node:assert/strict';
import { createMcpServerPresentation, McpProtocol } from '../dist/mcpProtocol.js';
import { connectClient } from './inMemoryClient.mjs';

const SSE_DATA_RE = /^data: (.+)$/m;

const protocol = new McpProtocol();
const serverPresentation = createMcpServerPresentation('Acme Cars', 'https://admin.acme.example/backoffice');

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
  const response = await protocol.handle(request, body, { ...serverPresentation, listTools, callTool });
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

test('serializes tool output as compact JSON, dropping values JSON cannot hold', async () => {
  const call = await callTool('get_resource', { resourceId: 'cars' }, {
    resource: { resourceId: 'cars', hook: async () => {}, missing: undefined, columns: [{ name: 'id' }] },
  });

  assert.equal(call.body.result.content[0].text, '{"resource":{"resourceId":"cars","columns":[{"name":"id"}]}}');
  assert.equal('structuredContent' in call.body.result, false);
});

const ROWS_SCHEMA = { type: 'object', required: ['rows'], properties: { rows: { type: 'array' } } };
const SLUGS_SCHEMA = { type: 'array', items: { type: 'string' } };
const STRUCTURED_TOOLS = [
  { name: 'get_rows', inputSchema: { type: 'object' }, outputSchema: ROWS_SCHEMA },
  { name: 'get_slugs', inputSchema: { type: 'object' }, outputSchema: SLUGS_SCHEMA },
];

function callStructuredTool(name, output, { isError = false, headers = {}, _meta } = {}) {
  return send(
    { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: {}, ...(_meta && { _meta }) } },
    { headers, listTools: () => STRUCTURED_TOOLS, callTool: async () => ({ output, isError }) },
  );
}

test('gives the output of a tool with an output schema both as text and as structuredContent', async () => {
  const call = await callStructuredTool('get_rows', { rows: [{ id: 1 }], hook: () => {} });

  assert.deepEqual(call.body.result.structuredContent, { rows: [{ id: 1 }] });
  assert.equal(call.body.result.content[0].text, '{"rows":[{"id":1}]}');
});

test('gives no structuredContent with an error result', async () => {
  const call = await callStructuredTool('get_rows', { error: 'Resource cars not found' }, { isError: true });

  assert.equal(call.body.result.isError, true);
  assert.equal('structuredContent' in call.body.result, false);
  assert.equal(call.body.result.content[0].text, '{"error":"Resource cars not found"}');
});

test('wraps an output whose schema root is not an object as result for 2025 clients', async () => {
  const list = await send(
    { jsonrpc: '2.0', id: 1, method: 'tools/list' },
    { listTools: () => STRUCTURED_TOOLS },
  );
  const call = await callStructuredTool('get_slugs', ['main', 'sales']);

  assert.deepEqual(list.body.result.tools[0].outputSchema, ROWS_SCHEMA);
  assert.deepEqual(list.body.result.tools[1].outputSchema, {
    type: 'object',
    properties: { result: SLUGS_SCHEMA },
    required: ['result'],
  });
  assert.deepEqual(call.body.result.structuredContent, { result: ['main', 'sales'] });
  assert.equal(call.body.result.content[0].text, '["main","sales"]');
});

test('gives an output whose schema root is not an object as is on 2026-07-28', async () => {
  const headers = { 'mcp-protocol-version': '2026-07-28', 'mcp-method': 'tools/list' };
  const list = await send(
    { jsonrpc: '2.0', id: 1, method: 'tools/list', params: { _meta: modernMeta } },
    { headers, listTools: () => STRUCTURED_TOOLS },
  );
  const call = await callStructuredTool('get_slugs', ['main', 'sales'], {
    headers: { 'mcp-protocol-version': '2026-07-28', 'mcp-method': 'tools/call', 'mcp-name': 'get_slugs' },
    _meta: modernMeta,
  });

  assert.deepEqual(list.body.result.tools[1].outputSchema, SLUGS_SCHEMA);
  assert.deepEqual(call.body.result.structuredContent, ['main', 'sales']);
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
