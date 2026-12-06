import { execFile } from 'node:child_process';
import { constants as fsConstants } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  type DeviceSummary,
  type ExecResult,
  type FileEntry,
  type FileEntryKind,
  SecurityError,
  type TmuxSessionInfo,
  validateArgv,
  validateRemotePath,
  validateSessionName,
} from '@tailnet-console/shared';
import { fsPathToLocalApiPath, localApiPathToFsPath } from '../platform/local-paths.js';
import { buildLocalExecEnv, resolveTmuxBinary, spawnLocalPty } from './local-pty.js';
import type {
  PtyChannel,
  ReadFileBytesResult,
  SshTransport,
  WriteFileBytesResult,
} from './transport.js';

function assertWritableRegularFile(
  st: { isFile(): boolean; nlink: number },
  displayPath: string,
): void {
  if (!st.isFile()) {
    throw new SecurityError(
      'PATH_NOT_REGULAR_FILE',
      `Cannot write non-regular file: ${displayPath}`,
      400,
    );
  }
  if (st.nlink > 1) {
    throw new SecurityError(
      'PATH_HARDLINK_FORBIDDEN',
      `Refusing to write through a hard link: ${displayPath}`,
      403,
    );
  }
}

const MAX_EXEC_OUTPUT_BYTES = 1024 * 1024;
const MAX_READ_FILE_BYTES = 10 * 1024 * 1024;
const MAX_WRITE_FILE_BYTES = 25 * 1024 * 1024;

export interface LocalTransportOptions {
  defaultTimeoutMs?: number;
  tmuxBin?: string;
  pythonBin?: string;
}

function toFs(apiPath: string): string {
  return localApiPathToFsPath(apiPath);
}

function fromFs(fsPath: string): string {
  return fsPathToLocalApiPath(fsPath);
}

function withOptionalFlag(flags: number, flag: number | undefined): number {
  return typeof flag === 'number' ? flags | flag : flags;
}

function localReadFlags(): number {
  return withOptionalFlag(
    withOptionalFlag(fsConstants.O_RDONLY, fsConstants.O_NOFOLLOW),
    fsConstants.O_NONBLOCK,
  );
}

