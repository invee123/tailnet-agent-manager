import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { Client } from 'ssh2';
import WebSocket from 'ws';
import {
  resolveDeviceSessionMode,
  SecurityError,
  type DeviceSummary,
} from '@tailnet-console/shared';
import {
  parseDevicesInventoryYaml,
  serializeDevicesInventoryYaml,
} from '../src/config/devices.js';
import { loadBackendEnv } from '../src/config/env.js';
import { createBackendServer, type RunningBackendServer } from '../src/server.js';
import {
  POWERSHELL_PROBE_COMMAND,
  REMOTE_POWERSHELL_COMMAND,
  Ssh2Transport,
} from '../src/ssh/ssh2-transport.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const TMP_DIR = path.join(REPO_ROOT, '.test-tmp', 'powershell-sessions-test');

const WIN_HOST = 'win-pc.tailnet-name.ts.net';
const WIN_NO_SESSIONS_HOST = 'win-nosessions.tailnet-name.ts.net';
const LINUX_HOST = 'linux-box.tailnet-name.ts.net';

const WINDOWS_DEVICE: DeviceSummary = {
  hostname: WIN_HOST,
  displayName: 'Windows PC',
  transport: 'ssh',
  sessionMode: 'powershell',
  sshUser: 'alex',
  sshPort: 22,
  tags: ['windows'],
  allowedOps: ['files-read', 'files-write', 'sessions'],
  allowedRoots: ['/C:/Users/alex'],
};

const TMUX_DEVICE: DeviceSummary = {
  hostname: LINUX_HOST,
  displayName: 'Linux Box',
  transport: 'ssh',
  sshUser: 'alice',
  sshPort: 22,
  tags: ['linux'],
  allowedOps: ['exec', 'sessions'],
  allowedRoots: ['/home/alice'],
};

// ---------------------------------------------------------------------------
// Fake ssh2 Client/Channel injected through Ssh2Transport's createClient hook.
// No real SSH host, Tailscale LocalAPI, or network connection is ever touched.
// ---------------------------------------------------------------------------

interface FakeExecCall {
  command: string;
  options?: unknown;
  channel: FakeChannel;
}

class FakeChannel extends EventEmitter {
  readonly stderr = new EventEmitter();
  destroyed = false;
  closed = false;
  readonly written: string[] = [];
  readonly windowChanges: Array<{ rows: number; cols: number; x: number; y: number }> = [];

  write(data: string): boolean {
    this.written.push(data);
    return true;
  }

  setWindow(rows: number, cols: number, x: number, y: number): void {
    this.windowChanges.push({ rows, cols, x, y });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.destroyed = true;
    this.emit('close', 0, null);
  }
}

class FakeSshClient extends EventEmitter {
  readonly connectConfigs: Array<Record<string, unknown>> = [];
  readonly execCalls: FakeExecCall[] = [];
  endCount = 0;
  private readonly execWaiters: Array<(call: FakeExecCall) => void> = [];

  connect(config: Record<string, unknown>): void {
    this.connectConfigs.push(config);
    setImmediate(() => this.emit('ready'));
  }

  exec(
    command: string,
    optionsOrCallback?: unknown,
    callback?: (err: Error | null, channel: FakeChannel) => void,
  ): void {
    const cb = (
      typeof optionsOrCallback === 'function' ? optionsOrCallback : callback
    ) as ((err: Error | null, channel: FakeChannel) => void) | undefined;
    const options = typeof optionsOrCallback === 'function' ? undefined : optionsOrCallback;
    const channel = new FakeChannel();
    const call: FakeExecCall = { command, options, channel };
    this.execCalls.push(call);
    for (const waiter of this.execWaiters.splice(0)) waiter(call);
    cb?.(null, channel);
  }

  end(): void {
    this.endCount += 1;
  }

  waitForExec(): Promise<FakeExecCall> {
    const last = this.execCalls[this.execCalls.length - 1];
    if (last) return Promise.resolve(last);
    return new Promise((resolve) => {
      this.execWaiters.push(resolve);
    });
  }
}

interface FakeTransportHarness {
  transport: Ssh2Transport;
  clients: FakeSshClient[];
  nextClient(): Promise<FakeSshClient>;
}

