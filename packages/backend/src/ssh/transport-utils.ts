import path from 'node:path';
import {
  type FileEntry,
  type FileEntryKind,
  SecurityError,
  type TmuxSessionInfo,
  validateRemotePath,
} from '@tailnet-console/shared';

export const MAX_EXEC_OUTPUT_BYTES = 1024 * 1024;
export const MAX_READ_FILE_BYTES = 10 * 1024 * 1024;
export const MAX_WRITE_FILE_BYTES = 25 * 1024 * 1024;
export const TMUX_LIST_FORMAT =
  '#{session_name}\t#{session_windows}\t#{session_attached}\t#{session_created}';

export function isTmuxNoServerError(stderr: string): boolean {
  return /no server running|no sessions|can't find|No such file or directory/i.test(stderr);
}

export function isTmuxNoSessionError(stderr: string): boolean {
  return /can't find session|no server running|No such file or directory/i.test(stderr);
}

export function parseTmuxSessionList(stdout: string): TmuxSessionInfo[] {
  return stdout
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const [name = '', windowsStr = '1', attachedStr = '0', createdEpochStr = '0'] =
        line.split('\t');
      const createdSec = Number(createdEpochStr);
      return {
        name,
        windows: Number.parseInt(windowsStr, 10) || 1,
        attached: attachedStr !== '0',
        createdAt:
          Number.isFinite(createdSec) && createdSec > 0
            ? new Date(createdSec * 1000).toISOString()
            : new Date(0).toISOString(),
      };
    });
}

export function classifyMode(mode: number): FileEntryKind {
  const fileType = mode & 0o170000;
  if (fileType === 0o040000) return 'dir';
  if (fileType === 0o100000) return 'file';
  if (fileType === 0o120000) return 'symlink';
  return 'other';
}

export function formatModeOctal(mode: number): string {
  return (mode & 0o7777).toString(8).padStart(4, '0');
}

export function sortFileEntries(entries: FileEntry[]): FileEntry[] {
  return entries.sort((a, b) => {
    if (a.kind === 'dir' && b.kind !== 'dir') return -1;
    if (a.kind !== 'dir' && b.kind === 'dir') return 1;
    return a.name.localeCompare(b.name);
  });
}

export function appendBounded(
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

export function assertWriteSizeLimit(byteLength: number): void {
  if (byteLength > MAX_WRITE_FILE_BYTES) {
    throw new SecurityError(
      'FILE_TOO_LARGE',
      `Upload exceeds ${MAX_WRITE_FILE_BYTES} bytes limit`,
      413,
    );
  }
}

export function parseValidatedWriteTarget(
  remotePath: string,
  allowedRoots: readonly string[],
): { validated: string; parentDir: string; baseName: string } {
  const validated = validateRemotePath(remotePath, allowedRoots);
  const parentDir = path.posix.dirname(validated);
  const baseName = path.posix.basename(validated);
  if (!baseName || baseName === '.' || baseName === '..') {
    throw new SecurityError('INVALID_FILE_TARGET', `Invalid target file path: ${validated}`, 400);
  }
  return { validated, parentDir, baseName };
}
