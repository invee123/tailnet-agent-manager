import fs from 'node:fs/promises';
import { Client, type ClientChannel, type ConnectConfig } from 'ssh2';
import {
  assertCommandAllowed,
  buildSafePosixCommand,
  type DeviceSummary,
  type ExecResult,
  type FileEntry,
  isTailscaleIp,
  quotePosixArg,
  resolveDeviceSessionMode,
  SecurityError,
  type TmuxSessionInfo,
  validateArgv,
  validateMagicDnsHostname,
  validateRemotePath,
  validateSessionName,
} from '@tailnet-console/shared';
import type { TailscaleLocalApiClient } from '../auth/localapi-client.js';
import type { HostKeyCheckingMode } from '../config/env.js';
import { sftpListFiles, sftpReadFile, sftpResolveHomeDir, sftpWriteFile } from './sftp-ops.js';
import {
  defaultResolveTailscaleHostIp,
  extractPeerSshHostKeys,
  verifyHostKeySha256,
} from './ssh-hostkey.js';
import type {
  PtyChannel,
  ReadFileBytesResult,
  SshTransport,
  WriteFileBytesResult,
} from './transport.js';
import {
  appendBounded,
  isTmuxNoServerError,
  isTmuxNoSessionError,
  parseTmuxSessionList,
  TMUX_LIST_FORMAT,
} from './transport-utils.js';

export { extractPeerSshHostKeys, verifyHostKeySha256 } from './ssh-hostkey.js';
export { resolveSafeSftpWritePath, type SftpPathOps } from './sftp-ops.js';

const DEFAULT_POOL_IDLE_TTL_MS = 45_000;
const HOST_KEY_CACHE_TTL_MS = 15_000;
const REMOTE_TMUX_PATH_PREFIX = 'export PATH="$PATH:/opt/homebrew/bin:/usr/local/bin" && ';
export const REMOTE_POWERSHELL_COMMAND = 'powershell.exe -NoLogo';
export const POWERSHELL_PROBE_COMMAND = `powershell.exe -NoProfile -NonInteractive -EncodedCommand ${Buffer.from(
  '$PSVersionTable.PSVersion.ToString()',
  'utf16le',
).toString('base64')}`;

export function buildRemoteSessionCommand(device: DeviceSummary, sessionName: string): string {
  const validName = validateSessionName(sessionName);
  if (resolveDeviceSessionMode(device) === 'powershell') {
    return REMOTE_POWERSHELL_COMMAND;
  }
  return `${REMOTE_TMUX_PATH_PREFIX}exec tmux new -A -s ${quotePosixArg(validName)}`;
}

export interface Ssh2TransportOptions {
  connectTimeoutMs: number;
  hostKeyChecking: HostKeyCheckingMode;
  privateKeyPath?: string;
  localApiClient?: TailscaleLocalApiClient;
  resolveHostIp?: (hostname: string) => Promise<string>;
  createClient?: () => Client;
  idleTtlMs?: number;
}

interface PooledConnection {
  key: string;
  conn?: Client;
  connecting?: Promise<Client>;
  activeCount: number;
  idleTimer?: ReturnType<typeof setTimeout>;
  closed: boolean;
}

interface CachedHostKeys {
  keys: string[];
  expiresAt: number;
}

export function classifySshConnectError(
  err: unknown,
  hostname: string,
  timeoutMs: number,
): SecurityError {
  if (err instanceof SecurityError) {
    return err;
  }
  const errObj = typeof err === 'object' && err !== null ? (err as Record<string, unknown>) : {};
  const level = typeof errObj.level === 'string' ? errObj.level : undefined;
  const code = typeof errObj.code === 'string' ? errObj.code : undefined;
  const message =
    err instanceof Error
      ? err.message
      : typeof errObj.message === 'string'
        ? errObj.message
        : String(err);

  if (level === 'client-timeout' || code === 'ETIMEDOUT' || /timed out/i.test(message)) {
    const secs = Math.max(1, Math.round(timeoutMs / 1000));
    return new SecurityError(
      'SSH_CONNECT_TIMEOUT',
      `SSH connection to "${hostname}" timed out after ${secs}s (host may be asleep or unreachable)`,
      504,
    );
  }
  if (
    code === 'ECONNREFUSED' ||
    code === 'EHOSTUNREACH' ||
    code === 'ENETUNREACH' ||
    code === 'ECONNRESET' ||
    code === 'ENOTFOUND' ||
    level === 'client-socket'
  ) {
    return new SecurityError(
      'SSH_UNREACHABLE',
      `SSH target "${hostname}" is unreachable (${code ?? 'connection failed'})`,
      502,
    );
  }
  if (level === 'client-authentication' || /authentication/i.test(message)) {
    return new SecurityError('SSH_AUTH_FAILED', `SSH authentication failed for "${hostname}"`, 502);
  }
  if (/handshake/i.test(message) || /host.*verif/i.test(message)) {
    return new SecurityError('SSH_HANDSHAKE_FAILED', `SSH handshake failed for "${hostname}"`, 502);
  }
  return new SecurityError('SSH_CONNECTION_FAILED', `SSH connection failed for "${hostname}"`, 502);
}

