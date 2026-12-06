import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { SecurityError } from '@tailnet-console/shared';
import {
  discoverLocalTailscaleIp,
  TailscaleAuthenticator,
  TailscaleLocalApiClient,
} from '../src/auth/tailscale-whois.js';
import { parseDevicesInventoryYaml } from '../src/config/devices.js';
import { DEFAULT_WINDOWS_TAILSCALE_PIPE, loadBackendEnv } from '../src/config/env.js';
import { startBackendWithBindRetry } from '../src/index.js';
import { createBackendServer, type RunningBackendServer } from '../src/server.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const TMP_DIR = path.join(REPO_ROOT, '.test-tmp', 'localapi-test');

function listenServer(server: http.Server, host: string | number, port?: number): Promise<AddressInfo | string> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    const onListening = () => {
      server.off('error', reject);
      const addr = server.address();
      if (!addr) {
        reject(new Error('Missing address'));
        return;
      }
      resolve(addr);
    };
    if (typeof host === 'number') {
      server.listen(host, '127.0.0.1', onListening);
    } else if (port !== undefined) {
      server.listen(port, host, onListening);
    } else {
      server.listen(host, onListening);
    }
  });
}

function closeServer(server: http.Server): Promise<void> {
  return new Promise((resolve, reject) => {
    if (!server.listening) {
      resolve();
      return;
    }
    server.closeAllConnections?.();
    server.close((err) => {
      if (err) reject(err);
      else resolve();
    });
  });
}

function makeFakeIncomingReq(remoteAddress: string, remotePort: number): http.IncomingMessage {
  return {
    socket: {
      remoteAddress,
      remotePort,
    },
  } as unknown as http.IncomingMessage;
}

