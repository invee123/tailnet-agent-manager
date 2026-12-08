import type {
  DeviceOp,
  DeviceSessionMode,
  DeviceSummary,
  PeerDiscoverResult,
  PendingDeviceRegistration,
  TailscalePeerInfo,
} from '@tailnet-console/shared';

export interface PeerFormDefaults {
  hostname: string;
  displayName: string;
  sessionMode: DeviceSessionMode;
  sshUser: string;
  sshPort: number;
  tags: string[];
  allowedOps: DeviceOp[];
  allowedRoots: string[];
  rootsAutoSynced: boolean;
}

export type FormStatusTone = 'muted' | 'ok' | 'warn' | 'error' | 'busy';

function osKey(osName: string): 'windows' | 'macos' | 'linux' | 'other' {
  const lower = osName.trim().toLowerCase();
  if (lower.includes('win')) return 'windows';
  if (lower.includes('mac') || lower.includes('darwin')) return 'macos';
  if (lower.includes('linux')) return 'linux';
  return 'other';
}

export function defaultRootsForOs(osName: string, sshUser: string): string[] {
  const user = sshUser.trim() || 'user';
  const key = osKey(osName);
  if (key === 'windows') return [`/C:/Users/${user}`];
  if (key === 'macos') return [`/Users/${user}`];
  return [`/home/${user}`];
}

export function defaultSessionModeForOs(osName: string): DeviceSessionMode {
  return osKey(osName) === 'windows' ? 'powershell' : 'tmux';
}

export function defaultOpsForOs(osName: string): DeviceOp[] {
  if (osKey(osName) === 'windows') {
    return ['files-read', 'files-write', 'sessions'];
  }
  return ['exec', 'files-read', 'files-write', 'sessions'];
}

function fallbackDeviceUser(devices: readonly DeviceSummary[], osName: string): string | undefined {
  const targetOs = osKey(osName);
  const sshDevices = devices.filter((d) => d.transport === 'ssh' && d.sshUser?.trim());
  const sameOs = sshDevices.find((d) => d.tags.some((t) => osKey(t) === targetOs));
  if (sameOs?.sshUser) return sameOs.sshUser;

  const counts = new Map<string, number>();
  for (const dev of sshDevices) {
    const user = dev.sshUser!.trim();
    counts.set(user, (counts.get(user) ?? 0) + 1);
  }
  const sorted = Array.from(counts.entries()).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  return sorted[0]?.[0];
}

/**
 * Builds complete form defaults from a Tailscale peer, optional pending registration, and existing devices.
 */
export function buildPeerFormDefaults(
  peer: TailscalePeerInfo,
  pending: PendingDeviceRegistration | undefined,
  devices: readonly DeviceSummary[],
): PeerFormDefaults {
  const sshUser =
    pending?.sshUser?.trim() ||
    peer.suggestedSshUser?.trim() ||
    fallbackDeviceUser(devices, peer.os) ||
    '';

  const sshPort = pending?.sshPort ?? peer.suggestedSshPort ?? 22;
  const displayName = pending?.displayName?.trim() || peer.hostNameLabel;

  const rawTags =
    pending && pending.tags.length > 0
      ? pending.tags
      : [peer.os.toLowerCase(), ...peer.tags].filter((tag) => tag && tag !== 'unknown');
  const tags = Array.from(new Set(rawTags.map((t) => t.trim()).filter(Boolean)));

  const allowedOps =
    pending && pending.suggestedOps.length > 0
      ? [...pending.suggestedOps]
      : peer.suggestedOps && peer.suggestedOps.length > 0
        ? [...peer.suggestedOps]
        : defaultOpsForOs(peer.os);
  const sessionMode =
    pending?.sessionMode ?? peer.suggestedSessionMode ?? defaultSessionModeForOs(peer.os);

  const hasPendingRoots = Boolean(pending && pending.suggestedRoots.length > 0);
  const allowedRoots = hasPendingRoots
    ? [...pending!.suggestedRoots]
    : peer.suggestedRoots && peer.suggestedRoots.length > 0
      ? [...peer.suggestedRoots]
      : sshUser
        ? defaultRootsForOs(peer.os, sshUser)
        : [];

  return {
    hostname: peer.hostname,
    displayName,
    sessionMode,
    sshUser,
    sshPort,
    tags,
    allowedOps,
    allowedRoots,
    rootsAutoSynced: !hasPendingRoots,
  };
}

/**
 * Formats the live SSH discovery result into a concise UI status message and tone.
 */
export function formatPeerDiscoverStatus(result: PeerDiscoverResult): {
  text: string;
  tone: 'ok' | 'warn' | 'error';
} {
  if (!result.ok) {
    const base = result.error ?? 'SSH auto-detection failed';
    const text = result.hint ? `${base} — ${result.hint}` : base;
    return { text, tone: 'error' };
  }

  const parts = [result.sshUser ? `SSH OK (${result.sshUser})` : 'SSH OK'];
  if (result.sftpOk) {
    parts.push(result.resolvedRoot ? `SFTP OK (${result.resolvedRoot})` : 'SFTP OK');
  }
  if (result.execOk) {
    parts.push('exec OK');
  }
  if (result.tmuxOk) {
    parts.push('tmux OK');
  } else if (result.powershellOk) {
    parts.push('PowerShell OK');
  }
  parts.push(`${result.latencyMs}ms`);

  const summary = parts.join(' • ');
  if (result.sftpOk && result.powershellOk && !result.tmuxOk) {
    return { text: result.hint ? `${summary} — ${result.hint}` : summary, tone: 'ok' };
  }
  if (result.hint) {
    return { text: `${summary} — ${result.hint}`, tone: 'warn' };
  }
  return { text: summary, tone: 'ok' };
}
