import { SecurityError } from '../errors.js';

const MAGICDNS_HOSTNAME_RE =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*\.ts\.net$/;

const SSH_USERNAME_RE = /^[a-zA-Z0-9._-]{1,64}$/;

/**
 * Normalizes and validates a Tailscale MagicDNS hostname (strips trailing dot, lowercases).
 */
export function validateMagicDnsHostname(raw: string): string {
  if (typeof raw !== 'string') {
    throw new SecurityError('INVALID_HOSTNAME', 'Hostname must be a string', 400);
  }
  const normalized = raw.trim().replace(/\.$/, '').toLowerCase();
  if (!normalized || normalized.length > 253 || !MAGICDNS_HOSTNAME_RE.test(normalized)) {
    throw new SecurityError(
      'INVALID_HOSTNAME',
      `Invalid MagicDNS hostname "${raw}" (expected e.g. node.tailnet-name.ts.net)`,
      400,
    );
  }
  return normalized;
}

/**
 * Validates an SSH login username against safe POSIX/OpenSSH characters.
 */
export function validateSshUsername(raw: string): string {
  if (typeof raw !== 'string') {
    throw new SecurityError('INVALID_SSH_USER', 'sshUser must be a string', 400);
  }
  const trimmed = raw.trim();
  if (!SSH_USERNAME_RE.test(trimmed)) {
    throw new SecurityError(
      'INVALID_SSH_USER',
      `Invalid sshUser "${raw}" (allowed: 1-64 chars of [a-zA-Z0-9._-])`,
      400,
    );
  }
  return trimmed;
}
