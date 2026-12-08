import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  type DeviceSummary,
  type ExecResult,
  type FileEntry,
  SecurityError,
  type TmuxSessionInfo,
} from '@tailnet-console/shared';
import { buildSshUserCandidates } from '../src/auth/tailscale-peers.js';
import { TailscaleLocalApiClient } from '../src/auth/tailscale-whois.js';
import { loadDevicesInventory } from '../src/config/devices.js';
import { loadBackendEnv } from '../src/config/env.js';
import { InventoryStore } from '../src/config/inventory-store.js';
import { RegistrationStore } from '../src/config/registration-store.js';
import { createBackendServer, type RunningBackendServer } from '../src/server.js';
import { mapSftpError, normalizeSftpHomePath } from '../src/ssh/sftp-ops.js';
import type {
  PtyChannel,
  ReadFileBytesResult,
  SshTransport,
  WriteFileBytesResult,
} from '../src/ssh/transport.js';
import { closeHttp, dispatchHttp, listenHttp } from './test-helpers.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const TMP_DIR = path.join(REPO_ROOT, '.test-tmp', 'peer-discover-test');

const BASE_DEVICES_YAML = `
defaults:
  sshPort: 22
  connectTimeoutMs: 5000
  commandTimeoutMs: 5000
auth:
  allowedUsers:
    - alex123@example.com
  allowedTags: []
devices:
  hub-mac.tailnet-test.ts.net:
    displayName: "Hub Mac"
    transport: local
    tags: ["macos", "hub"]
    allowedOps: ["exec", "files-read", "files-write", "sessions"]
    allowedRoots: ["~/Projects"]
  linux-existing.tailnet-test.ts.net:
    displayName: "Linux Existing"
    transport: ssh
    sshUser: ops
    sshPort: 22
    tags: ["linux"]
    allowedOps: ["exec", "files-read"]
    allowedRoots: ["/home/ops"]
`;

function dispatchThroughHttpServer(
  httpServer: http.Server,
  opts: {
    method: string;
    url: string;
    remoteAddress: string;
    remotePort: number;
    body?: unknown;
    headers?: Record<string, string>;
  },
) {
  return dispatchHttp(httpServer, { ...opts, defaultHost: '100.64.0.1:8420' });
}

class StubSshTransport implements SshTransport {
  readonly attempts: Array<{ hostname: string; sshUser?: string; sshPort?: number }> = [];

  constructor(
    private readonly handlers: {
      resolveHomeDir: (device: DeviceSummary) => Promise<string>;
      exec?: (device: DeviceSummary, argv: string[]) => Promise<ExecResult>;
      listSessions?: (device: DeviceSummary) => Promise<TmuxSessionInfo[]>;
      probePowerShell?: (device: DeviceSummary) => Promise<boolean>;
    },
  ) {}

  async resolveHomeDir(device: DeviceSummary): Promise<string> {
    this.attempts.push({
      hostname: device.hostname,
      sshUser: device.sshUser,
      sshPort: device.sshPort,
    });
    return this.handlers.resolveHomeDir(device);
  }

  async exec(device: DeviceSummary, argv: string[]): Promise<ExecResult> {
    if (this.handlers.exec) {
      return this.handlers.exec(device, argv);
    }
    return {
      device: device.hostname,
      argv,
      exitCode: 0,
      signal: null,
      stdout: 'Linux\n',
      stderr: '',
      durationMs: 1,
      truncated: false,
    };
  }

  async listFiles(): Promise<{ path: string; entries: FileEntry[] }> {
    return { path: '/', entries: [] };
  }

  async readFile(): Promise<ReadFileBytesResult> {
    throw new Error('not implemented');
  }

  async writeFile(): Promise<WriteFileBytesResult> {
    throw new Error('not implemented');
  }

  async listSessions(device: DeviceSummary): Promise<TmuxSessionInfo[]> {
    if (this.handlers.listSessions) {
      return this.handlers.listSessions(device);
    }
    return [];
  }

  async probePowerShell(device: DeviceSummary): Promise<boolean> {
    if (this.handlers.probePowerShell) {
      return this.handlers.probePowerShell(device);
    }
    return false;
  }

  async startSession(): Promise<void> {}

  async killSession(): Promise<void> {}

  async openSessionPty(): Promise<PtyChannel> {
    throw new Error('not implemented');
  }
}

