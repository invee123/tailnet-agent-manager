import os from 'node:os';
import {
  type DeviceOp,
  type DeviceSessionMode,
  type DeviceSummary,
  type PendingDeviceRegistration,
  type TailscalePeerInfo,
  validateMagicDnsHostname,
  validateSshUsername,
} from '@tailnet-console/shared';
import type { TailscaleLocalApiClient } from './localapi-client.js';

export type NormalizedOsKey = 'windows' | 'macos' | 'linux' | 'other';

interface RawStatusUser {
  ID?: number;
  LoginName?: string;
  DisplayName?: string;
}

interface RawStatusNode {
  HostName?: string;
  DNSName?: string;
  OS?: string;
  UserID?: number;
  TailscaleIPs?: string[];
  Online?: boolean;
  Tags?: string[];
  SSH_HostKeys?: unknown;
  sshHostKeys?: unknown;
}

interface StatusWithPeersJson {
  Self?: RawStatusNode;
  Peer?: Record<string, RawStatusNode>;
  User?: Record<string, RawStatusUser>;
}

export interface DiscoverTailscalePeersOptions {
  devices?: Iterable<DeviceSummary>;
  registrations?: Iterable<PendingDeviceRegistration>;
  defaultSshPort?: number;
  hubOsUser?: string;
  callerLogin?: string;
}

export interface TailscalePeerMetadata {
  os: string;
  online: boolean;
  tailscaleSsh: boolean;
  ownerLogin?: string;
  ownerDisplayName?: string;
}

export interface SshUserCandidateOptions {
  explicitUser?: string;
  pendingUser?: string;
  peerOs?: string;
  devices?: Iterable<DeviceSummary>;
  hubOsUser?: string;
  ownerLogin?: string;
  ownerDisplayName?: string;
  callerLogin?: string;
  maxCandidates?: number;
}

export function normalizeOsKey(osName: string): NormalizedOsKey {
  const lower = osName.trim().toLowerCase();
  if (lower.includes('win')) return 'windows';
  if (lower.includes('mac') || lower.includes('darwin')) return 'macos';
  if (lower.includes('linux')) return 'linux';
  return 'other';
}

export function defaultSessionModeForOs(osName: string): DeviceSessionMode {
  return normalizeOsKey(osName) === 'windows' ? 'powershell' : 'tmux';
}

export function defaultOpsForOs(osName: string): DeviceOp[] {
  if (normalizeOsKey(osName) === 'windows') {
    return ['files-read', 'files-write', 'sessions'];
  }
  return ['exec', 'files-read', 'files-write', 'sessions'];
}

export function defaultRootsForOs(osName: string, sshUser: string): string[] {
  const user = sshUser.trim() || 'user';
  const osKey = normalizeOsKey(osName);
  if (osKey === 'windows') return [`/C:/Users/${user}`];
  if (osKey === 'macos') return [`/Users/${user}`];
  return [`/home/${user}`];
}

export function safeHubOsUsername(): string | undefined {
  try {
    return validateSshUsername(os.userInfo().username);
  } catch {
    return undefined;
  }
}

function tryValidUsername(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  try {
    return validateSshUsername(raw);
  } catch {
    return undefined;
  }
}

function extractLoginUsernames(login: string | undefined): string[] {
  if (!login) return [];
  const trimmed = login.trim();
  const at = trimmed.indexOf('@');
  if (at <= 0) return [];
  const local = trimmed.slice(0, at).toLowerCase();
  const out = [local];
  const alphaPrefix = /^([a-z][a-z._-]{2,})\d+$/.exec(local);
  if (alphaPrefix?.[1]) {
    out.push(alphaPrefix[1]);
  }
  return out;
}

function extractDisplayNameUsernames(displayName: string | undefined): string[] {
  if (!displayName) return [];
  const trimmed = displayName.trim();
  if (!trimmed) return [];
  const out: string[] = [];
  const firstToken = trimmed.split(/\s+/)[0]?.toLowerCase();
  if (firstToken) out.push(firstToken);
  const joined = trimmed.toLowerCase().replace(/[^a-z0-9]+/g, '');
  if (joined && joined !== firstToken) out.push(joined);
  return out;
}

