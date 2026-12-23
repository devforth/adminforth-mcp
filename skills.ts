import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { logger } from 'adminforth';
import YAML from 'yaml';
import type { Tool } from '@modelcontextprotocol/server';
import { memorySkillFiles, SkillsExtension, type SkillWarning } from '@modelcontextprotocol/server/ext/skills';

export const FETCH_SKILL_TOOL_NAME = 'fetch_skill';
const INSTRUCTIONS_FILE_NAME = 'instructions.md';
const WRITE_INSTRUCTIONS_FILE_NAME = 'write-instructions.md';
const SKILLS_DIR_NAME = 'skills';
const SKILL_FILE_NAME = 'SKILL.md';
// Skills are served at skill://adminforth/<name>/SKILL.md
const SKILL_URI_PREFIX = 'adminforth';
// SKILL.md starts with YAML frontmatter between two --- lines, the rest is the skill body.
const SKILL_FILE_RE = /^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/;
// Placeholders like {{pageSize.max}} in instructions and skills are filled from plugin options.
const TEMPLATE_PLACEHOLDER_RE = /\{\{\s*([\w.]+)\s*\}\}/g;

type TemplateValues = Record<string, string | number>;
type RenderSkillText = (text: string, file: string) => string;

interface McpSkill {
  name: string;
  description: string;
  instructions: string;
  changesData: boolean;
}

function renderTemplate(template: string, values: TemplateValues, source: string): string {
  return template.replace(TEMPLATE_PLACEHOLDER_RE, (_, key: string) => {
    if (!(key in values)) {
      throw new Error(`AdminForthMcpPlugin: unknown placeholder {{${key}}} in ${source}`);
    }
    return String(values[key]);
  });
}

function readSkill(skillsDir: string, directoryName: string, render: RenderSkillText): McpSkill {
  const file = join(skillsDir, directoryName, SKILL_FILE_NAME);
  const [, frontmatter, body] = readFileSync(file, 'utf8').match(SKILL_FILE_RE)!;
  const metadata = YAML.parse(frontmatter) as { name: string; description: string; changesData?: boolean };
  return {
    name: metadata.name,
    description: render(metadata.description, file),
    instructions: render(body.trim(), file),
    changesData: metadata.changesData ?? false,
  };
}

function readSkills(skillsDir: string, render: RenderSkillText): McpSkill[] {
  return readdirSync(skillsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && existsSync(join(skillsDir, entry.name, SKILL_FILE_NAME)))
    .map((entry) => readSkill(skillsDir, entry.name, render));
}

/** SKILL.md as clients get it: with placeholders filled, and only the frontmatter fields the Agent Skills format needs. */
function renderSkillFile({ name, description, instructions }: McpSkill): string {
  return `---\nname: ${JSON.stringify(name)}\ndescription: ${JSON.stringify(description)}\n---\n\n${instructions}\n`;
}

function loadSkillsExtension(skills: McpSkill[], onWarning: (warning: SkillWarning) => void): Promise<SkillsExtension> {
  const files = Object.fromEntries(skills.map((skill) => [`${skill.name}/${SKILL_FILE_NAME}`, renderSkillFile(skill)]));
  return SkillsExtension.load(memorySkillFiles(files), { prefix: SKILL_URI_PREFIX, onWarning });
}

function readInstructions(customFolderPath: string, fileName: string, values: TemplateValues): string {
  const file = join(customFolderPath, fileName);
  return renderTemplate(readFileSync(file, 'utf8').trim(), values, file);
}