describe('peer discovery enrichment and live SSH auto-discovery', () => {
  before(async () => {
    await fs.rm(TMP_DIR, { recursive: true, force: true });
    await fs.mkdir(TMP_DIR, { recursive: true });
  });

  after(async () => {
    await fs.rm(TMP_DIR, { recursive: true, force: true });
  });

  it('normalizes POSIX and Windows SFTP home paths and rejects traversal', () => {
    assert.equal(normalizeSftpHomePath('/var/home/ops'), '/var/home/ops');
    assert.equal(normalizeSftpHomePath('/Users/alice/'), '/Users/alice');
    assert.equal(normalizeSftpHomePath('/C:/Users/alex'), '/C:/Users/alex');
    assert.equal(normalizeSftpHomePath('C:\\Users\\alex'), '/C:/Users/alex');
    assert.equal(normalizeSftpHomePath('C:/Users/alex/'), '/C:/Users/alex');

    assert.throws(
      () => normalizeSftpHomePath('/home/../etc'),
      (err: unknown) => err instanceof SecurityError && err.code === 'PATH_TRAVERSAL',
    );
    assert.throws(
      () => normalizeSftpHomePath('C:\\Users\\alex\\..\\secret'),
      (err: unknown) => err instanceof SecurityError && err.code === 'PATH_TRAVERSAL',
    );
    assert.throws(
      () => normalizeSftpHomePath('/home\\alex'),
      (err: unknown) => err instanceof SecurityError && err.code === 'PATH_BACKSLASH_FORBIDDEN',
    );
  });

  it('maps SFTP numeric and POSIX error codes to structured SecurityError status codes', () => {
    const notFound = mapSftpError(Object.assign(new Error('No such file'), { code: 2 }), '/C:/missing');
    assert.ok(notFound instanceof SecurityError);
    assert.equal(notFound.code, 'FILE_NOT_FOUND');
    assert.equal(notFound.statusCode, 404);

    const denied = mapSftpError(Object.assign(new Error('Permission denied'), { code: 3 }), '/C:/locked');
    assert.ok(denied instanceof SecurityError);
    assert.equal(denied.code, 'PERMISSION_DENIED');
    assert.equal(denied.statusCode, 403);

    const failure = mapSftpError(Object.assign(new Error('Failure'), { errno: 4 }), '/C:/bad');
    assert.ok(failure instanceof SecurityError);
    assert.equal(failure.code, 'SFTP_OPERATION_FAILED');
    assert.equal(failure.statusCode, 400);

    const existing = new SecurityError('PATH_OUTSIDE_ROOT', 'outside root', 403);
    assert.equal(mapSftpError(existing, '/C:/outside'), existing);
  });

  it('builds deduplicated prioritized SSH user candidates with explicit override', () => {
    assert.deepEqual(
      buildSshUserCandidates({
        explicitUser: 'custom_user',
        pendingUser: 'pending_user',
        hubOsUser: 'ops',
        ownerLogin: 'alex123@example.com',
      }),
      ['custom_user'],
    );
    assert.throws(
      () => buildSshUserCandidates({ explicitUser: 'bad user!' }),
      (err: unknown) => err instanceof SecurityError && err.code === 'INVALID_SSH_USER',
    );

    const devices: DeviceSummary[] = [
      {
        hostname: 'win1.tailnet-test.ts.net',
        displayName: 'Win1',
        transport: 'ssh',
        sshUser: 'winuser',
        sshPort: 22,
        tags: ['windows'],
        allowedOps: ['files-read'],
        allowedRoots: ['/C:/Users/winuser'],
      },
      {
        hostname: 'lin1.tailnet-test.ts.net',
        displayName: 'Lin1',
        transport: 'ssh',
        sshUser: 'linuser',
        sshPort: 22,
        tags: ['linux'],
        allowedOps: ['exec', 'files-read'],
        allowedRoots: ['/home/linuser'],
      },
    ];

    const deviceMap = new Map(devices.map((d) => [d.hostname, d]));
    const ordered = buildSshUserCandidates({
      pendingUser: 'pending_u',
      peerOs: 'windows',
      devices: deviceMap.values(),
      hubOsUser: 'hub_u',
      ownerLogin: 'alex123@example.com',
      ownerDisplayName: 'Sam Taylor',
      callerLogin: 'caller99@example.com',
      maxCandidates: 6,
    });
    assert.deepEqual(ordered, ['pending_u', 'winuser', 'hub_u', 'linuser', 'alex123', 'alex']);

    const emailOnly = buildSshUserCandidates({
      ownerLogin: 'alex123@example.com',
      ownerDisplayName: 'Sam Taylor',
    });
    assert.deepEqual(emailOnly, ['alex123', 'alex', 'sam', 'samtaylor']);
  });

  it('enriches GET /api/tailscale/peers without leaking sensitive fields and runs POST discover scenarios', async () => {
    const workDir = path.join(TMP_DIR, 'http-discover');
    await fs.mkdir(workDir, { recursive: true });
    const devicesPath = path.join(workDir, 'devices.yaml');
    const pendingPath = path.join(workDir, 'pending-devices.json');
    const auditPath = path.join(workDir, 'audit.jsonl');
    await fs.writeFile(devicesPath, BASE_DEVICES_YAML, 'utf8');

    const fakeLocalApi = http.createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (url.pathname === '/localapi/v0/status') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            User: {
              '501': {
                ID: 501,
                LoginName: 'alex123@example.com',
                DisplayName: 'Sam Taylor',
              },
            },
            Self: {
              HostName: 'hub-mac',
              DNSName: 'hub-mac.tailnet-test.ts.net.',
              OS: 'macOS',
              UserID: 501,
              TailscaleIPs: ['100.64.0.1'],
              Online: true,
              PublicKey: 'nodekey:SECRET-SELF',
              Addrs: ['192.168.1.10:41641'],
            },
            Peer: {
              'nodekey:linux': {
                HostName: 'linux-dev',
                DNSName: 'linux-dev.tailnet-test.ts.net.',
                OS: 'linux',
                UserID: 501,
                TailscaleIPs: ['100.64.0.55'],
                Online: true,
                Tags: ['tag:dev'],
                sshHostKeys: ['ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITestKey'],
                PublicKey: 'nodekey:SECRET-LINUX',
                Addrs: ['192.168.1.55:41641'],
                PeerAPIURL: ['http://100.64.0.55:12345'],
              },
              'nodekey:win': {
                HostName: 'WinPC',
                DNSName: 'win-pc.tailnet-test.ts.net.',
                OS: 'windows',
                UserID: 501,
                TailscaleIPs: ['100.64.0.77'],
                Online: true,
                PublicKey: 'nodekey:SECRET-WIN',
                Addrs: ['192.168.1.77:41641'],
                PeerAPIURL: ['http://100.64.0.77:12345'],
              },
              'nodekey:win-sftp': {
                HostName: 'WinSftp',
                DNSName: 'win-sftp.tailnet-test.ts.net.',
                OS: 'windows',
                UserID: 501,
                TailscaleIPs: ['100.64.0.79'],
                Online: true,
              },
              'nodekey:timeout': {
                HostName: 'win-asleep',
                DNSName: 'win-asleep.tailnet-test.ts.net.',
                OS: 'windows',
                UserID: 501,
                TailscaleIPs: ['100.64.0.88'],
                Online: true,
              },
            },
          }),
        );
        return;
      }

      if (url.pathname === '/localapi/v0/whois') {
        const addr = url.searchParams.get('addr') ?? '';
        const isHub = addr.startsWith('100.64.0.1:');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            Node: {
              Name: isHub ? 'hub-mac.tailnet-test.ts.net.' : 'linux-dev.tailnet-test.ts.net.',
              StableID: isHub ? 'node-hub' : 'node-linux',
              Tags: [],
            },
            UserProfile: {
              LoginName: 'alex123@example.com',
              DisplayName: 'Sam Taylor',
            },
          }),
        );
        return;
      }

      res.writeHead(404);
      res.end();
    });

    const localApiAddr = await listenHttp(fakeLocalApi);
    const localApiClient = new TailscaleLocalApiClient({
      mode: 'macos-tcp',
      portOverride: localApiAddr.port,
      proofFileOverride: path.join(workDir, 'proof'),
    });
    await fs.writeFile(path.join(workDir, 'proof'), 'secret-proof-do-not-leak', 'utf8');

    const transport = new StubSshTransport({
      async resolveHomeDir(device) {
        if (device.hostname === 'win-asleep.tailnet-test.ts.net') {
          throw new SecurityError(
            'SSH_CONNECT_TIMEOUT',
            `SSH connection to "${device.hostname}" timed out after 5s`,
            504,
          );
        }
        if (device.hostname === 'win-pc.tailnet-test.ts.net' || device.hostname === 'win-sftp.tailnet-test.ts.net') {
          if (device.sshUser !== 'alex') {
            throw new SecurityError('SSH_AUTH_FAILED', 'Auth failed', 502);
          }
          return '/C:/Users/alex';
        }
        if (device.hostname === 'linux-dev.tailnet-test.ts.net') {
          if (device.sshUser !== 'alex') {
            throw new SecurityError('SSH_AUTH_FAILED', 'Auth failed', 502);
          }
          return '/var/home/alice';
        }
        throw new SecurityError('SSH_UNREACHABLE', 'Unknown host', 502);
      },
      async exec(device, argv) {
        if (device.hostname === 'win-pc.tailnet-test.ts.net' || device.hostname === 'win-sftp.tailnet-test.ts.net') {
          return {
            device: device.hostname,
            argv,
            exitCode: 1,
            signal: null,
            stdout: '',
            stderr: "'uname' is not recognized as an internal or external command",
            durationMs: 2,
            truncated: false,
          };
        }
        return {
          device: device.hostname,
          argv,
          exitCode: 0,
          signal: null,
          stdout: 'Linux\n',
          stderr: '',
          durationMs: 2,
          truncated: false,
        };
      },
      async listSessions() {
        return [{ name: 'main', windows: 1, attached: false, createdAt: '2026-01-01T00:00:00.000Z' }];
      },
      async probePowerShell(device) {
        return device.hostname === 'win-pc.tailnet-test.ts.net';
      },
    });

    const inventory = await loadDevicesInventory(devicesPath);
    const inventoryStore = new InventoryStore(inventory, devicesPath);
    const registrationStore = new RegistrationStore(pendingPath);
    await registrationStore.load();

    const env = loadBackendEnv({
      ...process.env,
      TAILNET_CONSOLE_AUTH_MODE: 'tailscale-whois',
      TAILNET_CONSOLE_SSH_MODE: 'mock',
      TAILNET_CONSOLE_PORT: '0',
      DEVICES_CONFIG_PATH: devicesPath,
      PENDING_DEVICES_PATH: pendingPath,
      AUDIT_LOG_PATH: auditPath,
    });

    const server: RunningBackendServer = createBackendServer({
      env,
      host: '100.64.0.1',
      inventory,
      inventoryStore,
      registrationStore,
      localApiClient,
      transport,
    });

    try {
      // 1. Enriched peer discovery returns auto-fill suggestions without leaking sensitive fields or emails
      const peersRes = await dispatchThroughHttpServer(server.httpServer, {
        method: 'GET',
        url: '/api/tailscale/peers',
        remoteAddress: '100.64.0.1',
        remotePort: 51001,
      });
      assert.equal(peersRes.statusCode, 200);
      const serializedPeers = JSON.stringify(peersRes.json);
      assert.equal(serializedPeers.includes('alex123@example.com'), false);
      assert.equal(serializedPeers.includes('nodekey:SECRET'), false);

      const peers = peersRes.json.peers as Array<Record<string, unknown>>;
      const linuxPeer = peers.find((p) => p.hostname === 'linux-dev.tailnet-test.ts.net');
      const winPeer = peers.find((p) => p.hostname === 'win-pc.tailnet-test.ts.net');
      assert.ok(linuxPeer);
      assert.ok(winPeer);
      assert.equal(linuxPeer.tailscaleSsh, true);
      assert.equal(linuxPeer.suggestedSshUser, 'ops');
      assert.deepEqual(linuxPeer.suggestedRoots, ['/home/ops']);
      assert.deepEqual(linuxPeer.suggestedOps, ['exec', 'files-read', 'files-write', 'sessions']);
      assert.equal('PublicKey' in linuxPeer, false);
      assert.equal('Addrs' in linuxPeer, false);
      assert.equal('PeerAPIURL' in linuxPeer, false);

      assert.equal(winPeer.tailscaleSsh, false);
      assert.equal(winPeer.suggestedSshPort, 22);
      assert.equal(winPeer.suggestedSessionMode, 'powershell');
      assert.deepEqual(winPeer.suggestedOps, ['files-read', 'files-write', 'sessions']);

      // 2. Self-probe is rejected with 403 SELF_APPROVAL_FORBIDDEN
      const selfDiscover = await dispatchThroughHttpServer(server.httpServer, {
        method: 'POST',
        url: '/api/tailscale/peers/linux-dev.tailnet-test.ts.net/discover',
        remoteAddress: '100.64.0.55',
        remotePort: 51002,
        body: {},
      });
      assert.equal(selfDiscover.statusCode, 403);

      // 3. Candidate user fallback succeeds for Linux peer and resolves home + exec + tmux
      transport.attempts.length = 0;
      const linuxDiscover = await dispatchThroughHttpServer(server.httpServer, {
        method: 'POST',
        url: '/api/tailscale/peers/linux-dev.tailnet-test.ts.net/discover',
        remoteAddress: '100.64.0.1',
        remotePort: 51003,
        body: {},
      });
      assert.equal(linuxDiscover.statusCode, 200);
      const linuxResult = linuxDiscover.json.result as Record<string, unknown>;
      assert.equal(linuxResult.ok, true);
      assert.equal(linuxResult.reachable, true);
      assert.equal(linuxResult.sshOk, true);
      assert.equal(linuxResult.sftpOk, true);
      assert.equal(linuxResult.execOk, true);
      assert.equal(linuxResult.tmuxOk, true);
      assert.equal(linuxResult.powershellOk, false);
      assert.equal(linuxResult.recommendedSessionMode, 'tmux');
      assert.equal(linuxResult.sshUser, 'alex');
      assert.equal(linuxResult.resolvedRoot, '/var/home/alice');
      assert.deepEqual(linuxResult.recommendedRoots, ['/var/home/alice']);
      assert.deepEqual(linuxResult.recommendedOps, ['exec', 'files-read', 'files-write', 'sessions']);
      assert.ok((linuxResult.triedUsers as string[]).length >= 2);

      // 4. Native Windows OpenSSH peer with PowerShell recommends powershell sessionMode + sessions
      transport.attempts.length = 0;
      const winDiscover = await dispatchThroughHttpServer(server.httpServer, {
        method: 'POST',
        url: '/api/tailscale/peers/win-pc.tailnet-test.ts.net/discover',
        remoteAddress: '100.64.0.1',
        remotePort: 51004,
        body: {},
      });
      assert.equal(winDiscover.statusCode, 200);
      const winResult = winDiscover.json.result as Record<string, unknown>;
      assert.equal(winResult.ok, true);
      assert.equal(winResult.sshOk, true);
      assert.equal(winResult.sftpOk, true);
      assert.equal(winResult.execOk, false);
      assert.equal(winResult.tmuxOk, false);
      assert.equal(winResult.powershellOk, true);
      assert.equal(winResult.recommendedSessionMode, 'powershell');
      assert.equal(winResult.sshUser, 'alex');
      assert.equal(winResult.resolvedRoot, '/C:/Users/alex');
      assert.deepEqual(winResult.recommendedRoots, ['/C:/Users/alex']);
      assert.deepEqual(winResult.recommendedOps, ['files-read', 'files-write', 'sessions']);
      assert.match(String(winResult.hint ?? ''), /PowerShell live terminal/);

      // 4b. Native Windows peer where PowerShell probe fails falls back to SFTP-only ops
      const winSftpOnlyDiscover = await dispatchThroughHttpServer(server.httpServer, {
        method: 'POST',
        url: '/api/tailscale/peers/win-sftp.tailnet-test.ts.net/discover',
        remoteAddress: '100.64.0.1',
        remotePort: 51006,
        body: {},
      });
      assert.equal(winSftpOnlyDiscover.statusCode, 200);
      const winSftpOnly = winSftpOnlyDiscover.json.result as Record<string, unknown>;
      assert.equal(winSftpOnly.ok, true);
      assert.equal(winSftpOnly.sftpOk, true);
      assert.equal(winSftpOnly.powershellOk, false);
      assert.deepEqual(winSftpOnly.recommendedOps, ['files-read', 'files-write']);
      assert.match(String(winSftpOnly.hint ?? ''), /Windows OpenSSH SFTP/);

      // 5. Timeout fast-fails on first attempt and gives actionable Windows firewall/OpenSSH hint
      transport.attempts.length = 0;
      const timeoutDiscover = await dispatchThroughHttpServer(server.httpServer, {
        method: 'POST',
        url: '/api/tailscale/peers/win-asleep.tailnet-test.ts.net/discover',
        remoteAddress: '100.64.0.1',
        remotePort: 51005,
        body: {},
      });
      assert.equal(timeoutDiscover.statusCode, 200);
      assert.equal(transport.attempts.length, 1);
      const timeoutResult = timeoutDiscover.json.result as Record<string, unknown>;
      assert.equal(timeoutResult.ok, false);
      assert.equal(timeoutResult.reachable, false);
      assert.equal(timeoutResult.errorCode, 'SSH_CONNECT_TIMEOUT');
      assert.match(String(timeoutResult.hint ?? ''), /OpenSSH Server/);
      assert.match(String(timeoutResult.hint ?? ''), /Firewall/);

      // 6. Audit log recorded discover-peer-ssh events without leaking proof token
      await server.context.audit.flush();
      const auditText = await fs.readFile(auditPath, 'utf8');
      assert.match(auditText, /"action":"discover-peer-ssh"/);
      assert.equal(auditText.includes('secret-proof-do-not-leak'), false);
    } finally {
      await server.stop();
      await closeHttp(fakeLocalApi);
    }
  });
});
