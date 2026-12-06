import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { BackendClient } from './backend-client.js';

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

export function createTailnetConsoleMcpServer(client: BackendClient): McpServer {
  const server = new McpServer({
    name: 'tailnet-console',
    version: '1.0.0',
  });

  server.registerTool(
    'list-devices',
    {
      description: 'List configured tailnet devices, transport modes, SSH users, tags, allowed ops, and allowed roots.',
      inputSchema: {},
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

  server.registerTool(
    'run-command',
    {
      description: 'Execute an argv command array on a tailnet device (never passes raw shell strings).',
      inputSchema: {
        device: z.string().min(1).describe('MagicDNS hostname of the target device'),
        argv: z.array(z.string()).min(1).describe('Executable and argument vector'),
        cwd: z.string().optional().describe('Optional absolute working directory on the device'),
        timeoutMs: z.number().int().positive().optional().describe('Optional timeout in milliseconds'),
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

  server.registerTool(
    'list-files',
    {
      description: 'List directory entries on a tailnet device (over SFTP or local transport).',
      inputSchema: {
        device: z.string().min(1).describe('MagicDNS hostname of the target device'),
        path: z.string().min(1).describe('Absolute POSIX directory path'),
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

  server.registerTool(
    'read-file',
    {
      description: 'Read a file on a tailnet device (UTF-8 text or base64 for binary).',
      inputSchema: {
        device: z.string().min(1).describe('MagicDNS hostname of the target device'),
        path: z.string().min(1).describe('Absolute POSIX file path'),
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

  server.registerTool(
    'write-file',
    {
      description: 'Write a file on a tailnet device within its allowedRoots.',
      inputSchema: {
        device: z.string().min(1).describe('MagicDNS hostname of the target device'),
        path: z.string().min(1).describe('Absolute POSIX file path'),
        content: z.string().describe('File contents (UTF-8 or base64 depending on encoding)'),
        encoding: z.enum(['utf8', 'base64']).optional().describe('Content encoding (defaults to utf8)'),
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

  server.registerTool(
    'start-session',
    {
      description: 'Create or ensure a detached tmux session on a tailnet device.',
      inputSchema: {
        device: z.string().min(1).describe('MagicDNS hostname of the target device'),
        name: z.string().min(1).describe('tmux session name [a-zA-Z0-9._-]'),
        cwd: z.string().optional().describe('Optional initial working directory'),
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

  server.registerTool(
    'attach-session',
    {
      description:
        'Attach to a tmux session via backend WebSocket, optionally send input, capture terminal output, and cleanly detach.',
      inputSchema: {
        device: z.string().min(1).describe('MagicDNS hostname of the target device'),
        name: z.string().min(1).describe('tmux session name to attach/resume'),
        input: z.string().optional().describe('Optional keystrokes/command text to write after attach'),
        waitMs: z.number().int().min(50).max(10_000).optional().describe('Output collection window in ms'),
        cols: z.number().int().min(20).max(400).optional().describe('Terminal columns'),
        rows: z.number().int().min(5).max(200).optional().describe('Terminal rows'),
        stripAnsi: z.boolean().optional().describe('Strip ANSI escape sequences from output (default true)'),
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

  return server;
}
