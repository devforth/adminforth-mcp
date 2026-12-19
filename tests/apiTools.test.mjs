import test from 'node:test';
import assert from 'node:assert/strict';
import { AdminForthApiTools } from '../dist/apiTools.js';

const PAGE_SIZE = { default: 10, max: 100 };
const API_PREFIX = '/adminapi/v1';

const carsResource = {
  resourceId: 'cars',
  label: 'Cars',
  columns: [
    { name: 'id', label: 'ID', type: 'string', primaryKey: true, required: { create: true } },
    { name: 'model', label: 'Model', type: 'string', filterOptions: { debounceTimeMs: 10 }, components: { list: 'X.vue' } },
    { name: 'notes', label: 'Notes', type: 'text', sortable: false },
    { name: 'owner_id', label: 'Owner', type: 'string', foreignResource: { resourceId: 'users', searchableFields: ['email'] } },
    { name: 'secret', label: 'Secret', type: 'string', backendOnly: true },
    { name: 'summary', label: 'Summary', type: 'string', virtual: true },
  ],
  options: {
    actions: [{ id: 'approve', name: 'Approve', customComponent: 'Approve.vue' }],
    pageInjections: { list: {} },
  },
};

function createAdminForth(endpoints, activatedPlugins) {
  return {
    activatedPlugins,
    config: {
      baseUrl: '',
      resources: [{
        resourceId: 'cars',
        dataSourceColumns: [
          { name: 'id', type: 'string' },
          { name: 'created_at', type: 'datetime' },
        ],
      }],
    },
    openApi: {
      registeredSchemas: endpoints.map((endpoint) => ({ method: 'POST', ...endpoint, path: `${API_PREFIX}${endpoint.path}` })),
      validateRequestSchema: () => ({ valid: true }),
      validateResponseSchema: () => ({ valid: true }),
    },
    tr: async (message) => message,
  };
}

function createTools(endpoints, { toolTimeoutMs = 1_000, invisibleResourceIds = [], adminPanelConfirmation, activatedPlugins = [] } = {}) {
  const resourceVisibility = { isVisible: async (_adminUser, resourceId) => !invisibleResourceIds.includes(resourceId) };
  return new AdminForthApiTools(createAdminForth(endpoints, activatedPlugins), resourceVisibility, PAGE_SIZE, toolTimeoutMs, adminPanelConfirmation);
}

// Global plugins are created without resourceId: they have no resourceConfig.
function pluginInstance({ pluginInstanceId, className, resourceId, pluginOptions = {}, representation = 'single' }) {
  return {
    pluginInstanceId,
    className,
    resourceConfig: resourceId && { resourceId },
    pluginOptions,
    instanceUniqueRepresentation: () => representation,
  };
}

function pluginTool(pluginInstanceId, method, extra = {}) {
  return { path: `/plugin/${pluginInstanceId}/${method}`, handler: async () => ({}), ...extra };
}

function callTool(tools, name, args, { readOnly = false, timeZone } = {}) {
  return tools.call({
    name,
    arguments: args,
    adminUser: { pk: '1' },
    headers: {},
    requestUrl: `${API_PREFIX}/mcp`,
    abortSignal: new AbortController().signal,
    readOnly,
    connection: { id: 'secret-1', name: 'Claude Code' },
    adminPanelOrigin: 'https://admin.example',
    timeZone,
  });
}

function recordingEndpoint(path, output, extra = {}) {
  const calls = [];
  return {
    calls,
    endpoint: {
      path,
      request_schema: { type: 'object', required: ['resourceId'], properties: { resourceId: { type: 'string' } } },
      handler: async (input) => {
        calls.push(input);
        return typeof output === 'function' ? output(input) : output;
      },
      ...extra,
    },
  };
}

test('lists endpoints with handlers as tools, except the ones hidden from agents', () => {
  const tools = createTools([
    { path: '/get_resource', description: 'Gets a resource.', handler: async () => ({}) },
    { path: '/plugin/abc123/upload', handler: async () => ({}) },
    { path: '/mcp/auth-secrets', agent: { hiddenFromAgents: true }, handler: async () => ({}) },
    { path: '/mcp', agent: { hiddenFromAgents: true }, handler: async () => ({}) },
    // express routes annotated with withSchema have no handler
    { path: '/api/create-job/' },
  ]);

  assert.deepEqual(tools.list(false).map((tool) => tool.name), ['get_resource', 'plugin_abc123_upload']);
});