export class Ssh2Transport implements SshTransport {
  private cachedPrivateKey?: Buffer;
  private readonly pool = new Map<string, PooledConnection>();
  private readonly hostKeyCache = new Map<string, CachedHostKeys>();
  private closed = false;

  constructor(private readonly options: Ssh2TransportOptions) {}

  private async getPrivateKey(): Promise<Buffer | undefined> {
    if (!this.options.privateKeyPath) return undefined;
    if (!this.cachedPrivateKey) {
      this.cachedPrivateKey = await fs.readFile(this.options.privateKeyPath);
    }
    return this.cachedPrivateKey;
  }

  private async getPeerHostKeys(hostname: string): Promise<string[]> {
    const cached = this.hostKeyCache.get(hostname);
    if (cached && Date.now() < cached.expiresAt) {
      return cached.keys;
    }
    if (!this.options.localApiClient) {
      throw new SecurityError(
        'HOST_KEY_LOCALAPI_REQUIRED',
        'SSH_HOST_KEY_CHECKING=strict requires Tailscale LocalAPI access',
        503,
      );
    }
    const status = await this.options.localApiClient.queryJson<unknown>('/localapi/v0/status');
    const keys = extractPeerSshHostKeys(status, hostname);
    if (keys.length === 0) {
      this.hostKeyCache.delete(hostname);
      throw new SecurityError(
        'HOST_KEY_NOT_FOUND',
        `No Tailscale SSH_HostKeys found for "${hostname}"`,
        503,
      );
    }
    this.hostKeyCache.set(hostname, { keys, expiresAt: Date.now() + HOST_KEY_CACHE_TTL_MS });
    return keys;
  }

  private async connect(device: DeviceSummary, connectTimeoutMs?: number): Promise<Client> {
    const hostname = validateMagicDnsHostname(device.hostname);

    const sshUser = device.sshUser?.trim();
    if (!sshUser) {
      throw new SecurityError(
        'SSH_USER_REQUIRED',
        `Device "${hostname}" requires sshUser for ssh transport`,
        500,
      );
    }

    const resolveIp = this.options.resolveHostIp ?? defaultResolveTailscaleHostIp;
    const resolvedIp = await resolveIp(hostname);
    if (!isTailscaleIp(resolvedIp)) {
      throw new SecurityError(
        'SSH_NON_TAILNET_TARGET',
        `Refusing SSH connection to non-Tailscale IP "${resolvedIp}" for "${hostname}"`,
        403,
      );
    }

    let peerHostKeys: string[] | undefined;
    if (this.options.hostKeyChecking === 'strict') {
      peerHostKeys = await this.getPeerHostKeys(hostname);
    }

    const privateKey = await this.getPrivateKey();
    const agent = process.env.SSH_AUTH_SOCK || undefined;
    const methodsOrder: Array<'none' | 'agent' | 'publickey'> = ['none'];
    if (agent) methodsOrder.push('agent');
    if (privateKey) methodsOrder.push('publickey');

    const timeoutMs = connectTimeoutMs ?? this.options.connectTimeoutMs;
    const config: ConnectConfig = {
      host: resolvedIp,
      port: device.sshPort ?? 22,
      username: sshUser,
      readyTimeout: timeoutMs,
      agent,
      privateKey,
      ...(this.options.hostKeyChecking === 'strict' && peerHostKeys
        ? {
            hostHash: 'sha256',
            hostVerifier: (hashedKey: string) => verifyHostKeySha256(hashedKey, peerHostKeys),
          }
        : {
            // Tailscale WireGuard authenticates peer node identity at the network layer.
            hostVerifier: () => true,
          }),
      // Prefer Tailscale SSH ("none" auth) before optional SSH agent / key fallback.
      authHandler: methodsOrder,
    };

    return new Promise((resolve, reject) => {
      const conn = this.options.createClient ? this.options.createClient() : new Client();
      let settled = false;

      conn.once('ready', () => {
        settled = true;
        resolve(conn);
      });

      // STUB: Tailscale SSH "check" mode emits keyboard-interactive or banner auth URLs.
      // TODO: Forward check-mode URLs to the browser UI / MCP tool response when present.
      conn.once('error', (err) => {
        this.hostKeyCache.delete(hostname);
        if (!settled) {
          settled = true;
          conn.end();
          reject(classifySshConnectError(err, hostname, timeoutMs));
        }
      });

      conn.connect(config);
    });
  }

