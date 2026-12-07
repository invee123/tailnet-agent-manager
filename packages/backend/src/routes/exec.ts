import {
  assertCommandAllowed,
  type ExecRequest,
  SecurityError,
  validateArgv,
  validateRemotePath,
} from '@tailnet-console/shared';
import { type HttpRouter, readJsonBody, sendJson } from '../router.js';
import { requireDevice, runAuditedDeviceOp } from './helpers.js';

const MAX_EXEC_TIMEOUT_MS = 120_000;

export function registerExecRoutes(router: HttpRouter): void {
  router.add('POST', '/api/devices/:device/exec', async (ctx, reqCtx) => {
    const device = requireDevice(ctx, reqCtx.params.device);
    const body = await readJsonBody<Partial<ExecRequest>>(reqCtx.req);

    const rawTarget = Array.isArray(body.argv) ? String(body.argv[0] ?? '') : '';
    const result = await runAuditedDeviceOp(
      ctx,
      reqCtx,
      {
        device,
        op: 'exec',
        action: 'run-command',
        target: rawTarget || '<invalid>',
        getExitCode: (r) => r.exitCode,
      },
      async () => {
        const argv = validateArgv(body.argv);
        assertCommandAllowed(device, argv[0]!);
        const cwd =
          body.cwd !== undefined
            ? validateRemotePath(body.cwd, device.allowedRoots)
            : undefined;
        let timeoutMs = ctx.inventory.defaults.commandTimeoutMs;
        if (body.timeoutMs !== undefined) {
          if (typeof body.timeoutMs !== 'number' || !Number.isFinite(body.timeoutMs) || body.timeoutMs <= 0) {
            throw new SecurityError('INVALID_TIMEOUT', 'timeoutMs must be a positive number', 400);
          }
          timeoutMs = Math.min(Math.trunc(body.timeoutMs), MAX_EXEC_TIMEOUT_MS);
        }
        return ctx.transport.exec(device, argv, { cwd, timeoutMs });
      },
    );

    sendJson(reqCtx.res, 200, result);
  });
}
