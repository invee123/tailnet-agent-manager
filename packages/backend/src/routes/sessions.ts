import {
  resolveDeviceSessionMode,
  type SessionStartRequest,
  validateRemotePath,
  validateSessionName,
} from '@tailnet-console/shared';
import { type HttpRouter, readJsonBody, sendJson } from '../router.js';
import { requireDevice, runAuditedDeviceOp } from './helpers.js';

export function registerSessionRoutes(router: HttpRouter): void {
  router.add('GET', '/api/devices/:device/sessions', async (ctx, reqCtx) => {
    const device = requireDevice(ctx, reqCtx.params.device);
    const sessions = await runAuditedDeviceOp(
      ctx,
      reqCtx,
      { device, op: 'sessions', action: 'list-sessions', target: '*' },
      () => ctx.transport.listSessions(device),
    );
    sendJson(reqCtx.res, 200, {
      device: device.hostname,
      sessionMode: resolveDeviceSessionMode(device),
      sessions,
    });
  });

  router.add('POST', '/api/devices/:device/sessions', async (ctx, reqCtx) => {
    const device = requireDevice(ctx, reqCtx.params.device);
    const body = await readJsonBody<Partial<SessionStartRequest>>(reqCtx.req);
    const rawName = typeof body.name === 'string' ? body.name : '';

    const result = await runAuditedDeviceOp(
      ctx,
      reqCtx,
      { device, op: 'sessions', action: 'start-session', target: rawName || '<invalid>' },
      async () => {
        const session = validateSessionName(body.name);
        const cwd =
          body.cwd !== undefined
            ? validateRemotePath(body.cwd, device.allowedRoots)
            : undefined;
        await ctx.transport.startSession(device, session, cwd);
        return {
          device: device.hostname,
          session,
          wsPath: `/api/devices/${encodeURIComponent(device.hostname)}/sessions/${encodeURIComponent(session)}/ws`,
        };
      },
    );

    sendJson(reqCtx.res, 200, result);
  });

  router.add('DELETE', '/api/devices/:device/sessions/:session', async (ctx, reqCtx) => {
    const device = requireDevice(ctx, reqCtx.params.device);
    const rawSession = reqCtx.params.session ?? '';
    await runAuditedDeviceOp(
      ctx,
      reqCtx,
      { device, op: 'sessions', action: 'kill-session', target: rawSession || '<invalid>' },
      async () => {
        const session = validateSessionName(rawSession);
        await ctx.transport.killSession(device, session);
      },
    );
    sendJson(reqCtx.res, 200, { device: device.hostname, session: rawSession, killed: true });
  });
}
