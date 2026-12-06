import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import { SecurityError } from '@tailnet-console/shared';
import { AuditLogger } from '../src/audit/audit-logger.js';
import { TailscaleAuthenticator, TailscaleLocalApiClient } from '../src/auth/tailscale-whois.js';
import { parseDevicesInventoryYaml } from '../src/config/devices.js';
import { loadBackendEnv } from '../src/config/env.js';
import { InventoryStore } from '../src/config/inventory-store.js';
import { sendError } from '../src/router.js';
import { serveStaticAsset } from '../src/routes/static.js';
import { createBackendServer, type RunningBackendServer } from '../src/server.js';
import { buildLocalExecEnv } from '../src/ssh/local-pty.js';
import { LocalTransport } from '../src/ssh/local-transport.js';
import {
  extractPeerSshHostKeys,
  resolveSafeSftpWritePath,
  verifyHostKeySha256,
} from '../src/ssh/ssh2-transport.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const TMP_DIR = path.join(REPO_ROOT, '.test-tmp', 'security-hardening-test');

function listenHttp(server: http.Server): Promise<AddressInfo> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        reject(new Error('Unexpected server address'));
        return;
      }
      resolve(addr);
    });
  });
}

function closeHttp(server: http.Server): Promise<void> {
  return new Promise((resolve, reject) => {
    if (!server.listening) {
      resolve();
      return;
    }
    server.closeAllConnections?.();
    server.close((err) => (err ? reject(err) : resolve()));
  });
}

async function dispatchHttp(
  httpServer: http.Server,
  opts: {
    method: string;
    url: string;
    remoteAddress: string;
    remotePort: number;
    headers?: Record<string, string>;
    body?: string;
  },
): Promise<{ statusCode: number; headers: Record<string, string>; json: Record<string, unknown> }> {
  const req = Readable.from(
    opts.body !== undefined ? [Buffer.from(opts.body, 'utf8')] : [],
  ) as unknown as http.IncomingMessage;
  req.method = opts.method;
  req.url = opts.url;
  req.headers = opts.headers ?? {};
  (req as unknown as { socket: { remoteAddress: string; remotePort: number } }).socket = {
    remoteAddress: opts.remoteAddress,
    remotePort: opts.remotePort,
  };

  return new Promise((resolve) => {
    const resEmitter = new EventEmitter();
    const chunks: Buffer[] = [];
    let statusCode = 200;
    let respHeaders: Record<string, string> = {};

    const fakeRes = Object.assign(resEmitter, {
      statusCode: 200,
      writeHead(code: number, hdrs: Record<string, string> = {}) {
        statusCode = code;
        respHeaders = hdrs;
        return this;
      },
      write(chunk: Buffer | string) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        return true;
      },
      end(chunk?: Buffer | string) {
        if (chunk !== undefined) {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        }
        const text = Buffer.concat(chunks).toString('utf8');
        resolve({
          statusCode,
          headers: respHeaders,
          json: text ? (JSON.parse(text) as Record<string, unknown>) : {},
        });
        return this;
      },
    }) as unknown as http.ServerResponse;

    httpServer.emit('request', req, fakeRes);
  });
}

