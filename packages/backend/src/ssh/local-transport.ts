import { spawn } from 'node:child_process';
import { constants as fsConstants } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  assertCommandAllowed,
  type DeviceSummary,
  type ExecResult,
  type FileEntry,
  SecurityError,
  type TmuxSessionInfo,
  validateArgv,
  validateRemotePath,
  validateSessionName,
} from '@tailnet-console/shared';
import { fsPathToLocalApiPath, localApiPathToFsPath } from '../platform/local-paths.js';
import {
  buildLocalExecEnv,
  clearResolvedBinaryCache,
  resolveTmuxBinary,
  spawnLocalPty,
} from './local-pty.js';
import type {
  PtyChannel,
  ReadFileBytesResult,
  SshTransport,
  WriteFileBytesResult,
} from './transport.js';
import {
  appendBounded,
  assertWriteSizeLimit,
  classifyMode,
  formatModeOctal,
  isTmuxNoServerError,
  isTmuxNoSessionError,
  MAX_READ_FILE_BYTES,
  parseTmuxSessionList,
  parseValidatedWriteTarget,
  sortFileEntries,
  TMUX_LIST_FORMAT,
} from './transport-utils.js';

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

export interface LocalTransportOptions {
  defaultTimeoutMs?: number;
  tmuxBin?: string;
  pythonBin?: string;
  protectedFilePaths?: readonly string[];
  protectedDirPaths?: readonly string[];
}

function toFs(apiPath: string): string {
  return localApiPathToFsPath(apiPath);
}

function fromFs(fsPath: string): string {
  return fsPathToLocalApiPath(fsPath);
}

async function resolveProtectedApiPath(rawFsPath: string): Promise<string> {
  try {
    return fromFs(await fs.realpath(rawFsPath));
  } catch {
    const parentFs = path.dirname(rawFsPath);
    const base = path.basename(rawFsPath);
    try {
      const resolvedParent = await fs.realpath(parentFs);
      return fromFs(path.join(resolvedParent, base));
    } catch {
      return fromFs(path.resolve(rawFsPath));
    }
  }
}