test('marks every tool that is not read-only as dangerous and asks for a confirmation in its description', () => {
  const tools = createTools([
    { path: '/delete_record', description: 'Deletes a record.', agent: { requiresHumanApproval: true }, handler: async () => ({}) },
    // a plugin endpoint without agent metadata, and one which turns off the approval of the agent plugin
    { path: '/deactivate_user', description: 'Deactivates a user.', handler: async () => ({}) },
    { path: '/move_widget', description: 'Moves a widget.', agent: { requiresHumanApproval: false }, handler: async () => ({}) },
    { path: '/get_tasks', description: 'Gets tasks.', agent: { onlyReadsData: true }, handler: async () => ({}) },
  ]);

  const byName = Object.fromEntries(tools.list(false).map((tool) => [tool.name, tool]));
  for (const name of ['delete_record', 'deactivate_user', 'move_widget']) {
    assert.equal(byName[name].annotations.destructiveHint, true, name);
    assert.match(byName[name].description, /\. This tool changes data\. .*wait for their explicit confirmation/, name);
  }
  assert.equal(byName.get_tasks.annotations.readOnlyHint, true);
  assert.equal(byName.get_tasks.description, 'Gets tasks.');
});

test('omits the description of an undocumented read-only tool', () => {
  const tools = createTools([{ path: '/plugin/abc123/preview', agent: { onlyReadsData: true }, handler: async () => ({}) }]);

  assert.equal('description' in tools.list(false)[0], false);
});

test('compacts tool input schemas', () => {
  const tools = createTools([{
    path: '/create_record',
    handler: async () => ({}),
    request_schema: {
      type: 'object',
      title: 'Create record',
      properties: {
        record: { $ref: '#/$defs/Record', examples: [{ id: 1 }] },
        kind: { type: 'string', enum: ['title', 'examples'] },
      },
      $defs: {
        Record: { type: 'object', title: 'Record' },
        Unused: { type: 'string' },
      },
    },
  }]);

  assert.deepEqual(tools.list(false)[0].inputSchema, {
    type: 'object',
    properties: {
      record: { $ref: '#/$defs/Record' },
      kind: { type: 'string', enum: ['title', 'examples'] },
    },
    $defs: { Record: { type: 'object' } },
  });
});

test('advertises the response schema of an endpoint as the output schema of its tool', () => {
  const errorSchema = { title: 'Error', type: 'object', required: ['error'], properties: { error: { type: 'string' } } };
  const deletedSchema = { type: 'object', required: ['ok'], properties: { ok: { const: true } } };
  const tools = createTools([
    { path: '/delete_record', handler: async () => ({}), response_schema: { anyOf: [errorSchema, deletedSchema] } },
    { path: '/get_tasks', handler: async () => ({}) },
    pluginTool('upload-1', 'get-file-download-url', {
      response_schema: { $schema: 'http://json-schema.org/draft-07/schema#', type: 'object', properties: { url: { type: 'string' } } },
    }),
  ], {
    activatedPlugins: [pluginInstance({ pluginInstanceId: 'upload-1', className: 'UploadPlugin', resourceId: 'cars' })],
  });

  const byName = Object.fromEntries(tools.list(false).map((tool) => [tool.name, tool]));
  assert.deepEqual(byName.delete_record.outputSchema, {
    type: 'object',
    anyOf: [{ type: 'object', required: ['error'], properties: { error: { type: 'string' } } }, deletedSchema],
  });
  assert.equal('outputSchema' in byName.get_tasks, false);
  assert.deepEqual(byName.plugin_UploadPlugin_get_file_download_url.outputSchema, {
    type: 'object',
    properties: { url: { type: 'string' } },
  });
});

test('get_resource returns only the essential columns by default', async () => {
  const { endpoint, calls } = recordingEndpoint('/get_resource', { resource: carsResource });
  const tools = createTools([endpoint]);

  const result = await callTool(tools, 'get_resource', { resourceId: 'cars' });

  assert.equal(result.isError, false);
  assert.deepEqual(result.output, {
    resource: {
      resourceId: 'cars',
      label: 'Cars',
      primaryKey: 'id',
      columns: [
        { name: 'id', label: 'ID', type: 'string' },
        { name: 'model', label: 'Model', type: 'string' },
        { name: 'notes', label: 'Notes', type: 'text', sortable: false },
        { name: 'owner_id', label: 'Owner', type: 'string', foreignResource: { resourceId: 'users' } },
      ],
    },
  });
  assert.deepEqual(calls[0].body, { resourceId: 'cars' });
});

