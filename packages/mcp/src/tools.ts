import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { BackendClient } from './backend-client.js';

export const ALL_MCP_TOOLS = [
  'list-devices',
  'run-command',
  'list-files',
  'read-file',
  'write-file',
  'start-session',
  'attach-session',
] as const;

export type McpToolName = (typeof ALL_MCP_TOOLS)[number];

export const READ_ONLY_MCP_TOOLS: readonly McpToolName[] = [
  'list-devices',
  'list-files',
  'read-file',
];

export interface McpToolFilterOptions {
  readOnly?: boolean;
  allowedTools?: readonly string[];
  disabledTools?: readonly string[];
}

function assertKnownToolNames(names: readonly string[], source: string): McpToolName[] {
  const known = new Set<string>(ALL_MCP_TOOLS);
  const validated: McpToolName[] = [];
  for (const raw of names) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    if (!known.has(trimmed)) {
      throw new Error(
        `Unknown MCP tool "${trimmed}" in ${source} (expected one of: ${ALL_MCP_TOOLS.join(', ')})`,
      );
    }
    validated.push(trimmed as McpToolName);
  }
  return validated;
}

export function resolveEnabledMcpTools(options?: McpToolFilterOptions): Set<McpToolName> {
  let enabled = new Set<McpToolName>(options?.readOnly ? READ_ONLY_MCP_TOOLS : ALL_MCP_TOOLS);

  if (options?.allowedTools !== undefined) {
    const allowed = new Set(assertKnownToolNames(options.allowedTools, 'allowedTools'));
    enabled = new Set([...enabled].filter((tool) => allowed.has(tool)));
  }

  if (options?.disabledTools !== undefined) {
    const disabled = assertKnownToolNames(options.disabledTools, 'disabledTools');
    for (const tool of disabled) {
      enabled.delete(tool);
    }
  }

  return enabled;
}

function parseBooleanEnvFlag(rawValue: string | undefined, varName: string): boolean {
  if (rawValue === undefined) return false;
  const normalized = rawValue.trim().toLowerCase();
  if (normalized === '' || normalized === '0' || normalized === 'false' || normalized === 'no') {
    return false;
  }
  if (normalized === '1' || normalized === 'true' || normalized === 'yes') {
    return true;
  }
  throw new Error(`Invalid boolean value "${rawValue}" for ${varName}`);
}

function parseCsvEnvList(rawValue: string | undefined): string[] | undefined {
  if (rawValue === undefined) return undefined;
  const trimmed = rawValue.trim();
  if (!trimmed) return undefined;
  return trimmed
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

export function parseMcpToolFilterFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): McpToolFilterOptions {
  const readOnly = parseBooleanEnvFlag(
    env.TAILNET_CONSOLE_MCP_READ_ONLY,
    'TAILNET_CONSOLE_MCP_READ_ONLY',
  );
  const allowedTools = parseCsvEnvList(env.TAILNET_CONSOLE_MCP_ALLOWED_TOOLS);
  const disabledTools = parseCsvEnvList(env.TAILNET_CONSOLE_MCP_DISABLED_TOOLS);
  const options: McpToolFilterOptions = {
    readOnly,
    ...(allowedTools !== undefined ? { allowedTools } : {}),
    ...(disabledTools !== undefined ? { disabledTools } : {}),
  };
  resolveEnabledMcpTools(options);
  return options;
}

function jsonContent(data: unknown) {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }],
  };
}

function errorContent(err: unknown) {
  const message = err instanceof Error ? err.message : String(err);
  return {
    isError: true,
    content: [{ type: 'text' as const, text: `Error: ${message}` }],
  };
}

