import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { parseDevicesInventoryYaml } from '../../backend/src/config/devices.js';
import { loadBackendEnv } from '../../backend/src/config/env.js';
import { createBackendServer, type RunningBackendServer } from '../../backend/src/server.js';
import { BackendClient } from '../src/backend-client.js';
import {
  createTailnetConsoleMcpServer,
  parseMcpToolFilterFromEnv,
  READ_ONLY_MCP_TOOLS,
} from '../src/tools.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const TMP_DIR = path.join(REPO_ROOT, '.test-tmp', 'mcp-test');

const INVENTORY_YAML = `
devices:
  linux-box.tailnet-name.ts.net:
    displayName: "Linux Box"
    sshUser: alice
    tags: ["linux"]
    allowedOps: ["exec", "files-read", "files-write", "sessions"]
    allowedRoots: ["/home/alice"]
  win-pc.tailnet-name.ts.net:
    displayName: "Windows PC"
    sshUser: alex
    tags: ["windows"]
    sessionMode: powershell
    allowedOps: ["files-read", "files-write", "sessions"]
    allowedRoots: ["/C:/Users/alex"]
`;

function textOf(result: { content?: Array<{ type: string; text?: string }> }): string {
  for (const block of result.content ?? []) {
    if (block.type === 'text' && typeof block.text === 'string') return block.text;
  }
  return '';
}