function createFakeTransport(): FakeTransportHarness {
  const clients: FakeSshClient[] = [];
  // Clients are handed out strictly in creation order so a test never grabs a
  // stale client from a previous operation (which would let an exec hang until
  // the transport's EXEC_TIMEOUT and make assertions pass for the wrong reason).
  let handedOut = 0;
  const clientWaiters: Array<() => void> = [];
  const transport = new Ssh2Transport({
    connectTimeoutMs: 5_000,
    hostKeyChecking: 'disabled-tailscale',
    // Synthetic Tailscale CGNAT address; resolveHostIp replaces any real DNS/tailscale lookup.
    resolveHostIp: async () => '100.64.0.77',
    idleTtlMs: 0,
    createClient: () => {
      const client = new FakeSshClient();
      clients.push(client);
      clientWaiters.shift()?.();
      return client as unknown as Client;
    },
  });
  return {
    transport,
    clients,
    nextClient: () => {
      if (clients.length > handedOut) {
        return Promise.resolve(clients[handedOut++]);
      }
      return new Promise<void>((resolve) => {
        clientWaiters.push(resolve);
      }).then(() => clients[handedOut++]);
    },
  };
}

// ---------------------------------------------------------------------------
// a) Inventory YAML parsing & serialization
// ---------------------------------------------------------------------------

describe('devices.yaml sessionMode powershell parsing', () => {
  const INVENTORY_YAML = `
defaults:
  sshPort: 22
  connectTimeoutMs: 5000
  commandTimeoutMs: 5000
auth:
  allowedUsers: ["alice"]
  allowedTags: []
devices:
  ${WIN_HOST}:
    displayName: "Windows PC"
    sshUser: alex
    sessionMode: powershell
    tags: ["windows"]
    allowedOps: ["files-read", "files-write", "sessions"]
    allowedRoots: ["/C:/Users/alex"]
  ${LINUX_HOST}:
    displayName: "Linux Box"
    sshUser: alice
    tags: ["linux"]
    allowedOps: ["exec", "files-read", "sessions"]
    allowedRoots: ["/home/alice"]
`;

  it('round-trips sessionMode powershell and keeps omitted sessionMode as tmux default', () => {
    const parsed = parseDevicesInventoryYaml(INVENTORY_YAML);

    const win = parsed.devices.get(WIN_HOST)!;
    assert.equal(win.sessionMode, 'powershell');
    assert.equal(resolveDeviceSessionMode(win), 'powershell');

    const linux = parsed.devices.get(LINUX_HOST)!;
    assert.equal(linux.sessionMode, undefined);
    assert.equal('sessionMode' in linux, false);
    assert.equal(resolveDeviceSessionMode(linux), 'tmux');

    const serialized = serializeDevicesInventoryYaml(parsed);
    assert.match(serialized, /sessionMode: powershell/);

    const reparsed = parseDevicesInventoryYaml(serialized);
    assert.equal(reparsed.devices.get(WIN_HOST)?.sessionMode, 'powershell');
    assert.equal(reparsed.devices.get(LINUX_HOST)?.sessionMode, undefined);
    assert.equal(resolveDeviceSessionMode(reparsed.devices.get(LINUX_HOST)!), 'tmux');
  });

  it('rejects invalid sessionMode values and powershell with transport local', () => {
    assert.throws(
      () =>
        parseDevicesInventoryYaml(`
devices:
  ${WIN_HOST}:
    sshUser: alex
    sessionMode: zsh
    allowedOps: ["sessions"]
    allowedRoots: ["/C:/Users/alex"]
`),
      /sessionMode "zsh" \(expected one of: tmux, powershell\)/,
    );

    assert.throws(
      () =>
        parseDevicesInventoryYaml(`
devices:
  mac-host.tailnet-name.ts.net:
    transport: local
    sessionMode: powershell
    allowedOps: ["sessions"]
    allowedRoots: ["~/"]
`),
      /cannot use sessionMode "powershell" with transport "local"/,
    );
  });
});

// ---------------------------------------------------------------------------
// b) Ssh2Transport unit tests with an injected fake ssh2 Client
// ---------------------------------------------------------------------------

