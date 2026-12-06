import { SecurityError, validateMagicDnsHostname } from '@tailnet-console/shared';
import { validateRemoteDeviceInput } from '../config/devices.js';
import { type BackendContext, type HttpRouter, readJsonBody, type RequestContext, sendJson } from '../router.js';
import { requireDevice, runAuditedControlOp } from './helpers.js';

function assertNotSelfEnrollment(
  ctx: BackendContext,
  reqCtx: RequestContext,
  targetHostname: string,
): void {
  if (ctx.authMode !== 'tailscale-whois') return;
  let callerHost: string;
  try {
    callerHost = validateMagicDnsHostname(reqCtx.identity.nodeName);
  } catch {
    throw new SecurityError(
      'AUTH_NODE_HOSTNAME_REQUIRED',
      'Tailscale WhoIs did not provide a valid MagicDNS node name for caller',
      403,
    );
  }
  if (callerHost === targetHostname) {
    throw new SecurityError(
      'SELF_APPROVAL_FORBIDDEN',
      'A device cannot add or modify its own inventory entry; manage it from the hub or another admin device',
      403,
    );
  }
}

export function registerDeviceRoutes(router: HttpRouter): void {
  router.add('GET', '/api/health', async (_ctx, reqCtx) => {
    sendJson(reqCtx.res, 200, { ok: true });
  });

  router.add('GET', '/api/whoami', async (_ctx, reqCtx) => {
    sendJson(reqCtx.res, 200, { identity: reqCtx.identity });
  });

  router.add('GET', '/api/devices', async (ctx, reqCtx) => {
    const devices = Array.from(ctx.inventory.devices.values());
    await ctx.audit.record({
      ts: new Date().toISOString(),
      requestId: reqCtx.requestId,
      actor: reqCtx.identity.loginName,
      actorNode: reqCtx.identity.nodeName,
      remoteIp: reqCtx.identity.remoteIp,
      device: '*',
      op: 'inventory',
      action: 'list-devices',
      target: '*',
      outcome: 'allow',
      statusCode: 200,
    });
    sendJson(reqCtx.res, 200, { devices });
  });

  router.add('GET', '/api/devices/:device', async (ctx, reqCtx) => {
    const device = requireDevice(ctx, reqCtx.params.device);
    sendJson(reqCtx.res, 200, { device });
  });

  router.add('POST', '/api/devices', async (ctx, reqCtx) => {
    const body = await readJsonBody(reqCtx.req);
    const rawHostname = typeof body.hostname === 'string' ? body.hostname : '';
    const device = await runAuditedControlOp(
      ctx,
      reqCtx,
      {
        device: rawHostname.trim() || '*',
        op: 'inventory',
        action: 'create-device',
        target: rawHostname.trim() || '*',
        statusCode: 201,
      },
      async () => {
        const validated = validateRemoteDeviceInput(
          rawHostname,
          body,
          ctx.inventory.defaults.sshPort,
        );
        assertNotSelfEnrollment(ctx, reqCtx, validated.hostname);
        const created = await ctx.inventoryStore.addRemoteDevice(validated);
        await ctx.registrationStore.delete(created.hostname);
        return created;
      },
    );
    sendJson(reqCtx.res, 201, { device });
  });

  router.add('PUT', '/api/devices/:device', async (ctx, reqCtx) => {
    const rawDevice = reqCtx.params.device ?? '';
    const body = await readJsonBody(reqCtx.req);
    const device = await runAuditedControlOp(
      ctx,
      reqCtx,
      {
        device: rawDevice.trim() || '*',
        op: 'inventory',
        action: 'update-device',
        target: rawDevice.trim() || '*',
        statusCode: 200,
      },
      async () => {
        const validated = validateRemoteDeviceInput(
          rawDevice,
          body,
          ctx.inventory.defaults.sshPort,
        );
        assertNotSelfEnrollment(ctx, reqCtx, validated.hostname);
        return ctx.inventoryStore.updateRemoteDevice(validated.hostname, validated);
      },
    );
    sendJson(reqCtx.res, 200, { device });
  });

  router.add('DELETE', '/api/devices/:device', async (ctx, reqCtx) => {
    const rawDevice = reqCtx.params.device ?? '';
    const deleted = await runAuditedControlOp(
      ctx,
      reqCtx,
      {
        device: rawDevice.trim() || '*',
        op: 'inventory',
        action: 'delete-device',
        target: rawDevice.trim() || '*',
        statusCode: 200,
      },
      async () => {
        const hostname = validateMagicDnsHostname(rawDevice);
        assertNotSelfEnrollment(ctx, reqCtx, hostname);
        await ctx.inventoryStore.deleteRemoteDevice(hostname);
        return hostname;
      },
    );
    sendJson(reqCtx.res, 200, { deleted });
  });
}