export function createTailnetConsoleMcpServer(
  client: BackendClient,
  options?: McpToolFilterOptions,
): McpServer {
  const enabled = resolveEnabledMcpTools(options);
  const server = new McpServer({
    name: 'tailnet-console',
    version: '1.0.0',
  });

  if (enabled.has('list-devices')) {
    server.registerTool(
      'list-devices',
      {
        title: 'List Tailnet Devices',
        description:
          'List configured tailnet devices, transport modes, sessionMode (tmux vs powershell), SSH users, tags, allowed ops, allowed roots, and optional allowedCommands.',
        inputSchema: {},
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
      },
      async () => {
        try {
          const devices = await client.listDevices();
          return jsonContent({ devices });
        } catch (err) {
          return errorContent(err);
        }
      },
    );
  }

  if (enabled.has('run-command')) {
    server.registerTool(
      'run-command',
      {
        title: 'Run Command',
        description: 'Execute an argv command array on a tailnet device (never passes raw shell strings).',
        inputSchema: {
          device: z.string().min(1).describe('MagicDNS hostname of the target device'),
          argv: z.array(z.string()).min(1).describe('Executable and argument vector'),
          cwd: z.string().optional().describe('Optional absolute working directory on the device'),
          timeoutMs: z.number().int().positive().optional().describe('Optional timeout in milliseconds'),
        },
        annotations: {
          readOnlyHint: false,
          destructiveHint: true,
          idempotentHint: false,
          openWorldHint: true,
        },
      },
      async ({ device, argv, cwd, timeoutMs }) => {
        try {
          const result = await client.runCommand(device, { argv, cwd, timeoutMs });
          return jsonContent(result);
        } catch (err) {
          return errorContent(err);
        }
      },
    );
  }

  if (enabled.has('list-files')) {
    server.registerTool(
      'list-files',
      {
        title: 'List Directory Files',
        description: 'List directory entries on a tailnet device (over SFTP or local transport).',
        inputSchema: {
          device: z.string().min(1).describe('MagicDNS hostname of the target device'),
          path: z.string().min(1).describe('Absolute POSIX directory path'),
        },
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
      },
      async ({ device, path }) => {
        try {
          const result = await client.listFiles(device, path);
          return jsonContent(result);
        } catch (err) {
          return errorContent(err);
        }
      },
    );
  }

  if (enabled.has('read-file')) {
    server.registerTool(
      'read-file',
      {
        title: 'Read File',
        description: 'Read a file on a tailnet device (UTF-8 text or base64 for binary).',
        inputSchema: {
          device: z.string().min(1).describe('MagicDNS hostname of the target device'),
          path: z.string().min(1).describe('Absolute POSIX file path'),
        },
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
      },
      async ({ device, path }) => {
        try {
          const result = await client.readFile(device, path);
          return jsonContent(result);
        } catch (err) {
          return errorContent(err);
        }
      },
    );
  }

  if (enabled.has('write-file')) {
    server.registerTool(
      'write-file',
      {
        title: 'Write File',
        description: 'Write a file on a tailnet device within its allowedRoots.',
        inputSchema: {
          device: z.string().min(1).describe('MagicDNS hostname of the target device'),
          path: z.string().min(1).describe('Absolute POSIX file path'),
          content: z.string().describe('File contents (UTF-8 or base64 depending on encoding)'),
          encoding: z.enum(['utf8', 'base64']).optional().describe('Content encoding (defaults to utf8)'),
        },
        annotations: {
          readOnlyHint: false,
          destructiveHint: true,
          idempotentHint: true,
          openWorldHint: false,
        },
      },
      async ({ device, path, content, encoding }) => {
        try {
          const result = await client.writeFile(device, { path, content, encoding });
          return jsonContent(result);
        } catch (err) {
          return errorContent(err);
        }
      },
    );
  }

  if (enabled.has('start-session')) {
    server.registerTool(
      'start-session',
      {
        title: 'Start tmux Session',
        description:
          'Create or ensure a detached persistent tmux session on a tailnet device (for sessionMode "tmux" devices; not used on ephemeral "powershell" devices).',
        inputSchema: {
          device: z.string().min(1).describe('MagicDNS hostname of the target device'),
          name: z.string().min(1).describe('tmux session name [a-zA-Z0-9._-]'),
          cwd: z.string().optional().describe('Optional initial working directory'),
        },
        annotations: {
          readOnlyHint: false,
          destructiveHint: true,
          idempotentHint: true,
          openWorldHint: true,
        },
      },
      async ({ device, name, cwd }) => {
        try {
          const result = await client.startSession(device, name, cwd);
          return jsonContent(result);
        } catch (err) {
          return errorContent(err);
        }
      },
    );
  }

  if (enabled.has('attach-session')) {
    server.registerTool(
      'attach-session',
      {
        title: 'Attach Terminal Session',
        description:
          'Attach to a device terminal session via backend WebSocket, optionally send input, capture terminal output, and disconnect. Detaches without killing tmux on "tmux" devices; "powershell" devices run a live ephemeral PowerShell shell that exits on disconnect.',
        inputSchema: {
          device: z.string().min(1).describe('MagicDNS hostname of the target device'),
          name: z.string().min(1).describe('tmux session name to attach/resume'),
          input: z.string().optional().describe('Optional keystrokes/command text to write after attach'),
          waitMs: z.number().int().min(50).max(10_000).optional().describe('Output collection window in ms'),
          cols: z.number().int().min(20).max(400).optional().describe('Terminal columns'),
          rows: z.number().int().min(5).max(200).optional().describe('Terminal rows'),
          stripAnsi: z.boolean().optional().describe('Strip ANSI escape sequences from output (default true)'),
        },
        annotations: {
          readOnlyHint: false,
          destructiveHint: true,
          idempotentHint: false,
          openWorldHint: true,
        },
      },
      async ({ device, name, input, waitMs, cols, rows, stripAnsi }) => {
        try {
          const result = await client.attachSessionSnapshot({
            device,
            name,
            input,
            waitMs,
            cols,
            rows,
            stripAnsi,
          });
          return jsonContent(result);
        } catch (err) {
          return errorContent(err);
        }
      },
    );
  }

  return server;
}
