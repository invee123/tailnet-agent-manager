import fs from 'node:fs/promises';
import path from 'node:path';
import { Client, type ClientChannel, type ConnectConfig, type SFTPWrapper } from 'ssh2';
import {
  buildSafePosixCommand,
  type DeviceSummary,
  type ExecResult,
  type FileEntry,
  type FileEntryKind,
  quotePosixArg,
  SecurityError,
  type TmuxSessionInfo,
  validateRemotePath,
  validateSessionName,
} from '@tailnet-console/shared';
import type { HostKeyCheckingMode } from '../config/env.js';
import type {
  PtyChannel,
  ReadFileBytesResult,
  SshTransport,
  WriteFileBytesResult,
} from './transport.js';

const MAX_EXEC_OUTPUT_BYTES = 1024 * 1024;
const MAX_READ_FILE_BYTES = 10 * 1024 * 1024;
const MAX_WRITE_FILE_BYTES = 25 * 1024 * 1024;
const REMOTE_TMUX_PATH_PREFIX = 'PATH="$PATH:/opt/homebrew/bin:/usr/local/bin"; export PATH; ';

export interface Ssh2TransportOptions {
  connectTimeoutMs: number;
  hostKeyChecking: HostKeyCheckingMode;
  privateKeyPath?: string;
}

function classifyMode(mode: number): FileEntryKind {
  const fileType = mode & 0o170000;
  if (fileType === 0o040000) return 'dir';
  if (fileType === 0o100000) return 'file';
  if (fileType === 0o120000) return 'symlink';
  return 'other';
}

function formatModeOctal(mode: number): string {
  return (mode & 0o7777).toString(8).padStart(4, '0');
}

function appendBounded(
  chunks: Buffer[],
  total: { bytes: number },
  chunk: Buffer,
): boolean {
  if (total.bytes >= MAX_EXEC_OUTPUT_BYTES) {
    return true;
  }
  const remaining = MAX_EXEC_OUTPUT_BYTES - total.bytes;
  if (chunk.length > remaining) {
    chunks.push(chunk.subarray(0, remaining));
    total.bytes += remaining;
    return true;
  }
  chunks.push(chunk);
  total.bytes += chunk.length;
  return false;
}

export class Ssh2Transport implements SshTransport {
  private cachedPrivateKey?: Buffer;

  constructor(private readonly options: Ssh2TransportOptions) {}

  private async getPrivateKey(): Promise<Buffer | undefined> {
    if (!this.options.privateKeyPath) return undefined;
    if (!this.cachedPrivateKey) {
      this.cachedPrivateKey = await fs.readFile(this.options.privateKeyPath);
    }
    return this.cachedPrivateKey;
  }