  private evictPooled(entry: PooledConnection): void {
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = undefined;
    }
    entry.closed = true;
    if (this.pool.get(entry.key) === entry) {
      this.pool.delete(entry.key);
    }
    entry.conn?.end();
  }

  private async withPooledConnection<T>(
    device: DeviceSummary,
    fn: (conn: Client) => Promise<T>,
    connectTimeoutMs?: number,
  ): Promise<T> {
    const idleTtlMs = this.options.idleTtlMs ?? DEFAULT_POOL_IDLE_TTL_MS;
    if (this.closed || idleTtlMs <= 0) {
      const conn = await this.connect(device, connectTimeoutMs);
      try {
        return await fn(conn);
      } finally {
        conn.end();
      }
    }

    const hostname = validateMagicDnsHostname(device.hostname);
    const sshUser = device.sshUser?.trim() ?? '';
    const sshPort = device.sshPort ?? 22;
    const key = `${hostname}\0${sshUser}\0${sshPort}`;

    let entry = this.pool.get(key);
    if (!entry || entry.closed) {
      const created: PooledConnection = { key, activeCount: 0, closed: false };
      this.pool.set(key, created);
      created.connecting = this.connect(device, connectTimeoutMs)
        .then((conn) => {
          if (created.closed || this.closed) {
            conn.end();
            throw new SecurityError('TRANSPORT_CLOSED', 'SSH transport closed', 503);
          }
          created.conn = conn;
          created.connecting = undefined;
          const drop = () => this.evictPooled(created);
          conn.once('close', drop);
          conn.once('end', drop);
          conn.once('error', drop);
          return conn;
        })
        .catch((err) => {
          this.evictPooled(created);
          throw err;
        });
      entry = created;
    }

    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = undefined;
    }
    entry.activeCount += 1;

    try {
      const conn = entry.conn ?? (await entry.connecting);
      if (!conn || entry.closed) {
        throw new SecurityError('SSH_CONNECTION_CLOSED', 'Pooled SSH connection closed', 503);
      }
      return await fn(conn);
    } catch (err) {
      this.evictPooled(entry);
      throw err;
    } finally {
      entry.activeCount = Math.max(0, entry.activeCount - 1);
      if (entry.activeCount === 0 && !entry.closed && !this.closed) {
        entry.idleTimer = setTimeout(() => {
          if (entry.activeCount === 0) {
            this.evictPooled(entry);
          }
        }, idleTtlMs);
        entry.idleTimer.unref();
      }
    }
  }

  close(): void {
    this.closed = true;
    this.hostKeyCache.clear();
    for (const entry of Array.from(this.pool.values())) {
      this.evictPooled(entry);
    }
  }

  private execRawCommand(
    conn: Client,
    command: string,
    timeoutMs: number,
  ): Promise<{ exitCode: number | null; signal: string | null; stdout: string; stderr: string; truncated: boolean }> {
    return new Promise((resolve, reject) => {
      conn.exec(command, (err, stream) => {
        if (err) {
          reject(err);
          return;
        }

        const stdoutChunks: Buffer[] = [];
        const stderrChunks: Buffer[] = [];
        const stdoutTotal = { bytes: 0 };
        const stderrTotal = { bytes: 0 };
        let truncated = false;
        let finished = false;

        const timer = setTimeout(() => {
          if (!finished) {
            finished = true;
            stream.close();
            reject(new SecurityError('EXEC_TIMEOUT', `Command timed out after ${timeoutMs}ms`, 504));
          }
        }, timeoutMs);

        stream.on('data', (chunk: Buffer) => {
          if (appendBounded(stdoutChunks, stdoutTotal, chunk)) {
            truncated = true;
          }
        });
        stream.stderr.on('data', (chunk: Buffer) => {
          if (appendBounded(stderrChunks, stderrTotal, chunk)) {
            truncated = true;
          }
        });
        stream.once('error', (streamErr: Error) => {
          if (!finished) {
            finished = true;
            clearTimeout(timer);
            reject(streamErr);
          }
        });
        stream.on('close', (code: number | null, signal: string | null) => {
          if (!finished) {
            finished = true;
            clearTimeout(timer);
            resolve({
              exitCode: typeof code === 'number' ? code : null,
              signal: signal ?? null,
              stdout: Buffer.concat(stdoutChunks).toString('utf8'),
              stderr: Buffer.concat(stderrChunks).toString('utf8'),
              truncated,
            });
          }
        });
      });
    });
  }

  async exec(
    device: DeviceSummary,
    argv: string[],
    options: { cwd?: string; timeoutMs: number },
  ): Promise<ExecResult> {
    const start = Date.now();
    const checked = validateArgv(argv);
    assertCommandAllowed(device, checked[0]!);
    const validatedCwd =
      options.cwd !== undefined ? validateRemotePath(options.cwd, device.allowedRoots) : undefined;
    const command = buildSafePosixCommand(checked, validatedCwd);

    return this.withPooledConnection(device, async (conn) => {
      const result = await this.execRawCommand(conn, command, options.timeoutMs);
      return {
        device: device.hostname,
        argv,
        exitCode: result.exitCode,
        signal: result.signal,
        stdout: result.stdout,
        stderr: result.stderr,
        durationMs: Date.now() - start,
        truncated: result.truncated,
      };
    });
  }

  listFiles(device: DeviceSummary, remotePath: string): Promise<{ path: string; entries: FileEntry[] }> {
    return this.withPooledConnection(device, (conn) => sftpListFiles(conn, device, remotePath));
  }

  readFile(device: DeviceSummary, remotePath: string): Promise<ReadFileBytesResult> {
    return this.withPooledConnection(device, (conn) => sftpReadFile(conn, device, remotePath));
  }

  writeFile(
    device: DeviceSummary,
    remotePath: string,
    data: Buffer,
  ): Promise<WriteFileBytesResult> {
    return this.withPooledConnection(device, (conn) =>
      sftpWriteFile(conn, device, remotePath, data),
    );
  }

  resolveHomeDir(
    device: DeviceSummary,
    options?: { connectTimeoutMs?: number },
  ): Promise<string> {
    return this.withPooledConnection(
      device,
      (conn) => sftpResolveHomeDir(conn),
      options?.connectTimeoutMs,
    );
  }

  async probePowerShell(
    device: DeviceSummary,
    options?: { connectTimeoutMs?: number },
  ): Promise<boolean> {
    const timeoutMs = options?.connectTimeoutMs ?? this.options.connectTimeoutMs;
    try {
      return await this.withPooledConnection(
        device,
        async (conn) => {
          const res = await this.execRawCommand(conn, POWERSHELL_PROBE_COMMAND, timeoutMs);
          return res.exitCode === 0 && /^\d+\.\d+/.test(res.stdout.trim());
        },
        timeoutMs,
      );
    } catch {
      return false;
    }
  }

  async listSessions(device: DeviceSummary): Promise<TmuxSessionInfo[]> {
    if (resolveDeviceSessionMode(device) === 'powershell') {
      return [];
    }
    const cmd =
      REMOTE_TMUX_PATH_PREFIX +
      buildSafePosixCommand(['tmux', 'list-sessions', '-F', TMUX_LIST_FORMAT]);
    return this.withPooledConnection(device, async (conn) => {
      const res = await this.execRawCommand(conn, cmd, this.options.connectTimeoutMs);
      if (res.exitCode !== 0) {
        if (isTmuxNoServerError(res.stderr)) {
          return [];
        }
        throw new Error(res.stderr.trim() || `tmux list-sessions failed with exit ${res.exitCode}`);
      }
      return parseTmuxSessionList(res.stdout);
    });
  }

  async startSession(device: DeviceSummary, sessionName: string, cwd?: string): Promise<void> {
    const validName = validateSessionName(sessionName);
    if (resolveDeviceSessionMode(device) === 'powershell') {
      throw new SecurityError(
        'SESSION_MODE_EPHEMERAL',
        `Device "${device.hostname}" uses ephemeral PowerShell sessions (live WebSocket terminal only; detached tmux sessions are not available). Enroll WSL for persistent tmux sessions.`,
        409,
      );
    }
    const args = ['tmux', 'new-session', '-d', '-A', '-s', validName];
    if (cwd !== undefined) {
      args.push('-c', validateRemotePath(cwd, device.allowedRoots));
    }
    const cmd = REMOTE_TMUX_PATH_PREFIX + buildSafePosixCommand(args);
    await this.withPooledConnection(device, async (conn) => {
      const res = await this.execRawCommand(conn, cmd, this.options.connectTimeoutMs);
      if (res.exitCode !== 0) {
        throw new Error(res.stderr.trim() || `tmux new-session failed with exit ${res.exitCode}`);
      }
    });
  }

  async killSession(device: DeviceSummary, sessionName: string): Promise<void> {
    const validName = validateSessionName(sessionName);
    if (resolveDeviceSessionMode(device) === 'powershell') {
      throw new SecurityError(
        'SESSION_MODE_EPHEMERAL',
        `Device "${device.hostname}" uses ephemeral PowerShell sessions (live WebSocket terminal only; detached tmux sessions are not available). Enroll WSL for persistent tmux sessions.`,
        409,
      );
    }
    const cmd =
      REMOTE_TMUX_PATH_PREFIX + buildSafePosixCommand(['tmux', 'kill-session', '-t', validName]);
    await this.withPooledConnection(device, async (conn) => {
      const res = await this.execRawCommand(conn, cmd, this.options.connectTimeoutMs);
      if (res.exitCode !== 0 && !isTmuxNoSessionError(res.stderr)) {
        throw new Error(res.stderr.trim() || `tmux kill-session failed with exit ${res.exitCode}`);
      }
    });
  }

  async openSessionPty(
    device: DeviceSummary,
    sessionName: string,
    cols: number,
    rows: number,
  ): Promise<PtyChannel> {
    const command = buildRemoteSessionCommand(device, sessionName);
    const conn = await this.connect(device);

    const stream = await new Promise<ClientChannel>((resolve, reject) => {
      conn.exec(
        command,
        { pty: { term: 'xterm-256color', cols, rows } },
        (err, channel) => {
          if (err) {
            conn.end();
            reject(err);
            return;
          }
          resolve(channel);
        },
      );
    });

    const dataListeners: Array<(chunk: string) => void> = [];
    const exitListeners: Array<(code: number | null, signal: string | null) => void> = [];
    const errorListeners: Array<(err: Error) => void> = [];

    stream.on('data', (chunk: Buffer) => {
      const text = chunk.toString('utf8');
      for (const cb of dataListeners) cb(text);
    });
    stream.stderr.on('data', (chunk: Buffer) => {
      const text = chunk.toString('utf8');
      for (const cb of dataListeners) cb(text);
    });
    stream.on('error', (err: Error) => {
      for (const cb of errorListeners) cb(err);
    });
    stream.on('close', (code: number | null, signal: string | null) => {
      conn.end();
      for (const cb of exitListeners) cb(typeof code === 'number' ? code : null, signal ?? null);
    });

    return {
      write(data: string) {
        if (!stream.destroyed) {
          stream.write(data);
        }
      },
      resize(nextCols: number, nextRows: number) {
        if (!stream.destroyed) {
          stream.setWindow(nextRows, nextCols, 0, 0);
        }
      },
      close() {
        // Closing the SSH channel detaches the browser client without killing the remote tmux session.
        if (!stream.destroyed) {
          stream.close();
        }
        conn.end();
      },
      onData(cb) {
        dataListeners.push(cb);
      },
      onExit(cb) {
        exitListeners.push(cb);
      },
      onError(cb) {
        errorListeners.push(cb);
      },
    };
  }
}