describe('MCP server over backend HTTP/WS API', () => {
  let backend: RunningBackendServer;
  let mcpClient: Client;

  before(async () => {
    await fs.rm(TMP_DIR, { recursive: true, force: true });
    await fs.mkdir(TMP_DIR, { recursive: true });

    const env = loadBackendEnv({
      ...process.env,
      TAILNET_CONSOLE_AUTH_MODE: 'local-dev',
      TAILNET_CONSOLE_SSH_MODE: 'mock',
      TAILNET_CONSOLE_PORT: '0',
      AUDIT_LOG_PATH: path.join(TMP_DIR, 'audit.jsonl'),
    });
    backend = createBackendServer({
      env,
      host: '127.0.0.1',
      inventory: parseDevicesInventoryYaml(INVENTORY_YAML),
    });
    const addr = await backend.start();

    const apiClient = new BackendClient(`http://127.0.0.1:${addr.port}`);
    const mcpServer = createTailnetConsoleMcpServer(apiClient);
    mcpClient = new Client({ name: 'test-client', version: '0.1.0' });

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([mcpServer.connect(serverTransport), mcpClient.connect(clientTransport)]);
  });

  after(async () => {
    await mcpClient?.close();
    await backend?.stop();
    await fs.rm(TMP_DIR, { recursive: true, force: true });
  });

  it('registers all 7 required tools and executes them end-to-end', async () => {
    const { tools } = await mcpClient.listTools();
    const names = tools.map((t) => t.name).sort();
    assert.deepEqual(names, [
      'attach-session',
      'list-devices',
      'list-files',
      'read-file',
      'run-command',
      'start-session',
      'write-file',
    ]);

    const device = 'linux-box.tailnet-name.ts.net';

    const listDevRes = await mcpClient.callTool({ name: 'list-devices', arguments: {} });
    assert.equal(listDevRes.isError, undefined);

    const execRes = await mcpClient.callTool({
      name: 'run-command',
      arguments: { device, argv: ['echo', 'from-mcp'] },
    });
    assert.match(JSON.stringify(execRes.content), /from-mcp/);

    await mcpClient.callTool({
      name: 'write-file',
      arguments: { device, path: '/home/alice/mcp.txt', content: 'hello mcp' },
    });
    const listFilesRes = await mcpClient.callTool({
      name: 'list-files',
      arguments: { device, path: '/home/alice' },
    });
    assert.match(JSON.stringify(listFilesRes.content), /mcp\.txt/);

    const readRes = await mcpClient.callTool({
      name: 'read-file',
      arguments: { device, path: '/home/alice/mcp.txt' },
    });
    assert.match(JSON.stringify(readRes.content), /hello mcp/);

    const startRes = await mcpClient.callTool({
      name: 'start-session',
      arguments: { device, name: 'agent-session' },
    });
    assert.match(JSON.stringify(startRes.content), /agent-session/);

    const attachRes = await mcpClient.callTool({
      name: 'attach-session',
      arguments: { device, name: 'agent-session', input: 'uname -a\r', waitMs: 120 },
    });
    assert.match(JSON.stringify(attachRes.content), /ran: uname -a/);
  });

  it('publishes MCP tool annotations on all 7 tools', async () => {
    const { tools } = await mcpClient.listTools();
    const byName = new Map(tools.map((t) => [t.name, t]));

    for (const roTool of ['list-devices', 'list-files', 'read-file']) {
      assert.equal(byName.get(roTool)?.annotations?.readOnlyHint, true);
      assert.equal(byName.get(roTool)?.annotations?.destructiveHint, false);
    }
    for (const destructiveTool of ['write-file', 'run-command', 'start-session', 'attach-session']) {
      assert.equal(byName.get(destructiveTool)?.annotations?.readOnlyHint, false);
      assert.equal(byName.get(destructiveTool)?.annotations?.destructiveHint, true);
    }
    assert.equal(byName.get('start-session')?.annotations?.idempotentHint, true);
  });

  it('filters exposed tools via readOnly, allowedTools, disabledTools, and env parsing', async () => {
    const apiClient = new BackendClient('http://127.0.0.1:1');

    const roServer = createTailnetConsoleMcpServer(apiClient, { readOnly: true });
    const roClient = new Client({ name: 'ro-client', version: '0.1.0' });
    const [roClientTransport, roServerTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([roServer.connect(roServerTransport), roClient.connect(roClientTransport)]);
    try {
      const { tools } = await roClient.listTools();
      assert.deepEqual(
        tools.map((t) => t.name).sort(),
        [...READ_ONLY_MCP_TOOLS].sort(),
      );
    } finally {
      await roClient.close();
    }

    const customServer = createTailnetConsoleMcpServer(apiClient, {
      allowedTools: ['list-devices', 'read-file', 'write-file'],
      disabledTools: ['write-file'],
    });
    const customClient = new Client({ name: 'custom-client', version: '0.1.0' });
    const [customClientTransport, customServerTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([
      customServer.connect(customServerTransport),
      customClient.connect(customClientTransport),
    ]);
    try {
      const { tools } = await customClient.listTools();
      assert.deepEqual(
        tools.map((t) => t.name).sort(),
        ['list-devices', 'read-file'],
      );
    } finally {
      await customClient.close();
    }

    const parsedEnv = parseMcpToolFilterFromEnv({
      TAILNET_CONSOLE_MCP_READ_ONLY: 'true',
      TAILNET_CONSOLE_MCP_ALLOWED_TOOLS: 'list-devices, read-file',
      TAILNET_CONSOLE_MCP_DISABLED_TOOLS: 'read-file',
    });
    assert.deepEqual(parsedEnv, {
      readOnly: true,
      allowedTools: ['list-devices', 'read-file'],
      disabledTools: ['read-file'],
    });

    assert.throws(
      () => parseMcpToolFilterFromEnv({ TAILNET_CONSOLE_MCP_READ_ONLY: 'maybe' }),
      /Invalid boolean value/,
    );
    assert.throws(
      () => parseMcpToolFilterFromEnv({ TAILNET_CONSOLE_MCP_ALLOWED_TOOLS: 'nonexistent-tool' }),
      /Unknown MCP tool/,
    );
  });

  it('supports ephemeral powershell sessionMode devices over the MCP API', async () => {
    const device = 'win-pc.tailnet-name.ts.net';

    const listRes = await mcpClient.callTool({ name: 'list-devices', arguments: {} });
    assert.equal(listRes.isError, undefined);
    const listPayload = JSON.parse(textOf(listRes)) as {
      devices: Array<{ hostname: string; sessionMode?: string }>;
    };
    const win = listPayload.devices.find((d) => d.hostname === device);
    assert.ok(win, 'windows device should appear in list-devices');
    assert.equal(win.sessionMode, 'powershell');

    const startRes = await mcpClient.callTool({
      name: 'start-session',
      arguments: { device, name: 'agent-session' },
    });
    assert.equal(startRes.isError, true);
    const startText = textOf(startRes);
    assert.match(startText, /ephemeral PowerShell sessions/);
    assert.match(startText, /WSL/);

    const attachRes = await mcpClient.callTool({
      name: 'attach-session',
      arguments: { device, name: 'powershell', input: 'Get-Date\r', waitMs: 300 },
    });
    assert.equal(attachRes.isError, undefined);
    const snapshot = JSON.parse(textOf(attachRes)) as {
      sessionMode: string;
      persistent: boolean;
      output: string;
    };
    assert.equal(snapshot.sessionMode, 'powershell');
    assert.equal(snapshot.persistent, false);
    assert.match(
      snapshot.output,
      /\[mock-powershell\] connected on win-pc\.tailnet-name\.ts\.net/,
    );
    assert.match(snapshot.output, /\[mock-powershell\] ran: Get-Date/);
  });
});
