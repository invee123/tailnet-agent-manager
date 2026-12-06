import type http from 'node:http';
import os from 'node:os';
import {
  isLoopbackIp,
  isTailscaleIp,
  SecurityError,
  type TailscaleIdentity,
} from '@tailnet-console/shared';
import type { AuthPolicyConfig } from '../config/devices.js';
import type { AuthMode } from '../config/env.js';
import {
  createLocalApiConfigFromEnv,
  TailscaleLocalApiClient,
  type TailscaleLocalApiConfig,
} from './localapi-client.js';

export { createLocalApiConfigFromEnv, TailscaleLocalApiClient, type TailscaleLocalApiConfig };

interface WhoIsResponseJson {
  Node?: {
    Name?: string;
    StableID?: string;
    Tags?: string[];
  };
  UserProfile?: {
    LoginName?: string;
    DisplayName?: string;
  };
}

interface StatusResponseJson {
  Self?: {
    TailscaleIPs?: string[];
    DNSName?: string;
  };
}

export function normalizeSocketIp(rawIp: string | undefined): string {
  if (!rawIp) return '';
  return rawIp.startsWith('::ffff:') ? rawIp.slice(7) : rawIp;
}

function toLocalApiClient(
  localApi: TailscaleLocalApiConfig | TailscaleLocalApiClient | string,
): TailscaleLocalApiClient {
  if (localApi instanceof TailscaleLocalApiClient) {
    return localApi;
  }
  if (typeof localApi === 'string') {
    return new TailscaleLocalApiClient({ mode: 'unix', socketPath: localApi });
  }
  return new TailscaleLocalApiClient(localApi);
}

function findTailscaleIpFromInterfaces(
  getInterfaces: () => NodeJS.Dict<os.NetworkInterfaceInfo[]>,
): string | null {
  const candidates: string[] = [];
  const ifaces = getInterfaces();
  for (const entries of Object.values(ifaces)) {
    if (!entries) continue;
    for (const entry of entries) {
      if (entry.internal) continue;
      if (isTailscaleIp(entry.address)) {
        candidates.push(entry.address);
      }
    }
  }
  const ipv4 = candidates.find((ip) => !ip.includes(':'));
  return ipv4 ?? candidates[0] ?? null;
}

export async function discoverLocalTailscaleIp(
  localApi: TailscaleLocalApiConfig | TailscaleLocalApiClient | string,
  options?: { networkInterfaces?: () => NodeJS.Dict<os.NetworkInterfaceInfo[]> },
): Promise<string | null> {
  const client = toLocalApiClient(localApi);
  try {
    const status = await client.queryJson<StatusResponseJson>('/localapi/v0/status');
    const ips = status.Self?.TailscaleIPs ?? [];
    const ipv4 = ips.find((ip) => isTailscaleIp(ip) && !ip.includes(':'));
    const found = ipv4 ?? ips.find((ip) => isTailscaleIp(ip));
    if (found) {
      return found;
    }
  } catch {
    // Fall back to scanning local network interfaces (e.g. utun*).
  }

  return findTailscaleIpFromInterfaces(options?.networkInterfaces ?? os.networkInterfaces);
}

export class TailscaleAuthenticator {
  private readonly client: TailscaleLocalApiClient;

  constructor(
    private readonly authMode: AuthMode,
    localApi: TailscaleLocalApiConfig | TailscaleLocalApiClient | string,
    private readonly policy: AuthPolicyConfig,
  ) {
    this.client = toLocalApiClient(localApi);
  }

  async authenticate(req: http.IncomingMessage): Promise<TailscaleIdentity> {
    const remoteIp = normalizeSocketIp(req.socket.remoteAddress);
    const remotePort = req.socket.remotePort;

    if (this.authMode === 'local-dev') {
      if (!isLoopbackIp(remoteIp)) {
        throw new SecurityError(
          'AUTH_LOCAL_DEV_LOOPBACK_ONLY',
          `local-dev auth mode only permits loopback callers (got "${remoteIp || 'unknown'}")`,
          403,
        );
      }
      return {
        loginName: 'local-dev@localhost',
        displayName: 'Local Dev User',
        nodeName: 'localhost',
        nodeId: 'local-dev',
        tags: [],
        remoteIp,
        authMode: 'local-dev',
      };
    }

    if (!isTailscaleIp(remoteIp) || !remotePort) {
      throw new SecurityError(
        'AUTH_NON_TAILNET_CALLER',
        `Refusing request from non-Tailscale address "${remoteIp || 'unknown'}"`,
        403,
      );
    }

    const peerAddr = remoteIp.includes(':') ? `[${remoteIp}]:${remotePort}` : `${remoteIp}:${remotePort}`;
    let whois: WhoIsResponseJson;
    try {
      whois = await this.client.queryJson<WhoIsResponseJson>(
        `/localapi/v0/whois?addr=${encodeURIComponent(peerAddr)}`,
      );
    } catch (err) {
      throw new SecurityError(
        'AUTH_WHOIS_FAILED',
        `Tailscale LocalAPI WhoIs failed: ${(err as Error).message}`,
        401,
      );
    }

    const loginName = whois.UserProfile?.LoginName?.trim() || '';
    const displayName = whois.UserProfile?.DisplayName?.trim() || loginName;
    const nodeName = whois.Node?.Name?.trim().replace(/\.$/, '').toLowerCase() || '';
    const nodeId = whois.Node?.StableID || '';
    const tags = Array.isArray(whois.Node?.Tags) ? whois.Node.Tags : [];

    if (!loginName && tags.length === 0) {
      throw new SecurityError('AUTH_IDENTITY_EMPTY', 'Tailscale WhoIs returned no user or tag identity', 401);
    }

    const allowedNodes = this.policy.allowedNodes ?? [];
    if (
      this.policy.allowedUsers.length === 0 &&
      this.policy.allowedTags.length === 0 &&
      allowedNodes.length === 0 &&
      !this.policy.allowAllTailnetUsers
    ) {
      throw new SecurityError(
        'AUTH_POLICY_EMPTY',
        'No auth.allowedUsers, auth.allowedTags, or auth.allowedNodes configured in devices.yaml; configure an allowlist or explicitly set auth.allowAllTailnetUsers: true',
        403,
      );
    }

    if (this.policy.allowedUsers.length > 0 && !this.policy.allowedUsers.includes(loginName)) {
      throw new SecurityError(
        'AUTH_USER_NOT_ALLOWED',
        `Tailscale user "${loginName || 'tagged-node'}" is not in auth.allowedUsers`,
        403,
      );
    }

    if (
      this.policy.allowedTags.length > 0 &&
      !tags.some((tag) => this.policy.allowedTags.includes(tag))
    ) {
      throw new SecurityError(
        'AUTH_TAG_NOT_ALLOWED',
        `Caller node "${nodeName || remoteIp}" lacks required tag from auth.allowedTags`,
        403,
      );
    }

    if (allowedNodes.length > 0 && (!nodeName || !allowedNodes.includes(nodeName))) {
      throw new SecurityError(
        'AUTH_NODE_NOT_ALLOWED',
        `Caller node "${nodeName || remoteIp}" is not in auth.allowedNodes`,
        403,
      );
    }

    return {
      loginName: loginName || tags.join(','),
      displayName: displayName || nodeName || remoteIp,
      nodeName,
      nodeId,
      tags,
      remoteIp,
      authMode: 'tailscale-whois',
    };
  }
}
