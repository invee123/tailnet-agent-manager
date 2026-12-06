import path from 'node:path';
import type { Client, SFTPWrapper } from 'ssh2';
import {
  type DeviceSummary,
  type FileEntry,
  SecurityError,
  validateRemotePath,
} from '@tailnet-console/shared';
import type { ReadFileBytesResult, WriteFileBytesResult } from './transport.js';
import {
  assertWriteSizeLimit,
  classifyMode,
  formatModeOctal,
  MAX_READ_FILE_BYTES,
  parseValidatedWriteTarget,
  sortFileEntries,
} from './transport-utils.js';

export interface SftpStatLike {
  isDirectory(): boolean;
  isSymbolicLink(): boolean;
  isFile?: () => boolean;
}

export interface SftpPathOps {
  lstat(targetPath: string): Promise<SftpStatLike>;
  realpath(targetPath: string): Promise<string>;
}

function isSftpNotFoundError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const errno = err as { code?: unknown; errno?: unknown };
  // ssh2 SFTP SSH_FX_NO_SUCH_FILE is code 2; Node fs uses 'ENOENT'.
  return errno.code === 'ENOENT' || errno.code === 2 || errno.errno === 2;
}

/**
 * Verifies an SFTP write target does not traverse a dangling or outside-root symlink.
 */
export async function resolveSafeSftpWritePath(
  sftpOps: SftpPathOps,
  targetPath: string,
  allowedRoots: readonly string[],
): Promise<string> {
  try {
    const st = await sftpOps.lstat(targetPath);
    if (st.isDirectory()) {
      throw new SecurityError('PATH_IS_DIRECTORY', `Cannot overwrite directory: ${targetPath}`, 400);
    }
    if (st.isSymbolicLink()) {
      let realTarget: string;
      try {
        realTarget = await sftpOps.realpath(targetPath);
      } catch {
        throw new SecurityError(
          'PATH_OUTSIDE_ROOT',
          `Refusing to write through dangling symlink: ${targetPath}`,
          403,
        );
      }
      const checked = validateRemotePath(realTarget, allowedRoots);
      const targetStat = await sftpOps.lstat(checked);
      if (targetStat.isDirectory()) {
        throw new SecurityError('PATH_IS_DIRECTORY', `Cannot overwrite directory: ${checked}`, 400);
      }
      if (targetStat.isSymbolicLink() || (targetStat.isFile && !targetStat.isFile())) {
        throw new SecurityError(
          'PATH_NOT_REGULAR_FILE',
          `Refusing to write non-regular file: ${checked}`,
          400,
        );
      }
      return checked;
    }
    if (st.isFile && !st.isFile()) {
      throw new SecurityError(
        'PATH_NOT_REGULAR_FILE',
        `Refusing to write non-regular file: ${targetPath}`,
        400,
      );
    }
    return targetPath;
  } catch (err) {
    if (err instanceof SecurityError) throw err;
    if (isSftpNotFoundError(err)) {
      return targetPath;
    }
    throw err;
  }
}

function openSftp(conn: Client): Promise<SFTPWrapper> {
  return new Promise((resolve, reject) => {
    conn.sftp((err, sftp) => {
      if (err) reject(err);
      else resolve(sftp);
    });
  });
}

function sftpLstat(sftp: SFTPWrapper, target: string): Promise<SftpStatLike> {
  return new Promise((resolve, reject) => {
    sftp.lstat(target, (err, stats) => {
      if (err) reject(err);
      else resolve(stats);
    });
  });
}

function sftpRealpath(sftp: SFTPWrapper, target: string): Promise<string> {
  return new Promise((resolve, reject) => {
    sftp.realpath(target, (err, absPath) => {
      if (err) reject(err);
      else resolve(absPath);
    });
  });
}

async function resolveAllowedRealpath(
  sftp: SFTPWrapper,
  device: DeviceSummary,
  rawPath: string,
): Promise<string> {
  const validated = validateRemotePath(rawPath, device.allowedRoots);
  const resolved = await sftpRealpath(sftp, validated);
  return validateRemotePath(resolved, device.allowedRoots);
}

async function withSftp<T>(conn: Client, fn: (sftp: SFTPWrapper) => Promise<T>): Promise<T> {
  const sftp = await openSftp(conn);
  try {
    return await fn(sftp);
  } finally {
    sftp.end();
  }
}

export async function sftpListFiles(
  conn: Client,
  device: DeviceSummary,
  remotePath: string,
): Promise<{ path: string; entries: FileEntry[] }> {
  return withSftp(conn, async (sftp) => {
    const resolvedDir = await resolveAllowedRealpath(sftp, device, remotePath);
    const rawEntries = await new Promise<
      Array<{ filename: string; attrs: { size: number; mtime: number; mode: number } }>
    >((resolve, reject) => {
      sftp.readdir(resolvedDir, (err, list) => {
        if (err) reject(err);
        else resolve(list);
      });
    });

    const entries: FileEntry[] = sortFileEntries(
      rawEntries
        .filter((item) => item.filename !== '.' && item.filename !== '..')
        .map((item) => ({
          name: item.filename,
          path: path.posix.join(resolvedDir, item.filename),
          kind: classifyMode(item.attrs.mode),
          size: item.attrs.size,
          mtimeMs: item.attrs.mtime * 1000,
          mode: formatModeOctal(item.attrs.mode),
        })),
    );

    return { path: resolvedDir, entries };
  });
}

export async function sftpReadFile(
  conn: Client,
  device: DeviceSummary,
  remotePath: string,
): Promise<ReadFileBytesResult> {
  return withSftp(conn, async (sftp) => {
    const resolvedFile = await resolveAllowedRealpath(sftp, device, remotePath);
    const stats = await new Promise<SftpStatLike & { size: number; mtime: number }>(
      (resolve, reject) => {
        sftp.stat(resolvedFile, (err, st) => {
          if (err) reject(err);
          else resolve(st);
        });
      },
    );

    if (stats.isDirectory()) {
      throw new SecurityError(
        'PATH_IS_DIRECTORY',
        `Cannot read directory as file: ${resolvedFile}`,
        400,
      );
    }
    if (stats.isFile && !stats.isFile()) {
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
  });
}

export async function sftpWriteFile(
  conn: Client,
  device: DeviceSummary,
  remotePath: string,
  data: Buffer,
): Promise<WriteFileBytesResult> {
  assertWriteSizeLimit(data.length);
  const { parentDir, baseName } = parseValidatedWriteTarget(remotePath, device.allowedRoots);

  return withSftp(conn, async (sftp) => {
    const resolvedParent = await resolveAllowedRealpath(sftp, device, parentDir);
    const targetPath = path.posix.join(resolvedParent, baseName);

    const finalTargetPath = await resolveSafeSftpWritePath(
      {
        lstat: (p) => sftpLstat(sftp, p),
        realpath: (p) => sftpRealpath(sftp, p),
      },
      targetPath,
      device.allowedRoots,
    );

    await new Promise<void>((resolve, reject) => {
      const stream = sftp.createWriteStream(finalTargetPath, { flags: 'w', mode: 0o644 });
      stream.once('error', reject);
      stream.once('finish', () => resolve());
      stream.end(data);
    });

    return { path: finalTargetPath, bytesWritten: data.length };
  });
}