test('get_resource with detailed: true drops only frontend-only properties and never passes detailed to the handler', async () => {
  const { endpoint, calls } = recordingEndpoint('/get_resource', { resource: carsResource });
  const tools = createTools([endpoint]);

  const result = await callTool(tools, 'get_resource', { resourceId: 'cars', detailed: true });

  const { resource } = result.output;
  assert.deepEqual(calls[0].body, { resourceId: 'cars' });
  assert.equal(resource.columns.length, carsResource.columns.length);
  assert.equal(resource.columns.some((column) => 'filterOptions' in column || 'components' in column), false);
  assert.deepEqual(resource.columns[0].required, { create: true });
  assert.deepEqual(resource.options, { actions: [{ id: 'approve', name: 'Approve' }] });
  // the handler response may be shared with the AdminForth config, so it must stay untouched
  assert.equal(carsResource.columns[1].filterOptions.debounceTimeMs, 10);
  assert.equal(carsResource.options.actions[0].customComponent, 'Approve.vue');
});

test('get_resource lists every column of a composite primary key', async () => {
  const { endpoint } = recordingEndpoint('/get_resource', {
    resource: {
      resourceId: 'cars',
      label: 'Cars',
      columns: [
        { name: 'vin', label: 'VIN', type: 'string', primaryKey: true },
        { name: 'region', label: 'Region', type: 'string', primaryKey: true },
      ],
    },
  });

  const result = await callTool(createTools([endpoint]), 'get_resource', { resourceId: 'cars' });

  assert.deepEqual(result.output.resource.primaryKey, ['vin', 'region']);
});

test('appends the plugin notes to the endpoint descriptions', () => {
  const tools = createTools([
    { path: '/get_resource', description: 'Gets a resource.', handler: async () => ({}) },
    { path: '/get_resource_data', description: 'Gets records.', handler: async () => ({}) },
  ]);

  const [getResource, getResourceData] = tools.list(false);
  assert.match(getResource.description, /^Gets a resource\. By default only the columns needed/);
  assert.match(getResourceData.description, /^Gets records\. Returns 10 rows unless limit is passed, and at most 100 rows per call;/);
});

test('get_resource advertises the detailed argument', () => {
  const { endpoint } = recordingEndpoint('/get_resource', {});
  const [tool] = createTools([endpoint]).list(false);

  assert.equal(tool.inputSchema.properties.detailed.type, 'boolean');
  assert.deepEqual(tool.inputSchema.required, ['resourceId']);
});

test('get_resource lists the plugin instances of the resource that own tools, naming the option that tells them apart', async () => {
  const { endpoint } = recordingEndpoint('/get_resource', { resource: carsResource });
  const storageAdapter = { options: { pathColumnName: 'photos', secretAccessKey: 'secret' } };
  const tools = createTools([
    endpoint,
    pluginTool('photos-id', 'get_file_upload_url'),
    pluginTool('promo-id', 'get_file_upload_url'),
    pluginTool('export-id', 'import_csv'),
    pluginTool('avatar-id', 'get_file_upload_url'),
    pluginTool('global-id', 'list'),
    { path: '/plugin/twofa/verify', handler: async () => ({}) },
  ], {
    activatedPlugins: [
      pluginInstance({ pluginInstanceId: 'photos-id', className: 'UploadPlugin', resourceId: 'cars', pluginOptions: { pathColumnName: 'photos', storageAdapter }, representation: 'photos' }),
      pluginInstance({ pluginInstanceId: 'promo-id', className: 'UploadPlugin', resourceId: 'cars', pluginOptions: { pathColumnName: 'promo_picture', storageAdapter }, representation: 'promo_picture' }),
      pluginInstance({ pluginInstanceId: 'export-id', className: 'ImportExport', resourceId: 'cars' }),
      // no tools
      pluginInstance({ pluginInstanceId: 'markdown-id', className: 'MarkdownPlugin', resourceId: 'cars', pluginOptions: { fieldName: 'notes' }, representation: 'notes' }),
      pluginInstance({ pluginInstanceId: 'avatar-id', className: 'UploadPlugin', resourceId: 'users', pluginOptions: { pathColumnName: 'avatar' }, representation: 'avatar' }),
      pluginInstance({ pluginInstanceId: 'global-id', className: 'UserSessionsPlugin' }),
    ],
  });

  const result = await callTool(tools, 'get_resource', { resourceId: 'cars' });
  const detailed = await callTool(tools, 'get_resource', { resourceId: 'cars', detailed: true });

  assert.deepEqual(result.output.resource.plugins, [
    { pathColumnName: 'photos', pluginInstanceId: 'photos-id', pluginClass: 'UploadPlugin', resourceId: 'cars' },
    { pathColumnName: 'promo_picture', pluginInstanceId: 'promo-id', pluginClass: 'UploadPlugin', resourceId: 'cars' },
    { pluginInstanceId: 'export-id', pluginClass: 'ImportExport', resourceId: 'cars' },
  ]);
  assert.deepEqual(detailed.output.resource.plugins, result.output.resource.plugins);
});

