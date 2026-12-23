import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FETCH_SKILL_TOOL_NAME, McpSkills } from '../dist/skills.js';
import { createMcpServerPresentation } from '../dist/mcpProtocol.js';

const PLUGIN_CUSTOM_FOLDER = fileURLToPath(new URL('../custom', import.meta.url));
const SKILL_LIST_INTRO = `Before a task, load the matching skill with ${FETCH_SKILL_TOOL_NAME}, or natively if your client has this server's skills:`;
const PLUGIN_VALUES = { 'pageSize.default': 10, 'pageSize.max': 100, toolCallsPerRequest: 10 };
// Claude Code truncates MCP server instructions after this many characters.
const CLIENT_INSTRUCTIONS_LIMIT = 2048;

function createCustomFolder({ instructions, writeInstructions = 'Write rules.', skills }) {
  const folder = mkdtempSync(join(tmpdir(), 'adminforth-mcp-skills-'));
  if (instructions !== undefined) {
    writeFileSync(join(folder, 'instructions.md'), instructions);
    writeFileSync(join(folder, 'write-instructions.md'), writeInstructions);
  }
  for (const [name, content] of Object.entries(skills)) {
    mkdirSync(join(folder, 'skills', name), { recursive: true });
    writeFileSync(join(folder, 'skills', name, 'SKILL.md'), content);
  }
  return folder;
}

function skillFile(name, description, body, frontmatter = '') {
  return `---\nname: ${name}\ndescription: ${description}\n${frontmatter}---\n${body}\n`;
}

test('renders placeholders and lists skills in the server instructions', () => {
  const skills = new McpSkills(createCustomFolder({
    instructions: '- Load at most {{ pageSize.max }} records.\n',
    writeInstructions: '- Confirm changes of up to {{ pageSize.max }} records.\n',
    skills: {
      zeta: skillFile('zeta-skill', 'Zeta, {{pageSize.default}} rows.', 'Zeta body.'),
      alpha: skillFile('alpha-skill', 'Alpha.', 'Alpha body with {{pageSize.max}}.'),
    },
  }), { 'pageSize.default': 20, 'pageSize.max': 200 });

  assert.equal(
    skills.serverInstructions(false),
    `- Load at most 200 records.\n- Confirm changes of up to 200 records.\n\n${SKILL_LIST_INTRO}\n- alpha-skill: Alpha.\n- zeta-skill: Zeta, 20 rows.`,
  );
  assert.deepEqual(skills.call({ skillName: 'alpha-skill' }, false), { output: 'Alpha body with 200.', isError: false });
});

test('ignores a folder without SKILL.md in a shared skills folder', () => {
  const shared = createCustomFolder({ skills: { cars: skillFile('cars', 'Cars.', 'Cars body.') } });
  mkdirSync(join(shared, 'skills', 'components'));

  const skills = new McpSkills(createCustomFolder({ instructions: 'Rules.', skills: { own: skillFile('own', 'Own.', 'Own body.') } }), {}, [shared]);

  assert.deepEqual(skills.toolDefinition(false).inputSchema.properties.skillName.enum, ['cars', 'own']);
});

test('hides the write rules and the skills that change data from read-only sessions', () => {
  const skills = new McpSkills(createCustomFolder({
    instructions: 'Rules.',
    skills: {
      read: skillFile('read-skill', 'Read.', 'Read body.'),
      write: skillFile('write-skill', 'Write.', 'Write body.', 'changesData: true\n'),
    },
  }), {});

  assert.equal(
    skills.serverInstructions(true),
    `Rules.\n\n${SKILL_LIST_INTRO}\n- read-skill: Read.`,
  );
  assert.deepEqual(skills.toolDefinition(true).inputSchema.properties.skillName.enum, ['read-skill']);
  assert.deepEqual(skills.call({ skillName: 'write-skill' }, true), {
    output: { error: 'Unknown skill: write-skill', skills: ['read-skill'] },
    isError: true,
  });
  assert.match(skills.serverInstructions(false), /Rules\.\nWrite rules\.[\s\S]*- write-skill: Write\./);
  assert.deepEqual(skills.toolDefinition(false).inputSchema.properties.skillName.enum, ['read-skill', 'write-skill']);
  assert.equal(skills.call({ skillName: 'write-skill' }, false).output, 'Write body.');
});

test('describes fetch_skill with the skill names as an enum', () => {
  const skills = new McpSkills(createCustomFolder({
    instructions: 'Rules.',
    skills: { only: skillFile('only-skill', 'Only.', 'Body.') },
  }), {});

  const tool = skills.toolDefinition(false);
  assert.equal(tool.name, FETCH_SKILL_TOOL_NAME);
  assert.deepEqual(tool.inputSchema.properties.skillName.enum, ['only-skill']);
  assert.deepEqual(tool.inputSchema.required, ['skillName']);
});

test('returns an error with the skill list for an unknown skill', () => {
  const skills = new McpSkills(createCustomFolder({
    instructions: 'Rules.',
    skills: { only: skillFile('only-skill', 'Only.', 'Body.') },
  }), {});

  assert.deepEqual(skills.call({ skillName: 'missing' }, false), {
    output: { error: 'Unknown skill: missing', skills: ['only-skill'] },
    isError: true,
  });
});

