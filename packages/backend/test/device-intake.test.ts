import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { Readable } from 'node:stream';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import ssh2 from 'ssh2';
import { TailscaleLocalApiClient } from '../src/auth/tailscale-whois.js';
import { loadDevicesInventory, parseDevicesInventoryYaml } from '../src/config/devices.js';
import { loadBackendEnv } from '../src/config/env.js';
import { InventoryStore } from '../src/config/inventory-store.js';
import { RegistrationStore } from '../src/config/registration-store.js';
import { createBackendServer, type RunningBackendServer } from '../src/server.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const TMP_DIR = path.join(REPO_ROOT, '.test-tmp', 'device-intake-test');

const BASE_DEVICES_YAML = `
defaults:
  sshPort: 22
  connectTimeoutMs: 5000
  commandTimeoutMs: 5000
auth:
  allowedUsers:
    - owner@example.com
  allowedTags: []
devices:
  hub-mac.tailnet-test.ts.net:
    displayName: "Hub Mac"
    transport: local
    tags: ["macos", "hub"]
    allowedOps: ["exec", "files-read", "files-write", "sessions"]
    allowedRoots: ["~/Projects"]
`;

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

async function dispatchThroughHttpServer(
  httpServer: http.Server,
  opts: {
    method: string;
    url: string;
    remoteAddress: string;
    remotePort: number;
    body?: unknown;
    headers?: Record<string, string>;
  },
): Promise<{ statusCode: number; json: Record<string, unknown> }> {
  const payload = opts.body === undefined ? '' : JSON.stringify(opts.body);
  const req = Readable.from(payload ? [Buffer.from(payload, 'utf8')] : []) as unknown as http.IncomingMessage;
  req.method = opts.method;
  req.url = opts.url;
  req.headers = {
    host: '100.64.0.1:8420',
    ...(payload ? { 'content-type': 'application/json' } : {}),
    ...(opts.headers ?? {}),
  };
  (req as unknown as { socket: { remoteAddress: string; remotePort: number } }).socket = {
    remoteAddress: opts.remoteAddress,
    remotePort: opts.remotePort,
  };

  return new Promise((resolve) => {
    const resEmitter = new EventEmitter();
    const chunks: Buffer[] = [];
    let statusCode = 200;

    const fakeRes = Object.assign(resEmitter, {
      statusCode: 200,
      writeHead(code: number) {
        statusCode = code;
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
          json: text ? (JSON.parse(text) as Record<string, unknown>) : {},
        });
        return this;
      },
    }) as unknown as http.ServerResponse;

    httpServer.emit('request', req, fakeRes);
  });
}

