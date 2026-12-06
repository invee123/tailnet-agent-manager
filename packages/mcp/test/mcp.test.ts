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
import { createTailnetConsoleMcpServer } from '../src/tools.js';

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
`;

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
});