test('get_resource names a plugin instance by its unique representation when no single option holds it', async () => {
  const { endpoint } = recordingEndpoint('/get_resource', { resource: carsResource });
  const tools = createTools([endpoint, pluginTool('owners-id', 'link'), pluginTool('tags-id', 'link')], {
    activatedPlugins: [
      pluginInstance({ pluginInstanceId: 'owners-id', className: 'LinkPlugin', resourceId: 'cars', pluginOptions: { linkedResourceId: 'users', label: 'users' }, representation: 'users' }),
      pluginInstance({ pluginInstanceId: 'tags-id', className: 'LinkPlugin', resourceId: 'cars', pluginOptions: { linkedResourceId: 'tags' }, representation: 'link-tags' }),
    ],
  });

  const result = await callTool(tools, 'get_resource', { resourceId: 'cars' });

  assert.deepEqual(result.output.resource.plugins, [
    { instance: 'users', pluginInstanceId: 'owners-id', pluginClass: 'LinkPlugin', resourceId: 'cars' },
    { instance: 'link-tags', pluginInstanceId: 'tags-id', pluginClass: 'LinkPlugin', resourceId: 'cars' },
  ]);
});

test('get_resource names the option a lone plugin instance works with, and nothing when no option holds it', async () => {
  const { endpoint } = recordingEndpoint('/get_resource', { resource: carsResource });
  const tools = createTools([endpoint, pluginTool('photos-id', 'get_file_upload_url'), pluginTool('export-id', 'import_csv')], {
    activatedPlugins: [
      pluginInstance({ pluginInstanceId: 'photos-id', className: 'UploadPlugin', resourceId: 'cars', pluginOptions: { pathColumnName: 'photos' }, representation: 'photos' }),
      pluginInstance({ pluginInstanceId: 'export-id', className: 'ImportExport', resourceId: 'cars', pluginOptions: { fileFormat: 'csv' } }),
    ],
  });

  const result = await callTool(tools, 'get_resource', { resourceId: 'cars' });

  assert.deepEqual(result.output.resource.plugins, [
    { pathColumnName: 'photos', pluginInstanceId: 'photos-id', pluginClass: 'UploadPlugin', resourceId: 'cars' },
    { pluginInstanceId: 'export-id', pluginClass: 'ImportExport', resourceId: 'cars' },
  ]);
});

test('a plugin option named like an identifying field of a plugin instance does not replace it', async () => {
  const { endpoint } = recordingEndpoint('/get_resource', { resource: carsResource });
  const tools = createTools([endpoint, pluginTool('orders-id', 'show'), pluginTool('users-id', 'show')], {
    activatedPlugins: [
      pluginInstance({ pluginInstanceId: 'orders-id', className: 'InlinePlugin', resourceId: 'cars', pluginOptions: { resourceId: 'orders' }, representation: 'orders' }),
      pluginInstance({ pluginInstanceId: 'users-id', className: 'InlinePlugin', resourceId: 'cars', pluginOptions: { resourceId: 'users' }, representation: 'users' }),
    ],
  });

  const result = await callTool(tools, 'get_resource', { resourceId: 'cars' });

  assert.deepEqual(result.output.resource.plugins.map((plugin) => plugin.resourceId), ['cars', 'cars']);
});

