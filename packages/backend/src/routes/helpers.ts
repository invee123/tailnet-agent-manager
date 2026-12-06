import {
  assertDeviceOpAllowed,
  type DeviceOp,
  type DeviceSummary,
  SecurityError,
  validateMagicDnsHostname,
} from '@tailnet-console/shared';
import type { BackendContext, RequestContext } from '../router.js';

export function requireDevice(ctx: BackendContext, rawName: string | undefined): DeviceSummary {
  const hostname = rawName?.trim() || '';
  const device = ctx.inventory.devices.get(hostname);
  if (!device) {
    throw new SecurityError('DEVICE_NOT_FOUND', `Unknown device "${hostname}"`, 404);
  }
  return device;
}

export function normalizeIdentityNode(nodeName: string): string | null {
  if (!nodeName.trim()) return null;
  try {
    return validateMagicDnsHostname(nodeName);
  } catch {
    return null;
  }
}

export function assertNotSelfTarget(
  ctx: BackendContext,
  reqCtx: RequestContext,
  targetHostname: string,
  message: string,
): void {
  if (ctx.authMode !== 'tailscale-whois') return;
  const callerHost = normalizeIdentityNode(reqCtx.identity.nodeName);
  if (!callerHost) {
    throw new SecurityError(
      'AUTH_NODE_HOSTNAME_REQUIRED',
      'Tailscale WhoIs did not provide a valid MagicDNS node name for caller',
      403,
    );
  }
  if (callerHost === targetHostname) {
    throw new SecurityError('SELF_APPROVAL_FORBIDDEN', message, 403);
  }
}

async function runAudited<T>(
  ctx: BackendContext,
  reqCtx: RequestContext,
  meta: {
    device: string;
    op: DeviceOp | 'inventory' | 'enrollment';
    action: string;
    target: string;
    statusCode?: number;
    getExitCode?: (result: T) => number | null | undefined;
    isDenyStatus: (statusCode: number) => boolean;
  },
  fn: () => Promise<T>,
): Promise<T> {
  const start = Date.now();
  try {
    const result = await fn();
    await ctx.audit.record({
      ts: new Date().toISOString(),
      requestId: reqCtx.requestId,
      actor: reqCtx.identity.loginName,
      actorNode: reqCtx.identity.nodeName,
      remoteIp: reqCtx.identity.remoteIp,
      device: meta.device,
      op: meta.op,
      action: meta.action,
      target: meta.target,
      outcome: 'allow',
      statusCode: meta.statusCode ?? 200,
      ...(meta.getExitCode ? { exitCode: meta.getExitCode(result) } : {}),
      durationMs: Date.now() - start,
    });
    return result;
  } catch (err) {
    const statusCode = err instanceof SecurityError ? err.statusCode : 500;
    const outcome = err instanceof SecurityError && meta.isDenyStatus(statusCode) ? 'deny' : 'error';
    await ctx.audit.record({
      ts: new Date().toISOString(),
      requestId: reqCtx.requestId,
      actor: reqCtx.identity.loginName,
      actorNode: reqCtx.identity.nodeName,
      remoteIp: reqCtx.identity.remoteIp,
      device: meta.device,
      op: meta.op,
      action: meta.action,
      target: meta.target,
      outcome,
      statusCode,
      durationMs: Date.now() - start,
      error: err instanceof Error ? err.message : String(err),
    });
    throw err;
  }
}

export function runAuditedDeviceOp<T>(
  ctx: BackendContext,
  reqCtx: RequestContext,
  meta: {
    device: DeviceSummary;
    op: DeviceOp;
    action: string;
    target: string;
    getExitCode?: (result: T) => number | null | undefined;
  },
  fn: () => Promise<T>,
): Promise<T> {
  return runAudited(
    ctx,
    reqCtx,
    {
      device: meta.device.hostname,
      op: meta.op,
      action: meta.action,
      target: meta.target,
      getExitCode: meta.getExitCode,
      isDenyStatus: (code) => code === 400 || code === 401 || code === 403,
    },
    async () => {
      assertDeviceOpAllowed(meta.device, meta.op);
      return fn();
    },
  );
}

export function runAuditedControlOp<T>(
  ctx: BackendContext,
  reqCtx: RequestContext,
  meta: {
    device: string;
    op: 'inventory' | 'enrollment';
    action: string;
    target: string;
    statusCode?: number;
  },
  fn: () => Promise<T>,
): Promise<T> {
  return runAudited(
    ctx,
    reqCtx,
    {
      ...meta,
      isDenyStatus: (code) => code >= 400 && code < 500,
    },
    fn,
  );
}