describe('Tailscale LocalAPI client, env defaults, and WhoIs auth', () => {
  before(async () => {
    await fs.rm(TMP_DIR, { recursive: true, force: true });
    await fs.mkdir(TMP_DIR, { recursive: true });
  });

  after(async () => {
    await fs.rm(TMP_DIR, { recursive: true, force: true });
  });

  it('chooses platform-appropriate LocalAPI defaults and validates overrides', () => {
    const macEnv = loadBackendEnv({}, 'darwin');
    assert.equal(macEnv.tailscaleLocalApi, 'macos-tcp');
    assert.equal(macEnv.tailscaleLocalApiDir, '/Library/Tailscale');

    const linuxEnv = loadBackendEnv({}, 'linux');
    assert.equal(linuxEnv.tailscaleLocalApi, 'unix');
    assert.equal(linuxEnv.tailscaleSocket, '/var/run/tailscale/tailscaled.sock');

    const windowsEnv = loadBackendEnv({}, 'win32');
    assert.equal(windowsEnv.tailscaleLocalApi, 'windows-pipe');
    assert.equal(windowsEnv.tailscaleWindowsPipe, DEFAULT_WINDOWS_TAILSCALE_PIPE);

    const windowsOverride = loadBackendEnv(
      { TAILSCALE_WINDOWS_PIPE: '\\\\.\\pipe\\tailscale-test' },
      'win32',
    );
    assert.equal(windowsOverride.tailscaleWindowsPipe, '\\\\.\\pipe\\tailscale-test');

    const overrideEnv = loadBackendEnv(
      {
        HOME: '/tmp/alice-home',
        TAILSCALE_LOCALAPI: 'macos-tcp',
        TAILSCALE_LOCALAPI_PORT: '61649',
        TAILSCALE_LOCALAPI_PROOF_FILE: '~/custom-proof',
        DEVICES_CONFIG_PATH: '~/.config/tailnet-console/devices.yaml',
        AUDIT_LOG_PATH: '~/Library/Logs/tailnet-console/audit.jsonl',
      },
      'linux',
    );
    assert.equal(overrideEnv.tailscaleLocalApi, 'macos-tcp');
    assert.equal(overrideEnv.tailscaleLocalApiPort, 61649);
    assert.equal(overrideEnv.tailscaleLocalApiProofFile, path.resolve('/tmp/alice-home/custom-proof'));
    assert.equal(
      overrideEnv.devicesConfigPath,
      path.resolve('/tmp/alice-home/.config/tailnet-console/devices.yaml'),
    );
    assert.equal(
      overrideEnv.auditLogPath,
      path.resolve('/tmp/alice-home/Library/Logs/tailnet-console/audit.jsonl'),
    );

    assert.throws(
      () => loadBackendEnv({ TAILSCALE_LOCALAPI_PORT: '0' }, 'darwin'),
      /TAILSCALE_LOCALAPI_PORT/,
    );
  });

  it('authenticates over macos-tcp using ipnport symlink, sameuserproof file, and Sec-Tailscale header', async () => {
    const macosDir = path.join(TMP_DIR, 'macos-basic');
    await fs.mkdir(macosDir, { recursive: true });
    const secretToken = 'fake-proof-token-alpha-1234';
    const expectedAuth = `Basic ${Buffer.from(`:${secretToken}`, 'utf8').toString('base64')}`;

    const fakeApi = http.createServer((req, res) => {
      if (
        req.headers['sec-tailscale'] !== 'localapi' ||
        req.headers.authorization !== expectedAuth
      ) {
        res.writeHead(401, { 'Content-Type': 'text/plain' });
        res.end('unauthorized');
        return;
      }

      if (req.url === '/localapi/v0/status') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            Self: {
              TailscaleIPs: ['100.64.55.77', 'fd7a:115c:a1e0::5577'],
              DNSName: 'mac-hub.tailnet-example.ts.net.',
            },
          }),
        );
        return;
      }

      if (req.url?.startsWith('/localapi/v0/whois?')) {
        const parsed = new URL(req.url, 'http://127.0.0.1');
        const addr = parsed.searchParams.get('addr');
        if (addr === '100.90.10.20:51234') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              Node: {
                Name: 'client-mac.tailnet-example.ts.net.',
                StableID: 'node-123',
                Tags: ['tag:admin'],
              },
              UserProfile: {
                LoginName: 'alice@example.com',
                DisplayName: 'Alice',
              },
            }),
          );
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            Node: { Name: 'guest.tailnet-example.ts.net.', StableID: 'node-999', Tags: [] },
            UserProfile: { LoginName: 'other@example.com', DisplayName: 'Other' },
          }),
        );
        return;
      }

      res.writeHead(404);
      res.end();
    });

    const addr = (await listenServer(fakeApi, 0)) as AddressInfo;
    try {
      await fs.writeFile(path.join(macosDir, `sameuserproof-${addr.port}`), `${secretToken}\n`, 'utf8');
      await fs.symlink(String(addr.port), path.join(macosDir, 'ipnport'));

      const client = new TailscaleLocalApiClient({ mode: 'macos-tcp', macosDir });
      const discovered = await discoverLocalTailscaleIp(client, { networkInterfaces: () => ({}) });
      assert.equal(discovered, '100.64.55.77');

      const authAllowed = new TailscaleAuthenticator('tailscale-whois', client, {
        allowedUsers: ['alice@example.com'],
        allowedTags: ['tag:admin'],
      });
      const identity = await authAllowed.authenticate(makeFakeIncomingReq('100.90.10.20', 51234));
      assert.equal(identity.loginName, 'alice@example.com');
      assert.equal(identity.nodeName, 'client-mac.tailnet-example.ts.net');
      assert.deepEqual(identity.tags, ['tag:admin']);

      await assert.rejects(
        () => authAllowed.authenticate(makeFakeIncomingReq('100.90.10.21', 51235)),
        (err: unknown) => err instanceof SecurityError && err.code === 'AUTH_USER_NOT_ALLOWED' && err.statusCode === 403,
      );

      await assert.rejects(
        () => authAllowed.authenticate(makeFakeIncomingReq('127.0.0.1', 51235)),
        (err: unknown) => err instanceof SecurityError && err.code === 'AUTH_NON_TAILNET_CALLER' && err.statusCode === 403,
      );

      await assert.rejects(
        () => authAllowed.authenticate(makeFakeIncomingReq('192.168.1.50', 51235)),
        (err: unknown) => err instanceof SecurityError && err.code === 'AUTH_NON_TAILNET_CALLER' && err.statusCode === 403,
      );
    } finally {
      await closeServer(fakeApi);
    }
  });

  it('retries once on 401 after re-reading rotated sameuserproof and on ECONNREFUSED after port change', async () => {
    const macosDir = path.join(TMP_DIR, 'macos-retry');
    await fs.mkdir(macosDir, { recursive: true });

    let expectedToken = 'token-initial-111';
    const makeServer = () =>
      http.createServer((req, res) => {
        const expectedAuth = `Basic ${Buffer.from(`:${expectedToken}`, 'utf8').toString('base64')}`;
        if (req.headers['sec-tailscale'] !== 'localapi' || req.headers.authorization !== expectedAuth) {
          res.writeHead(401, { 'Content-Type': 'text/plain' });
          res.end('invalid proof');
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ Self: { TailscaleIPs: ['100.64.55.77'] } }));
      });

    const server1 = makeServer();
    let server2: http.Server | undefined;
    try {
      const addr1 = (await listenServer(server1, 0)) as AddressInfo;
      const proof1 = path.join(macosDir, `sameuserproof-${addr1.port}`);
      const ipnLink = path.join(macosDir, 'ipnport');
      await fs.writeFile(proof1, expectedToken, 'utf8');
      await fs.symlink(String(addr1.port), ipnLink);

      const client = new TailscaleLocalApiClient({
        mode: 'macos-tcp',
        macosDir,
        cacheTtlMs: 60_000,
      });

      const first = await client.queryJson<{ Self: { TailscaleIPs: string[] } }>('/localapi/v0/status');
      assert.deepEqual(first.Self.TailscaleIPs, ['100.64.55.77']);

      expectedToken = 'token-rotated-222';
      await fs.writeFile(proof1, expectedToken, 'utf8');
      const after401 = await client.queryJson<{ Self: { TailscaleIPs: string[] } }>('/localapi/v0/status');
      assert.deepEqual(after401.Self.TailscaleIPs, ['100.64.55.77']);

      await closeServer(server1);
      server2 = makeServer();
      const addr2 = (await listenServer(server2, 0)) as AddressInfo;
      expectedToken = 'token-restarted-333';
      await fs.writeFile(path.join(macosDir, `sameuserproof-${addr2.port}`), expectedToken, 'utf8');
      await fs.unlink(ipnLink);
      await fs.symlink(String(addr2.port), ipnLink);

      const afterRestart = await client.queryJson<{ Self: { TailscaleIPs: string[] } }>('/localapi/v0/status');
      assert.deepEqual(afterRestart.Self.TailscaleIPs, ['100.64.55.77']);
    } finally {
      await closeServer(server1);
      if (server2) await closeServer(server2);
    }
  });

  it('never leaks the sameuserproof token in errors, HTTP responses, or audit logs', async () => {
    const macosDir = path.join(TMP_DIR, 'macos-secret');
    const auditFile = path.join(TMP_DIR, 'secret-audit.jsonl');
    await fs.mkdir(macosDir, { recursive: true });

    const secretToken = 'DO_NOT_LEAK_THIS_PROOF_TOKEN_987654';
    const basicSecret = Buffer.from(`:${secretToken}`, 'utf8').toString('base64');

    const leakyServer = http.createServer((req, res) => {
      res.writeHead(401, { 'Content-Type': 'text/plain' });
      res.end(`Rejected auth=${req.headers.authorization ?? ''} raw=${secretToken}`);
    });
    const addr = (await listenServer(leakyServer, 0)) as AddressInfo;

    let server: RunningBackendServer | undefined;
    try {
      const proofFile = path.join(macosDir, 'custom-proof');
      await fs.writeFile(proofFile, secretToken, 'utf8');

      const client = new TailscaleLocalApiClient({
        mode: 'macos-tcp',
        portOverride: addr.port,
        proofFileOverride: proofFile,
      });

      let thrownMsg = '';
      try {
        await client.queryJson('/localapi/v0/status');
        assert.fail('Expected 401 failure');
      } catch (err) {
        thrownMsg = (err as Error).message;
      }
      assert.ok(!thrownMsg.includes(secretToken));
      assert.ok(!thrownMsg.includes(basicSecret));

      const env = loadBackendEnv({
        TAILNET_CONSOLE_AUTH_MODE: 'tailscale-whois',
        TAILNET_CONSOLE_SSH_MODE: 'mock',
        TAILNET_CONSOLE_PORT: '0',
        AUDIT_LOG_PATH: auditFile,
      });
      const inventory = parseDevicesInventoryYaml(`
devices:
  mac.tailnet-example.ts.net:
    transport: local
    allowedOps: [exec]
    allowedRoots: [/tmp]
`);
      server = createBackendServer({
        env,
        host: '100.64.10.20',
        inventory,
        localApiClient: client,
      });

      await assert.rejects(
        () => server!.context.authenticator.authenticate(makeFakeIncomingReq('100.90.10.20', 40000)),
        (err: unknown) => {
          assert.ok(err instanceof SecurityError);
          assert.ok(!err.message.includes(secretToken));
          assert.ok(!err.message.includes(basicSecret));
          return true;
        },
      );

      await server.context.audit.record({
        ts: new Date().toISOString(),
        requestId: 'req-1',
        actor: 'unauthenticated',
        actorNode: '',
        remoteIp: '100.90.10.20',
        device: '*',
        op: 'auth',
        action: 'GET /api/devices',
        target: '/api/devices',
        outcome: 'deny',
        statusCode: 401,
        error: thrownMsg,
      });
      await server.context.audit.flush();
      const auditText = await fs.readFile(auditFile, 'utf8');
      assert.ok(!auditText.includes(secretToken));
      assert.ok(!auditText.includes(basicSecret));
    } finally {
      await server?.stop();
      await closeServer(leakyServer);
    }
  });

  it('supports Unix socket LocalAPI mode with Sec-Tailscale header', async () => {
    const sockPath = path.join(os.tmpdir(), `tc-localapi-${process.pid}-${Date.now()}.sock`);
    await fs.rm(sockPath, { force: true });

    const unixServer = http.createServer((req, res) => {
      if (req.headers['sec-tailscale'] !== 'localapi') {
        res.writeHead(400);
        res.end('missing Sec-Tailscale');
        return;
      }
      if (req.url === '/localapi/v0/status') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ Self: { TailscaleIPs: ['100.64.10.5'] } }));
        return;
      }
      if (req.url?.startsWith('/localapi/v0/whois?')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            Node: { Name: 'linux-node.tailnet-example.ts.net.', StableID: 'n1', Tags: [] },
            UserProfile: { LoginName: 'alice@example.com', DisplayName: 'Alice' },
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await listenServer(unixServer, sockPath);
    try {
      const client = new TailscaleLocalApiClient({ mode: 'unix', socketPath: sockPath });
      const ip = await discoverLocalTailscaleIp(client, { networkInterfaces: () => ({}) });
      assert.equal(ip, '100.64.10.5');

      const auth = new TailscaleAuthenticator('tailscale-whois', client, {
        allowedUsers: ['alice@example.com'],
        allowedTags: [],
      });
      const id = await auth.authenticate(makeFakeIncomingReq('100.64.10.9', 30001));
      assert.equal(id.loginName, 'alice@example.com');
      assert.equal(id.nodeName, 'linux-node.tailnet-example.ts.net');
    } finally {
      await closeServer(unixServer);
      await fs.rm(sockPath, { force: true });
    }
  });

  it('talks to the Windows named-pipe LocalAPI with Sec-Tailscale and without sameuserproof basic auth', async () => {
    const sockPath = path.join(os.tmpdir(), `tc-localapi-pipe-${process.pid}-${Date.now()}.sock`);
    await fs.rm(sockPath, { force: true });

    const pipeServer = http.createServer((req, res) => {
      if (req.headers['sec-tailscale'] !== 'localapi' || req.headers.authorization) {
        res.writeHead(401);
        res.end('unauthorized');
        return;
      }
      if (req.headers.host !== 'local-tailscaled.pipe') {
        res.writeHead(400);
        res.end('unexpected host');
        return;
      }
      if (req.url === '/localapi/v0/status') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ Self: { TailscaleIPs: ['100.64.70.8'] } }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await listenServer(pipeServer, sockPath);
    try {
      const client = new TailscaleLocalApiClient({
        mode: 'windows-pipe',
        pipePath: sockPath,
      });
      const ip = await discoverLocalTailscaleIp(client, { networkInterfaces: () => ({}) });
      assert.equal(ip, '100.64.70.8');
    } finally {
      await closeServer(pipeServer);
      await fs.rm(sockPath, { force: true });
    }
  });

  it('falls back to networkInterfaces for host IP discovery and retries startup bind on EADDRNOTAVAIL', async () => {
    const ip = await discoverLocalTailscaleIp(
      { mode: 'macos-tcp', portOverride: 1, proofFileOverride: path.join(TMP_DIR, 'missing-proof') },
      {
        networkInterfaces: () => ({
          lo0: [
            {
              address: '127.0.0.1',
              netmask: '255.0.0.0',
              family: 'IPv4',
              mac: '00:00:00:00:00:00',
              internal: true,
              cidr: '127.0.0.1/8',
            },
          ],
          utun6: [
            {
              address: '100.64.10.20',
              netmask: '255.255.255.255',
              family: 'IPv4',
              mac: '00:00:00:00:00:00',
              internal: false,
              cidr: '100.64.10.20/32',
            },
          ],
        }),
      },
    );
    assert.equal(ip, '100.64.10.20');

    const env = loadBackendEnv({
      TAILNET_CONSOLE_AUTH_MODE: 'tailscale-whois',
      TAILNET_CONSOLE_BIND_RETRIES: '3',
      TAILNET_CONSOLE_BIND_RETRY_MS: '10',
    });
    const inventory = parseDevicesInventoryYaml('devices: {}');

    let discoverCalls = 0;
    let startCalls = 0;
    const sleeps: number[] = [];
    const logs: string[] = [];

    const started = await startBackendWithBindRetry(env, inventory, {
      discoverIp: async () => {
        discoverCalls += 1;
        return discoverCalls === 1 ? null : '100.64.10.20';
      },
      createServer: ({ host }) =>
        ({
          start: async () => {
            startCalls += 1;
            if (startCalls === 1) {
              const err = new Error('assign requested address failed') as NodeJS.ErrnoException;
              err.code = 'EADDRNOTAVAIL';
              throw err;
            }
            return { address: host, family: 'IPv4', port: 8420 };
          },
          stop: async () => undefined,
        }) as unknown as RunningBackendServer,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      log: (msg) => logs.push(msg),
    });

    assert.equal(started.host, '100.64.10.20');
    assert.equal(discoverCalls, 3);
    assert.equal(startCalls, 2);
    assert.equal(sleeps.length, 2);
    assert.equal(logs.length, 2);

    await assert.rejects(
      () =>
        startBackendWithBindRetry(
          { ...env, host: '0.0.0.0', bindRetries: 2 },
          inventory,
          {
            sleep: async () => {
              assert.fail('Should not sleep on SecurityError');
            },
          },
        ),
      (err: unknown) => err instanceof SecurityError && err.code === 'BIND_WILDCARD_FORBIDDEN',
    );
  });
});
