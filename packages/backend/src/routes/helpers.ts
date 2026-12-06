import {
  assertDeviceOpAllowed,
  type DeviceOp,
  type DeviceSummary,
  SecurityError,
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

export async function runAuditedDeviceOp<T>(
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
  const start = Date.now();
  try {
    assertDeviceOpAllowed(meta.device, meta.op);
    const result = await fn();
    await ctx.audit.record({
      ts: new Date().toISOString(),
      requestId: reqCtx.requestId,
      actor: reqCtx.identity.loginName,
      actorNode: reqCtx.identity.nodeName,
      remoteIp: reqCtx.identity.remoteIp,
      device: meta.device.hostname,
      op: meta.op,
      action: meta.action,
      target: meta.target,
      outcome: 'allow',
      statusCode: 200,
      exitCode: meta.getExitCode?.(result),
      durationMs: Date.now() - start,
    });
    return result;
  } catch (err) {
    const statusCode = err instanceof SecurityError ? err.statusCode : 500;
    const outcome = err instanceof SecurityError && (statusCode === 401 || statusCode === 403 || statusCode === 400)
      ? 'deny'
      : 'error';
    await ctx.audit.record({
      ts: new Date().toISOString(),
      requestId: reqCtx.requestId,
      actor: reqCtx.identity.loginName,
      actorNode: reqCtx.identity.nodeName,
      remoteIp: reqCtx.identity.remoteIp,
      device: meta.device.hostname,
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

export async function runAuditedControlOp<T>(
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
      durationMs: Date.now() - start,
    });
    return result;
  } catch (err) {
    const statusCode = err instanceof SecurityError ? err.statusCode : 500;
    const outcome =
      err instanceof SecurityError && statusCode >= 400 && statusCode < 500 ? 'deny' : 'error';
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
