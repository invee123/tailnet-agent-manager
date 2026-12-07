import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { type DeviceSummary, SecurityError } from '@tailnet-console/shared';
import { parseDevicesInventoryYaml } from '../src/config/devices.js';
import { loadBackendEnv } from '../src/config/env.js';
import { tmuxMissingMessage } from '../src/platform/local-paths.js';
import { createBackendServer, type RunningBackendServer } from '../src/server.js';
import { spawnLocalPty } from '../src/ssh/local-pty.js';
import { LocalTransport } from '../src/ssh/local-transport.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const TMP_DIR = path.join(REPO_ROOT, '.test-tmp', 'local-transport-test');
const ALLOWED_ROOT = path.join(TMP_DIR, 'allowed');
const SPACED_ROOT = path.join(TMP_DIR, 'Agent Files');
const OUTSIDE_DIR = path.join(TMP_DIR, 'outside');
const AUDIT_FILE = path.join(TMP_DIR, 'audit.jsonl');

function makeLocalDevice(overrides: Partial<DeviceSummary> = {}): DeviceSummary {
  return {
    hostname: 'mac-hub.tailnet-example.ts.net',
    displayName: 'Local Mac',
    transport: 'local',
    tags: ['macos'],
    allowedOps: ['exec', 'files-read', 'files-write', 'sessions'],
    allowedRoots: [ALLOWED_ROOT, SPACED_ROOT],
    ...overrides,
  };
}

