import type { TmuxSessionInfo } from '@tailnet-console/shared';

export const LAST_SESSION_STORAGE_KEY = 'tailnet-console:last-tmux-sessions:v1';
export const RECONNECT_LAST_OPTION_VALUE = '__action:reconnect-last__';

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export interface TmuxMenuReconnectOption {
  value: string;
  label: string;
  sessionName: string;
  isRunning: boolean;
}

export interface TmuxMenuActiveOption {
  value: string;
  label: string;
  isLast: boolean;
}

export interface TmuxMenuModel {
  placeholder: string;
  reconnectOption: TmuxMenuReconnectOption | null;
  activeOptions: TmuxMenuActiveOption[];
}

function defaultStorage(): StorageLike | null {
  try {
    return typeof globalThis.localStorage !== 'undefined' ? globalThis.localStorage : null;
  } catch {
    return null;
  }
}

/** Persists the most recently accessed tmux session name per device hostname. */
export class LastSessionStore {
  private readonly storage: StorageLike | null;
  private readonly storageKey: string;
  private readonly sessions = new Map<string, string>();

  constructor(
    storage: StorageLike | null = defaultStorage(),
    storageKey = LAST_SESSION_STORAGE_KEY,
  ) {
    this.storage = storage;
    this.storageKey = storageKey;
    this.load();
  }

  private load(): void {
    if (!this.storage) return;
    let raw: string | null = null;
    try {
      raw = this.storage.getItem(this.storageKey);
    } catch {
      return;
    }
    if (!raw) return;

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return;
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return;
    }
    for (const [host, session] of Object.entries(parsed)) {
      const trimmedHost = host.trim();
      if (typeof session === 'string') {
        const trimmedSession = session.trim();
        if (trimmedHost && trimmedSession) {
          this.sessions.set(trimmedHost, trimmedSession);
        }
      }
    }
  }

  private persist(): void {
    if (!this.storage) return;
    try {
      this.storage.setItem(this.storageKey, JSON.stringify(this.getAll()));
    } catch {
      // Ignore storage quota / private mode failures.
    }
  }

  get(hostname: string): string | null {
    const key = hostname.trim();
    if (!key) return null;
    return this.sessions.get(key) ?? null;
  }

  set(hostname: string, sessionName: string): void {
    const key = hostname.trim();
    const value = sessionName.trim();
    if (!key || !value) return;
    this.sessions.set(key, value);
    this.persist();
  }

  clear(hostname: string, ifMatches?: string): void {
    const key = hostname.trim();
    if (!key) return;
    const current = this.sessions.get(key);
    if (current === undefined) return;
    if (ifMatches !== undefined && current !== ifMatches.trim()) {
      return;
    }
    this.sessions.delete(key);
    this.persist();
  }

  getAll(): Record<string, string> {
    return Object.fromEntries(this.sessions.entries());
  }
}

/** Builds display options for the per-device tmux session menu. */
export function buildTmuxMenuModel(
  sessions: TmuxSessionInfo[],
  lastSession: string | null,
): TmuxMenuModel {
  const placeholder =
    sessions.length > 0
      ? 'Select tmux session...'
      : lastSession
        ? 'No active tmux sessions (reconnect last below)'
        : 'No active tmux sessions';

  const reconnectOption: TmuxMenuReconnectOption | null = lastSession
    ? (() => {
        const isRunning = sessions.some((s) => s.name === lastSession);
        return {
          value: RECONNECT_LAST_OPTION_VALUE,
          label: isRunning
            ? `↺ Reconnect last: ${lastSession}`
            : `↺ Reconnect last: ${lastSession} (new)`,
          sessionName: lastSession,
          isRunning,
        };
      })()
    : null;

  const activeOptions: TmuxMenuActiveOption[] = sessions.map((s) => {
    const isLast = lastSession !== null && s.name === lastSession;
    return {
      value: s.name,
      label: `${s.name} (${s.windows}w${s.attached ? ', attached' : ''}${isLast ? ', last' : ''})`,
      isLast,
    };
  });

  return {
    placeholder,
    reconnectOption,
    activeOptions,
  };
}

/**
 * Returns the saved session name if it is currently running in `sessions`,
 * or `null` otherwise.
 */
export function resolveAutoReconnectSession(
  sessions: readonly TmuxSessionInfo[],
  lastSession: string | null,
): string | null {
  if (!lastSession) return null;
  const trimmed = lastSession.trim();
  if (!trimmed) return null;
  return sessions.some((s) => s.name === trimmed) ? trimmed : null;
}
