import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import { SecurityError } from '@tailnet-console/shared';
import {
  loadDevicesInventory,
  parseDevicesInventoryYaml,
  serializeDevicesInventoryYaml,
} from '../src/config/devices.js';
import { loadBackendEnv } from '../src/config/env.js';
import { serveStaticAsset } from '../src/routes/static.js';
import { createBackendServer, type RunningBackendServer } from '../src/server.js';
import { classifySshConnectError } from '../src/ssh/ssh2-transport.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const TMP_DIR = path.join(REPO_ROOT, '.test-tmp', 'backend-test');
const AUDIT_FILE = path.join(TMP_DIR, 'audit.jsonl');

const TEST_DEVICES_YAML = `
defaults:
  sshPort: 22
  connectTimeoutMs: 5000
  commandTimeoutMs: 5000
auth:
  allowedUsers: []
  allowedTags: []
devices:
  linux-box.tailnet-name.ts.net:
    displayName: "Linux Box"
    sshUser: alice
    tags: ["linux"]
    allowedOps: ["exec", "files-read", "files-write", "sessions"]
    allowedRoots: ["/home/alice"]
  readonly.tailnet-name.ts.net:
    displayName: "Readonly Node"
    sshUser: guest
    tags: ["ro"]
    allowedOps: ["files-read"]
    allowedRoots: ["/srv/ro"]
`;

