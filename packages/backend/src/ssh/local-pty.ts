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
import { PTY_BRIDGE_SCRIPT } from './local-pty-script.js';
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

let cachedDefaultTmux: string | undefined;
let cachedDefaultPython3: string | undefined;

export function clearResolvedBinaryCache(): void {
  cachedDefaultTmux = undefined;
  cachedDefaultPython3 = undefined;
}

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

async function resolveDefaultBinary(
  name: string,
  candidates: readonly string[],
): Promise<string | null> {
  for (const candidate of candidates) {
    if (await isExecutableFile(candidate)) {
      return candidate;
    }
  }
  return resolveExecutable(name, candidates);
}

export async function resolveTmuxBinary(overridePath?: string): Promise<string> {
  const explicit = overridePath ?? process.env.TMUX_BIN;
  if (explicit) {
    const resolved = await resolveExecutable(explicit);
    if (resolved) return resolved;
    throw new SecurityError('TMUX_NOT_FOUND', tmuxMissingMessage(), 503);
  }
  if (cachedDefaultTmux) return cachedDefaultTmux;
  const resolved = await resolveDefaultBinary('tmux', TMUX_CANDIDATES);
  if (resolved) {
    cachedDefaultTmux = resolved;
    return resolved;
  }
  throw new SecurityError('TMUX_NOT_FOUND', tmuxMissingMessage(), 503);
}

async function resolvePython3Binary(overridePath?: string): Promise<string | null> {
  if (overridePath) {
    return resolveExecutable(overridePath);
  }
  if (cachedDefaultPython3) return cachedDefaultPython3;
  const resolved = await resolveDefaultBinary('python3', PYTHON3_CANDIDATES);
  if (resolved) {
    cachedDefaultPython3 = resolved;
  }
  return resolved;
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

  const pythonBin = await resolvePython3Binary(options?.pythonBin);
  if (!pythonBin) {
    throw new SecurityError('LOCAL_PTY_UNAVAILABLE', localPtyUnavailableMessage(), 503);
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
      if (!options?.pythonBin && (err as NodeJS.ErrnoException).code === 'ENOENT') {
        cachedDefaultPython3 = undefined;
      }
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