function localWriteFlags(): number {
  return withOptionalFlag(
    fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_TRUNC,
    fsConstants.O_NOFOLLOW,
  );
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

function mapFsError(err: unknown, target: string, missingCode = 'FILE_NOT_FOUND'): SecurityError {
  if (err instanceof SecurityError) return err;
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  if (code === 'ENOENT') {
    return new SecurityError(missingCode, `Path not found: ${target}`, 404);
  }
  if (code === 'ENOTDIR') {
    return new SecurityError('NOT_A_DIRECTORY', `Not a directory: ${target}`, 400);
  }
  if (code === 'EACCES' || code === 'EPERM') {
    return new SecurityError('PERMISSION_DENIED', `Permission denied: ${target}`, 403);
  }
  if (code === 'EISDIR') {
    return new SecurityError('PATH_IS_DIRECTORY', `Path is a directory: ${target}`, 400);
  }
  const message = err instanceof Error ? err.message : String(err);
  return new SecurityError('FILESYSTEM_ERROR', message, 500);
}

function runExecFile(
  file: string,
  args: string[],
  options: { cwd?: string; timeoutMs: number; env: NodeJS.ProcessEnv },
): Promise<{ exitCode: number | null; signal: string | null; stdout: string; stderr: string; truncated: boolean }> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      file,
      args,
      {
        cwd: options.cwd,
        env: options.env,
        shell: false,
        maxBuffer: MAX_EXEC_OUTPUT_BYTES * 2,
      },
      () => {
        // Exit code / signal handled on 'close' with bounded buffers.
      },
    );

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    const stdoutTotal = { bytes: 0 };
    const stderrTotal = { bytes: 0 };
    let truncated = false;
    let settled = false;

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        child.kill('SIGTERM');
        const hardKill = setTimeout(() => {
          if (!child.killed) child.kill('SIGKILL');
        }, 1000);
        hardKill.unref();
        reject(new SecurityError('EXEC_TIMEOUT', `Command timed out after ${options.timeoutMs}ms`, 504));
      }
    }, options.timeoutMs);

    child.stdout?.on('data', (chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (appendBounded(stdoutChunks, stdoutTotal, buf)) {
        truncated = true;
      }
    });
    child.stderr?.on('data', (chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (appendBounded(stderrChunks, stderrTotal, buf)) {
        truncated = true;
      }
    });
    child.once('error', (err) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        const code = (err as NodeJS.ErrnoException).code;
        if (code === 'ENOENT') {
          reject(new SecurityError('EXEC_NOT_FOUND', `Executable not found: ${file}`, 400));
          return;
        }
        reject(err);
      }
    });
    child.once('close', (code, signal) => {
      if (!settled) {
        settled = true;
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
}

export class LocalTransport implements SshTransport {
  constructor(private readonly options: LocalTransportOptions = {}) {}

  private async resolveAllowedRoots(device: DeviceSummary): Promise<string[]> {
    const resolved: string[] = [];
    for (const root of device.allowedRoots) {
      const normalized = validateRemotePath(root);
      try {
        resolved.push(fromFs(await fs.realpath(toFs(normalized))));
      } catch {
        resolved.push(normalized);
      }
    }
    return resolved;
  }

  private async resolveAllowedRealpath(
    device: DeviceSummary,
    rawPath: string,
    missingCode = 'FILE_NOT_FOUND',
  ): Promise<string> {
    const validated = validateRemotePath(rawPath, device.allowedRoots);
    let realPath: string;
    try {
      realPath = fromFs(await fs.realpath(toFs(validated)));
    } catch (err) {
      throw mapFsError(err, validated, missingCode);
    }
    const resolvedRoots = await this.resolveAllowedRoots(device);
    return validateRemotePath(realPath, resolvedRoots);
  }

  async exec(
    device: DeviceSummary,
    argv: string[],
    options: { cwd?: string; timeoutMs: number },
  ): Promise<ExecResult> {
    const start = Date.now();
    const checked = validateArgv(argv);
    const [exe, ...args] = checked;
    if (!exe) {
      throw new SecurityError('INVALID_ARGV', 'argv[0] is required', 400);
    }

    let resolvedCwd: string;
    if (options.cwd !== undefined) {
      resolvedCwd = await this.resolveAllowedRealpath(device, options.cwd);
      const st = await fs.stat(toFs(resolvedCwd));
      if (!st.isDirectory()) {
        throw new SecurityError('NOT_A_DIRECTORY', `cwd is not a directory: ${resolvedCwd}`, 400);
      }
    } else if (device.allowedRoots[0]) {
      try {
        resolvedCwd = await this.resolveAllowedRealpath(device, device.allowedRoots[0]);
      } catch {
        resolvedCwd = os.homedir();
      }
    } else {
      resolvedCwd = os.homedir();
    }

    const result = await runExecFile(exe, args, {
      cwd: toFs(resolvedCwd),
      timeoutMs: options.timeoutMs,
      env: buildLocalExecEnv(),
    });

    return {
      device: device.hostname,
      argv: checked,
      exitCode: result.exitCode,
      signal: result.signal,
      stdout: result.stdout,
      stderr: result.stderr,
      durationMs: Date.now() - start,
      truncated: result.truncated,
    };
  }

  async listFiles(
    device: DeviceSummary,
    remotePath: string,
  ): Promise<{ path: string; entries: FileEntry[] }> {
    const resolvedDir = await this.resolveAllowedRealpath(device, remotePath);
    let dirStats;
    try {
      dirStats = await fs.stat(toFs(resolvedDir));
    } catch (err) {
      throw mapFsError(err, resolvedDir);
    }
    if (!dirStats.isDirectory()) {
      throw new SecurityError('NOT_A_DIRECTORY', `Not a directory: ${resolvedDir}`, 400);
    }

    const dirents = await fs.readdir(toFs(resolvedDir), { withFileTypes: true });
    const entries: FileEntry[] = [];
    for (const entry of dirents) {
      const fullPath = path.posix.join(resolvedDir, entry.name);
      try {
        const st = await fs.lstat(toFs(fullPath));
        entries.push({
          name: entry.name,
          path: fullPath,
          kind: classifyMode(st.mode),
          size: st.size,
          mtimeMs: st.mtimeMs,
          mode: formatModeOctal(st.mode),
        });
      } catch {
        // Ignore entries removed concurrently during directory listing.
      }
    }

    entries.sort((a, b) => {
      if (a.kind === 'dir' && b.kind !== 'dir') return -1;
      if (a.kind !== 'dir' && b.kind === 'dir') return 1;
      return a.name.localeCompare(b.name);
    });

    return { path: resolvedDir, entries };
  }

  async readFile(device: DeviceSummary, remotePath: string): Promise<ReadFileBytesResult> {
    const resolvedFile = await this.resolveAllowedRealpath(device, remotePath);
    let handle: fs.FileHandle;
    try {
      handle = await fs.open(toFs(resolvedFile), localReadFlags());
    } catch (err) {
      throw mapFsError(err, resolvedFile);
    }

    try {
      const stats = await handle.stat();
      if (stats.isDirectory()) {
        throw new SecurityError('PATH_IS_DIRECTORY', `Cannot read directory as file: ${resolvedFile}`, 400);
      }
      if (!stats.isFile()) {
        throw new SecurityError(
          'PATH_NOT_REGULAR_FILE',
          `Cannot read non-regular file: ${resolvedFile}`,
          400,
        );
      }
      if (stats.size > MAX_READ_FILE_BYTES) {
        throw new SecurityError(
          'FILE_TOO_LARGE',
          `File "${resolvedFile}" exceeds ${MAX_READ_FILE_BYTES} bytes limit`,
          413,
        );
      }

      const chunks: Buffer[] = [];
      let total = 0;
      const chunkBuf = Buffer.allocUnsafe(64 * 1024);
      while (true) {
        const { bytesRead } = await handle.read(chunkBuf, 0, chunkBuf.length, null);
        if (bytesRead === 0) break;
        total += bytesRead;
        if (total > MAX_READ_FILE_BYTES) {
          throw new SecurityError('FILE_TOO_LARGE', 'File read exceeded size limit', 413);
        }
        chunks.push(Buffer.from(chunkBuf.subarray(0, bytesRead)));
      }

      return {
        path: resolvedFile,
        bytes: Buffer.concat(chunks, total),
        mtimeMs: stats.mtimeMs,
      };
    } finally {
      await handle.close();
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

    const resolvedParent = await this.resolveAllowedRealpath(device, parentDir, 'PARENT_NOT_FOUND');
    const parentStats = await fs.stat(toFs(resolvedParent));
    if (!parentStats.isDirectory()) {
      throw new SecurityError('NOT_A_DIRECTORY', `Parent is not a directory: ${resolvedParent}`, 400);
    }

    const targetPath = path.posix.join(resolvedParent, baseName);
    const resolvedRoots = await this.resolveAllowedRoots(device);
    let finalPath = targetPath;

    try {
      const existingStat = await fs.lstat(toFs(targetPath));
      if (existingStat.isDirectory()) {
        throw new SecurityError('PATH_IS_DIRECTORY', `Cannot overwrite directory: ${validated}`, 400);
      }
      if (existingStat.isSymbolicLink()) {
        let resolvedExisting: string;
        try {
          resolvedExisting = fromFs(await fs.realpath(toFs(targetPath)));
        } catch {
          throw new SecurityError(
            'PATH_OUTSIDE_ROOT',
            `Refusing to write through dangling symlink: ${validated}`,
            403,
          );
        }
        finalPath = validateRemotePath(resolvedExisting, resolvedRoots);
        const targetStat = await fs.stat(toFs(finalPath));
        if (targetStat.isDirectory()) {
          throw new SecurityError('PATH_IS_DIRECTORY', `Cannot overwrite directory: ${validated}`, 400);
        }
        assertWritableRegularFile(targetStat, validated);
      } else {
        assertWritableRegularFile(existingStat, validated);
      }
    } catch (err) {
      if (err instanceof SecurityError) throw err;
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw mapFsError(err, validated);
      }
    }

    const handle = await fs.open(toFs(finalPath), localWriteFlags(), 0o644);
    try {
      await handle.writeFile(data);
    } finally {
      await handle.close();
    }

    return { path: finalPath, bytesWritten: data.length };
  }

  async listSessions(_device: DeviceSummary): Promise<TmuxSessionInfo[]> {
    const tmuxBin = await resolveTmuxBinary(this.options.tmuxBin);
    const res = await runExecFile(
      tmuxBin,
      ['list-sessions', '-F', '#{session_name}\t#{session_windows}\t#{session_attached}\t#{session_created}'],
      {
        timeoutMs: this.options.defaultTimeoutMs ?? 10_000,
        env: buildLocalExecEnv(),
      },
    );

    if (res.exitCode !== 0) {
      if (/no server running|no sessions|can't find|No such file or directory/i.test(res.stderr)) {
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
  }

  async startSession(device: DeviceSummary, sessionName: string, cwd?: string): Promise<void> {
    const validName = validateSessionName(sessionName);
    const tmuxBin = await resolveTmuxBinary(this.options.tmuxBin);
    const args = ['new-session', '-d', '-A', '-s', validName];
    if (cwd !== undefined) {
      const resolvedCwd = await this.resolveAllowedRealpath(device, cwd);
      const st = await fs.stat(toFs(resolvedCwd));
      if (!st.isDirectory()) {
        throw new SecurityError('NOT_A_DIRECTORY', `cwd is not a directory: ${resolvedCwd}`, 400);
      }
      args.push('-c', toFs(resolvedCwd));
    }

    const res = await runExecFile(tmuxBin, args, {
      timeoutMs: this.options.defaultTimeoutMs ?? 10_000,
      env: buildLocalExecEnv(),
    });
    if (res.exitCode !== 0) {
      throw new Error(res.stderr.trim() || `tmux new-session failed with exit ${res.exitCode}`);
    }
  }

  async killSession(_device: DeviceSummary, sessionName: string): Promise<void> {
    const validName = validateSessionName(sessionName);
    const tmuxBin = await resolveTmuxBinary(this.options.tmuxBin);
    const res = await runExecFile(tmuxBin, ['kill-session', '-t', validName], {
      timeoutMs: this.options.defaultTimeoutMs ?? 10_000,
      env: buildLocalExecEnv(),
    });
    if (res.exitCode !== 0 && !/can't find session|no server running|No such file or directory/i.test(res.stderr)) {
      throw new Error(res.stderr.trim() || `tmux kill-session failed with exit ${res.exitCode}`);
    }
  }

  async openSessionPty(
    _device: DeviceSummary,
    sessionName: string,
    cols: number,
    rows: number,
  ): Promise<PtyChannel> {
    const validName = validateSessionName(sessionName);
    const tmuxBin = await resolveTmuxBinary(this.options.tmuxBin);
    return spawnLocalPty([tmuxBin, 'new-session', '-A', '-s', validName], cols, rows, {
      pythonBin: this.options.pythonBin,
    });
  }
}
