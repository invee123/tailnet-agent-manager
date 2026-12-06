import { spawn } from 'node:child_process';
import { constants as fsConstants } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { SecurityError } from '@tailnet-console/shared';
import {
  localExecSearchDirs,
  localPtyUnavailableMessage,
  tmuxMissingMessage,
} from '../platform/local-paths.js';
import type { PtyChannel } from './transport.js';

const SAFE_LOCAL_ENV_KEYS = new Set([
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'LANG',
  'TERM',
  'TMPDIR',
  'TZ',
  'COLORTERM',
  'EDITOR',
  'VISUAL',
]);

const WINDOWS_LOCAL_ENV_KEYS = new Set([
  'APPDATA',
  'COMSPEC',
  'HOMEDRIVE',
  'HOMEPATH',
  'LOCALAPPDATA',
  'PATHEXT',
  'PROGRAMDATA',
  'PROGRAMFILES',
  'PROGRAMW6432',
  'PUBLIC',
  'SYSTEMROOT',
  'TEMP',
  'TMP',
  'USERDOMAIN',
  'USERNAME',
  'USERPROFILE',
  'WINDIR',
]);

function isSafeLocalEnvKey(key: string, platform: NodeJS.Platform = process.platform): boolean {
  if (SAFE_LOCAL_ENV_KEYS.has(key) || key.startsWith('LC_') || key.startsWith('XDG_')) {
    return true;
  }
  return platform === 'win32' && WINDOWS_LOCAL_ENV_KEYS.has(key.toUpperCase());
}

const TMUX_CANDIDATES = ['/opt/homebrew/bin/tmux', '/usr/local/bin/tmux', '/usr/bin/tmux'];
const PYTHON3_CANDIDATES = ['/usr/bin/python3', '/opt/homebrew/bin/python3', '/usr/local/bin/python3'];

const PTY_BRIDGE_SCRIPT = `
import errno, fcntl, os, pty, select, signal, struct, sys, termios

cols, rows = int(sys.argv[1]), int(sys.argv[2])
cmd = sys.argv[3:]

def set_winsize(fd, r, c):
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", r, c, 0, 0))

def write_all(fd, data):
    view = memoryview(data)
    while len(view) > 0:
        n = os.write(fd, view)
        view = view[n:]

master_fd, slave_fd = pty.openpty()
set_winsize(slave_fd, rows, cols)

pid = os.fork()
if pid == 0:
    os.close(master_fd)
    os.setsid()
    fcntl.ioctl(slave_fd, termios.TIOCSCTTY, 0)
    os.dup2(slave_fd, 0)
    os.dup2(slave_fd, 1)
    os.dup2(slave_fd, 2)
    if slave_fd > 2:
        os.close(slave_fd)
    try:
        os.close(3)
    except OSError:
        pass
    os.execvp(cmd[0], cmd)

os.close(slave_fd)
stdin_fd = sys.stdin.fileno()
ctrl_fd = 3
ctrl_buf = b""
stdin_open = True
ctrl_open = True

def signal_child(sig):
    try:
        os.killpg(pid, sig)
    except OSError:
        try:
            os.kill(pid, sig)
        except OSError:
            pass

def on_term(_signum, _frame):
    signal_child(signal.SIGHUP)

signal.signal(signal.SIGTERM, on_term)
signal.signal(signal.SIGHUP, on_term)

def exit_from_status(status):
    if os.WIFEXITED(status):
        return os.WEXITSTATUS(status)
    if os.WIFSIGNALED(status):
        return 128 + os.WTERMSIG(status)
    return 1

while True:
    watch = [master_fd]
    if stdin_open:
        watch.append(stdin_fd)
    if ctrl_open:
        watch.append(ctrl_fd)
    try:
        rlist, _, _ = select.select(watch, [], [], 0.2)
    except InterruptedError:
        continue

    if ctrl_fd in rlist:
        try:
            chunk = os.read(ctrl_fd, 1024)
        except OSError:
            chunk = b""
        if not chunk:
            ctrl_open = False
        else:
            ctrl_buf += chunk
            while b"\\n" in ctrl_buf:
                line, ctrl_buf = ctrl_buf.split(b"\\n", 1)
                parts = line.decode("ascii", "ignore").strip().split()
                if len(parts) == 2 and parts[0].isdigit() and parts[1].isdigit():
                    set_winsize(master_fd, int(parts[0]), int(parts[1]))
                    signal_child(signal.SIGWINCH)

    if stdin_fd in rlist:
        try:
            chunk = os.read(stdin_fd, 4096)
        except OSError:
            chunk = b""
        if not chunk:
            stdin_open = False
        else:
            try:
                write_all(master_fd, chunk)
            except OSError:
                break

    if master_fd in rlist:
        try:
            data = os.read(master_fd, 4096)
        except OSError as e:
            if e.errno == errno.EIO:
                break
            raise
        if not data:
            break
        write_all(1, data)

    done_pid, status = os.waitpid(pid, os.WNOHANG)
    if done_pid == pid:
        while True:
            r2, _, _ = select.select([master_fd], [], [], 0.02)
            if master_fd not in r2:
                break
            try:
                d = os.read(master_fd, 4096)
            except OSError:
                break
            if not d:
                break
            write_all(1, d)
        os.close(master_fd)
        sys.exit(exit_from_status(status))

os.close(master_fd)
_, status = os.waitpid(pid, 0)
sys.exit(exit_from_status(status))
`;

