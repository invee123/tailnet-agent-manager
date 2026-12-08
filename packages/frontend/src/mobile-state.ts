import type { PendingDeviceRegistration } from '@tailnet-console/shared';

/**
 * Pure, zero-DOM state helpers for the mobile-first workspace shell.
 * Kept DOM-free so it is unit-testable under `node --test`.
 */

export type WorkspaceView = 'approvals' | 'devices' | 'terminal' | 'files' | 'exec';

const VALID_VIEWS: readonly WorkspaceView[] = ['approvals', 'devices', 'terminal', 'files', 'exec'];

const VIEW_ALIASES: Readonly<Record<string, WorkspaceView>> = {
  'quick-run': 'exec',
};

function toWorkspaceView(raw: string | null | undefined): WorkspaceView | null {
  if (!raw) return null;
  const normalized = raw.trim().toLowerCase();
  if (!normalized) return null;
  const aliased = VIEW_ALIASES[normalized] ?? (normalized as WorkspaceView);
  return VALID_VIEWS.includes(aliased) ? aliased : null;
}

/**
 * Resolves the initial workspace view from the URL, then falls back to a
 * device-aware default: terminals on desktop; on mobile, approvals first when
 * requests are waiting, otherwise the device list.
 */
export function parseInitialView(
  search: string,
  hash: string,
  isMobile: boolean,
  pendingCount: number,
): WorkspaceView {
  const fromQuery = toWorkspaceView(new URLSearchParams(search).get('view'));
  if (fromQuery) return fromQuery;

  const fromHash = toWorkspaceView(hash.startsWith('#') ? hash.slice(1) : hash);
  if (fromHash) return fromHash;

  if (!isMobile) return 'terminal';
  return pendingCount > 0 ? 'approvals' : 'devices';
}

/**
 * Normalizes a tailnet node name for comparison: trimmed, trailing dots
 * stripped (MagicDNS FQDN style), lowercased. Returns null when empty.
 */
export function normalizeNodeHostname(nodeName: string | undefined): string | null {
  if (!nodeName) return null;
  const normalized = nodeName.trim().replace(/\.+$/, '').toLowerCase();
  return normalized || null;
}

/** True when the caller's own tailnet node matches the registration target. */
export function isSelfRegistration(
  identityNodeName: string | undefined,
  registrationHostname: string,
): boolean {
  const identity = normalizeNodeHostname(identityNodeName);
  const target = normalizeNodeHostname(registrationHostname);
  if (identity === null || target === null) return false;
  return identity === target;
}

const SECOND_MS = 1000;
const MINUTE_MS = 60 * SECOND_MS;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
const JUST_NOW_MS = 45 * SECOND_MS;
const MONTH_MS = 30 * DAY_MS;

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

function toIsoDate(date: Date): string {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

/**
 * Compact human age for list rows: "just now", "5m ago", "3h ago", "9d ago",
 * then a plain YYYY-MM-DD. Tolerates small negative diffs (clock skew) and
 * returns '' for unparseable timestamps.
 */
export function formatRelativeTime(isoTimestamp: string, nowMs = Date.now()): string {
  const ts = Date.parse(isoTimestamp);
  if (Number.isNaN(ts)) return '';

  const diffMs = nowMs - ts;
  if (diffMs < JUST_NOW_MS) return 'just now';
  if (diffMs < HOUR_MS) return `${Math.floor(diffMs / MINUTE_MS)}m ago`;
  if (diffMs < DAY_MS) return `${Math.floor(diffMs / HOUR_MS)}h ago`;
  if (diffMs < MONTH_MS) return `${Math.floor(diffMs / DAY_MS)}d ago`;
  return toIsoDate(new Date(ts));
}

/** Registrations whose hostname was not present in the previous snapshot. */
export function detectNewRegistrations(
  previousHostnames: ReadonlySet<string>,
  current: readonly PendingDeviceRegistration[],
): PendingDeviceRegistration[] {
  return current.filter((reg) => !previousHostnames.has(reg.hostname));
}

export interface ApprovalRootWarning {
  level: 'error' | 'warn';
  message: string;
}

/**
 * Policy pre-flight for the approve action: missing roots block approval,
 * a bare '/' root is allowed but discouraged.
 */
export function getApprovalRootWarning(roots: readonly string[]): ApprovalRootWarning | null {
  if (roots.length === 0) {
    return {
      level: 'error',
      message: 'At least one Allowed Root path is required before approving.',
    };
  }
  if (roots.some((root) => root === '/')) {
    return {
      level: 'warn',
      message: 'Broad root (/) requested — consider narrowing to a home or project directory.',
    };
  }
  return null;
}
