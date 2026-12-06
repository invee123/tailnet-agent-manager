import os from 'node:os';
import path from 'node:path';
import { SecurityError } from '@tailnet-console/shared';

const WINDOWS_DRIVE_API = /^\/([A-Za-z]):(?:\/(.*))?$/;
const WINDOWS_DRIVE_FS = /^([A-Za-z]):(.*)$/;

export function tmuxMissingMessage(platform: NodeJS.Platform = process.platform): string {
  if (platform === 'darwin') {
    return 'tmux not found; install with `brew install tmux`';
  }
  if (platform === 'win32') {
    return 'tmux not found; native Windows hubs support exec and files, not local tmux sessions (use WSL or a Linux/macOS hub for sessions)';
  }
  return 'tmux not found; install tmux from your package manager (for example `sudo apt install tmux`)';
}

export function localPtyUnavailableMessage(platform: NodeJS.Platform = process.platform): string {
  if (platform === 'win32') {
    return 'Local terminal sessions need a POSIX PTY. Native Windows hubs support exec and files; use WSL or a Linux/macOS hub for tmux sessions.';
  }
  return 'python3 not found for local PTY allocation';
}

export function localExecSearchDirs(
  platform: NodeJS.Platform,
  homeDir: string,
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  if (platform === 'win32') {
    const systemRoot = env.SystemRoot || env.SYSTEMROOT || 'C:\\Windows';
    return [
      path.win32.join(systemRoot, 'System32'),
      systemRoot,
      path.win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0'),
      path.win32.join(homeDir, '.local', 'bin'),
    ];
  }
  return [
    '/opt/homebrew/bin',
    '/usr/local/bin',
    '/usr/bin',
    '/bin',
    '/usr/sbin',
    '/sbin',
    path.posix.join(homeDir, '.local', 'bin'),
  ];
}

/** Convert a native filesystem path into the POSIX API form stored in inventory and returned to clients. */
export function fsPathToLocalApiPath(
  fsPath: string,
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform !== 'win32') return fsPath;
  const forward = fsPath.replaceAll('\\', '/');
  const match = WINDOWS_DRIVE_FS.exec(forward);
  if (!match) {
    throw new SecurityError(
      'PATH_NOT_WINDOWS',
      `Windows local path must be a drive path such as C:\\Users\\name: ${fsPath}`,
      400,
    );
  }
  const drive = match[1]!.toUpperCase();
  const segments = (match[2] ?? '')
    .split('/')
    .filter((segment) => segment.length > 0 && segment !== '.');
  if (segments.some((segment) => segment === '..' || segment.includes('\0'))) {
    throw new SecurityError('PATH_TRAVERSAL', `Path traversal ("..") is forbidden: ${fsPath}`, 400);
  }
  return segments.length === 0 ? `/${drive}:` : `/${drive}:/${segments.join('/')}`;
}

/** Convert an API path (`/C:/Users/name` on Windows, POSIX elsewhere) into a native filesystem path. */
export function localApiPathToFsPath(
  apiPath: string,
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform !== 'win32') return apiPath;
  const match = WINDOWS_DRIVE_API.exec(apiPath);
  if (!match) {
    throw new SecurityError(
      'PATH_NOT_WINDOWS',
      `Windows local paths use /C:/Users/name form (no backslashes): ${apiPath}`,
      400,
    );
  }
  const drive = match[1]!.toUpperCase();
  const rest = match[2] ?? '';
  if (rest.length === 0) return `${drive}:\\`;
  return `${drive}:\\${rest.split('/').join('\\')}`;
}

/**
 * Expand `~` / `~/...` for a `transport: local` allowed root.
 * On Windows, drive paths and home directories are stored as `/C:/...` so the
 * shared POSIX path validator can keep rejecting raw backslashes.
 */
export function expandLocalAllowedRoot(
  rawRoot: string,
  platform: NodeJS.Platform = process.platform,
  homeDir: string = os.homedir(),
): string {
  if (rawRoot === '~' || rawRoot.startsWith('~/')) {
    const rest = rawRoot === '~' ? '' : rawRoot.slice(2).replaceAll('\\', '/').replace(/^\/+/, '');
    if (platform === 'win32') {
      const apiHome = fsPathToLocalApiPath(homeDir, 'win32');
      return rest ? `${apiHome}/${rest}` : apiHome;
    }
    return rest ? path.posix.join(homeDir, rest) : homeDir;
  }
  if (platform === 'win32' && /^[A-Za-z]:[\\/]/.test(rawRoot)) {
    return fsPathToLocalApiPath(rawRoot, 'win32');
  }
  return rawRoot;
}
