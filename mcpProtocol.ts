import {
  createMcpHandler,
  InMemoryTransport,
  McpServer,
  type Icon,
  type Implementation,
  type Tool,
  type Transport,
} from '@modelcontextprotocol/server';
import type { SkillsExtension } from '@modelcontextprotocol/server/ext/skills';
import { existsSync, readFileSync } from 'node:fs';

// package.json lies next to the sources when an app runs them (dev-demo) and one folder up from dist/ in the package.
const PACKAGE_JSON_URL = [new URL('package.json', import.meta.url), new URL('../package.json', import.meta.url)]
  .find(existsSync)!;
// The version of the installed @adminforth/mcp package: semantic-release writes it into package.json on publish.
const PLUGIN_VERSION: string = JSON.parse(readFileSync(PACKAGE_JSON_URL, 'utf8')).version;

const UNCACHED = { ttlMs: 0, cacheScope: 'private' } as const;

export interface McpServerPresentation {
  serverInfo: Implementation;
  instructions: string;
}

/**
 * Why a session cannot change data: `server` is the plugin readOnly option, which only the developer of the admin
 * panel changes; `connection` is the choice of the user, who can turn it off on the MCP settings page.
 */
export type McpReadOnly = { reason: 'server' } | { reason: 'connection'; settingsUrl: string };

function readOnlyNote(readOnly: McpReadOnly): string {
  return readOnly.reason === 'server'
    ? 'Changing data is turned off for this user in the admin panel configuration: if the user asks for a change, say that only an administrator can allow it.'
    : `This connection is read-only, as the user chose when connecting: if the user asks for a change, tell them to turn off "Read only" for this connection at ${readOnly.settingsUrl} and reconnect this server.`;
}

export function createMcpServerPresentation(
  brandName: string,
  adminPanelUrl: string,
  guidance = '',
  readOnly?: McpReadOnly,
  icon?: Icon,
): McpServerPresentation {
  const adminPanel = `AdminForth admin panel for "${brandName}" at ${adminPanelUrl}`;
  return {
    serverInfo: {
      name: 'adminforth-mcp',
      title: `${brandName} Admin Panel`,
      version: PLUGIN_VERSION,
      description: `${adminPanel}.`,
      websiteUrl: adminPanelUrl,
      icons: icon && [icon],
    },
    instructions: [
      `This is the ${adminPanel}. Use its tools to ${readOnly ? 'read' : 'read and update'} data allowed for the authenticated user.`,
      readOnly && readOnlyNote(readOnly),
      guidance,
    ].filter(Boolean).join('\n\n'),
  };
}

export interface McpProtocolContext extends McpServerPresentation {
  skills: SkillsExtension;
  listTools: () => Tool[];
  callTool: (
    name: string,
    arguments_: Record<string, unknown> | undefined,
    signal: AbortSignal,
  ) => Promise<{ output: unknown; isError: boolean }>;
}

function createServer({ serverInfo, instructions, skills, listTools, callTool }: McpProtocolContext): McpServer {
  const server = new McpServer(serverInfo, {
    // Skills load once on start. The SDK declares listChanged for resources by default, and clients would then wait on
    // a subscriptions/listen stream, which the endpoint cannot give: it sends only complete responses.
    capabilities: { tools: { listChanged: false }, resources: { listChanged: false } },
    instructions,
    extensions: [skills],
    cacheHints: { 'tools/list': UNCACHED, 'server/discover': UNCACHED },
  });
  server.server.setRequestHandler('tools/list', () => ({ tools: listTools() }));
  server.server.setRequestHandler('tools/call', async ({ params }, ctx) => {
    const { output, isError } = await callTool(params.name, params.arguments, ctx.mcpReq.signal);
    // Compact JSON takes fewer tokens than YAML or indented JSON; it drops the functions and undefined values that
    // handler responses may carry. The output is given only as text, with no outputSchema and structuredContent:
    // ChatGPT gives the model both, so every result took its tokens twice (seen 2026-12-19), and every client reads the
    // text when there is no structuredContent.
    const text = typeof output === 'string' ? output : JSON.stringify(output ?? null);
    return { content: [{ type: 'text', text }], isError };
  });
  return server;
}

export class McpProtocol {
  private readonly contexts = new WeakMap<Request, McpProtocolContext>();
  private readonly handler = createMcpHandler(({ requestInfo }) => createServer(this.contexts.get(requestInfo!)!));

  handle(request: Request, parsedBody: unknown, context: McpProtocolContext): Promise<Response> {
    this.contexts.set(request, context);
    return this.handler.fetch(request, { parsedBody });
  }

  async open(context: McpProtocolContext): Promise<Transport> {
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await createServer(context).connect(serverTransport);
    return clientTransport;
  }
}