describe('remote device intake, persistence, peer discovery, and WhoIs enrollment', () => {
  before(async () => {
    await fs.rm(TMP_DIR, { recursive: true, force: true });
    await fs.mkdir(TMP_DIR, { recursive: true });
  });

  after(async () => {
    await fs.rm(TMP_DIR, { recursive: true, force: true });
  });

  it('persists remote SSH device CRUD to devices.yaml and protects local hub devices', async () => {
    const workDir = path.join(TMP_DIR, 'crud');
    await fs.mkdir(workDir, { recursive: true });
    const devicesPath = path.join(workDir, 'devices.yaml');
    const pendingPath = path.join(workDir, 'pending-devices.json');
    const auditPath = path.join(workDir, 'audit.jsonl');
    await fs.writeFile(devicesPath, BASE_DEVICES_YAML, 'utf8');

    const inventory = await loadDevicesInventory(devicesPath);
    const inventoryStore = new InventoryStore(inventory, devicesPath);
    const registrationStore = new RegistrationStore(pendingPath);
    await registrationStore.load();

    const env = loadBackendEnv({
      ...process.env,
      TAILNET_CONSOLE_AUTH_MODE: 'local-dev',
      TAILNET_CONSOLE_SSH_MODE: 'mock',
      TAILNET_CONSOLE_PORT: '0',
      DEVICES_CONFIG_PATH: devicesPath,
      PENDING_DEVICES_PATH: pendingPath,
      AUDIT_LOG_PATH: auditPath,
    });

    const server = createBackendServer({
      env,
      host: '127.0.0.1',
      inventory,
      inventoryStore,
      registrationStore,
    });
    const addr = await server.start();
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    try {
      // Refuses creating or mutating local transport devices via API
      const localCreate = await fetch(`${baseUrl}/api/devices`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          hostname: 'other-mac.tailnet-test.ts.net',
          transport: 'local',
          allowedOps: ['exec'],
          allowedRoots: ['/Users/alice'],
        }),
      });
      assert.equal(localCreate.status, 403);

      const localUpdate = await fetch(`${baseUrl}/api/devices/hub-mac.tailnet-test.ts.net`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sshUser: 'alice',
          allowedOps: ['exec'],
          allowedRoots: ['/Users/alice'],
        }),
      });
      assert.equal(localUpdate.status, 403);

      const localDelete = await fetch(`${baseUrl}/api/devices/hub-mac.tailnet-test.ts.net`, {
        method: 'DELETE',
      });
      assert.equal(localDelete.status, 403);

      // Refuses remote devices with empty allowedRoots
      const emptyRootsCreate = await fetch(`${baseUrl}/api/devices`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          hostname: 'empty-roots.tailnet-test.ts.net',
          sshUser: 'alice',
          allowedOps: ['files-read'],
          allowedRoots: [],
        }),
      });
      assert.equal(emptyRootsCreate.status, 400);

      // Returns configured: false when SSH_PRIVATE_KEY_PATH is unset
      const pubkeyUnsetRes = await fetch(`${baseUrl}/api/enrollment/ssh-pubkey`);
      assert.equal(pubkeyUnsetRes.status, 200);
      const pubkeyUnsetJson = (await pubkeyUnsetRes.json()) as { configured: boolean };
      assert.equal(pubkeyUnsetJson.configured, false);

      // Creates a remote SSH device and persists to YAML
      const createRes = await fetch(`${baseUrl}/api/devices`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          hostname: 'GPU-Box.tailnet-test.ts.net.',
          displayName: 'GPU Workstation',
          sshUser: 'alice',
          sshPort: 2222,
          tags: ['linux', 'gpu'],
          allowedOps: ['exec', 'files-read'],
          allowedRoots: ['/home/alice', '/srv/models'],
        }),
      });
      assert.equal(createRes.status, 201);
      const createdBody = (await createRes.json()) as { device: { hostname: string; sshPort: number } };
      assert.equal(createdBody.device.hostname, 'gpu-box.tailnet-test.ts.net');
      assert.equal(createdBody.device.sshPort, 2222);

      // Duplicate create returns 409
      const dupRes = await fetch(`${baseUrl}/api/devices`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          hostname: 'gpu-box.tailnet-test.ts.net',
          sshUser: 'alice',
          allowedOps: ['files-read'],
          allowedRoots: ['/home/alice'],
        }),
      });
      assert.equal(dupRes.status, 409);

      // Reloading devices.yaml from disk confirms persistence
      const reloaded = await loadDevicesInventory(devicesPath);
      assert.equal(reloaded.devices.has('gpu-box.tailnet-test.ts.net'), true);
      assert.equal(reloaded.devices.get('gpu-box.tailnet-test.ts.net')?.sshPort, 2222);

      // Update remote device
      const updateRes = await fetch(`${baseUrl}/api/devices/gpu-box.tailnet-test.ts.net`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          displayName: 'GPU Box Updated',
          sshUser: 'ops',
          sshPort: 22,
          tags: ['linux'],
          allowedOps: ['exec', 'files-read', 'files-write', 'sessions'],
          allowedRoots: ['/home/ops'],
        }),
      });
      assert.equal(updateRes.status, 200);
      const reloadedAfterUpdate = await loadDevicesInventory(devicesPath);
      assert.equal(reloadedAfterUpdate.devices.get('gpu-box.tailnet-test.ts.net')?.sshUser, 'ops');

      // Delete remote device
      const delRes = await fetch(`${baseUrl}/api/devices/gpu-box.tailnet-test.ts.net`, {
        method: 'DELETE',
      });
      assert.equal(delRes.status, 200);
      const reloadedAfterDelete = await loadDevicesInventory(devicesPath);
      assert.equal(reloadedAfterDelete.devices.has('gpu-box.tailnet-test.ts.net'), false);
    } finally {
      await server.stop();
    }
  });

  it('enforces WhoIs hostname binding, anti-self-approval, queue persistence, and sanitized peer discovery', async () => {
    const workDir = path.join(TMP_DIR, 'whois-intake');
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
            Self: {
              HostName: 'hub-mac',
              DNSName: 'hub-mac.tailnet-test.ts.net.',
              OS: 'macOS',
              TailscaleIPs: ['100.64.0.1'],
              Online: true,
              PublicKey: 'nodekey:SECRET-SHOULD-NOT-LEAK',
              Addrs: ['1.2.3.4:41641'],
            },
            Peer: {
              'nodekey:peer1': {
                HostName: 'linux-dev',
                DNSName: 'linux-dev.tailnet-test.ts.net.',
                OS: 'linux',
                TailscaleIPs: ['100.64.0.55'],
                Online: true,
                Tags: ['tag:dev'],
                PublicKey: 'nodekey:PEER-SECRET',
                PeerAPIURL: ['http://100.64.0.55:12345'],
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
              Tags: isHub ? [] : ['tag:dev'],
            },
            UserProfile: {
              LoginName: 'owner@example.com',
              DisplayName: 'Owner',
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
    await fs.writeFile(path.join(workDir, 'proof'), 'test-proof-token', 'utf8');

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
    });

    try {
      // Peer discovery returns sanitized Tailscale peers (no PublicKey/Addrs/PeerAPIURL)
      const peersRes = await dispatchThroughHttpServer(server.httpServer, {
        method: 'GET',
        url: '/api/tailscale/peers',
        remoteAddress: '100.64.0.1',
        remotePort: 50001,
      });
      assert.equal(peersRes.statusCode, 200);
      const peers = peersRes.json.peers as Array<Record<string, unknown>>;
      assert.equal(peers.length, 2);
      assert.equal(peers[0]?.hostname, 'linux-dev.tailnet-test.ts.net');
      assert.equal(peers[0]?.configured, false);
      assert.equal('PublicKey' in (peers[0] ?? {}), false);
      assert.equal('Addrs' in (peers[0] ?? {}), false);
      assert.equal('PeerAPIURL' in (peers[0] ?? {}), false);

      // Remote peer cannot spoof another hostname in POST /api/registrations
      const spoofRes = await dispatchThroughHttpServer(server.httpServer, {
        method: 'POST',
        url: '/api/registrations',
        remoteAddress: '100.64.0.55',
        remotePort: 50002,
        body: {
          hostname: 'someone-else.tailnet-test.ts.net',
          sshUser: 'alice',
          suggestedRoots: ['/home/alice'],
        },
      });
      assert.equal(spoofRes.statusCode, 403);

      // Remote peer submits valid self-registration -> 202 pending
      const submitRes = await dispatchThroughHttpServer(server.httpServer, {
        method: 'POST',
        url: '/api/registrations',
        remoteAddress: '100.64.0.55',
        remotePort: 50003,
        body: {
          displayName: 'Linux Dev',
          os: 'linux',
          sshUser: 'alice',
          sshPort: 22,
          tags: ['linux'],
          suggestedRoots: ['/home/alice/Projects'],
          suggestedOps: ['exec', 'files-read'],
          notes: 'Workstation enrollment',
        },
      });
      assert.equal(submitRes.statusCode, 202);
      assert.equal(submitRes.json.status, 'pending');

      // Verify pending-devices.json persisted on disk and survives reload
      const reloadedStore = new RegistrationStore(pendingPath);
      await reloadedStore.load();
      assert.equal(reloadedStore.list().length, 1);
      assert.equal(reloadedStore.get('linux-dev.tailnet-test.ts.net')?.sshUser, 'alice');

      // Remote peer cannot probe its own registration -> 403
      const selfProbeRes = await dispatchThroughHttpServer(server.httpServer, {
        method: 'POST',
        url: '/api/registrations/linux-dev.tailnet-test.ts.net/test',
        remoteAddress: '100.64.0.55',
        remotePort: 50004,
        body: {},
      });
      assert.equal(selfProbeRes.statusCode, 403);

      // Hub probes pending registration -> 200 ok with SFTP + tmux verified
      const probeOkRes = await dispatchThroughHttpServer(server.httpServer, {
        method: 'POST',
        url: '/api/registrations/linux-dev.tailnet-test.ts.net/test',
        remoteAddress: '100.64.0.1',
        remotePort: 50004,
        body: {
          allowedRoots: ['/home/alice/Projects'],
          checkTmux: true,
        },
      });
      assert.equal(probeOkRes.statusCode, 200);
      const probeOkResult = probeOkRes.json.result as Record<string, unknown>;
      assert.equal(probeOkResult.ok, true);
      assert.equal(probeOkResult.sshOk, true);
      assert.equal(probeOkResult.sftpOk, true);
      assert.equal(probeOkResult.tmuxOk, true);
      assert.equal(probeOkResult.resolvedRoot, '/home/alice/Projects');

      // Hub probes nonexistent root -> 200 with ok: false and error message
      const probeFailRes = await dispatchThroughHttpServer(server.httpServer, {
        method: 'POST',
        url: '/api/registrations/linux-dev.tailnet-test.ts.net/test',
        remoteAddress: '100.64.0.1',
        remotePort: 50004,
        body: {
          allowedRoots: ['/home/alice/DoesNotExist'],
          checkTmux: false,
        },
      });
      assert.equal(probeFailRes.statusCode, 200);
      const probeFailResult = probeFailRes.json.result as Record<string, unknown>;
      assert.equal(probeFailResult.ok, false);
      assert.equal(typeof probeFailResult.error, 'string');

      // Approving with empty allowedRoots fails closed -> 400
      const emptyApproveRes = await dispatchThroughHttpServer(server.httpServer, {
        method: 'POST',
        url: '/api/registrations/linux-dev.tailnet-test.ts.net/approve',
        remoteAddress: '100.64.0.1',
        remotePort: 50004,
        body: {
          allowedOps: ['files-read'],
          allowedRoots: [],
        },
      });
      assert.equal(emptyApproveRes.statusCode, 400);

      // Remote peer cannot approve its own registration -> 403
      const selfApproveRes = await dispatchThroughHttpServer(server.httpServer, {
        method: 'POST',
        url: '/api/registrations/linux-dev.tailnet-test.ts.net/approve',
        remoteAddress: '100.64.0.55',
        remotePort: 50004,
        body: {
          allowedOps: ['exec', 'files-read'],
          allowedRoots: ['/home/alice/Projects'],
        },
      });
      assert.equal(selfApproveRes.statusCode, 403);

      // Hub approves registration -> 201 and added to devices.yaml, removed from pending queue
      const approveRes = await dispatchThroughHttpServer(server.httpServer, {
        method: 'POST',
        url: '/api/registrations/linux-dev.tailnet-test.ts.net/approve',
        remoteAddress: '100.64.0.1',
        remotePort: 50005,
        body: {
          allowedOps: ['exec', 'files-read'],
          allowedRoots: ['/home/alice/Projects'],
        },
      });
      assert.equal(approveRes.statusCode, 201);
      assert.equal(registrationStore.list().length, 0);

      const reloadedYaml = await loadDevicesInventory(devicesPath);
      assert.equal(reloadedYaml.devices.has('linux-dev.tailnet-test.ts.net'), true);

      // Pending submission + reject flow
      await registrationStore.upsert({
        id: 'reg-reject',
        hostname: 'temp-node.tailnet-test.ts.net',
        displayName: 'Temp Node',
        sshUser: 'tmp',
        sshPort: 22,
        tags: [],
        suggestedRoots: ['/tmp'],
        suggestedOps: ['files-read'],
        submittedBy: 'owner@example.com',
        submittedFromNode: 'temp-node.tailnet-test.ts.net',
        submittedFromIp: '100.64.0.77',
        submittedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });

      const rejectRes = await dispatchThroughHttpServer(server.httpServer, {
        method: 'DELETE',
        url: '/api/registrations/temp-node.tailnet-test.ts.net',
        remoteAddress: '100.64.0.1',
        remotePort: 50006,
      });
      assert.equal(rejectRes.statusCode, 200);
      assert.equal(registrationStore.get('temp-node.tailnet-test.ts.net'), undefined);

      // Verify audit log recorded enrollment + inventory actions without leaking proof token
      await server.context.audit.flush();
      const auditText = await fs.readFile(auditPath, 'utf8');
      assert.match(auditText, /"action":"submit-registration"/);
      assert.match(auditText, /"action":"test-registration-ssh"/);
      assert.match(auditText, /"action":"approve-registration"/);
      assert.match(auditText, /"action":"reject-registration"/);
      assert.equal(auditText.includes('test-proof-token'), false);
    } finally {
      await server.stop();
      await closeHttp(fakeLocalApi);
    }
  });

  it('serves hub SSH public key from .pub sibling or private key without leaking private key bytes', async () => {
    const workDir = path.join(TMP_DIR, 'hub-pubkey');
    await fs.mkdir(workDir, { recursive: true });
    const devicesPath = path.join(workDir, 'devices.yaml');
    const pendingPath = path.join(workDir, 'pending-devices.json');
    const auditPath = path.join(workDir, 'audit.jsonl');
    const keyPath = path.join(workDir, 'id_ed25519');
    const pubPath = `${keyPath}.pub`;
    await fs.writeFile(devicesPath, BASE_DEVICES_YAML, 'utf8');

    const { private: privateKey } = ssh2.utils.generateKeyPairSync('ed25519');
    await fs.writeFile(keyPath, privateKey, { mode: 0o600 });

    const inventory = await loadDevicesInventory(devicesPath);
    const inventoryStore = new InventoryStore(inventory, devicesPath);
    const registrationStore = new RegistrationStore(pendingPath);
    await registrationStore.load();

    const env = loadBackendEnv({
      ...process.env,
      TAILNET_CONSOLE_AUTH_MODE: 'local-dev',
      TAILNET_CONSOLE_SSH_MODE: 'mock',
      TAILNET_CONSOLE_PORT: '0',
      DEVICES_CONFIG_PATH: devicesPath,
      PENDING_DEVICES_PATH: pendingPath,
      AUDIT_LOG_PATH: auditPath,
      SSH_PRIVATE_KEY_PATH: keyPath,
    });

    const server = createBackendServer({
      env,
      host: '127.0.0.1',
      inventory,
      inventoryStore,
      registrationStore,
    });
    const addr = await server.start();
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    try {
      // 1. Derives public key from PEM private key when .pub sibling does not exist
      const derivedRes = await fetch(`${baseUrl}/api/enrollment/ssh-pubkey`);
      assert.equal(derivedRes.status, 200);
      const derivedText = await derivedRes.text();
      assert.equal(derivedText.includes('PRIVATE KEY'), false);
      const derived = JSON.parse(derivedText) as {
        configured: boolean;
        publicKey?: string;
        fingerprint?: string;
        keyType?: string;
      };
      assert.equal(derived.configured, true);
      assert.equal(derived.keyType, 'ssh-ed25519');
      assert.match(derived.publicKey ?? '', /^ssh-ed25519 [A-Za-z0-9+/=]+$/);
      assert.match(derived.fingerprint ?? '', /^SHA256:[A-Za-z0-9+/]+$/);

      // 2. Prefers explicit .pub sibling file when present
      const siblingLine = `${derived.publicKey} tailnet-console-test`;
      await fs.writeFile(pubPath, `${siblingLine}\n`, 'utf8');
      const siblingRes = await fetch(`${baseUrl}/api/enrollment/ssh-pubkey`);
      assert.equal(siblingRes.status, 200);
      const sibling = (await siblingRes.json()) as {
        configured: boolean;
        publicKey?: string;
        fingerprint?: string;
        keyType?: string;
      };
      assert.equal(sibling.configured, true);
      assert.equal(sibling.publicKey, siblingLine);
      assert.equal(sibling.fingerprint, derived.fingerprint);
      assert.equal(sibling.keyType, 'ssh-ed25519');
    } finally {
      await server.stop();
    }
  });
});