describe('Ssh2Transport powershell sessionMode (fake ssh2 client)', () => {
  it('openSessionPty execs powershell.exe -NoLogo with pty options and bridges the channel', async () => {
    const harness = createFakeTransport();
    try {
      const ptyPromise = harness.transport.openSessionPty(WINDOWS_DEVICE, 'ps-live', 100, 30);
      const client = await harness.nextClient();
      const call = await client.waitForExec();

      assert.equal(call.command, REMOTE_POWERSHELL_COMMAND);
      assert.equal(call.command, 'powershell.exe -NoLogo');
      assert.doesNotMatch(call.command, /tmux|export PATH/);
      assert.deepEqual(call.options, { pty: { term: 'xterm-256color', cols: 100, rows: 30 } });

      const config = client.connectConfigs[0]!;
      assert.equal(config.host, '100.64.0.77');
      assert.equal(config.username, 'alex');

      const pty = await ptyPromise;
      const chunks: string[] = [];
      pty.onData((chunk) => chunks.push(chunk));
      const errors: Error[] = [];
      pty.onError((err) => errors.push(err));
      const exits: Array<[number | null, string | null]> = [];
      pty.onExit((code, signal) => exits.push([code, signal]));

      call.channel.emit('data', Buffer.from('PS C:\\Users\\alex> '));
      call.channel.stderr.emit('data', Buffer.from('[mock] stderr noise\r\n'));
      assert.deepEqual(chunks, ['PS C:\\Users\\alex> ', '[mock] stderr noise\r\n']);

      pty.write('Get-Process\r');
      assert.deepEqual(call.channel.written, ['Get-Process\r']);

      // PtyChannel.resize(cols, rows) must forward to setWindow(rows, cols, 0, 0).
      pty.resize(120, 40);
      assert.deepEqual(call.channel.windowChanges, [{ rows: 40, cols: 120, x: 0, y: 0 }]);

      const channelError = new Error('mock channel failure');
      call.channel.emit('error', channelError);
      assert.deepEqual(errors, [channelError]);

      call.channel.emit('close', 0, null);
      assert.deepEqual(exits, [[0, null]]);
      assert.ok(client.endCount >= 1);
    } finally {
      harness.transport.close();
    }
  });

  it('openSessionPty close() shuts the channel and connection cleanly', async () => {
    const harness = createFakeTransport();
    try {
      const ptyPromise = harness.transport.openSessionPty(WINDOWS_DEVICE, 'ps-live', 80, 24);
      const client = await harness.nextClient();
      const call = await client.waitForExec();
      const pty = await ptyPromise;

      let exitCount = 0;
      pty.onExit(() => {
        exitCount += 1;
      });

      pty.close();
      assert.equal(call.channel.closed, true);
      assert.equal(call.channel.destroyed, true);
      assert.equal(exitCount, 1);
      assert.ok(client.endCount >= 1);
      assert.ok(client.endCount <= 2, 'connection must not be churned beyond close handlers');
    } finally {
      harness.transport.close();
    }
  });

  it('openSessionPty keeps tmux mode on export PATH + exec tmux new -A', async () => {
    const harness = createFakeTransport();
    try {
      const ptyPromise = harness.transport.openSessionPty(TMUX_DEVICE, 'work', 80, 24);
      const client = await harness.nextClient();
      const call = await client.waitForExec();

      assert.equal(
        call.command,
        `export PATH="$PATH:/opt/homebrew/bin:/usr/local/bin" && exec tmux new -A -s 'work'`,
      );
      assert.doesNotMatch(call.command, /powershell/i);
      assert.deepEqual(call.options, { pty: { term: 'xterm-256color', cols: 80, rows: 24 } });

      const pty = await ptyPromise;
      pty.close();
    } finally {
      harness.transport.close();
    }
  });

  it('probePowerShell runs the encoded probe command and maps exit/stdout to a boolean', async () => {
    const harness = createFakeTransport();
    try {
      // Success: exit 0 with a version string on stdout.
      const okProbe = harness.transport.probePowerShell(WINDOWS_DEVICE);
      const okClient = await harness.nextClient();
      const okCall = await okClient.waitForExec();
      assert.equal(okCall.command, POWERSHELL_PROBE_COMMAND);
      assert.equal(okCall.options, undefined, 'probe must not request a pty');
      assert.match(okCall.command, /^powershell\.exe -NoProfile -NonInteractive -EncodedCommand /);
      const encoded = okCall.command.split(' ')[4]!;
      assert.equal(
        Buffer.from(encoded, 'base64').toString('utf16le'),
        '$PSVersionTable.PSVersion.ToString()',
      );
      okCall.channel.emit('data', Buffer.from('5.1.19041.1\r\n'));
      okCall.channel.emit('close', 0, null);
      assert.equal(await okProbe, true);
      assert.ok(okClient.endCount >= 1);

      // Failure: non-zero exit code.
      const failProbe = harness.transport.probePowerShell(WINDOWS_DEVICE);
      const failClient = await harness.nextClient();
      const failCall = await failClient.waitForExec();
      failCall.channel.emit('close', 1, null);
      assert.equal(await failProbe, false);

      // Failure: exit 0 but stdout is not a version string.
      const junkProbe = harness.transport.probePowerShell(WINDOWS_DEVICE);
      const junkClient = await harness.nextClient();
      const junkCall = await junkClient.waitForExec();
      junkCall.channel.emit('data', Buffer.from('powershell is not recognized\r\n'));
      junkCall.channel.emit('close', 0, null);
      assert.equal(await junkProbe, false);

      // Failure: connection error is swallowed into false.
      const errProbe = harness.transport.probePowerShell(WINDOWS_DEVICE);
      const errClient = await harness.nextClient();
      errClient.emit(
        'error',
        Object.assign(new Error('connect ECONNREFUSED 100.64.0.77:22'), {
          code: 'ECONNREFUSED',
          level: 'client-socket',
        }),
      );
      assert.equal(await errProbe, false);
    } finally {
      harness.transport.close();
    }
  });

  it('listSessions returns [] without connecting in powershell mode', async () => {
    const harness = createFakeTransport();
    try {
      const sessions = await harness.transport.listSessions(WINDOWS_DEVICE);
      assert.deepEqual(sessions, []);
      assert.equal(harness.clients.length, 0, 'powershell mode must not open any SSH connection');
    } finally {
      harness.transport.close();
    }
  });

  it('startSession and killSession reject with SESSION_MODE_EPHEMERAL in powershell mode', async () => {
    const harness = createFakeTransport();
    try {
      const attempts: Array<() => Promise<void>> = [
        () => harness.transport.startSession(WINDOWS_DEVICE, 'work'),
        () => harness.transport.killSession(WINDOWS_DEVICE, 'work'),
      ];
      for (const attempt of attempts) {
        await assert.rejects(attempt, (err: unknown) => {
          assert.ok(err instanceof SecurityError);
          assert.equal(err.code, 'SESSION_MODE_EPHEMERAL');
          assert.equal(err.statusCode, 409);
          assert.match(err.message, /ephemeral PowerShell sessions/);
          assert.match(err.message, /WSL/);
          return true;
        });
      }
      assert.equal(harness.clients.length, 0, 'rejection must happen before any SSH connection');
    } finally {
      harness.transport.close();
    }
  });
});

