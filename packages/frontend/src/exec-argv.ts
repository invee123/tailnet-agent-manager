/**
 * Pure command-argument helpers for the Exec view — zero DOM, zero node imports.
 * Tokenizes a user-typed command line into an argv[] without ever invoking a
 * shell, then defers to the shared `validateArgv` security contract so the
 * browser preview matches exactly what the backend will accept.
 */
import { validateArgv, type DeviceSummary } from '@tailnet-console/shared';

export type ParseArgvResult = { ok: true; argv: string[] } | { ok: false; error: string };

const EMPTY_INPUT_ERROR = 'Enter a command to run.';
const UNTERMINATED_QUOTE_ERROR = 'Unterminated quote in command arguments.';
const UNTERMINATED_ESCAPE_ERROR = 'Unterminated escape sequence in command arguments.';

function isWhitespace(ch: string): boolean {
  return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f' || ch === '\v';
}

/**
 * Tokenize `raw` into argv tokens with shell-free quoting rules:
 * - `'...'` is fully literal until the closing quote.
 * - `"..."` supports `\"` and `\\` escapes; other `\x` sequences stay literal.
 * - Outside quotes, `\` escapes the next character; a trailing `\` is rejected.
 * The resulting tokens are passed through `validateArgv` (shell:false contract).
 */
export function parseArgvInput(raw: string): ParseArgvResult {
  if (raw.trim().length === 0) {
    return { ok: false, error: EMPTY_INPUT_ERROR };
  }

  const tokens: string[] = [];
  let current = '';
  let hasToken = false;
  let i = 0;

  while (i < raw.length) {
    const ch = raw[i] as string;

    if (isWhitespace(ch)) {
      if (hasToken) {
        tokens.push(current);
        current = '';
        hasToken = false;
      }
      i += 1;
      continue;
    }

    if (ch === "'") {
      hasToken = true;
      i += 1;
      let closed = false;
      while (i < raw.length) {
        if (raw[i] === "'") {
          closed = true;
          i += 1;
          break;
        }
        current += raw[i];
        i += 1;
      }
      if (!closed) return { ok: false, error: UNTERMINATED_QUOTE_ERROR };
      continue;
    }

    if (ch === '"') {
      hasToken = true;
      i += 1;
      let closed = false;
      while (i < raw.length) {
        const c = raw[i] as string;
        if (c === '\\') {
          const next = raw[i + 1];
          if (next === '"' || next === '\\') {
            current += next;
            i += 2;
            continue;
          }
          current += '\\';
          i += 1;
          continue;
        }
        if (c === '"') {
          closed = true;
          i += 1;
          break;
        }
        current += c;
        i += 1;
      }
      if (!closed) return { ok: false, error: UNTERMINATED_QUOTE_ERROR };
      continue;
    }

    if (ch === '\\') {
      const next = raw[i + 1];
      if (next === undefined) return { ok: false, error: UNTERMINATED_ESCAPE_ERROR };
      hasToken = true;
      current += next;
      i += 2;
      continue;
    }

    hasToken = true;
    current += ch;
    i += 1;
  }

  if (hasToken) tokens.push(current);
  if (tokens.length === 0) return { ok: false, error: EMPTY_INPUT_ERROR };

  try {
    return { ok: true, argv: validateArgv(tokens) };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : 'Invalid command arguments' };
  }
}

export interface QuickCommandPreset {
  id: string;
  label: string;
  description: string;
  argv: string[];
}

export const QUICK_COMMAND_PRESETS: readonly QuickCommandPreset[] = [
  { id: 'uptime', label: 'uptime', description: 'Uptime, load averages, users', argv: ['uptime'] },
  { id: 'df', label: 'df -h', description: 'Disk usage per filesystem, human readable', argv: ['df', '-h'] },
  { id: 'free', label: 'free -h', description: 'Memory and swap usage, human readable', argv: ['free', '-h'] },
  { id: 'uname', label: 'uname -a', description: 'Kernel name, host, and OS build info', argv: ['uname', '-a'] },
  { id: 'git-status', label: 'git status', description: 'Working tree status, short form with branch', argv: ['git', 'status', '-sb'] },
  { id: 'ls', label: 'ls -la', description: 'Directory listing with permissions and hidden files', argv: ['ls', '-la'] },
  { id: 'tailscale-status', label: 'tailscale status', description: 'Tailnet peers and connection state', argv: ['tailscale', 'status'] },
];

export interface ExecPolicyState {
  status: 'none' | 'disabled' | 'ready';
  reason?: string;
  allowedCommands?: string[];
}

/** Derive the exec-panel policy from the selected device (or lack thereof). */
export function getExecPolicyForDevice(device: DeviceSummary | null): ExecPolicyState {
  if (device === null) {
    return { status: 'none', reason: 'Select a device to run commands.' };
  }
  if (!device.allowedOps.includes('exec')) {
    const name = device.displayName || device.hostname;
    const reason =
      device.sessionMode === 'powershell'
        ? `Exec is disabled for ${name}. This device serves a Windows PowerShell live Terminal — open the Terminal tab for an interactive shell instead.`
        : `Exec is disabled for ${name}. The device policy does not permit the exec op.`;
    return { status: 'disabled', reason };
  }
  return {
    status: 'ready',
    ...(device.allowedCommands !== undefined ? { allowedCommands: device.allowedCommands } : {}),
  };
}

/** Whether a preset chip may run on the given device under its allowlist policy. */
export function isPresetAllowed(preset: QuickCommandPreset, device: DeviceSummary | null): boolean {
  if (!device || !device.allowedOps.includes('exec')) return false;
  if (device.allowedCommands !== undefined) {
    return device.allowedCommands.includes(preset.argv[0] as string);
  }
  return true;
}
