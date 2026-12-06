import { type TailscalePeerInfo, validateMagicDnsHostname } from '@tailnet-console/shared';
import type { TailscaleLocalApiClient } from './localapi-client.js';

interface RawStatusNode {
  HostName?: string;
  DNSName?: string;
  OS?: string;
  TailscaleIPs?: string[];
  Online?: boolean;
  Tags?: string[];
}

interface StatusWithPeersJson {
  Self?: RawStatusNode;
  Peer?: Record<string, RawStatusNode>;
}

function normalizePeerNode(
  node: RawStatusNode | undefined,
  isSelf: boolean,
  configuredHostnames: ReadonlySet<string>,
  pendingHostnames: ReadonlySet<string>,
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

  return {
    hostname,
    hostNameLabel: typeof node.HostName === 'string' && node.HostName.trim() ? node.HostName.trim() : hostname,
    os: typeof node.OS === 'string' && node.OS.trim() ? node.OS.trim() : 'unknown',
    tailscaleIps,
    online: Boolean(node.Online),
    tags,
    isSelf,
    configured: configuredHostnames.has(hostname),
    pending: pendingHostnames.has(hostname),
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
): Promise<TailscalePeerInfo[]> {
  const status = await client.queryJson<StatusWithPeersJson>('/localapi/v0/status');
  const byHostname = new Map<string, TailscalePeerInfo>();

  const selfPeer = normalizePeerNode(status.Self, true, configuredHostnames, pendingHostnames);
  if (selfPeer) {
    byHostname.set(selfPeer.hostname, selfPeer);
  }

  for (const rawPeer of Object.values(status.Peer ?? {})) {
    const peer = normalizePeerNode(rawPeer, false, configuredHostnames, pendingHostnames);
    if (!peer || byHostname.has(peer.hostname)) continue;
    byHostname.set(peer.hostname, peer);
  }

  return Array.from(byHostname.values()).sort((a, b) => {
    const rankDiff = peerSortRank(a) - peerSortRank(b);
    if (rankDiff !== 0) return rankDiff;
    return a.hostname.localeCompare(b.hostname);
  });
}
