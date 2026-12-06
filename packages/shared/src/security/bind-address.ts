import { SecurityError } from '../errors.js';

const WILDCARD_HOSTS = new Set(['0.0.0.0', '::', '::0', '0:0:0:0:0:0:0:0', '::ffff:0.0.0.0', '*']);
const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', '0:0:0:0:0:0:0:1', '::ffff:127.0.0.1', 'localhost']);

function stripBrackets(host: string): string {
  const trimmed = host.trim();
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

export function isTailscaleIp(ip: string): boolean {
  const cleaned = stripBrackets(ip).toLowerCase();

  // Tailscale IPv4 CGNAT range: 100.64.0.0/10 (100.64.0.0 - 100.127.255.255)
  const ipv4Parts = cleaned.split('.');
  if (ipv4Parts.length === 4 && ipv4Parts.every((p) => /^\d{1,3}$/.test(p))) {
    const octets = ipv4Parts.map((p) => Number(p));
    if (octets.every((n) => n >= 0 && n <= 255)) {
      return octets[0] === 100 && (octets[1] ?? -1) >= 64 && (octets[1] ?? 256) <= 127;
    }
  }

  // Tailscale IPv6 ULA prefix: fd7a:115c:a1e0::/48
  if (cleaned.startsWith('fd7a:115c:a1e0:') && /^[0-9a-f:]+$/.test(cleaned)) {
    return true;
  }

  return false;
}

export function isLoopbackIp(ip: string): boolean {
  return LOOPBACK_HOSTS.has(stripBrackets(ip).toLowerCase());
}

export function validateBindAddress(
  host: string,
  options: { allowLoopback: boolean },
): string {
  const cleaned = stripBrackets(host);
  const lower = cleaned.toLowerCase();

  if (!cleaned) {
    throw new SecurityError('BIND_EMPTY', 'Bind address must not be empty', 500);
  }
  if (WILDCARD_HOSTS.has(lower)) {
    throw new SecurityError(
      'BIND_WILDCARD_FORBIDDEN',
      `Refusing to bind to wildcard address "${cleaned}" — bind to the Tailscale interface only`,
      500,
    );
  }
  if (isTailscaleIp(cleaned)) {
    return cleaned;
  }
  if (isLoopbackIp(cleaned)) {
    if (options.allowLoopback) {
      return cleaned;
    }
    throw new SecurityError(
      'BIND_LOOPBACK_DISABLED',
      `Loopback bind address "${cleaned}" is only allowed when TAILNET_CONSOLE_AUTH_MODE=local-dev`,
      500,
    );
  }

  throw new SecurityError(
    'BIND_NON_TAILNET_FORBIDDEN',
    `Refusing to bind to non-Tailscale address "${cleaned}" (expected 100.64.0.0/10 or fd7a:115c:a1e0::/48)`,
    500,
  );
}