test('read-only connections see only the plugin instances that own read-only tools', async () => {
  const { endpoint } = recordingEndpoint('/get_resource', { resource: carsResource }, { agent: { onlyReadsData: true } });
  const tools = createTools([
    endpoint,
    pluginTool('jobs-id', 'get_tasks', { agent: { onlyReadsData: true } }),
    pluginTool('export-id', 'import_csv'),
  ], {
    activatedPlugins: [
      pluginInstance({ pluginInstanceId: 'jobs-id', className: 'BackgroundJobsPlugin', resourceId: 'cars' }),
      pluginInstance({ pluginInstanceId: 'export-id', className: 'ImportExport', resourceId: 'cars' }),
    ],
  });

  const readOnly = await callTool(tools, 'get_resource', { resourceId: 'cars' }, { readOnly: true });
  const full = await callTool(tools, 'get_resource', { resourceId: 'cars' });

  assert.deepEqual(readOnly.output.resource.plugins.map((plugin) => plugin.pluginInstanceId), ['jobs-id']);
  assert.deepEqual(full.output.resource.plugins.map((plugin) => plugin.pluginInstanceId), ['jobs-id', 'export-id']);
});

function uploadInstance(pluginInstanceId, resourceId) {
  return pluginInstance({ pluginInstanceId, className: 'UploadPlugin', resourceId });
}

function downloadUrlEndpoint(pluginInstanceId) {
  return recordingEndpoint(`/plugin/${pluginInstanceId}/get-file-download-url`, { url: `https://files.example/${pluginInstanceId}` }, {
    description: 'Returns a download URL of a file.',
    request_schema: { type: 'object', required: ['filePath'], properties: { filePath: { type: 'string' } }, additionalProperties: false },
  });
}

test('the same endpoint of every instance of a plugin is one tool that takes pluginInstanceId', () => {
  const tools = createTools([downloadUrlEndpoint('photos-id').endpoint, downloadUrlEndpoint('promo-id').endpoint], {
    activatedPlugins: [uploadInstance('photos-id', 'cars'), uploadInstance('promo-id', 'cars')],
  });

  const listed = tools.list(false);

  assert.deepEqual(listed.map((tool) => tool.name), ['plugin_UploadPlugin_get_file_download_url']);
  assert.match(listed[0].description, /^Returns a download URL of a file\. Runs for one UploadPlugin instance: pass its pluginInstanceId/);
  assert.deepEqual(listed[0].inputSchema.required, ['pluginInstanceId', 'filePath']);
  assert.deepEqual(Object.keys(listed[0].inputSchema.properties), ['pluginInstanceId', 'filePath']);
});

test('a plugin tool runs the endpoint of the instance passed in pluginInstanceId and does not pass pluginInstanceId on', async () => {
  const photos = downloadUrlEndpoint('photos-id');
  const promo = downloadUrlEndpoint('promo-id');
  const tools = createTools([photos.endpoint, promo.endpoint], {
    activatedPlugins: [uploadInstance('photos-id', 'cars'), uploadInstance('promo-id', 'cars')],
  });

  const result = await callTool(tools, 'plugin_UploadPlugin_get_file_download_url', { pluginInstanceId: 'promo-id', filePath: 'a.jpg' });

  assert.deepEqual(result, { output: { url: 'https://files.example/promo-id' }, isError: false });
  assert.deepEqual(promo.calls[0].body, { filePath: 'a.jpg' });
  assert.equal(photos.calls.length, 0);
});

test('a plugin tool rejects a pluginInstanceId of no instance of its plugin', async () => {
  const { endpoint, calls } = downloadUrlEndpoint('photos-id');
  const tools = createTools([endpoint, pluginTool('export-id', 'import_csv')], {
    activatedPlugins: [uploadInstance('photos-id', 'cars'), pluginInstance({ pluginInstanceId: 'export-id', className: 'ImportExport', resourceId: 'cars' })],
  });

  const result = await callTool(tools, 'plugin_UploadPlugin_get_file_download_url', { pluginInstanceId: 'export-id', filePath: 'a.jpg' });

  assert.deepEqual(result, { output: { error: 'Unknown pluginInstanceId: export-id' }, isError: true });
  assert.equal(calls.length, 0);
});