test('adds skills of shared custom folders as written, keeping the first skill of a name', () => {
  const skills = new McpSkills(
    createCustomFolder({ instructions: 'Rules.', skills: { fetch: skillFile('fetch-data', 'Own.', 'Own body.') } }),
    {},
    [
      createCustomFolder({
        skills: {
          fetch: skillFile('fetch-data', 'Project.', 'Project body.'),
          report: skillFile('report', 'Report.', 'Show {{ row.name }}.'),
        },
      }),
      createCustomFolder({ skills: {} }),
      createCustomFolder({ skills: { report: skillFile('report', 'Plugin report.', 'Plugin body.') } }),
      createCustomFolder({ skills: { dashboard: skillFile('dashboard', 'Dashboard.', 'Dashboard body.') } }),
    ],
  );

  assert.deepEqual(skills.toolDefinition(false).inputSchema.properties.skillName.enum, ['dashboard', 'fetch-data', 'report']);
  assert.equal(skills.call({ skillName: 'fetch-data' }, false).output, 'Own body.');
  assert.equal(skills.call({ skillName: 'report' }, false).output, 'Show {{ row.name }}.');
});

test('serves the same skills through the Skills extension, with placeholders filled', async () => {
  const description = 'Zeta: "quoted", {{pageSize.default}} rows. ' + 'Long text that YAML would fold. '.repeat(8).trim();
  const skills = new McpSkills(createCustomFolder({
    instructions: 'Rules.',
    skills: {
      zeta: skillFile('zeta-skill', `'${description}'`, 'Zeta body with {{pageSize.default}}.'),
      write: skillFile('write-skill', 'Write.', 'Write body.', 'changesData: true\n'),
      number: skillFile('"404"', 'Number.', 'Number body.'),
    },
  }), { 'pageSize.default': 20 }, [createCustomFolder({ skills: { chats: skillFile('job-chats', 'Chats.', 'Show {{ row.name }}.') } })]);

  const extension = await skills.skillsExtension(false);
  assert.deepEqual(extension.entries.map(({ uri, frontmatter }) => [uri, frontmatter]), [
    ['skill://adminforth/404/SKILL.md', { name: '404', description: 'Number.' }],
    ['skill://adminforth/job-chats/SKILL.md', { name: 'job-chats', description: 'Chats.' }],
    ['skill://adminforth/write-skill/SKILL.md', { name: 'write-skill', description: 'Write.' }],
    ['skill://adminforth/zeta-skill/SKILL.md', { name: 'zeta-skill', description: description.replace('{{pageSize.default}}', '20') }],
  ]);
  const readOnlyExtension = await skills.skillsExtension(true);
  assert.deepEqual(readOnlyExtension.entries.map((entry) => entry.frontmatter.name), ['404', 'job-chats', 'zeta-skill']);
});

test('serves a skill whose name the Agent Skills format does not allow only through fetch_skill', async () => {
  const skills = new McpSkills(createCustomFolder({
    instructions: 'Rules.',
    skills: { email: skillFile('email_counts', 'Email.', 'Email body.'), only: skillFile('only-skill', 'Only.', 'Body.') },
  }), {});

  const { entries } = await skills.skillsExtension(false);
  assert.deepEqual(entries.map((entry) => entry.frontmatter.name), ['only-skill']);
  assert.equal(skills.call({ skillName: 'email_counts' }, false).output, 'Email body.');
});

test('reads skill files with Windows line endings', () => {
  const skills = new McpSkills(createCustomFolder({ instructions: 'Rules.', skills: { own: skillFile('own', 'Own.', 'Own body.') } }), {}, [
    createCustomFolder({ skills: { crlf: '---\r\nname: crlf\r\ndescription: CRLF.\r\n---\r\nBody.\r\n' } }),
  ]);

  assert.equal(skills.call({ skillName: 'crlf' }, false).output, 'Body.');
});

test('fails on an unknown placeholder', () => {
  const folder = createCustomFolder({ instructions: 'Use {{unknown.value}}.', skills: {} });

  assert.throws(() => new McpSkills(folder, {}), /unknown placeholder \{\{unknown\.value\}\} in .*instructions\.md/);
});

test('loads the bundled instructions and skills with the plugin values', async () => {
  const skills = new McpSkills(PLUGIN_CUSTOM_FOLDER, PLUGIN_VALUES);

  assert.deepEqual(skills.toolDefinition(false).inputSchema.properties.skillName.enum, ['analyze-data', 'fetch-data', 'mutate-data']);
  assert.deepEqual(skills.toolDefinition(true).inputSchema.properties.skillName.enum, ['analyze-data', 'fetch-data']);
  for (const readOnly of [false, true]) {
    const { entries } = await skills.skillsExtension(readOnly);
    assert.deepEqual(
      entries.map((entry) => entry.frontmatter.name),
      skills.toolDefinition(readOnly).inputSchema.properties.skillName.enum,
    );
  }
  assert.doesNotMatch(skills.serverInstructions(false), /\{\{/);
  for (const skillName of ['analyze-data', 'fetch-data', 'mutate-data']) {
    assert.doesNotMatch(skills.call({ skillName }, false).output, /\{\{/);
  }
});

test('fits the bundled server instructions into the client limit', () => {
  const adminPanelUrl = 'https://operations-admin.northwind-logistics.example.com/backoffice/admin';
  const skills = new McpSkills(PLUGIN_CUSTOM_FOLDER, {
    'pageSize.default': 1000,
    'pageSize.max': 10000,
    toolCallsPerRequest: 100,
  });
  for (const readOnly of [undefined, { reason: 'server' }, { reason: 'connection', settingsUrl: `${adminPanelUrl}/settings/mcp` }]) {
    const { instructions } = createMcpServerPresentation(
      'Northwind Logistics Operations Back Office',
      adminPanelUrl,
      skills.serverInstructions(Boolean(readOnly)),
      readOnly,
    );

    assert.ok(
      instructions.length < CLIENT_INSTRUCTIONS_LIMIT,
      `server instructions are ${instructions.length} characters (${readOnly?.reason ?? 'write'}), clients cut them after ${CLIENT_INSTRUCTIONS_LIMIT}`,
    );
  }
});
