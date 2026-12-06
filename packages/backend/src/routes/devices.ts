import { type HttpRouter, sendJson } from '../router.js';
import { requireDevice } from './helpers.js';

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
}