export function buildLocalExecEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  const delimiter = platform === 'win32' ? path.win32.delimiter : path.posix.delimiter;
  const rawPath =
    platform === 'win32'
      ? (Object.entries(baseEnv).find(([k]) => k.toUpperCase() === 'PATH')?.[1] ?? '')
      : (baseEnv.PATH ?? '');
  const existing = rawPath.split(delimiter).filter(Boolean);
  const merged: string[] = [];
  const seen = new Set<string>();
  for (const dir of [...localExecSearchDirs(platform, os.homedir(), baseEnv), ...existing]) {
    if (!seen.has(dir)) {
      seen.add(dir);
      merged.push(dir);
    }
  }
  const sanitizedEnv: NodeJS.ProcessEnv = {
    PATH: merged.join(delimiter),
  };
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) continue;
    if (platform === 'win32' ? key.toUpperCase() === 'PATH' : key === 'PATH') continue;
    if (isSafeLocalEnvKey(key, platform)) {
      sanitizedEnv[key] = value;
    }
  }
  return sanitizedEnv;
}

async function isExecutableFile(candidate: string): Promise<boolean> {
  try {
    const st = await fs.stat(candidate);
    if (!st.isFile()) return false;
    await fs.access(candidate, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export async function resolveExecutable(
  nameOrPath: string,
  extraCandidates: readonly string[] = [],
  envPath = buildLocalExecEnv().PATH ?? '',
): Promise<string | null> {
  if (nameOrPath.includes('/')) {
    return (await isExecutableFile(nameOrPath)) ? nameOrPath : null;
  }
  const searchDirs = envPath.split(path.delimiter).filter(Boolean);
  const candidates = [...searchDirs.map((dir) => path.join(dir, nameOrPath)), ...extraCandidates];
  const seen = new Set<string>();
  for (const candidate of candidates) {
    if (seen.has(candidate)) continue;
    seen.add(candidate);
    if (await isExecutableFile(candidate)) {
      return candidate;
    }
  }
  return null;
}

export async function resolveTmuxBinary(overridePath?: string): Promise<string> {
  const explicit = overridePath ?? process.env.TMUX_BIN;
  if (explicit) {
    const resolved = await resolveExecutable(explicit);
    if (resolved) return resolved;
    throw new SecurityError('TMUX_NOT_FOUND', tmuxMissingMessage(), 503);
  }
  for (const candidate of TMUX_CANDIDATES) {
    if (await isExecutableFile(candidate)) {
      return candidate;
    }
  }
  const resolved = await resolveExecutable('tmux', TMUX_CANDIDATES);
  if (resolved) return resolved;
  throw new SecurityError('TMUX_NOT_FOUND', tmuxMissingMessage(), 503);
}

export async function spawnLocalPty(
  argv: string[],
  cols: number,
  rows: number,
  options?: { env?: NodeJS.ProcessEnv; pythonBin?: string },
): Promise<PtyChannel> {
  if (process.platform === 'win32') {
    throw new SecurityError('LOCAL_PTY_UNAVAILABLE', localPtyUnavailableMessage(), 503);
  }

  let pythonBin: string | null = null;
  if (options?.pythonBin) {
    pythonBin = await resolveExecutable(options.pythonBin);
  } else {
    for (const candidate of PYTHON3_CANDIDATES) {
      if (await isExecutableFile(candidate)) {
        pythonBin = candidate;
        break;
      }
    }
    if (!pythonBin) {
      pythonBin = await resolveExecutable('python3', PYTHON3_CANDIDATES);
    }
  }
  if (!pythonBin) {
    throw new SecurityError(
      'LOCAL_PTY_UNAVAILABLE',
      localPtyUnavailableMessage(),
      503,
    );
  }

  const execEnv = {
    ...buildLocalExecEnv(options?.env),
    TERM: 'xterm-256color',
  };

  const child = spawn(
    pythonBin,
    ['-u', '-c', PTY_BRIDGE_SCRIPT, String(Math.trunc(cols)), String(Math.trunc(rows)), ...argv],
    {
      stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
      env: execEnv,
    },
  );

  const dataListeners: Array<(chunk: string) => void> = [];
  const exitListeners: Array<(code: number | null, signal: string | null) => void> = [];
  const errorListeners: Array<(err: Error) => void> = [];
  const ctrlStream = child.stdio[3] as NodeJS.WritableStream | undefined;
  let closed = false;
  let forceKillTimer: ReturnType<typeof setTimeout> | undefined;

  await new Promise<void>((resolve, reject) => {
    const onSpawn = () => {
      child.off('error', onSpawnError);
      resolve();
    };
    const onSpawnError = (err: Error) => {
      child.off('spawn', onSpawn);
      reject(err);
    };
    child.once('spawn', onSpawn);
    child.once('error', onSpawnError);
  });

  child.stdout?.on('data', (chunk: Buffer) => {
    const text = chunk.toString('utf8');
    for (const cb of dataListeners) cb(text);
  });
  child.stderr?.on('data', (chunk: Buffer) => {
    const text = chunk.toString('utf8');
    for (const cb of dataListeners) cb(text);
  });
  child.on('error', (err) => {
    for (const cb of errorListeners) cb(err);
  });
  child.on('close', (code, signal) => {
    closed = true;
    if (forceKillTimer) clearTimeout(forceKillTimer);
    for (const cb of exitListeners) cb(typeof code === 'number' ? code : null, signal ?? null);
  });

  return {
    write(data: string) {
      if (!closed && child.stdin && !child.stdin.destroyed) {
        child.stdin.write(data);
      }
    },
    resize(nextCols: number, nextRows: number) {
      if (!closed && ctrlStream && !('destroyed' in ctrlStream && ctrlStream.destroyed)) {
        const safeCols = Math.max(20, Math.min(400, Math.trunc(nextCols)));
        const safeRows = Math.max(5, Math.min(200, Math.trunc(nextRows)));
        ctrlStream.write(`${safeRows} ${safeCols}\n`);
      }
    },
    close() {
      if (closed) return;
      closed = true;
      if (child.stdin && !child.stdin.destroyed) {
        child.stdin.end();
      }
      if (ctrlStream && 'end' in ctrlStream && typeof ctrlStream.end === 'function') {
        ctrlStream.end();
      }
      if (!child.killed) {
        child.kill('SIGHUP');
        forceKillTimer = setTimeout(() => {
          if (!child.killed) {
            child.kill('SIGKILL');
          }
        }, 1500);
        forceKillTimer.unref();
      }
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