describe('backend server integration (mock ssh + local-dev auth)', () => {
  let server: RunningBackendServer;
  let baseUrl = '';
  let wsBaseUrl = '';

  before(async () => {
    await fs.rm(TMP_DIR, { recursive: true, force: true });
    await fs.mkdir(TMP_DIR, { recursive: true });
    const env = loadBackendEnv({
      ...process.env,
      TAILNET_CONSOLE_AUTH_MODE: 'local-dev',
      TAILNET_CONSOLE_SSH_MODE: 'mock',
      TAILNET_CONSOLE_PORT: '0',
      AUDIT_LOG_PATH: AUDIT_FILE,
    });
    const inventory = parseDevicesInventoryYaml(TEST_DEVICES_YAML);
    server = createBackendServer({ env, host: '127.0.0.1', inventory });
    const addr = await server.start();
    baseUrl = `http://127.0.0.1:${addr.port}`;
    wsBaseUrl = `ws://127.0.0.1:${addr.port}`;
  });

  after(async () => {
    if (server) {
      await server.stop();
    }
    await fs.rm(TMP_DIR, { recursive: true, force: true });
  });

  it('serves whoami and configured devices', async () => {
    const whoamiRes = await fetch(`${baseUrl}/api/whoami`);
    assert.equal(whoamiRes.status, 200);
    const whoami = (await whoamiRes.json()) as { identity: { authMode: string } };
    assert.equal(whoami.identity.authMode, 'local-dev');

    const devRes = await fetch(`${baseUrl}/api/devices`);
    assert.equal(devRes.status, 200);
    const body = (await devRes.json()) as { devices: Array<{ hostname: string }> };
    assert.equal(body.devices.length, 2);
  });

  it('executes allowed argv commands and blocks disallowed ops or invalid argv', async () => {
    const okRes = await fetch(`${baseUrl}/api/devices/linux-box.tailnet-name.ts.net/exec`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ argv: ['echo', 'hello-tailnet'] }),
    });
    assert.equal(okRes.status, 200);
    const okBody = (await okRes.json()) as { stdout: string; exitCode: number };
    assert.equal(okBody.exitCode, 0);
    assert.match(okBody.stdout, /hello-tailnet/);

    const deniedRes = await fetch(`${baseUrl}/api/devices/readonly.tailnet-name.ts.net/exec`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ argv: ['echo', 'blocked'] }),
    });
    assert.equal(deniedRes.status, 403);

    const badArgvRes = await fetch(`${baseUrl}/api/devices/linux-box.tailnet-name.ts.net/exec`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ argv: ['echo; id'] }),
    });
    assert.equal(badArgvRes.status, 400);
  });

  it('supports SFTP file write/read/upload/download while rejecting traversal and root escapes', async () => {
    const writeRes = await fetch(
      `${baseUrl}/api/devices/linux-box.tailnet-name.ts.net/files/write`,
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: '/home/alice/hello.txt', content: 'tailnet ok\n' }),
      },
    );
    assert.equal(writeRes.status, 200);

    const readRes = await fetch(
      `${baseUrl}/api/devices/linux-box.tailnet-name.ts.net/files/read?path=%2Fhome%2Falice%2Fhello.txt`,
    );
    assert.equal(readRes.status, 200);
    const readBody = (await readRes.json()) as { content: string; encoding: string };
    assert.equal(readBody.encoding, 'utf8');
    assert.equal(readBody.content, 'tailnet ok\n');

    const traversalRes = await fetch(
      `${baseUrl}/api/devices/linux-box.tailnet-name.ts.net/files?path=%2Fhome%2Falice%2F..%2Fetc`,
    );
    assert.equal(traversalRes.status, 400);

    const outsideRootRes = await fetch(
      `${baseUrl}/api/devices/linux-box.tailnet-name.ts.net/files?path=%2Fetc%2Fpasswd`,
    );
    assert.equal(outsideRootRes.status, 403);
  });

  it('creates tmux sessions and streams PTY output over WebSocket', async () => {
    const startRes = await fetch(`${baseUrl}/api/devices/linux-box.tailnet-name.ts.net/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'work' }),
    });
    assert.equal(startRes.status, 200);

    const output = await new Promise<string>((resolve, reject) => {
      const ws = new WebSocket(
        `${wsBaseUrl}/api/devices/linux-box.tailnet-name.ts.net/sessions/work/ws?cols=80&rows=24`,
      );
      let collected = '';
      let sent = false;
      ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString('utf8')) as { type: string; data?: string };
        if (msg.type === 'ready' && !sent) {
          sent = true;
          ws.send(JSON.stringify({ type: 'input', data: 'whoami\r' }));
        } else if (msg.type === 'output' && msg.data) {
          collected += msg.data;
          if (collected.includes('ran: whoami')) {
            ws.close(1000);
            resolve(collected);
          }
        }
      });
      ws.on('error', reject);
    });

    assert.match(output, /ran: whoami/);
  });

  it('writes append-only JSONL audit records for both allow and deny events', async () => {
    await server.context.audit.flush();
    const raw = await fs.readFile(AUDIT_FILE, 'utf8');
    const lines = raw.trim().split('\n').map((line) => JSON.parse(line) as { outcome: string; action: string });
    assert.ok(lines.some((e) => e.outcome === 'allow' && e.action === 'run-command'));
    assert.ok(lines.some((e) => e.outcome === 'deny' && e.action === 'run-command'));
    assert.ok(lines.some((e) => e.outcome === 'allow' && e.action === 'session-attach'));
  });

  it('validates device transport options and local tilde expansion in devices.yaml', async () => {
    const parsed = parseDevicesInventoryYaml(`
devices:
  mac-host.tailnet-example.ts.net:
    displayName: "Local Mac"
    transport: local
    allowedOps: [exec, files-read, sessions]
    allowedRoots: ["~/", "~", "~/Agent Files", "/Users/alice/Projects"]
  linux-box.tailnet-example.ts.net:
    displayName: "Linux Box"
    sshUser: alice
    allowedOps: [exec]
    allowedRoots: ["/home/alice"]
`);
    const mac = parsed.devices.get('mac-host.tailnet-example.ts.net')!;
    assert.equal(mac.transport, 'local');
    assert.equal(mac.sshUser, undefined);
    assert.deepEqual(mac.allowedRoots, [
      os.homedir(),
      os.homedir(),
      path.posix.join(os.homedir(), 'Agent Files'),
      '/Users/alice/Projects',
    ]);

    const linux = parsed.devices.get('linux-box.tailnet-example.ts.net')!;
    assert.equal(linux.transport, 'ssh');
    assert.equal(linux.sshUser, 'alice');
    assert.equal(linux.sshPort, 22);

    const exampleInventory = await loadDevicesInventory(
      path.join(REPO_ROOT, 'config', 'devices.yaml.example'),
    );
    const exampleMac = exampleInventory.devices.get('my-macbook.tailnet-name.ts.net')!;
    assert.deepEqual(exampleMac.allowedRoots, [os.homedir()]);
    const exampleLinux = exampleInventory.devices.get('linux-workstation.tailnet-name.ts.net')!;
    assert.deepEqual(exampleLinux.allowedRoots, ['/home/youruser']);

    assert.throws(
      () =>
        parseDevicesInventoryYaml(`
devices:
  bad.tailnet-example.ts.net:
    transport: ssh
    allowedOps: [exec]
`),
      /sshUser/,
    );
    assert.throws(
      () =>
        parseDevicesInventoryYaml(`
devices:
  bad.tailnet-example.ts.net:
    transport: telnet
    sshUser: alice
`),
      /invalid transport/,
    );
  });

  it('parses, serializes, and enforces per-device allowedCommands allowlists', async () => {
    const yaml = `
devices:
  restricted.tailnet-example.ts.net:
    displayName: "Restricted Node"
    sshUser: alice
    allowedOps: ["exec", "files-read"]
    allowedRoots: ["/home/alice"]
    allowedCommands: ["echo", "/usr/bin/git"]
  closed.tailnet-example.ts.net:
    displayName: "Closed Exec Node"
    sshUser: alice
    allowedOps: ["exec"]
    allowedRoots: ["/home/alice"]
    allowedCommands: []
`;
    const parsed = parseDevicesInventoryYaml(yaml);
    const restricted = parsed.devices.get('restricted.tailnet-example.ts.net')!;
    assert.deepEqual(restricted.allowedCommands, ['echo', '/usr/bin/git']);
    const closed = parsed.devices.get('closed.tailnet-example.ts.net')!;
    assert.deepEqual(closed.allowedCommands, []);

    const roundTripped = parseDevicesInventoryYaml(serializeDevicesInventoryYaml(parsed));
    assert.deepEqual(roundTripped.devices.get('restricted.tailnet-example.ts.net')?.allowedCommands, [
      'echo',
      '/usr/bin/git',
    ]);
    assert.deepEqual(roundTripped.devices.get('closed.tailnet-example.ts.net')?.allowedCommands, []);

    assert.throws(
      () =>
        parseDevicesInventoryYaml(`
devices:
  bad-cmd.tailnet-example.ts.net:
    sshUser: alice
    allowedOps: ["exec"]
    allowedRoots: ["/home/alice"]
    allowedCommands: ["./git"]
`),
      /bare executable name or absolute POSIX path/,
    );

    const scopedAudit = path.join(TMP_DIR, 'allowed-commands-audit.jsonl');
    const scopedEnv = loadBackendEnv({
      ...process.env,
      TAILNET_CONSOLE_AUTH_MODE: 'local-dev',
      TAILNET_CONSOLE_SSH_MODE: 'mock',
      TAILNET_CONSOLE_PORT: '0',
      AUDIT_LOG_PATH: scopedAudit,
    });
    const scopedServer = createBackendServer({ env: scopedEnv, host: '127.0.0.1', inventory: parsed });
    const addr = await scopedServer.start();
    try {
      const scopedBase = `http://127.0.0.1:${addr.port}`;

      const allowRes = await fetch(
        `${scopedBase}/api/devices/restricted.tailnet-example.ts.net/exec`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ argv: ['echo', 'ok'] }),
        },
      );
      assert.equal(allowRes.status, 200);

      const spoofRes = await fetch(
        `${scopedBase}/api/devices/restricted.tailnet-example.ts.net/exec`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ argv: ['/tmp/echo', 'spoof'] }),
        },
      );
      assert.equal(spoofRes.status, 403);
      const spoofBody = (await spoofRes.json()) as { error: { code: string } };
      assert.equal(spoofBody.error.code, 'COMMAND_NOT_ALLOWED');

      const closedRes = await fetch(`${scopedBase}/api/devices/closed.tailnet-example.ts.net/exec`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ argv: ['echo', 'nope'] }),
      });
      assert.equal(closedRes.status, 403);

      await scopedServer.context.audit.flush();
      const rawAudit = await fs.readFile(scopedAudit, 'utf8');
      const auditEntries = rawAudit
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as { outcome: string; statusCode?: number; device: string });
      assert.ok(
        auditEntries.some(
          (e) =>
            e.device === 'restricted.tailnet-example.ts.net' &&
            e.outcome === 'deny' &&
            e.statusCode === 403,
        ),
      );
    } finally {
      await scopedServer.stop();
    }
  });

  it('serves webmanifest MIME type and no-cache headers for index.html and sw.js', async () => {
    const staticDir = path.join(TMP_DIR, 'static-pwa');
    await fs.mkdir(staticDir, { recursive: true });
    await fs.writeFile(path.join(staticDir, 'index.html'), '<!doctype html>', 'utf8');
    await fs.writeFile(path.join(staticDir, 'manifest.webmanifest'), '{"name":"Tailnet"}', 'utf8');
    await fs.writeFile(path.join(staticDir, 'sw.js'), '// sw', 'utf8');

    const invokeStatic = async (pathname: string) => {
      let status = 0;
      let headers: Record<string, string> = {};
      let body = Buffer.alloc(0);
      const fakeRes = {
        writeHead(code: number, hdrs: Record<string, string>) {
          status = code;
          headers = hdrs;
          return fakeRes;
        },
        end(data: Buffer) {
          body = data;
          return fakeRes;
        },
      } as unknown as http.ServerResponse;

      const handled = await serveStaticAsset(staticDir, pathname, fakeRes);
      return { handled, status, headers, body: body.toString('utf8') };
    };

    const manifestRes = await invokeStatic('/manifest.webmanifest');
    assert.equal(manifestRes.handled, true);
    assert.equal(manifestRes.status, 200);
    assert.equal(manifestRes.headers['Content-Type'], 'application/manifest+json; charset=utf-8');
    assert.equal(manifestRes.headers['Cache-Control'], undefined);

    const swRes = await invokeStatic('/sw.js');
    assert.equal(swRes.handled, true);
    assert.equal(swRes.status, 200);
    assert.equal(swRes.headers['Content-Type'], 'application/javascript; charset=utf-8');
    assert.equal(swRes.headers['Cache-Control'], 'no-cache');

    const indexRes = await invokeStatic('/');
    assert.equal(indexRes.handled, true);
    assert.equal(indexRes.status, 200);
    assert.equal(indexRes.headers['Cache-Control'], 'no-cache');
  });

  it('classifies ssh2 connect failures into actionable SecurityError codes', () => {
    const timeoutErr = Object.assign(new Error('Timed out while waiting for handshake'), {
      level: 'client-timeout',
    });
    const classifiedTimeout = classifySshConnectError(timeoutErr, 'mac.tailnet.ts.net', 10_000);
    assert.equal(classifiedTimeout.statusCode, 504);
    assert.equal(classifiedTimeout.code, 'SSH_CONNECT_TIMEOUT');
    assert.match(classifiedTimeout.message, /timed out after 10s/);

    const refusedErr = Object.assign(new Error('connect ECONNREFUSED 100.64.0.2:22'), {
      code: 'ECONNREFUSED',
      level: 'client-socket',
    });
    const classifiedRefused = classifySshConnectError(refusedErr, 'mac.tailnet.ts.net', 10_000);
    assert.equal(classifiedRefused.statusCode, 502);
    assert.equal(classifiedRefused.code, 'SSH_UNREACHABLE');

    const authErr = Object.assign(new Error('All configured authentication methods failed'), {
      level: 'client-authentication',
    });
    const classifiedAuth = classifySshConnectError(authErr, 'mac.tailnet.ts.net', 10_000);
    assert.equal(classifiedAuth.statusCode, 502);
    assert.equal(classifiedAuth.code, 'SSH_AUTH_FAILED');

    const passthrough = new SecurityError('HOST_KEY_NOT_FOUND', 'missing key', 503);
    assert.equal(classifySshConnectError(passthrough, 'mac.tailnet.ts.net', 10_000), passthrough);
  });
});