function sortedDeviceSshUsers(devices: Iterable<DeviceSummary> | undefined, targetOsKey?: NormalizedOsKey): string[] {
  if (!devices) return [];
  const counts = new Map<string, number>();
  for (const dev of devices) {
    if (dev.transport !== 'ssh' || !dev.sshUser) continue;
    if (targetOsKey) {
      const matchesTag = dev.tags.some((t) => normalizeOsKey(t) === targetOsKey);
      if (!matchesTag) continue;
    }
    counts.set(dev.sshUser, (counts.get(dev.sshUser) ?? 0) + 1);
  }
  return Array.from(counts.entries())
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([user]) => user);
}

/**
 * Builds ordered, unique SSH username candidates for peer discovery and probing.
 */
export function buildSshUserCandidates(opts: SshUserCandidateOptions): string[] {
  const explicit = opts.explicitUser?.trim();
  if (explicit) {
    return [validateSshUsername(explicit)];
  }

  const maxCandidates = opts.maxCandidates ?? 6;
  const seen = new Set<string>();
  const addCandidate = (raw: string | undefined): void => {
    if (seen.size >= maxCandidates) return;
    const valid = tryValidUsername(raw);
    if (valid) seen.add(valid);
  };

  const devicesList = opts.devices ? Array.from(opts.devices) : undefined;
  addCandidate(opts.pendingUser);

  const peerOsKey = opts.peerOs ? normalizeOsKey(opts.peerOs) : undefined;
  if (peerOsKey && peerOsKey !== 'other') {
    for (const user of sortedDeviceSshUsers(devicesList, peerOsKey)) {
      addCandidate(user);
    }
  }

  addCandidate(opts.hubOsUser);

  for (const user of sortedDeviceSshUsers(devicesList)) {
    addCandidate(user);
  }

  for (const user of extractLoginUsernames(opts.ownerLogin)) {
    addCandidate(user);
  }
  for (const user of extractDisplayNameUsernames(opts.ownerDisplayName)) {
    addCandidate(user);
  }
  for (const user of extractLoginUsernames(opts.callerLogin)) {
    addCandidate(user);
  }

  return Array.from(seen);
}

function hasTailscaleSshHostKeys(node: RawStatusNode): boolean {
  return (
    (Array.isArray(node.sshHostKeys) && node.sshHostKeys.length > 0) ||
    (Array.isArray(node.SSH_HostKeys) && node.SSH_HostKeys.length > 0)
  );
}

function resolveStatusUser(
  users: Record<string, RawStatusUser> | undefined,
  userId: number | undefined,
): RawStatusUser | undefined {
  if (!users || typeof userId !== 'number') return undefined;
  return users[String(userId)] ?? Object.values(users).find((u) => u.ID === userId);
}

function normalizePeerNode(
  node: RawStatusNode | undefined,
  isSelf: boolean,
  configuredHostnames: ReadonlySet<string>,
  pendingHostnames: ReadonlySet<string>,
  pendingByHostname: ReadonlyMap<string, PendingDeviceRegistration>,
  users: Record<string, RawStatusUser> | undefined,
  options: DiscoverTailscalePeersOptions | undefined,
): TailscalePeerInfo | null {
  if (!node?.DNSName) return null;
  let hostname: string;
  try {
    hostname = validateMagicDnsHostname(node.DNSName);
  } catch {
    return null;
  }

  const tailscaleIps = Array.isArray(node.TailscaleIPs)
    ? node.TailscaleIPs.filter((ip): ip is string => typeof ip === 'string' && ip.length > 0)
    : [];
  const tags = Array.isArray(node.Tags)
    ? node.Tags.filter((tag): tag is string => typeof tag === 'string' && tag.length > 0)
    : [];
  const osName = typeof node.OS === 'string' && node.OS.trim() ? node.OS.trim() : 'unknown';
  const pendingReg = pendingByHostname.get(hostname);
  const owner = resolveStatusUser(users, node.UserID);
  const tailscaleSsh = hasTailscaleSshHostKeys(node);

  const candidates = buildSshUserCandidates({
    pendingUser: pendingReg?.sshUser,
    peerOs: osName,
    devices: options?.devices,
    hubOsUser: options?.hubOsUser ?? safeHubOsUsername(),
    ownerLogin: owner?.LoginName,
    ownerDisplayName: owner?.DisplayName,
    callerLogin: options?.callerLogin,
  });
  const suggestedSshUser = candidates[0];
  const suggestedSshPort = pendingReg?.sshPort ?? options?.defaultSshPort ?? 22;
  const suggestedRoots =
    pendingReg && pendingReg.suggestedRoots.length > 0
      ? [...pendingReg.suggestedRoots]
      : suggestedSshUser
        ? defaultRootsForOs(osName, suggestedSshUser)
        : undefined;
  const suggestedOps =
    pendingReg && pendingReg.suggestedOps.length > 0
      ? [...pendingReg.suggestedOps]
      : defaultOpsForOs(osName);
  const suggestedSessionMode = pendingReg?.sessionMode ?? defaultSessionModeForOs(osName);

  return {
    hostname,
    hostNameLabel:
      typeof node.HostName === 'string' && node.HostName.trim() ? node.HostName.trim() : hostname,
    os: osName,
    tailscaleIps,
    online: Boolean(node.Online),
    tags,
    isSelf,
    configured: configuredHostnames.has(hostname),
    pending: pendingHostnames.has(hostname),
    tailscaleSsh,
    suggestedSessionMode,
    ...(suggestedSshUser ? { suggestedSshUser } : {}),
    suggestedSshPort,
    ...(suggestedRoots ? { suggestedRoots } : {}),
    suggestedOps,
  };
}