test('a plugin tool does not run for an instance on a resource hidden from the user', async () => {
  const { endpoint, calls } = downloadUrlEndpoint('payments-id');
  const tools = createTools([endpoint], {
    invisibleResourceIds: ['payments'],
    activatedPlugins: [uploadInstance('payments-id', 'payments')],
  });

  const result = await callTool(tools, 'plugin_UploadPlugin_get_file_download_url', { pluginInstanceId: 'payments-id', filePath: 'a.jpg' });

  assert.deepEqual(result, { output: { error: 'Resource payments not found' }, isError: true });
  assert.equal(calls.length, 0);
});

test('get_resource_data fills default arguments and makes them optional', async () => {
  const { endpoint, calls } = recordingEndpoint('/get_resource_data', { data: [], total: 0 }, {
    request_schema: {
      type: 'object',
      required: ['resourceId', 'source', 'limit', 'offset'],
      properties: {
        resourceId: { type: 'string' },
        source: { type: 'string' },
        limit: { type: 'number' },
        offset: { type: 'number' },
      },
    },
  });
  const tools = createTools([endpoint]);

  assert.deepEqual(tools.list(false)[0].inputSchema.required, ['resourceId']);
  await callTool(tools, 'get_resource_data', { resourceId: 'cars' });
  assert.deepEqual(calls[0].body, { source: 'list', limit: 10, offset: 0, resourceId: 'cars' });
});

test('get_resource_data caps limit and says so', async () => {
  const { endpoint, calls } = recordingEndpoint('/get_resource_data', { data: [], total: 0 });
  const tools = createTools([endpoint]);

  const result = await callTool(tools, 'get_resource_data', { resourceId: 'cars', limit: 500 });

  assert.equal(calls[0].body.limit, 100);
  assert.equal(result.output.note, 'limit is capped at 100 rows per call.');
});

test('get_resource_data compacts rows', async () => {
  const { endpoint } = recordingEndpoint('/get_resource_data', {
    total: 1,
    recordIds: ['1'],
    data: [{
      id: '1',
      created_at: '2026-10-02T13:41:24.123Z',
      model: 'Model 3',
      // not a datetime column, so the same ISO string keeps its milliseconds
      serial: '2026-10-02T13:41:24.123Z',
      color: null,
      tags: [],
      meta: {},
      count: 0,
      enabled: false,
      _label: 'Model 3',
      _clickUrl: '/resource/cars/show/1',
    }],
  });
  const tools = createTools([endpoint]);

  const result = await callTool(tools, 'get_resource_data', { resourceId: 'cars' });

  assert.deepEqual(result.output, {
    total: 1,
    data: [{
      id: '1',
      created_at: '2026-10-02T13:41:24Z',
      model: 'Model 3',
      serial: '2026-10-02T13:41:24.123Z',
      count: 0,
      enabled: false,
    }],
  });
});

test('get_resource_data shows datetimes in the time zone of the session', async () => {
  const { endpoint } = recordingEndpoint('/get_resource_data', {
    data: [
      { id: '1', created_at: '2026-10-02T13:41:24.123Z' },
      { id: '2', created_at: '2026-01-15T23:30:00.000Z' },
    ],
  });

  const result = await callTool(createTools([endpoint]), 'get_resource_data', { resourceId: 'cars' }, { timeZone: 'Europe/Kyiv' });

  assert.deepEqual(result.output.data.map((row) => row.created_at), ['2026-10-02T16:41:24+03:00', '2026-01-16T01:30:00+02:00']);
});

test('get_resource_data tells to ask the user before the next page only for page requests', async () => {
  const rows = Array.from({ length: 10 }, (_, index) => ({ id: String(index) }));
  const { endpoint } = recordingEndpoint('/get_resource_data', { data: rows, total: 25 });
  const tools = createTools([endpoint]);

  const defaultPage = await callTool(tools, 'get_resource_data', { resourceId: 'cars', offset: 10 });
  assert.equal(
    defaultPage.output.note,
    'Loaded 10 of 25 records (offset 10). Ask the user before loading more; the next page starts at offset 20.',
  );

  const exactCount = await callTool(tools, 'get_resource_data', { resourceId: 'cars', limit: 10 });
  assert.equal('note' in exactCount.output, false);
});

