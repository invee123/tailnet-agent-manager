import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import {
  isTailscaleIp,
  SecurityError,
  validateMagicDnsHostname,
} from '@tailnet-console/shared';

/**
 * Extracts Tailscale SSH_HostKeys for a normalized MagicDNS hostname from /localapi/v0/status JSON.
 */
export function extractPeerSshHostKeys(statusJson: unknown, hostname: string): string[] {
  if (!statusJson || typeof statusJson !== 'object') return [];
  const target = validateMagicDnsHostname(hostname);
  const status = statusJson as {
    Self?: { DNSName?: unknown; SSH_HostKeys?: unknown; sshHostKeys?: unknown };
    Peer?: Record<string, { DNSName?: unknown; SSH_HostKeys?: unknown; sshHostKeys?: unknown }>;
  };

  const candidates: Array<{ DNSName?: unknown; SSH_HostKeys?: unknown; sshHostKeys?: unknown }> = [];
  if (status.Self) candidates.push(status.Self);
  if (status.Peer && typeof status.Peer === 'object') {
    candidates.push(...Object.values(status.Peer));
  }

  for (const node of candidates) {
    if (typeof node.DNSName !== 'string') continue;
    let nodeHost: string;
    try {
      nodeHost = validateMagicDnsHostname(node.DNSName);
    } catch {
      continue;
    }
    if (nodeHost !== target) continue;
    // LocalAPI JSON tag is `sshHostKeys` (Go field SSH_HostKeys). Accept both.
    const rawKeys = Array.isArray(node.sshHostKeys)
      ? node.sshHostKeys
      : Array.isArray(node.SSH_HostKeys)
        ? node.SSH_HostKeys
        : undefined;
    if (!rawKeys) return [];
    return rawKeys.filter((k): k is string => typeof k === 'string' && k.trim().length > 0);
  }
  return [];
}

/**
 * Verifies a SHA-256 hex host key digest provided by ssh2 against OpenSSH public key lines.
 */
export function verifyHostKeySha256(
  hashedKeyHex: string,
  openSshHostKeys: readonly string[],
): boolean {
  const normalizedHex = hashedKeyHex.trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(normalizedHex)) {
    return false;
  }
  const presentedBuf = Buffer.from(normalizedHex, 'hex');

  for (const line of openSshHostKeys) {
    const parts = line.trim().split(/\s+/);
    const keyBase64 = parts[1];
    if (!keyBase64) continue;
    let blob: Buffer;
    try {
      blob = Buffer.from(keyBase64, 'base64');
    } catch {
      continue;
    }
    if (blob.length === 0) continue;
    const expectedDigest = crypto.createHash('sha256').update(blob).digest();
    if (
      expectedDigest.length === presentedBuf.length &&
      crypto.timingSafeEqual(expectedDigest, presentedBuf)
    ) {
      return true;
    }
  }
  return false;
}

export async function defaultResolveTailscaleHostIp(hostname: string): Promise<string> {
  const results = await dns.lookup(hostname, { all: true });
  const tailscaleAddrs = results.map((r) => r.address).filter((ip) => isTailscaleIp(ip));
  const ipv4 = tailscaleAddrs.find((ip) => !ip.includes(':'));
  const chosen = ipv4 ?? tailscaleAddrs[0];
  if (!chosen) {
    throw new SecurityError(
      'SSH_NON_TAILNET_TARGET',
      `Refusing SSH connection to non-Tailscale IP for "${hostname}"`,
      403,
    );
  }
  return chosen;
}