describe('LocalTransport security, fs/exec operations, missing tmux, and local PTY', () => {
  let transport: LocalTransport;
  let device: DeviceSummary;
  let server: RunningBackendServer;
  let baseUrl = '';

  before(async () => {
    await fs.rm(TMP_DIR, { recursive: true, force: true });
    await fs.mkdir(ALLOWED_ROOT, { recursive: true });
    await fs.mkdir(SPACED_ROOT, { recursive: true });
    await fs.mkdir(OUTSIDE_DIR, { recursive: true });

    await fs.writeFile(path.join(ALLOWED_ROOT, 'real.txt'), 'inside-content\n', 'utf8');
    await fs.writeFile(path.join(OUTSIDE_DIR, 'secret.txt'), 'TOP_SECRET', 'utf8');
    await fs.symlink(path.join(ALLOWED_ROOT, 'real.txt'), path.join(ALLOWED_ROOT, 'inside-link.txt'));
    await fs.symlink(path.join(OUTSIDE_DIR, 'secret.txt'), path.join(ALLOWED_ROOT, 'escape-file.txt'));
    await fs.symlink(OUTSIDE_DIR, path.join(ALLOWED_ROOT, 'escape-dir'));
    await fs.symlink(path.join(OUTSIDE_DIR, 'dangling-target.txt'), path.join(ALLOWED_ROOT, 'dangling-link.txt'));

    transport = new LocalTransport({ defaultTimeoutMs: 5000 });
    device = makeLocalDevice();

    const env = loadBackendEnv({
      TAILNET_CONSOLE_AUTH_MODE: 'local-dev',
      TAILNET_CONSOLE_SSH_MODE: 'ssh2',
      TAILNET_CONSOLE_PORT: '0',
      AUDIT_LOG_PATH: AUDIT_FILE,
    });
    const inventory = parseDevicesInventoryYaml(`
devices:
  mac-hub.tailnet-example.ts.net:
    displayName: "Local Mac"
    transport: local
    tags: [macos]
    allowedOps: [exec, files-read, files-write, sessions]
    allowedRoots:
      - "${ALLOWED_ROOT}"
      - "${SPACED_ROOT}"
  readonly-mac.tailnet-example.ts.net:
    displayName: "Readonly Local Mac"
    transport: local
    allowedOps: [files-read]
    allowedRoots:
      - "${ALLOWED_ROOT}"
`);
    server = createBackendServer({ env, host: '127.0.0.1', inventory });
    const addr = await server.start();
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  after(async () => {
    await server?.stop();
    await fs.rm(TMP_DIR, { recursive: true, force: true });
  });

  it('executes argv via execFile without shell interpretation and enforces cwd bounds + timeouts', async () => {
    const res = await transport.exec(device, ['/bin/echo', '$(whoami)', '; id', "a'b"], {
      cwd: ALLOWED_ROOT,
      timeoutMs: 5000,
    });
    assert.equal(res.exitCode, 0);
    assert.equal(res.stdout.trim(), "$(whoami) ; id a'b");

    const pwdRes = await transport.exec(device, ['/bin/pwd'], {
      cwd: SPACED_ROOT,
      timeoutMs: 5000,
    });
    assert.equal(pwdRes.exitCode, 0);
    assert.equal(pwdRes.stdout.trim(), await fs.realpath(SPACED_ROOT));

    await assert.rejects(
      () => transport.exec(device, ['/bin/pwd'], { cwd: OUTSIDE_DIR, timeoutMs: 5000 }),
      (err: unknown) => err instanceof SecurityError && err.statusCode === 403,
    );

    await assert.rejects(
      () =>
        transport.exec(device, ['/bin/pwd'], {
          cwd: path.join(ALLOWED_ROOT, 'escape-dir'),
          timeoutMs: 5000,
        }),
      (err: unknown) => err instanceof SecurityError && err.code === 'PATH_OUTSIDE_ROOT' && err.statusCode === 403,
    );

    await assert.rejects(
      () => transport.exec(device, ['/bin/sleep', '5'], { cwd: ALLOWED_ROOT, timeoutMs: 100 }),
      (err: unknown) => err instanceof SecurityError && err.code === 'EXEC_TIMEOUT' && err.statusCode === 504,
    );

    const bigOutRes = await transport.exec(
      device,
      [process.execPath, '-e', 'process.stdout.write("x".repeat(2_500_000))'],
      { cwd: ALLOWED_ROOT, timeoutMs: 5000 },
    );
    assert.equal(bigOutRes.exitCode, 0);
    assert.equal(bigOutRes.truncated, true);
    assert.equal(Buffer.byteLength(bigOutRes.stdout, 'utf8'), 1024 * 1024);
  });

  it('supports read/write/list inside allowedRoots while blocking traversal and symlink escapes', async () => {
    const spacedFile = path.join(SPACED_ROOT, 'agent notes.txt');
    const writeOk = await transport.writeFile(device, spacedFile, Buffer.from('agent ok\n', 'utf8'));
    assert.equal(writeOk.bytesWritten, 9);

    const listed = await transport.listFiles(device, SPACED_ROOT);
    assert.ok(listed.entries.some((e) => e.name === 'agent notes.txt' && e.kind === 'file'));

    const readInsideLink = await transport.readFile(device, path.join(ALLOWED_ROOT, 'inside-link.txt'));
    assert.equal(readInsideLink.bytes.toString('utf8'), 'inside-content\n');

    // Traversal
    await assert.rejects(
      () => transport.readFile(device, `${ALLOWED_ROOT}/../outside/secret.txt`),
      (err: unknown) => err instanceof SecurityError && err.code === 'PATH_TRAVERSAL' && err.statusCode === 400,
    );

    // Outside allowedRoots
    await assert.rejects(
      () => transport.readFile(device, path.join(OUTSIDE_DIR, 'secret.txt')),
      (err: unknown) => err instanceof SecurityError && err.code === 'PATH_OUTSIDE_ROOT' && err.statusCode === 403,
    );

    // Symlink file escape (read & write)
    await assert.rejects(
      () => transport.readFile(device, path.join(ALLOWED_ROOT, 'escape-file.txt')),
      (err: unknown) => err instanceof SecurityError && err.code === 'PATH_OUTSIDE_ROOT' && err.statusCode === 403,
    );
    await assert.rejects(
      () =>
        transport.writeFile(
          device,
          path.join(ALLOWED_ROOT, 'escape-file.txt'),
          Buffer.from('OVERWRITE', 'utf8'),
        ),
      (err: unknown) => err instanceof SecurityError && err.code === 'PATH_OUTSIDE_ROOT' && err.statusCode === 403,
    );
    assert.equal(await fs.readFile(path.join(OUTSIDE_DIR, 'secret.txt'), 'utf8'), 'TOP_SECRET');

    // Symlink dir escape
    await assert.rejects(
      () => transport.listFiles(device, path.join(ALLOWED_ROOT, 'escape-dir')),
      (err: unknown) => err instanceof SecurityError && err.code === 'PATH_OUTSIDE_ROOT' && err.statusCode === 403,
    );
    await assert.rejects(
      () => transport.readFile(device, path.join(ALLOWED_ROOT, 'escape-dir', 'secret.txt')),
      (err: unknown) => err instanceof SecurityError && err.code === 'PATH_OUTSIDE_ROOT' && err.statusCode === 403,
    );

    // Dangling symlink escape on write must fail and never create the target
    await assert.rejects(
      () =>
        transport.writeFile(
          device,
          path.join(ALLOWED_ROOT, 'dangling-link.txt'),
          Buffer.from('PWNED', 'utf8'),
        ),
      (err: unknown) => err instanceof SecurityError && err.code === 'PATH_OUTSIDE_ROOT' && err.statusCode === 403,
    );
    await assert.rejects(() => fs.stat(path.join(OUTSIDE_DIR, 'dangling-target.txt')));
  });

  it('returns an actionable error when tmux is missing', async () => {
    const noTmux = new LocalTransport({ tmuxBin: '/nonexistent/path/to/tmux' });

    for (const fn of [
      () => noTmux.listSessions(device),
      () => noTmux.startSession(device, 'work'),
      () => noTmux.killSession(device, 'work'),
      () => noTmux.openSessionPty(device, 'work', 80, 24),
    ]) {
      await assert.rejects(fn, (err: unknown) => {
        return (
          err instanceof SecurityError &&
          err.code === 'TMUX_NOT_FOUND' &&
          err.statusCode === 503 &&
          err.message === tmuxMissingMessage()
        );
      });
    }
  });

  it('allocates a working local PTY with window size and resize without requiring tmux', async () => {
    const sttyPty = await spawnLocalPty(['/bin/stty', 'size'], 91, 29);
    const sttyOut = await new Promise<string>((resolve, reject) => {
      let buf = '';
      sttyPty.onData((chunk) => {
        buf += chunk;
      });
      sttyPty.onError(reject);
      sttyPty.onExit(() => resolve(buf));
    });
    assert.match(sttyOut.trim(), /^29 91$/);

    const catPty = await spawnLocalPty(['/bin/cat'], 80, 24);
    const catOut = await new Promise<string>((resolve, reject) => {
      let buf = '';
      let sent = false;
      catPty.onError(reject);
      catPty.onData((chunk) => {
        buf += chunk;
        if (buf.includes('ping-local-pty') && !sent) {
          sent = true;
          catPty.resize(120, 40);
          catPty.close();
        }
      });
      catPty.onExit(() => resolve(buf));
      catPty.write('ping-local-pty\n');
    });
    assert.match(catOut, /ping-local-pty/);
  });

  it('routes HTTP requests for transport: local devices via RoutingTransport and logs audit events', async () => {
    const execRes = await fetch(
      `${baseUrl}/api/devices/mac-hub.tailnet-example.ts.net/exec`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ argv: ['/bin/echo', 'routed-local'], cwd: ALLOWED_ROOT }),
      },
    );
    assert.equal(execRes.status, 200);
    const execJson = (await execRes.json()) as { stdout: string };
    assert.equal(execJson.stdout.trim(), 'routed-local');

    const deniedOpRes = await fetch(`${baseUrl}/api/devices/readonly-mac.tailnet-example.ts.net/exec`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ argv: ['/bin/echo', 'nope'] }),
    });
    assert.equal(deniedOpRes.status, 403);

    const escapeReadRes = await fetch(
      `${baseUrl}/api/devices/mac-hub.tailnet-example.ts.net/files/read?path=${encodeURIComponent(
        path.join(ALLOWED_ROOT, 'escape-file.txt'),
      )}`,
    );
    assert.equal(escapeReadRes.status, 403);

    await server.context.audit.flush();
    const auditLines = (await fs.readFile(AUDIT_FILE, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { outcome: string; action: string; device: string });
    assert.ok(
      auditLines.some(
        (e) =>
          e.outcome === 'allow' &&
          e.action === 'run-command' &&
          e.device === 'mac-hub.tailnet-example.ts.net',
      ),
    );
    assert.ok(
      auditLines.some(
        (e) =>
          e.outcome === 'deny' &&
          e.action === 'read-file' &&
          e.device === 'mac-hub.tailnet-example.ts.net',
      ),
    );
  });

  it('blocks file API reads and writes targeting hub control-plane paths inside allowedRoots', async () => {
    const cpDir = path.join(TMP_DIR, 'control-plane-root');
    const cfgDir = path.join(cpDir, 'cfg');
    const localApiDir = path.join(cpDir, 'localapi-dir');
    await fs.mkdir(cfgDir, { recursive: true });
    await fs.mkdir(localApiDir, { recursive: true });

    const devicesYamlPath = path.join(cfgDir, 'devices.yaml');
    const envPath = path.join(cfgDir, 'env');
    const sshKeyPath = path.join(cfgDir, 'id_ed25519');
    const auditLogPath = path.join(cpDir, 'audit.jsonl');
    const pendingPath = path.join(cfgDir, 'pending-devices.json');
    const proofFilePath = path.join(localApiDir, 'sameuserproof-9999');
    const symlinkToYaml = path.join(cpDir, 'yaml-alias.yaml');
    const normalFilePath = path.join(cpDir, 'notes.txt');

    const devicesYamlContent = `
devices:
  mac-hub.tailnet-example.ts.net:
    displayName: "Local Mac"
    transport: local
    allowedOps: [files-read, files-write]
    allowedRoots:
      - "${cpDir}"
`;
    await fs.writeFile(devicesYamlPath, devicesYamlContent, 'utf8');
    await fs.writeFile(envPath, 'TAILNET_CONSOLE_PORT=8420\n', 'utf8');
    await fs.writeFile(sshKeyPath, 'PRIVATE_KEY_MATERIAL\n', 'utf8');
    await fs.writeFile(auditLogPath, '', 'utf8');
    await fs.writeFile(proofFilePath, 'proof-token\n', 'utf8');
    await fs.writeFile(normalFilePath, 'safe-read\n', 'utf8');
    await fs.symlink(devicesYamlPath, symlinkToYaml);

    const cpEnv = loadBackendEnv({
      TAILNET_CONSOLE_AUTH_MODE: 'local-dev',
      TAILNET_CONSOLE_SSH_MODE: 'ssh2',
      TAILNET_CONSOLE_PORT: '0',
      DEVICES_CONFIG_PATH: devicesYamlPath,
      TAILNET_CONSOLE_ENV_FILE: envPath,
      PENDING_DEVICES_PATH: pendingPath,
      AUDIT_LOG_PATH: auditLogPath,
      SSH_PRIVATE_KEY_PATH: sshKeyPath,
      TAILSCALE_LOCALAPI_DIR: localApiDir,
    });
    const cpServer = createBackendServer({
      env: cpEnv,
      host: '127.0.0.1',
      inventory: parseDevicesInventoryYaml(devicesYamlContent),
    });
    const addr = await cpServer.start();
    const cpBase = `http://127.0.0.1:${addr.port}`;

    try {
      const dev = 'mac-hub.tailnet-example.ts.net';
      const protectedReadTargets = [
        devicesYamlPath,
        envPath,
        sshKeyPath,
        auditLogPath,
        symlinkToYaml,
        proofFilePath,
      ];
      if (process.platform === 'darwin' || process.platform === 'win32') {
        protectedReadTargets.push(path.join(cfgDir, 'DEVICES.YAML'));
      }

      for (const target of protectedReadTargets) {
        const readRes = await fetch(
          `${cpBase}/api/devices/${dev}/files/read?path=${encodeURIComponent(target)}`,
        );
        assert.equal(readRes.status, 403, `Expected 403 reading ${target}`);
        const body = (await readRes.json()) as { error: { code: string } };
        assert.equal(body.error.code, 'PROTECTED_CONTROL_PLANE_PATH');
      }

      const listLocalApiRes = await fetch(
        `${cpBase}/api/devices/${dev}/files?path=${encodeURIComponent(localApiDir)}`,
      );
      assert.equal(listLocalApiRes.status, 403);
      const listBody = (await listLocalApiRes.json()) as { error: { code: string } };
      assert.equal(listBody.error.code, 'PROTECTED_CONTROL_PLANE_PATH');

      const protectedWriteTargets = [
        devicesYamlPath,
        envPath,
        sshKeyPath,
        auditLogPath,
        pendingPath,
        symlinkToYaml,
        proofFilePath,
      ];
      if (process.platform === 'darwin' || process.platform === 'win32') {
        protectedWriteTargets.push(path.join(cfgDir, 'DEVICES.YAML'));
      }

      for (const target of protectedWriteTargets) {
        const writeRes = await fetch(`${cpBase}/api/devices/${dev}/files/write`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ path: target, content: 'pwned\n' }),
        });
        assert.equal(writeRes.status, 403, `Expected 403 writing ${target}`);
        const body = (await writeRes.json()) as { error: { code: string } };
        assert.equal(body.error.code, 'PROTECTED_CONTROL_PLANE_PATH');
      }

      assert.equal(await fs.readFile(devicesYamlPath, 'utf8'), devicesYamlContent);

      const okReadRes = await fetch(
        `${cpBase}/api/devices/${dev}/files/read?path=${encodeURIComponent(normalFilePath)}`,
      );
      assert.equal(okReadRes.status, 200);
      const okWriteRes = await fetch(`${cpBase}/api/devices/${dev}/files/write`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: normalFilePath, content: 'updated-safe\n' }),
      });
      assert.equal(okWriteRes.status, 200);
      assert.equal(await fs.readFile(normalFilePath, 'utf8'), 'updated-safe\n');
    } finally {
      await cpServer.stop();
    }
  });
});