  private async connect(device: DeviceSummary): Promise<Client> {
    if (this.options.hostKeyChecking === 'strict') {
      // STUB / TODO: Verify remote SSH host keys via Tailscale LocalAPI (/localapi/v0/status Peer.SSH_HostKeys)
      // or an explicit ssh_known_hosts file instead of failing here.
      throw new SecurityError(
        'HOST_KEY_STRICT_UNIMPLEMENTED',
        'SSH_HOST_KEY_CHECKING=strict is not implemented yet; integrate LocalAPI SSH_HostKeys or known_hosts',
        501,
      );
    }

    const sshUser = device.sshUser?.trim();
    if (!sshUser) {
      throw new SecurityError(
        'SSH_USER_REQUIRED',
        `Device "${device.hostname}" requires sshUser for ssh transport`,
        500,
      );
    }

    const privateKey = await this.getPrivateKey();
    const agent = process.env.SSH_AUTH_SOCK || undefined;
    const methodsOrder: Array<'none' | 'agent' | 'publickey'> = ['none'];
    if (agent) methodsOrder.push('agent');
    if (privateKey) methodsOrder.push('publickey');

    const config: ConnectConfig = {
      host: device.hostname,
      port: device.sshPort ?? 22,
      username: sshUser,
      readyTimeout: this.options.connectTimeoutMs,
      agent,
      privateKey,
      // STUB: Tailscale WireGuard authenticates peer node identity at the network layer.
      // TODO: Pin Peer.SSH_HostKeys from tailscaled LocalAPI when hostKeyChecking === 'strict'.
      hostVerifier: () => true,
      // Prefer Tailscale SSH ("none" auth) before optional SSH agent / key fallback.
      authHandler: methodsOrder,
    };

    return new Promise((resolve, reject) => {
      const conn = new Client();
      let settled = false;

      conn.once('ready', () => {
        settled = true;
        resolve(conn);
      });

      // STUB: Tailscale SSH "check" mode emits keyboard-interactive or banner auth URLs.
      // TODO: Forward check-mode URLs to the browser UI / MCP tool response when present.
      conn.once('error', (err) => {
        if (!settled) {
          settled = true;
          conn.end();
          reject(err);
        }
      });

      conn.connect(config);
    });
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

  private openSftp(conn: Client): Promise<SFTPWrapper> {
    return new Promise((resolve, reject) => {
      conn.sftp((err, sftp) => {
        if (err) reject(err);
        else resolve(sftp);
      });
    });
  }

  private sftpRealpath(sftp: SFTPWrapper, target: string): Promise<string> {
    return new Promise((resolve, reject) => {
      sftp.realpath(target, (err, absPath) => {
        if (err) reject(err);
        else resolve(absPath);
      });
    });
  }

  private async resolveAllowedRealpath(
    sftp: SFTPWrapper,
    device: DeviceSummary,
    rawPath: string,
  ): Promise<string> {
    const validated = validateRemotePath(rawPath, device.allowedRoots);
    const resolved = await this.sftpRealpath(sftp, validated);
    return validateRemotePath(resolved, device.allowedRoots);
  }

  async exec(
    device: DeviceSummary,
    argv: string[],
    options: { cwd?: string; timeoutMs: number },
  ): Promise<ExecResult> {
    const start = Date.now();
    const validatedCwd =
      options.cwd !== undefined ? validateRemotePath(options.cwd, device.allowedRoots) : undefined;
    const command = buildSafePosixCommand(argv, validatedCwd);

    const conn = await this.connect(device);
    try {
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
    } finally {
      conn.end();
    }
  }

  async listFiles(
    device: DeviceSummary,
    remotePath: string,
  ): Promise<{ path: string; entries: FileEntry[] }> {
    const conn = await this.connect(device);
    try {
      const sftp = await this.openSftp(conn);
      const resolvedDir = await this.resolveAllowedRealpath(sftp, device, remotePath);
      const rawEntries = await new Promise<Array<{ filename: string; attrs: { size: number; mtime: number; mode: number } }>>(
        (resolve, reject) => {
          sftp.readdir(resolvedDir, (err, list) => {
            if (err) reject(err);
            else resolve(list);
          });
        },
      );

      const entries: FileEntry[] = rawEntries
        .filter((item) => item.filename !== '.' && item.filename !== '..')
        .map((item) => ({
          name: item.filename,
          path: path.posix.join(resolvedDir, item.filename),
          kind: classifyMode(item.attrs.mode),
          size: item.attrs.size,
          mtimeMs: item.attrs.mtime * 1000,
          mode: formatModeOctal(item.attrs.mode),
        }))
        .sort((a, b) => {
          if (a.kind === 'dir' && b.kind !== 'dir') return -1;
          if (a.kind !== 'dir' && b.kind === 'dir') return 1;
          return a.name.localeCompare(b.name);
        });

      return { path: resolvedDir, entries };
    } finally {
      conn.end();
    }
  }

  async readFile(device: DeviceSummary, remotePath: string): Promise<ReadFileBytesResult> {
    const conn = await this.connect(device);
    try {
      const sftp = await this.openSftp(conn);
      const resolvedFile = await this.resolveAllowedRealpath(sftp, device, remotePath);
      const stats = await new Promise<{ size: number; mtime: number; isDirectory(): boolean }>((resolve, reject) => {
        sftp.stat(resolvedFile, (err, st) => {
          if (err) reject(err);
          else resolve(st);
        });
      });

      if (stats.isDirectory()) {
        throw new SecurityError('PATH_IS_DIRECTORY', `Cannot read directory as file: ${resolvedFile}`, 400);
      }
      if (stats.size > MAX_READ_FILE_BYTES) {
        throw new SecurityError(
          'FILE_TOO_LARGE',
          `File "${resolvedFile}" exceeds ${MAX_READ_FILE_BYTES} bytes limit`,
          413,
        );
      }

      const bytes = await new Promise<Buffer>((resolve, reject) => {
        const chunks: Buffer[] = [];
        let total = 0;
        const stream = sftp.createReadStream(resolvedFile);
        stream.on('data', (chunk: Buffer) => {
          total += chunk.length;
          if (total > MAX_READ_FILE_BYTES) {
            stream.destroy(new SecurityError('FILE_TOO_LARGE', 'File read exceeded size limit', 413));
            return;
          }
          chunks.push(chunk);
        });
        stream.once('error', reject);
        stream.once('end', () => resolve(Buffer.concat(chunks)));
      });

      return {
        path: resolvedFile,
        bytes,
        mtimeMs: stats.mtime * 1000,
      };
    } finally {
      conn.end();
    }
  }

  async writeFile(
    device: DeviceSummary,
    remotePath: string,
    data: Buffer,
  ): Promise<WriteFileBytesResult> {
    if (data.length > MAX_WRITE_FILE_BYTES) {
      throw new SecurityError(
        'FILE_TOO_LARGE',
        `Upload exceeds ${MAX_WRITE_FILE_BYTES} bytes limit`,
        413,
      );
    }

    const validated = validateRemotePath(remotePath, device.allowedRoots);
    const parentDir = path.posix.dirname(validated);
    const baseName = path.posix.basename(validated);
    if (!baseName || baseName === '.' || baseName === '..') {
      throw new SecurityError('INVALID_FILE_TARGET', `Invalid target file path: ${validated}`, 400);
    }

    const conn = await this.connect(device);
    try {
      const sftp = await this.openSftp(conn);
      const resolvedParent = await this.resolveAllowedRealpath(sftp, device, parentDir);
      const targetPath = path.posix.join(resolvedParent, baseName);

      // If the file already exists (for instance as a symlink), verify its resolved target stays inside allowedRoots.
      try {
        const existingReal = await this.sftpRealpath(sftp, targetPath);
        validateRemotePath(existingReal, device.allowedRoots);
      } catch (err) {
        if (err instanceof SecurityError) throw err;
        // File does not exist yet; resolvedParent is already verified inside allowedRoots.
      }

      await new Promise<void>((resolve, reject) => {
        const stream = sftp.createWriteStream(targetPath, { flags: 'w', mode: 0o644 });
        stream.once('error', reject);
        stream.once('finish', () => resolve());
        stream.end(data);
      });

      return { path: targetPath, bytesWritten: data.length };
    } finally {
      conn.end();
    }
  }

  async listSessions(device: DeviceSummary): Promise<TmuxSessionInfo[]> {
    const conn = await this.connect(device);
    try {
      const cmd =
        REMOTE_TMUX_PATH_PREFIX +
        buildSafePosixCommand([
          'tmux',
          'list-sessions',
          '-F',
          '#{session_name}\t#{session_windows}\t#{session_attached}\t#{session_created}',
        ]);
      const res = await this.execRawCommand(conn, cmd, this.options.connectTimeoutMs);
      if (res.exitCode !== 0) {
        if (/no server running|no sessions|can't find|error connecting to .*No such file or directory/i.test(res.stderr)) {
          return [];
        }
        throw new Error(res.stderr.trim() || `tmux list-sessions failed with exit ${res.exitCode}`);
      }

      return res.stdout
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean)
        .map((line) => {
          const [name = '', windowsStr = '1', attachedStr = '0', createdEpochStr = '0'] = line.split('\t');
          const createdSec = Number(createdEpochStr);
          return {
            name,
            windows: Number.parseInt(windowsStr, 10) || 1,
            attached: attachedStr !== '0',
            createdAt: Number.isFinite(createdSec) && createdSec > 0
              ? new Date(createdSec * 1000).toISOString()
              : new Date(0).toISOString(),
          };
        });
    } finally {
      conn.end();
    }
  }