function peerSortRank(peer: TailscalePeerInfo): number {
  if (!peer.isSelf && !peer.configured && peer.online) return 0;
  if (!peer.isSelf && !peer.configured) return 1;
  if (!peer.isSelf) return 2;
  return 3;
}

/**
 * Queries Tailscale LocalAPI /localapi/v0/status and returns a sanitized peer list.
 */
export async function discoverTailscalePeers(
  client: TailscaleLocalApiClient,
  configuredHostnames: ReadonlySet<string>,
  pendingHostnames: ReadonlySet<string>,
  options?: DiscoverTailscalePeersOptions,
): Promise<TailscalePeerInfo[]> {
  const status = await client.queryJson<StatusWithPeersJson>('/localapi/v0/status');
  const normalizedOptions = options
    ? {
        ...options,
        ...(options.devices ? { devices: Array.from(options.devices) } : {}),
        ...(options.registrations ? { registrations: Array.from(options.registrations) } : {}),
      }
    : undefined;
  const pendingByHostname = new Map<string, PendingDeviceRegistration>();
  for (const reg of normalizedOptions?.registrations ?? []) {
    pendingByHostname.set(reg.hostname, reg);
  }
  const byHostname = new Map<string, TailscalePeerInfo>();

  const selfPeer = normalizePeerNode(
    status.Self,
    true,
    configuredHostnames,
    pendingHostnames,
    pendingByHostname,
    status.User,
    normalizedOptions,
  );
  if (selfPeer) {
    byHostname.set(selfPeer.hostname, selfPeer);
  }

  for (const rawPeer of Object.values(status.Peer ?? {})) {
    const peer = normalizePeerNode(
      rawPeer,
      false,
      configuredHostnames,
      pendingHostnames,
      pendingByHostname,
      status.User,
      normalizedOptions,
    );
    if (!peer || byHostname.has(peer.hostname)) continue;
    byHostname.set(peer.hostname, peer);
  }

  return Array.from(byHostname.values()).sort((a, b) => {
    const rankDiff = peerSortRank(a) - peerSortRank(b);
    if (rankDiff !== 0) return rankDiff;
    return a.hostname.localeCompare(b.hostname);
  });
}

/**
 * Looks up backend-only LocalAPI peer metadata (including owner login/display name) for SSH probing.
 */
export async function lookupTailscalePeerMetadata(
  client: TailscaleLocalApiClient,
  hostname: string,
): Promise<TailscalePeerMetadata | null> {
  const target = validateMagicDnsHostname(hostname);
  const status = await client.queryJson<StatusWithPeersJson>('/localapi/v0/status');
  const nodes: RawStatusNode[] = [];
  if (status.Self) nodes.push(status.Self);
  if (status.Peer) nodes.push(...Object.values(status.Peer));

  for (const node of nodes) {
    if (!node.DNSName) continue;
    let normalized: string;
    try {
      normalized = validateMagicDnsHostname(node.DNSName);
    } catch {
      continue;
    }
    if (normalized !== target) continue;
    const owner = resolveStatusUser(status.User, node.UserID);
    return {
      os: typeof node.OS === 'string' && node.OS.trim() ? node.OS.trim() : 'unknown',
      online: Boolean(node.Online),
      tailscaleSsh: hasTailscaleSshHostKeys(node),
      ...(owner?.LoginName ? { ownerLogin: owner.LoginName } : {}),
      ...(owner?.DisplayName ? { ownerDisplayName: owner.DisplayName } : {}),
    };
  }
  return null;
}
