import crypto from 'node:crypto';
import http from 'node:http';
import { SecurityError, type TailscaleIdentity } from '@tailnet-console/shared';
import type { AuditLogger } from './audit/audit-logger.js';
import { assertContentType } from './auth/request-guard.js';
import type { TailscaleLocalApiClient, TailscaleAuthenticator } from './auth/tailscale-whois.js';
import type { DevicesInventory } from './config/devices.js';
import type { AuthMode } from './config/env.js';
import type { InventoryStore } from './config/inventory-store.js';
import type { RegistrationStore } from './config/registration-store.js';
import type { SshTransport } from './ssh/transport.js';

export interface BackendContext {
  authMode: AuthMode;
  boundHost: string;
  inventory: DevicesInventory;
  inventoryStore: InventoryStore;
  registrationStore: RegistrationStore;
  authenticator: TailscaleAuthenticator;
  localApiClient: TailscaleLocalApiClient;
  allowPeerDiscovery: boolean;
  sshPrivateKeyPath?: string;
  transport: SshTransport;
  audit: AuditLogger;
  frontendDistDir: string;
}

export interface RequestContext {
  req: http.IncomingMessage;
  res: http.ServerResponse;
  url: URL;
  params: Record<string, string>;
  requestId: string;
  identity: TailscaleIdentity;
}

export type RouteHandler = (ctx: BackendContext, reqCtx: RequestContext) => Promise<void>;

interface CompiledRoute {
  method: string;
  regex: RegExp;
  paramNames: string[];
  handler: RouteHandler;
}

export class HttpRouter {
  private readonly routes: CompiledRoute[] = [];

  add(method: string, pattern: string, handler: RouteHandler): void {
    const paramNames: string[] = [];
    const regexStr = pattern
      .split('/')
      .map((segment) => {
        if (segment.startsWith(':')) {
          paramNames.push(segment.slice(1));
          return '([^/]+)';
        }
        return segment.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      })
      .join('/');
    this.routes.push({
      method: method.toUpperCase(),
      regex: new RegExp(`^${regexStr}$`),
      paramNames,
      handler,
    });
  }

  match(method: string, pathname: string): { handler: RouteHandler; params: Record<string, string> } | null {
    const upper = method.toUpperCase();
    for (const route of this.routes) {
      if (route.method !== upper) continue;
      const m = route.regex.exec(pathname);
      if (!m) continue;
      const params: Record<string, string> = {};
      try {
        route.paramNames.forEach((name, idx) => {
          params[name] = decodeURIComponent(m[idx + 1] ?? '');
        });
      } catch (err) {
        if (err instanceof URIError) {
          throw new SecurityError('INVALID_URI', 'Malformed percent-encoding in request path', 400);
        }
        throw err;
      }
      return { handler: route.handler, params };
    }
    return null;
  }
}

export function sendJson(res: http.ServerResponse, statusCode: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
  });
  res.end(payload);
}

export function sendError(res: http.ServerResponse, err: unknown, requestId: string): void {
  if (err instanceof SecurityError) {
    sendJson(res, err.statusCode, {
      error: { code: err.code, message: err.message, requestId },
    });
    return;
  }
  console.error('[tailnet-console] internal error:', requestId, err);
  sendJson(res, 500, {
    error: { code: 'INTERNAL_ERROR', message: 'Internal server error', requestId },
  });
}

export async function readRawBody(req: http.IncomingMessage, maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      throw new SecurityError('BODY_TOO_LARGE', `Request body exceeds ${maxBytes} bytes limit`, 413);
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

export async function readJsonBody<T extends Record<string, unknown>>(
  req: http.IncomingMessage,
  maxBytes = 1024 * 1024,
): Promise<T> {
  assertContentType(req, 'application/json');
  const raw = await readRawBody(req, maxBytes);
  const text = raw.toString('utf8').trim();
  if (!text) {
    return {} as T;
  }
  try {
    const parsed = JSON.parse(text) as unknown;
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new SecurityError('INVALID_JSON', 'Request body must be a JSON object', 400);
    }
    return parsed as T;
  } catch (err) {
    if (err instanceof SecurityError) throw err;
    throw new SecurityError('INVALID_JSON', 'Malformed JSON request body', 400);
  }
}

export function createRequestId(): string {
  return crypto.randomUUID();
}