  async startSession(device: DeviceSummary, sessionName: string, cwd?: string): Promise<void> {
    const validName = validateSessionName(sessionName);
    const args = ['tmux', 'new-session', '-d', '-A', '-s', validName];
    if (cwd !== undefined) {
      args.push('-c', validateRemotePath(cwd, device.allowedRoots));
    }
    const cmd = REMOTE_TMUX_PATH_PREFIX + buildSafePosixCommand(args);
    const conn = await this.connect(device);
    try {
      const res = await this.execRawCommand(conn, cmd, this.options.connectTimeoutMs);
      if (res.exitCode !== 0) {
        throw new Error(res.stderr.trim() || `tmux new-session failed with exit ${res.exitCode}`);
      }
    } finally {
      conn.end();
    }
  }

  async killSession(device: DeviceSummary, sessionName: string): Promise<void> {
    const validName = validateSessionName(sessionName);
    const cmd = REMOTE_TMUX_PATH_PREFIX + buildSafePosixCommand(['tmux', 'kill-session', '-t', validName]);
    const conn = await this.connect(device);
    try {
      const res = await this.execRawCommand(conn, cmd, this.options.connectTimeoutMs);
      if (res.exitCode !== 0 && !/can't find session|no server running|error connecting to .*No such file or directory/i.test(res.stderr)) {
        throw new Error(res.stderr.trim() || `tmux kill-session failed with exit ${res.exitCode}`);
      }
    } finally {
      conn.end();
    }
  }

  async openSessionPty(
    device: DeviceSummary,
    sessionName: string,
    cols: number,
    rows: number,
  ): Promise<PtyChannel> {
    const validName = validateSessionName(sessionName);
    const conn = await this.connect(device);

    const stream = await new Promise<ClientChannel>((resolve, reject) => {
      const command = `${REMOTE_TMUX_PATH_PREFIX}exec tmux new -A -s ${quotePosixArg(validName)}`;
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
