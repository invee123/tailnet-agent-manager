import type http from 'node:http';
import { isLoopbackIp, SecurityError } from '@tailnet-console/shared';
import type { AuthMode } from '../config/env.js';

const ALLOWED_FETCH_SITES = new Set(['same-origin', 'none']);

function normalizeHostValue(rawHost: string): string {
  const trimmed = rawHost.trim().toLowerCase();
  if (!trimmed || /[\s/\\@#]/.test(trimmed)) {
    throw new SecurityError('INVALID_HOST', 'Malformed Host header', 400);
  }
  return trimmed;
}

/**
 * Extracts the lowercase hostname (without port or IPv6 brackets) from an HTTP Host header.
 */
export function parseHostHeaderHostname(hostHeader: string): string {
  const normalized = normalizeHostValue(hostHeader);

  if (normalized.startsWith('[')) {
    const closeIdx = normalized.indexOf(']');
    if (closeIdx <= 1) {
      throw new SecurityError('INVALID_HOST', 'Malformed IPv6 Host header', 400);
    }
    const inner = normalized.slice(1, closeIdx);
    const rest = normalized.slice(closeIdx + 1);
    if (rest && !/^:\d{1,5}$/.test(rest)) {
      throw new SecurityError('INVALID_HOST', 'Malformed port in IPv6 Host header', 400);
    }
    return inner;
  }

  const colonIdx = normalized.indexOf(':');
  if (colonIdx !== -1) {
    const portPart = normalized.slice(colonIdx + 1);
    if (!/^\d{1,5}$/.test(portPart)) {
      throw new SecurityError('INVALID_HOST', 'Malformed port in Host header', 400);
    }
    const hostOnly = normalized.slice(0, colonIdx);
    if (!hostOnly) {
      throw new SecurityError('INVALID_HOST', 'Empty hostname in Host header', 400);
    }
    return hostOnly;
  }

  return normalized;
}

/**
 * MagicDNS names of `transport: local` inventory entries — the hub's own names.
 */
export function collectLocalHubHostnames(
  devices: Iterable<{ hostname: string; transport: string }>,
): string[] {
  const names: string[] = [];
  for (const device of devices) {
    if (device.transport === 'local') names.push(device.hostname.trim().toLowerCase());
  }
  return names;
}

/**
 * Validates the HTTP Host header against the bound address or this hub's own
 * MagicDNS name. Accepting any `.ts.net` name would let a rebinding attacker
 * through. Loopback is allowed only in local-dev mode.
 */
export function validateHostHeader(
  req: http.IncomingMessage,
  opts: { boundHost: string; authMode: AuthMode; allowedHostnames?: readonly string[] },
): string {
  const rawHost = req.headers.host;
  if (typeof rawHost !== 'string' || !rawHost.trim()) {
    throw new SecurityError('INVALID_HOST', 'Missing Host header', 400);
  }

  const normalizedHostHeader = normalizeHostValue(rawHost);
  const hostname = parseHostHeaderHostname(normalizedHostHeader);
  const boundLower = opts.boundHost.trim().toLowerCase();
  const allowedNames = new Set(
    (opts.allowedHostnames ?? []).map((name) => name.trim().toLowerCase()),
  );

  const allowed =
    hostname === boundLower ||
    allowedNames.has(hostname) ||
    (opts.authMode === 'local-dev' && isLoopbackIp(hostname));

  if (!allowed) {
    throw new SecurityError(
      'HOST_NOT_ALLOWED',
      `Host "${hostname}" is not permitted for this Tailnet Console instance`,
      403,
    );
  }

  return normalizedHostHeader;
}

function stripDefaultPort(hostHeader: string, protocol: string): string {
  if (protocol === 'http:' && hostHeader.endsWith(':80')) {
    return hostHeader.slice(0, -3);
  }
  if (protocol === 'https:' && hostHeader.endsWith(':443')) {
    return hostHeader.slice(0, -4);
  }
  return hostHeader;
}

function isSafeTopLevelNavigation(
  req: http.IncomingMessage,
  opts: { isWebSocket?: boolean; isApi?: boolean },
): boolean {
  if (opts.isApi || opts.isWebSocket) {
    return false;
  }
  if ((req.method ?? 'GET').toUpperCase() !== 'GET') {
    return false;
  }
  const fetchMode =
    typeof req.headers['sec-fetch-mode'] === 'string'
      ? req.headers['sec-fetch-mode'].trim().toLowerCase()
      : '';
  const fetchDest =
    typeof req.headers['sec-fetch-dest'] === 'string'
      ? req.headers['sec-fetch-dest'].trim().toLowerCase()
      : '';
  return fetchMode === 'navigate' && fetchDest === 'document';
}

/**
 * Validates Sec-Fetch-Site and Origin headers on HTTP and WebSocket requests
 * to prevent Cross-Site Request Forgery (CSRF) and Cross-Site WebSocket Hijacking (CSWSH).
 */
export function validateRequestOrigin(
  req: http.IncomingMessage,
  normalizedHostHeader: string,
  opts: { isWebSocket?: boolean; isApi?: boolean } = {},
): void {
  const rawFetchSite = req.headers['sec-fetch-site'];
  if (typeof rawFetchSite === 'string' && rawFetchSite.trim()) {
    const site = rawFetchSite.trim().toLowerCase();
    if (!ALLOWED_FETCH_SITES.has(site) && !isSafeTopLevelNavigation(req, opts)) {
      throw new SecurityError(
        'CSRF_CROSS_SITE_FORBIDDEN',
        `Cross-site request blocked (Sec-Fetch-Site: ${site})`,
        403,
      );
    }
  }

  const rawOrigin = req.headers.origin;
  if (rawOrigin === undefined) {
    return;
  }
  if (typeof rawOrigin !== 'string' || !rawOrigin.trim() || rawOrigin.trim().toLowerCase() === 'null') {
    throw new SecurityError('CSRF_ORIGIN_FORBIDDEN', 'Invalid or null Origin header', 403);
  }

  let originUrl: URL;
  try {
    originUrl = new URL(rawOrigin.trim());
  } catch {
    throw new SecurityError('CSRF_ORIGIN_FORBIDDEN', 'Malformed Origin header', 403);
  }

  if (originUrl.protocol !== 'http:' && originUrl.protocol !== 'https:') {
    throw new SecurityError('CSRF_ORIGIN_FORBIDDEN', 'Unsupported Origin protocol', 403);
  }

  const expectedHost = stripDefaultPort(normalizedHostHeader, originUrl.protocol);
  if (originUrl.host.toLowerCase() !== expectedHost) {
    throw new SecurityError(
      'CSRF_ORIGIN_FORBIDDEN',
      `Origin "${originUrl.origin}" does not match Host "${normalizedHostHeader}"`,
      403,
    );
  }
}

/**
 * Enforces an exact expected media type on request bodies so CORS simple requests
 * (e.g., text/plain or application/x-www-form-urlencoded) are rejected with 415.
 */
export function assertContentType(
  req: http.IncomingMessage,
  expectedMediaType: 'application/json' | 'application/octet-stream',
): void {
  const raw = req.headers['content-type'];
  const mediaType = typeof raw === 'string' ? raw.split(';')[0]?.trim().toLowerCase() ?? '' : '';
  if (mediaType !== expectedMediaType) {
    throw new SecurityError(
      'UNSUPPORTED_MEDIA_TYPE',
      `Content-Type must be ${expectedMediaType}`,
      415,
    );
  }
}