test('get_resource_data does not add a note when every record is loaded', async () => {
  const { endpoint } = recordingEndpoint('/get_resource_data', { data: [{ id: '1' }], total: 1 });

  const result = await callTool(createTools([endpoint]), 'get_resource_data', { resourceId: 'cars' });

  assert.equal('note' in result.output, false);
});

test('returns handler errors without projecting them', async () => {
  const { endpoint } = recordingEndpoint('/get_resource_data', { error: 'Resource not found' });

  const result = await callTool(createTools([endpoint]), 'get_resource_data', { resourceId: 'cars' });

  assert.deepEqual(result, { output: { error: 'Resource not found' }, isError: true });
});

test('reports a record a beforeSave hook saved itself as a success', async () => {
  const output = { error: 'Operation aborted by hook', ok: false, newRecordId: '7', redirectToRecordId: '7' };
  const { endpoint } = recordingEndpoint('/create_record', output);

  const result = await callTool(createTools([endpoint]), 'create_record', { resourceId: 'cars' });

  assert.deepEqual(result, { output, isError: false });
});

test('judges a response by a non-empty error or ok: false', async () => {
  for (const [output, isError] of [
    [{ running: false, phase: null, error: null }, false],
    [{ ok: true, error: undefined }, false],
    [{ ok: false }, true],
  ]) {
    const tools = createTools([{ path: '/sync_status', handler: async () => output }]);
    assert.deepEqual(await callTool(tools, 'sync_status', {}), { output, isError }, JSON.stringify(output));
  }
});

test('answers a handler that returns nothing with an error', async () => {
  const tools = createTools([{ path: '/returns_nothing', handler: async () => {} }]);

  const result = await callTool(tools, 'returns_nothing', {});

  assert.deepEqual(result, {
    output: { error: 'Tool handler completed without returning a response.' },
    isError: true,
  });
});

test('answers calls to resources invisible to the user as if the resource did not exist', async () => {
  const { endpoint, calls } = recordingEndpoint('/get_resource', { resource: carsResource });

  const result = await callTool(
    createTools([endpoint], { invisibleResourceIds: ['mcp_auth_secrets'] }),
    'get_resource',
    { resourceId: 'mcp_auth_secrets' },
  );

  assert.deepEqual(result, { output: { error: 'Resource mcp_auth_secrets not found' }, isError: true });
  assert.equal(calls.length, 0);
});

test('times out a slow handler and aborts its signal', async () => {
  let handlerSignal;
  const tools = createTools([{
    path: '/slow',
    handler: ({ abortSignal }) => {
      handlerSignal = abortSignal;
      return new Promise(() => {});
    },
  }], { toolTimeoutMs: 20 });

  const result = await callTool(tools, 'slow', {});

  assert.equal(result.isError, true);
  assert.match(result.output.error, /^Tool timed out after 0\.02 seconds\./);
  assert.equal(handlerSignal.aborted, true);
});

test('aborts the handler signal when the MCP request is aborted', async () => {
  let handlerSignal;
  const requestController = new AbortController();
  const tools = createTools([{
    path: '/slow',
    handler: ({ abortSignal }) => {
      handlerSignal = abortSignal;
      requestController.abort();
      return { ok: true };
    },
  }]);

  await tools.call({
    name: 'slow',
    arguments: {},
    adminUser: { pk: '1' },
    headers: {},
    requestUrl: `${API_PREFIX}/mcp`,
    abortSignal: requestController.signal,
  });

  assert.equal(handlerSignal.aborted, true);
});

test('lists only endpoints that only read data in read-only mode', async () => {
  const tools = createTools([
    { path: '/get_resource', description: 'Gets a resource.', agent: { onlyReadsData: true }, handler: async () => ({}) },
    { path: '/delete_record', description: 'Deletes a record.', agent: { requiresHumanApproval: true }, handler: async () => ({}) },
  ]);

  assert.deepEqual(tools.list(false).map((tool) => tool.name), ['delete_record', 'get_resource']);
  assert.equal(tools.list(false).find((tool) => tool.name === 'get_resource').annotations.readOnlyHint, true);
  assert.deepEqual(tools.list(true).map((tool) => tool.name), ['get_resource']);
  assert.deepEqual(
    await callTool(tools, 'delete_record', { resourceId: 'cars' }, { readOnly: true }),
    { output: { error: 'Unknown tool: delete_record' }, isError: true },
  );
});