describe('1.0 security hardening regressions', () => {
  let server: RunningBackendServer;
  let baseUrl = '';
  let wsBaseUrl = '';
  let port = 0;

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
    const inventory = parseDevicesInventoryYaml(`
devices:
  hub.tailnet-name.ts.net:
    displayName: "Hub"
    transport: local
    allowedOps: ["files-read"]
    allowedRoots: ["/tmp"]
  linux-box.tailnet-name.ts.net:
    displayName: "Linux Box"
    sshUser: alice
    allowedOps: ["exec", "files-read", "files-write", "sessions"]
    allowedRoots: ["/home/alice"]
`);
    server = createBackendServer({ env, host: '127.0.0.1', inventory });
    const addr = await server.start();
    port = addr.port;
    baseUrl = `http://127.0.0.1:${port}`;
    wsBaseUrl = `ws://127.0.0.1:${port}`;
  });

  after(async () => {
    await server?.stop();
    await fs.rm(TMP_DIR, { recursive: true, force: true });
  });

  it('blocks CSRF (Origin, Sec-Fetch-Site, wrong Content-Type) and DNS rebinding (Host)', async () => {
    // 1. Cross-origin Origin header
    const crossOrigin = await fetch(`${baseUrl}/api/devices/linux-box.tailnet-name.ts.net/exec`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: 'https://evil.example.com',
      },
      body: JSON.stringify({ argv: ['echo', 'hi'] }),
    });
    assert.equal(crossOrigin.status, 403);
    const crossOriginJson = (await crossOrigin.json()) as { error: { code: string } };
    assert.equal(crossOriginJson.error.code, 'CSRF_ORIGIN_FORBIDDEN');

    // 2. Cross-site Sec-Fetch-Site header
    const crossSite = await fetch(`${baseUrl}/api/devices`, {
      headers: { 'Sec-Fetch-Site': 'cross-site' },
    });
    assert.equal(crossSite.status, 403);
    const crossSiteJson = (await crossSite.json()) as { error: { code: string } };
    assert.equal(crossSiteJson.error.code, 'CSRF_CROSS_SITE_FORBIDDEN');

    // 2b. Safe top-level GET document navigation to UI is permitted, while API / subresource / POST remain blocked
    const sendRawHeaders = (
      method: string,
      urlPath: string,
      headers: Record<string, string>,
    ): Promise<number> =>
      new Promise((resolve, reject) => {
        const req = http.request(
          { hostname: '127.0.0.1', port, path: urlPath, method, headers },
          (res) => {
            res.resume();
            res.on('end', () => resolve(res.statusCode ?? 0));
          },
        );
        req.on('error', reject);
        req.end();
      });

    assert.notEqual(
      await sendRawHeaders('GET', '/', {
        'Sec-Fetch-Site': 'cross-site',
        'Sec-Fetch-Mode': 'navigate',
        'Sec-Fetch-Dest': 'document',
      }),
      403,
    );
    assert.notEqual(
      await sendRawHeaders('GET', '/', {
        'Sec-Fetch-Site': 'same-site',
        'Sec-Fetch-Mode': 'navigate',
        'Sec-Fetch-Dest': 'document',
      }),
      403,
    );
    assert.equal(
      await sendRawHeaders('GET', '/api/devices', {
        'Sec-Fetch-Site': 'cross-site',
        'Sec-Fetch-Mode': 'navigate',
        'Sec-Fetch-Dest': 'document',
      }),
      403,
    );
    assert.equal(
      await sendRawHeaders('GET', '/', {
        'Sec-Fetch-Site': 'cross-site',
        'Sec-Fetch-Mode': 'cors',
        'Sec-Fetch-Dest': 'empty',
      }),
      403,
    );
    assert.equal(
      await sendRawHeaders('GET', '/', {
        'Sec-Fetch-Site': 'cross-site',
        'Sec-Fetch-Mode': 'navigate',
        'Sec-Fetch-Dest': 'iframe',
      }),
      403,
    );
    assert.equal(
      await sendRawHeaders('POST', '/', {
        'Sec-Fetch-Site': 'cross-site',
        'Sec-Fetch-Mode': 'navigate',
        'Sec-Fetch-Dest': 'document',
      }),
      403,
    );

    // 3. Simple-request Content-Type: text/plain rejected with 415
    const textPlain = await fetch(`${baseUrl}/api/devices/linux-box.tailnet-name.ts.net/exec`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' },
      body: JSON.stringify({ argv: ['echo', 'hi'] }),
    });
    assert.equal(textPlain.status, 415);

    // 4. Upload without application/octet-stream rejected with 415
    const badUpload = await fetch(
      `${baseUrl}/api/devices/linux-box.tailnet-name.ts.net/files/upload?path=%2Fhome%2Falice%2Fx.txt`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain' },
        body: 'evil',
      },
    );
    assert.equal(badUpload.status, 415);

    // 5. DNS-rebinding Host header rejected with 403 HOST_NOT_ALLOWED
    const rebindRes = await dispatchHttp(server.httpServer, {
      method: 'GET',
      url: '/api/devices',
      remoteAddress: '127.0.0.1',
      remotePort: 50001,
      headers: { host: 'evil.example.com:8420' },
    });
    assert.equal(rebindRes.statusCode, 403);
    assert.equal((rebindRes.json.error as { code: string }).code, 'HOST_NOT_ALLOWED');

    // A different MagicDNS name is not this hub, even though it ends in .ts.net.
    const otherMagic = await dispatchHttp(server.httpServer, {
      method: 'GET',
      url: '/api/health',
      remoteAddress: '127.0.0.1',
      remotePort: 50002,
      headers: { host: 'other.tailnet-name.ts.net:8420' },
    });
    assert.equal(otherMagic.statusCode, 403);
    assert.equal((otherMagic.json.error as { code: string }).code, 'HOST_NOT_ALLOWED');

    const hubMagic = await dispatchHttp(server.httpServer, {
      method: 'GET',
      url: '/api/health',
      remoteAddress: '127.0.0.1',
      remotePort: 50003,
      headers: { host: 'hub.tailnet-name.ts.net:8420' },
    });
    assert.equal(hubMagic.statusCode, 200);
  });

  it('blocks Cross-Site WebSocket Hijacking (CSWSH) and malformed percent-encoding on HTTP and WS', async () => {
    // 1. Mismatched Origin on WS upgrade
    await assert.rejects(
      () =>
        new Promise<void>((resolve, reject) => {
          const ws = new WebSocket(
            `${wsBaseUrl}/api/devices/linux-box.tailnet-name.ts.net/sessions/work/ws`,
            { headers: { Origin: 'http://evil.example.com' } },
          );
          ws.on('open', () => {
            ws.close();
            resolve();
          });
          ws.on('unexpected-response', (_req, res) => {
            reject(new Error(`HTTP_${res.statusCode}`));
          });
          ws.on('error', reject);
        }),
      /HTTP_403/,
    );

    // 2. Cross-site Sec-Fetch-Site on WS upgrade
    await assert.rejects(
      () =>
        new Promise<void>((resolve, reject) => {
          const ws = new WebSocket(
            `${wsBaseUrl}/api/devices/linux-box.tailnet-name.ts.net/sessions/work/ws`,
            { headers: { 'Sec-Fetch-Site': 'cross-site' } },
          );
          ws.on('open', () => {
            ws.close();
            resolve();
          });
          ws.on('unexpected-response', (_req, res) => {
            reject(new Error(`HTTP_${res.statusCode}`));
          });
          ws.on('error', reject);
        }),
      /HTTP_403/,
    );

    // 3. Malformed percent-encoding on HTTP returns 400 INVALID_URI (not 500)
    const badHttp = await fetch(`${baseUrl}/api/devices/%E0%A4%A`);
    assert.equal(badHttp.status, 400);
    const badHttpJson = (await badHttp.json()) as { error: { code: string } };
    assert.equal(badHttpJson.error.code, 'INVALID_URI');

    // 4. Malformed percent-encoding on WS returns 400
    await assert.rejects(
      () =>
        new Promise<void>((resolve, reject) => {
          const ws = new WebSocket(`${wsBaseUrl}/api/devices/%E0%A4%A/sessions/work/ws`);
          ws.on('open', () => {
            ws.close();
            resolve();
          });
          ws.on('unexpected-response', (_req, res) => {
            reject(new Error(`HTTP_${res.statusCode}`));
          });
          ws.on('error', reject);
        }),
      /HTTP_400/,
    );
  });

  it('does not leak internal 500 error details in sendError', () => {
    let status = 0;
    let body = '';
    const fakeRes = {
      writeHead(code: number) {
        status = code;
        return fakeRes;
      },
      end(data: string) {
        body = data;
        return fakeRes;
      },
    } as unknown as http.ServerResponse;

    sendError(fakeRes, new Error('SENSITIVE_DATABASE_OR_KEY_PATH_LEAK'), 'req-500');
    assert.equal(status, 500);
    assert.equal(body.includes('SENSITIVE_DATABASE_OR_KEY_PATH_LEAK'), false);
    const parsed = JSON.parse(body) as { error: { code: string; message: string } };
    assert.equal(parsed.error.code, 'INTERNAL_ERROR');
    assert.equal(parsed.error.message, 'Internal server error');
  });

  it('fails closed on empty auth policy, enforces allowedNodes, and blocks self-enrollment on /api/devices', async () => {
    const workDir = path.join(TMP_DIR, 'whois-policy');
    await fs.mkdir(workDir, { recursive: true });

    const fakeLocalApi = http.createServer((req, res) => {
      if (req.url?.startsWith('/localapi/v0/whois?')) {
        const parsed = new URL(req.url, 'http://127.0.0.1');
        const addr = parsed.searchParams.get('addr') ?? '';
        const nodeName = addr.startsWith('100.64.0.2:')
          ? 'remote-node.tailnet-test.ts.net.'
          : 'admin-node.tailnet-test.ts.net.';
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            Node: { Name: nodeName, StableID: 'n1', Tags: [] },
            UserProfile: { LoginName: 'owner@example.com', DisplayName: 'Owner' },
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const apiAddr = await listenHttp(fakeLocalApi);
    const proofFile = path.join(workDir, 'proof');
    await fs.writeFile(proofFile, 'test-proof', 'utf8');
    const localApiClient = new TailscaleLocalApiClient({
      mode: 'macos-tcp',
      portOverride: apiAddr.port,
      proofFileOverride: proofFile,
    });

    try {
      const fakeReq = (ip: string, portNum: number) =>
        ({ socket: { remoteAddress: ip, remotePort: portNum } }) as unknown as http.IncomingMessage;

      // Empty policy fails closed
      const emptyAuth = new TailscaleAuthenticator('tailscale-whois', localApiClient, {
        allowedUsers: [],
        allowedTags: [],
        allowedNodes: [],
        allowAllTailnetUsers: false,
      });
      await assert.rejects(
        () => emptyAuth.authenticate(fakeReq('100.64.0.2', 40001)),
        (err: unknown) => err instanceof SecurityError && err.code === 'AUTH_POLICY_EMPTY' && err.statusCode === 403,
      );

      // allowedNodes enforced
      const nodeRestrictedAuth = new TailscaleAuthenticator('tailscale-whois', localApiClient, {
        allowedUsers: ['owner@example.com'],
        allowedTags: [],
        allowedNodes: ['admin-node.tailnet-test.ts.net'],
      });
      await assert.rejects(
        () => nodeRestrictedAuth.authenticate(fakeReq('100.64.0.2', 40002)),
        (err: unknown) => err instanceof SecurityError && err.code === 'AUTH_NODE_NOT_ALLOWED' && err.statusCode === 403,
      );
      const allowedId = await nodeRestrictedAuth.authenticate(fakeReq('100.64.0.1', 40003));
      assert.equal(allowedId.nodeName, 'admin-node.tailnet-test.ts.net');

      // Self-enrollment via POST/PUT /api/devices blocked in tailscale-whois mode
      const devicesPath = path.join(workDir, 'devices.yaml');
      const yaml = `
auth:
  allowedUsers: [owner@example.com]
  allowedTags: []
devices:
  remote-node.tailnet-test.ts.net:
    displayName: "Remote"
    transport: ssh
    sshUser: alice
    allowedOps: [files-read]
    allowedRoots: [/home/alice]
`;
      await fs.writeFile(devicesPath, yaml, 'utf8');
      const inventory = parseDevicesInventoryYaml(yaml);
      const whoisServer = createBackendServer({
        env: loadBackendEnv({
          TAILNET_CONSOLE_AUTH_MODE: 'tailscale-whois',
          TAILNET_CONSOLE_SSH_MODE: 'mock',
          TAILNET_CONSOLE_PORT: '0',
          AUDIT_LOG_PATH: path.join(workDir, 'audit.jsonl'),
        }),
        host: '100.64.0.1',
        inventory,
        inventoryStore: new InventoryStore(inventory, devicesPath),
        localApiClient,
      });

      const selfUpdate = await dispatchHttp(whoisServer.httpServer, {
        method: 'PUT',
        url: '/api/devices/remote-node.tailnet-test.ts.net',
        remoteAddress: '100.64.0.2',
        remotePort: 50010,
        headers: { host: '100.64.0.1:8420', 'content-type': 'application/json' },
        body: JSON.stringify({
          sshUser: 'alice',
          allowedOps: ['exec', 'files-read'],
          allowedRoots: ['/home/alice'],
        }),
      });
      assert.equal(selfUpdate.statusCode, 403);
      assert.equal((selfUpdate.json.error as { code: string }).code, 'SELF_APPROVAL_FORBIDDEN');

      const selfCreate = await dispatchHttp(whoisServer.httpServer, {
        method: 'POST',
        url: '/api/devices',
        remoteAddress: '100.64.0.2',
        remotePort: 50011,
        headers: { host: '100.64.0.1:8420', 'content-type': 'application/json' },
        body: JSON.stringify({
          hostname: 'remote-node.tailnet-test.ts.net',
          sshUser: 'alice',
          allowedOps: ['exec'],
          allowedRoots: ['/home/alice'],
        }),
      });
      assert.equal(selfCreate.statusCode, 403);
      assert.equal((selfCreate.json.error as { code: string }).code, 'SELF_APPROVAL_FORBIDDEN');

      const selfDelete = await dispatchHttp(whoisServer.httpServer, {
        method: 'DELETE',
        url: '/api/devices/remote-node.tailnet-test.ts.net',
        remoteAddress: '100.64.0.2',
        remotePort: 50012,
        headers: { host: '100.64.0.1:8420' },
      });
      assert.equal(selfDelete.statusCode, 403);
      assert.equal((selfDelete.json.error as { code: string }).code, 'SELF_APPROVAL_FORBIDDEN');

      await whoisServer.stop();
    } finally {
      await closeHttp(fakeLocalApi);
    }
  });

  it('rejects SFTP dangling/escape symlinks and verifies strict SSH host keys', async () => {
    const roots = ['/home/alice'];

    // Dangling symlink -> realpath fails with ENOENT -> must reject
    await assert.rejects(
      () =>
        resolveSafeSftpWritePath(
          {
            lstat: async () => ({ isDirectory: () => false, isSymbolicLink: () => true }),
            realpath: async () => {
              const e = new Error('no such file') as NodeJS.ErrnoException;
              e.code = 'ENOENT';
              throw e;
            },
          },
          '/home/alice/dangling',
          roots,
        ),
      (err: unknown) => err instanceof SecurityError && err.code === 'PATH_OUTSIDE_ROOT' && err.statusCode === 403,
    );

    // Outside-root symlink -> must reject
    await assert.rejects(
      () =>
        resolveSafeSftpWritePath(
          {
            lstat: async () => ({ isDirectory: () => false, isSymbolicLink: () => true }),
            realpath: async () => '/etc/passwd',
          },
          '/home/alice/escape',
          roots,
        ),
      (err: unknown) => err instanceof SecurityError && err.code === 'PATH_OUTSIDE_ROOT' && err.statusCode === 403,
    );

    // Non-existent target -> returns targetPath
    const newTarget = await resolveSafeSftpWritePath(
      {
        lstat: async () => {
          throw Object.assign(new Error('missing'), { code: 2 });
        },
        realpath: async () => '',
      },
      '/home/alice/new.txt',
      roots,
    );
    assert.equal(newTarget, '/home/alice/new.txt');

    await assert.rejects(
      () =>
        resolveSafeSftpWritePath(
          {
            lstat: async () => ({
              isDirectory: () => false,
              isSymbolicLink: () => false,
              isFile: () => false,
            }),
            realpath: async () => '/home/alice/fifo',
          },
          '/home/alice/fifo',
          roots,
        ),
      (err: unknown) => err instanceof SecurityError && err.code === 'PATH_NOT_REGULAR_FILE',
    );

    // Host key pinning verification
    const rawBlob = Buffer.from('ssh-ed25519-test-public-key-blob');
    const openSshLine = `ssh-ed25519 ${rawBlob.toString('base64')} node@tailnet`;
    const digestHex = crypto.createHash('sha256').update(rawBlob).digest('hex');

    const extracted = extractPeerSshHostKeys(
      {
        Peer: {
          k1: { DNSName: 'linux-box.tailnet-name.ts.net.', sshHostKeys: [openSshLine] },
        },
      },
      'linux-box.tailnet-name.ts.net',
    );
    assert.deepEqual(extracted, [openSshLine]);
    const legacyField = extractPeerSshHostKeys(
      {
        Peer: {
          k1: { DNSName: 'linux-box.tailnet-name.ts.net.', SSH_HostKeys: [openSshLine] },
        },
      },
      'linux-box.tailnet-name.ts.net',
    );
    assert.deepEqual(legacyField, [openSshLine]);
    assert.equal(verifyHostKeySha256(digestHex, extracted), true);
    assert.equal(verifyHostKeySha256('0'.repeat(64), extracted), false);
    assert.equal(verifyHostKeySha256('not-hex', extracted), false);
    assert.equal(verifyHostKeySha256(digestHex, []), false);
  });

  it('rejects non-regular files on LocalTransport.readFile and sanitizes local exec env/PATH', async () => {
    const localDir = path.join(TMP_DIR, 'local-fs');
    await fs.mkdir(localDir, { recursive: true });
    const fifoPath = path.join(localDir, 'test.fifo');
    execFileSync('/usr/bin/mkfifo', [fifoPath]);

    const transport = new LocalTransport();
    const device = {
      hostname: 'hub.tailnet-test.ts.net',
      displayName: 'Hub',
      transport: 'local' as const,
      tags: [],
      allowedOps: ['files-read' as const],
      allowedRoots: [localDir],
    };

    await assert.rejects(
      () => transport.readFile(device, fifoPath),
      (err: unknown) => err instanceof SecurityError && err.code === 'PATH_NOT_REGULAR_FILE' && err.statusCode === 400,
    );

    const realFile = path.join(localDir, 'real.txt');
    const hardLink = path.join(localDir, 'hard.txt');
    await fs.writeFile(realFile, 'ok', 'utf8');
    await fs.link(realFile, hardLink);
    await assert.rejects(
      () => transport.writeFile(device, hardLink, Buffer.from('nope')),
      (err: unknown) => err instanceof SecurityError && err.code === 'PATH_HARDLINK_FORBIDDEN',
    );
    await assert.rejects(
      () => transport.writeFile(device, fifoPath, Buffer.from('nope')),
      (err: unknown) => err instanceof SecurityError && err.code === 'PATH_NOT_REGULAR_FILE',
    );

    const sanitized = buildLocalExecEnv({
      HOME: '/Users/alice',
      LANG: 'en_US.UTF-8',
      PATH: '/usr/bin',
      SSH_PRIVATE_KEY_PATH: '/secret/id_ed25519',
      SSH_AUTH_SOCK: '/tmp/agent.sock',
      TAILSCALE_LOCALAPI_PROOF_FILE: '/Library/Tailscale/sameuserproof-1234',
      TAILNET_CONSOLE_HOST: '100.64.0.1',
    });
    assert.equal(sanitized.HOME, '/Users/alice');
    assert.equal(sanitized.LANG, 'en_US.UTF-8');
    assert.equal(sanitized.SSH_PRIVATE_KEY_PATH, undefined);
    assert.equal(sanitized.SSH_AUTH_SOCK, undefined);
    assert.equal(sanitized.TAILSCALE_LOCALAPI_PROOF_FILE, undefined);
    assert.equal(sanitized.TAILNET_CONSOLE_HOST, undefined);

    const pathParts = (sanitized.PATH ?? '').split(path.delimiter);
    const localBinIdx = pathParts.indexOf(path.join(os.homedir(), '.local', 'bin'));
    const usrBinIdx = pathParts.indexOf('/usr/bin');
    assert.ok(usrBinIdx !== -1 && localBinIdx !== -1 && usrBinIdx < localBinIdx);
  });

  it('recovers AuditLogger after a transient write failure and sets clickjacking/CSP headers on static assets', async () => {
    const auditDir = path.join(TMP_DIR, 'audit-recovery');
    await fs.mkdir(auditDir, { recursive: true });
    // Point auditPath inside a regular file so mkdir/append fails first, then fix it.
    const blocker = path.join(auditDir, 'blocker');
    await fs.writeFile(blocker, 'file-not-dir', 'utf8');
    const logger = new AuditLogger(path.join(blocker, 'audit.jsonl'));

    const baseEvent = {
      ts: new Date().toISOString(),
      requestId: 'r1',
      actor: 'alice@example.com',
      actorNode: 'admin.tailnet-test.ts.net',
      remoteIp: '100.64.0.1',
      device: '*',
      op: 'inventory' as const,
      action: 'list-devices',
      target: '*',
      outcome: 'allow' as const,
      statusCode: 200,
    };

    // First write fails (ENOTDIR/EEXIST) without throwing out of record()
    await logger.record(baseEvent);
    await fs.rm(blocker, { force: true });

    // Subsequent write must succeed instead of staying permanently rejected
    await logger.record({ ...baseEvent, requestId: 'r2' });
    await logger.flush();
    const logged = await fs.readFile(path.join(blocker, 'audit.jsonl'), 'utf8');
    assert.match(logged, /"requestId":"r2"/);

    // Verify CSP + X-Frame-Options headers on static assets
    const staticDir = path.join(TMP_DIR, 'static-csp');
    await fs.mkdir(staticDir, { recursive: true });
    await fs.writeFile(path.join(staticDir, 'index.html'), '<!doctype html>', 'utf8');

    let headers: Record<string, string> = {};
    const fakeRes = {
      writeHead(_code: number, hdrs: Record<string, string>) {
        headers = hdrs;
        return fakeRes;
      },
      end() {
        return fakeRes;
      },
    } as unknown as http.ServerResponse;

    const served = await serveStaticAsset(staticDir, '/', fakeRes);
    assert.equal(served, true);
    assert.equal(headers['X-Frame-Options'], 'DENY');
    assert.match(headers['Content-Security-Policy'] ?? '', /frame-ancestors 'none'/);
    assert.match(headers['Content-Security-Policy'] ?? '', /connect-src 'self';/);
  });
});