function normalizeComparePath(apiPath: string): string {
  const trimmed = apiPath.length > 1 && apiPath.endsWith('/') ? apiPath.slice(0, -1) : apiPath;
  if (process.platform === 'darwin' || process.platform === 'win32') {
    return trimmed.toLowerCase();
  }
  return trimmed;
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

function runSpawnedCommand(
  file: string,
  args: string[],
  options: { cwd?: string; timeoutMs: number; env: NodeJS.ProcessEnv },
): Promise<{ exitCode: number | null; signal: string | null; stdout: string; stderr: string; truncated: boolean }> {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, {
      cwd: options.cwd,
      env: options.env,
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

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

  private async resolveAllowedRealpathWithRoots(
    device: DeviceSummary,
    rawPath: string,
    missingCode = 'FILE_NOT_FOUND',
  ): Promise<{ resolvedPath: string; resolvedRoots: string[] }> {
    const validated = validateRemotePath(rawPath, device.allowedRoots);
    let realPath: string;
    try {
      realPath = fromFs(await fs.realpath(toFs(validated)));
    } catch (err) {
      throw mapFsError(err, validated, missingCode);
    }
    const resolvedRoots = await this.resolveAllowedRoots(device);
    return {
      resolvedPath: validateRemotePath(realPath, resolvedRoots),
      resolvedRoots,
    };
  }

  private async resolveAllowedRealpath(
    device: DeviceSummary,
    rawPath: string,
    missingCode = 'FILE_NOT_FOUND',
  ): Promise<string> {
    const { resolvedPath } = await this.resolveAllowedRealpathWithRoots(device, rawPath, missingCode);
    return resolvedPath;
  }

  private async assertNotProtectedPath(
    candidateApiPath: string,
    options?: { checkFiles?: boolean },
  ): Promise<void> {
    const candidate = normalizeComparePath(candidateApiPath);
    for (const rawDir of this.options.protectedDirPaths ?? []) {
      const resolvedDir = normalizeComparePath(await resolveProtectedApiPath(rawDir));
      if (candidate === resolvedDir || candidate.startsWith(`${resolvedDir}/`)) {
        throw new SecurityError(
          'PROTECTED_CONTROL_PLANE_PATH',
          'Access to Tailnet Console control-plane files is forbidden via the file API',
          403,
        );
      }
    }
    if (options?.checkFiles !== false) {
      for (const rawFile of this.options.protectedFilePaths ?? []) {
        const resolvedFile = normalizeComparePath(await resolveProtectedApiPath(rawFile));
        if (candidate === resolvedFile) {
          throw new SecurityError(
            'PROTECTED_CONTROL_PLANE_PATH',
            'Access to Tailnet Console control-plane files is forbidden via the file API',
            403,
          );
        }
      }
    }
  }

  private async runTmux(args: string[]): Promise<{ exitCode: number | null; stdout: string; stderr: string }> {
    const tmuxBin = await resolveTmuxBinary(this.options.tmuxBin);
    try {
      return await runSpawnedCommand(tmuxBin, args, {
        timeoutMs: this.options.defaultTimeoutMs ?? 10_000,
        env: buildLocalExecEnv(),
      });
    } catch (err) {
      if (err instanceof SecurityError && err.code === 'EXEC_NOT_FOUND') {
        clearResolvedBinaryCache();
      }
      throw err;
    }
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
    assertCommandAllowed(device, exe);

    let fsCwd: string;
    if (options.cwd !== undefined) {
      const resolvedCwd = await this.resolveAllowedRealpath(device, options.cwd);
      fsCwd = toFs(resolvedCwd);
      const st = await fs.stat(fsCwd);
      if (!st.isDirectory()) {
        throw new SecurityError('NOT_A_DIRECTORY', `cwd is not a directory: ${resolvedCwd}`, 400);
      }
    } else if (device.allowedRoots[0]) {
      try {
        fsCwd = toFs(await this.resolveAllowedRealpath(device, device.allowedRoots[0]));
      } catch {
        fsCwd = os.homedir();
      }
    } else {
      fsCwd = os.homedir();
    }

    const result = await runSpawnedCommand(exe, args, {
      cwd: fsCwd,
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
    await this.assertNotProtectedPath(resolvedDir, { checkFiles: false });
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
    const maybeEntries = await Promise.all(
      dirents.map(async (entry): Promise<FileEntry | null> => {
        const fullPath = path.posix.join(resolvedDir, entry.name);
        try {
          const st = await fs.lstat(toFs(fullPath));
          return {
            name: entry.name,
            path: fullPath,
            kind: classifyMode(st.mode),
            size: st.size,
            mtimeMs: st.mtimeMs,
            mode: formatModeOctal(st.mode),
          };
        } catch {
          return null;
        }
      }),
    );

    const entries = sortFileEntries(
      maybeEntries.filter((entry): entry is FileEntry => entry !== null),
    );
    return { path: resolvedDir, entries };
  }

  async readFile(device: DeviceSummary, remotePath: string): Promise<ReadFileBytesResult> {
    const resolvedFile = await this.resolveAllowedRealpath(device, remotePath);
    await this.assertNotProtectedPath(resolvedFile);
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
    assertWriteSizeLimit(data.length);
    const { validated, parentDir, baseName } = parseValidatedWriteTarget(
      remotePath,
      device.allowedRoots,
    );

    const { resolvedPath: resolvedParent, resolvedRoots } =
      await this.resolveAllowedRealpathWithRoots(device, parentDir, 'PARENT_NOT_FOUND');
    const parentStats = await fs.stat(toFs(resolvedParent));
    if (!parentStats.isDirectory()) {
      throw new SecurityError('NOT_A_DIRECTORY', `Parent is not a directory: ${resolvedParent}`, 400);
    }

    const targetPath = path.posix.join(resolvedParent, baseName);
    await this.assertNotProtectedPath(targetPath);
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

    if (finalPath !== targetPath) {
      await this.assertNotProtectedPath(finalPath);
    }

    const handle = await fs.open(toFs(finalPath), localWriteFlags(), 0o644);
    try {
      await handle.writeFile(data);
    } finally {
      await handle.close();
    }

    return { path: finalPath, bytesWritten: data.length };
  }

  async resolveHomeDir(): Promise<string> {
    return fromFs(os.homedir());
  }

  async listSessions(_device: DeviceSummary): Promise<TmuxSessionInfo[]> {
    const res = await this.runTmux(['list-sessions', '-F', TMUX_LIST_FORMAT]);
    if (res.exitCode !== 0) {
      if (isTmuxNoServerError(res.stderr)) {
        return [];
      }
      throw new Error(res.stderr.trim() || `tmux list-sessions failed with exit ${res.exitCode}`);
    }
    return parseTmuxSessionList(res.stdout);
  }

  async startSession(device: DeviceSummary, sessionName: string, cwd?: string): Promise<void> {
    const validName = validateSessionName(sessionName);
    const args = ['new-session', '-d', '-A', '-s', validName];
    if (cwd !== undefined) {
      const resolvedCwd = await this.resolveAllowedRealpath(device, cwd);
      const st = await fs.stat(toFs(resolvedCwd));
      if (!st.isDirectory()) {
        throw new SecurityError('NOT_A_DIRECTORY', `cwd is not a directory: ${resolvedCwd}`, 400);
      }
      args.push('-c', toFs(resolvedCwd));
    }

    const res = await this.runTmux(args);
    if (res.exitCode !== 0) {
      throw new Error(res.stderr.trim() || `tmux new-session failed with exit ${res.exitCode}`);
    }
  }

  async killSession(_device: DeviceSummary, sessionName: string): Promise<void> {
    const validName = validateSessionName(sessionName);
    const res = await this.runTmux(['kill-session', '-t', validName]);
    if (res.exitCode !== 0 && !isTmuxNoSessionError(res.stderr)) {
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