test('names tools by the endpoint path without the baseUrl and API prefix', () => {
  const handler = async () => ({ ok: true });
  const adminforth = {
    activatedPlugins: [],
    config: { baseUrl: '/backoffice' },
    openApi: {
      registeredSchemas: [
        { method: 'post', path: '/backoffice/adminapi/v1/get_resource', description: 'Get resource.', agent: { onlyReadsData: true }, handler },
        { method: 'post', path: '/backoffice/adminapi/v1/delete_record', description: 'Delete record.', agent: { requiresHumanApproval: true }, handler },
        { method: 'post', path: '/backoffice/adminapi/v1/plugin/passkeys/deletePasskey', agent: { hiddenFromAgents: true }, handler },
        { method: 'post', path: '/backoffice/adminapi/v1/express_route', description: 'Express route.' },
      ],
    },
  };

  const tools = new AdminForthApiTools(adminforth, new Set(), PAGE_SIZE, 1_000).list(false);
  assert.deepEqual(tools.map((tool) => tool.name), ['delete_record', 'get_resource']);
});

test('sets every annotation of a tool from the agent flags of its endpoint, with the MCP defaults for flags that are not set', () => {
  const tools = createTools([
    { path: '/create_record', agent: { requiresHumanApproval: false, callsExternalServices: false }, handler: async () => ({}) },
    { path: '/get_resource', agent: { onlyReadsData: true }, handler: async () => ({}) },
    { path: '/update_record', agent: { requiresHumanApproval: true, idempotent: true }, handler: async () => ({}) },
    pluginTool('up1', 'generate_image'),
  ], { activatedPlugins: [pluginInstance({ pluginInstanceId: 'up1', className: 'UploadPlugin', resourceId: 'cars' })] });

  assert.deepEqual(tools.list(false).map((tool) => [tool.name, tool.annotations]), [
    ['create_record', { title: 'Create record', readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false }],
    ['get_resource', { title: 'Get resource', readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: true }],
    ['plugin_UploadPlugin_generate_image', { title: 'Plugin UploadPlugin generate image', readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true }],
    ['update_record', { title: 'Update record', readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true }],
  ]);
});


test('requiresHumanApproval does not intercept execution', async () => {
  const { endpoint, calls } = recordingEndpoint('/delete_record', { ok: true }, { agent: { requiresHumanApproval: true } });
  const result = await callTool(createTools([endpoint]), 'delete_record', { resourceId: 'cars' });
  assert.deepEqual(result, { output: { ok: true }, isError: false });
  assert.equal(calls.length, 1);
});

test('returns the admin panel confirmation when the call needs one', async () => {
  const output = { ok: false, error: 'Confirmation required' };
  const offered = { output: { confirmationUrl: 'https://admin.example/mcp-confirm?id=42', confirmationId: '42' }, isError: true };
  const offers = [];
  const unverifiedRequests = [];
  const { endpoint } = recordingEndpoint('/start_custom_action', output);
  const tools = createTools([endpoint], {
    adminPanelConfirmation: {
      runUnverified: (request, callback) => { unverifiedRequests.push(request); return callback(); },
      offer: (...args) => { offers.push(args); return offered; },
    },
  });
  assert.equal(await callTool(tools, 'start_custom_action', { resourceId: 'cars', recordId: '42' }), offered);
  assert.deepEqual(unverifiedRequests.map(({ body, cookies }) => ({ body, cookies })), [{ body: { resourceId: 'cars', recordId: '42' }, cookies: [] }]);
  assert.deepEqual(offers, [[output, { id: 'secret-1', name: 'Claude Code' }, { pk: '1' }, '/start_custom_action', { resourceId: 'cars', recordId: '42' }, 'https://admin.example']]);
});

test('returns the tool output when the admin panel confirmation does not apply', async () => {
  const { endpoint } = recordingEndpoint('/start_custom_action', { ok: true });
  const tools = createTools([endpoint], {
    adminPanelConfirmation: { runUnverified: (request, callback) => callback(), offer: () => undefined },
  });
  assert.deepEqual(await callTool(tools, 'start_custom_action', { resourceId: 'cars' }), { output: { ok: true }, isError: false });
});