/**
 * Guidance for MCP clients, kept as Markdown in the plugin `custom` folder: `instructions.md` holds the rules every
 * client gets in the server instructions, `write-instructions.md` the rules only clients that can change data get,
 * `skills/<name>/SKILL.md` the detailed rules for a task. A skill with `changesData: true` in its frontmatter is hidden
 * from read-only sessions, which have no tools to follow it.
 * Every client gets the skills both through the MCP Skills extension (SEP-2640) and through fetch_skill. The server
 * cannot choose one: Claude Code does not declare the extension on server/discover and tools/list, which carry the
 * instructions and fetch_skill, and its MCP skills may be turned off.
 * Skills from `skills` of the shared custom folders (the project and other plugins) are added as written; a skill
 * whose name is already taken by the plugin or an earlier folder is skipped.
 */
export class McpSkills {
  private readonly instructions: string;
  private readonly writeInstructions: string;
  private readonly skills: Map<string, McpSkill>;
  private readonly extension: Promise<SkillsExtension>;
  private readonly readOnlyExtension: Promise<SkillsExtension>;

  constructor(customFolderPath: string, values: TemplateValues, sharedCustomFolderPaths: string[] = []) {
    this.instructions = readInstructions(customFolderPath, INSTRUCTIONS_FILE_NAME, values);
    this.writeInstructions = readInstructions(customFolderPath, WRITE_INSTRUCTIONS_FILE_NAME, values);

    const skills = [
      ...readSkills(join(customFolderPath, SKILLS_DIR_NAME), (text, file) => renderTemplate(text, values, file)),
      ...sharedCustomFolderPaths
        .map((folderPath) => join(folderPath, SKILLS_DIR_NAME))
        .filter((skillsDir) => existsSync(skillsDir))
        .flatMap((skillsDir) => readSkills(skillsDir, (text) => text)),
    ];
    this.skills = new Map(
      skills
        .filter((skill, index) => skills.findIndex((other) => other.name === skill.name) === index)
        .sort((left, right) => left.name.localeCompare(right.name))
        .map((skill) => [skill.name, skill]),
    );
    this.extension = loadSkillsExtension(this.available(false), ({ path, message }) => {
      logger.warn(`AdminForthMcpPlugin: skill ${path} is served only through ${FETCH_SKILL_TOOL_NAME}: ${message}`);
    });
    // Holds a part of the same skills, their problems are already logged.
    this.readOnlyExtension = loadSkillsExtension(this.available(true), () => {});
  }

  private available(readOnly: boolean): McpSkill[] {
    return Array.from(this.skills.values()).filter((skill) => !(readOnly && skill.changesData));
  }

  private availableNames(readOnly: boolean): string[] {
    return this.available(readOnly).map((skill) => skill.name);
  }

  skillsExtension(readOnly: boolean): Promise<SkillsExtension> {
    return readOnly ? this.readOnlyExtension : this.extension;
  }

  serverInstructions(readOnly: boolean): string {
    const skillList = this.available(readOnly)
      .map((skill) => `- ${skill.name}: ${skill.description}`)
      .join('\n');
    return [
      readOnly ? this.instructions : `${this.instructions}\n${this.writeInstructions}`,
      `Before a task, load the matching skill with ${FETCH_SKILL_TOOL_NAME}, or natively if your client has this server's skills:\n${skillList}`,
    ].join('\n\n');
  }

  toolDefinition(readOnly: boolean): Tool {
    const names = this.availableNames(readOnly);
    return {
      name: FETCH_SKILL_TOOL_NAME,
      description: `Returns the detailed rules of a skill for working with this admin panel. Load the matching skill before the task, unless you already loaded it as a skill of your client. Skills: ${names.join(', ')}.`,
      inputSchema: {
        type: 'object',
        required: ['skillName'],
        properties: {
          skillName: { type: 'string', enum: names },
        },
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    };
  }

  call(args: Record<string, unknown> | undefined, readOnly: boolean): { output: unknown; isError: boolean } {
    const skill = this.available(readOnly).find((available) => available.name === String(args?.skillName));
    if (!skill) {
      return {
        output: { error: `Unknown skill: ${args?.skillName}`, skills: this.availableNames(readOnly) },
        isError: true,
      };
    }
    return { output: skill.instructions, isError: false };
  }
}