// ---------------------------------------------------------------------------
// c) End-to-end backend HTTP + WebSocket test (local-dev + mock transport)
// ---------------------------------------------------------------------------

const E2E_INVENTORY_YAML = `
defaults:
  sshPort: 22
  connectTimeoutMs: 5000
  commandTimeoutMs: 5000
auth:
  allowedUsers: []
  allowedTags: []
devices:
  ${WIN_HOST}:
    displayName: "Windows PC"
    sshUser: alex
    tags: ["windows"]
    sessionMode: powershell
    allowedOps: ["files-read", "files-write", "sessions"]
    allowedRoots: ["/C:/Users/alex"]
  ${WIN_NO_SESSIONS_HOST}:
    displayName: "Windows No Sessions"
    sshUser: alex
    tags: ["windows"]
    sessionMode: powershell
    allowedOps: ["files-read", "files-write"]
    allowedRoots: ["/C:/Users/alex"]
`;

describe('backend powershell session routes (local-dev + mock)', () => {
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
      AUDIT_LOG_PATH: path.join(TMP_DIR, 'audit.jsonl'),
    });
    const inventory = parseDevicesInventoryYaml(E2E_INVENTORY_YAML);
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

  it('lists an empty session set with sessionMode powershell', async () => {
    const res = await fetch(`${baseUrl}/api/devices/${WIN_HOST}/sessions`);
    assert.equal(res.status, 200);
    const body = (await res.json()) as {
      device: string;
      sessionMode: string;
      sessions: unknown[];
    };
    assert.equal(body.device, WIN_HOST);
    assert.equal(body.sessionMode, 'powershell');
    assert.deepEqual(body.sessions, []);
  });

  it('rejects POST /sessions and DELETE /sessions/:name with SESSION_MODE_EPHEMERAL 409', async () => {
    const startRes = await fetch(`${baseUrl}/api/devices/${WIN_HOST}/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'work' }),
    });
    assert.equal(startRes.status, 409);
    const startBody = (await startRes.json()) as { error: { code: string; message: string } };
    assert.equal(startBody.error.code, 'SESSION_MODE_EPHEMERAL');
    assert.match(startBody.error.message, /ephemeral PowerShell sessions/);
    assert.match(startBody.error.message, /WSL/);

    const killRes = await fetch(`${baseUrl}/api/devices/${WIN_HOST}/sessions/powershell`, {
      method: 'DELETE',
    });
    assert.equal(killRes.status, 409);
    const killBody = (await killRes.json()) as { error: { code: string } };
    assert.equal(killBody.error.code, 'SESSION_MODE_EPHEMERAL');
  });

  it('streams an ephemeral PowerShell terminal over WebSocket and exits cleanly', async () => {
    const outcome = await new Promise<{
      ready: Record<string, unknown>;
      output: string;
      exitCode: number | null;
    }>((resolve, reject) => {
      const ws = new WebSocket(
        `${wsBaseUrl}/api/devices/${WIN_HOST}/sessions/powershell/ws?cols=100&rows=30`,
      );
      const timer = setTimeout(() => {
        ws.terminate();
        reject(new Error('timed out waiting for powershell ws flow'));
      }, 10_000);
      let ready: Record<string, unknown> | null = null;
      let output = '';
      let sentExit = false;

      ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString('utf8')) as {
          type: string;
          data?: string;
          message?: string;
          code?: number | null;
        };
        if (msg.type === 'ready') {
          ready = msg as Record<string, unknown>;
          ws.send(JSON.stringify({ type: 'input', data: 'Get-Date\r' }));
        } else if (msg.type === 'output' && typeof msg.data === 'string') {
          output += msg.data;
          // Wait for both the echo of our command and the connect banner before
          // exiting so the mock never suppresses the banner via early close.
          if (
            !sentExit &&
            output.includes('ran: Get-Date') &&
            output.includes('[mock-powershell] connected')
          ) {
            sentExit = true;
            ws.send(JSON.stringify({ type: 'input', data: 'exit\r' }));
          }
        } else if (msg.type === 'exit') {
          clearTimeout(timer);
          ws.close(1000);
          resolve({
            ready: ready as Record<string, unknown>,
            output,
            exitCode: msg.code ?? null,
          });
        } else if (msg.type === 'error') {
          clearTimeout(timer);
          ws.terminate();
          reject(new Error(`ws error frame: ${msg.message ?? msg.data ?? 'unknown'}`));
        }
      });
      ws.on('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });

    assert.ok(outcome.ready, 'ready frame must be emitted');
    assert.equal(outcome.ready['type'], 'ready');
    assert.equal(outcome.ready['device'], WIN_HOST);
    assert.equal(outcome.ready['session'], 'powershell');
    assert.equal(outcome.ready['sessionMode'], 'powershell');
    assert.equal(outcome.ready['cols'], 100);
    assert.equal(outcome.ready['rows'], 30);

    assert.match(
      outcome.output,
      /\[mock-powershell\] connected on win-pc\.tailnet-name\.ts\.net \(100x30\)/,
    );
    assert.match(outcome.output, /PS C:\\Users\\alex>/);
    assert.match(outcome.output, /\[mock-powershell\] ran: Get-Date/);
    assert.match(outcome.output, /\[mock-powershell\] exited/);
    assert.equal(outcome.exitCode, 0);
  });

  it('rejects session ops over HTTP and WS for devices without the sessions allowedOp', async () => {
    const listRes = await fetch(`${baseUrl}/api/devices/${WIN_NO_SESSIONS_HOST}/sessions`);
    assert.equal(listRes.status, 403);
    const listBody = (await listRes.json()) as { error: { code: string } };
    assert.equal(listBody.error.code, 'OP_FORBIDDEN');

    const upgradeStatus = await new Promise<number>((resolve, reject) => {
      const ws = new WebSocket(
        `${wsBaseUrl}/api/devices/${WIN_NO_SESSIONS_HOST}/sessions/powershell/ws`,
      );
      const timer = setTimeout(() => {
        ws.terminate();
        reject(new Error('timed out waiting for ws rejection'));
      }, 10_000);
      ws.on('unexpected-response', (_req, res) => {
        clearTimeout(timer);
        ws.terminate();
        resolve(res.statusCode ?? 0);
      });
      ws.on('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });
    assert.equal(upgradeStatus, 403);
  });
});
