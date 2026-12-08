import {
  type DeviceSessionMode,
  type DeviceSummary,
  SecurityError,
  type SshProbeResult,
  validateMagicDnsHostname,
  validateSshUsername,
} from '@tailnet-console/shared';
import { normalizeOsKey } from '../auth/tailscale-peers.js';
import {
  parseValidatedPort,
  parseValidatedRoots,
  parseValidatedSessionMode,
} from '../config/devices.js';
import { type BackendContext, readJsonBody, type RequestContext, sendJson } from '../router.js';
import { assertNotSelfTarget } from './helpers.js';

export async function handleRegistrationProbe(
  ctx: BackendContext,
  reqCtx: RequestContext,
): Promise<void> {
  const rawHost = reqCtx.params.hostname ?? '';
  const body = await readJsonBody(reqCtx.req);
  const start = Date.now();
  const auditTarget = rawHost.trim() || '*';

  let hostname: string;
  let sshUser: string;
  let sshPort: number;
  let checkedRoots: string[];
  let checkTmux: boolean;
  let sessionMode: DeviceSessionMode;

  try {
    hostname = validateMagicDnsHostname(rawHost);
    assertNotSelfTarget(
      ctx,
      reqCtx,
      hostname,
      'A device cannot probe its own registration; test it from the hub or another admin device',
    );

    const pending = ctx.registrationStore.get(hostname);
    if (!pending) {
      throw new SecurityError(
        'REGISTRATION_NOT_FOUND',
        `No pending registration found for "${hostname}"`,
        404,
      );
    }

    const rawUser = body.sshUser ?? pending.sshUser;
    if (typeof rawUser !== 'string') {
      throw new SecurityError('INVALID_SSH_USER', 'sshUser must be a string', 400);
    }
    sshUser = validateSshUsername(rawUser);
    sshPort = parseValidatedPort(
      body.sshPort ?? pending.sshPort,
      ctx.inventory.defaults.sshPort,
      'INVALID_REGISTRATION_INPUT',
    );
    checkedRoots = parseValidatedRoots(
      body.allowedRoots ?? pending.suggestedRoots,
      'suggestedRoots',
      'INVALID_REGISTRATION_INPUT',
    );
    if (body.checkTmux !== undefined && typeof body.checkTmux !== 'boolean') {
      throw new SecurityError('INVALID_REGISTRATION_INPUT', 'checkTmux must be a boolean', 400);
    }
    checkTmux = body.checkTmux ?? pending.suggestedOps.includes('sessions');
    sessionMode =
      parseValidatedSessionMode(
        body.sessionMode,
        'sessionMode',
        'INVALID_REGISTRATION_INPUT',
      ) ??
      pending.sessionMode ??
      (normalizeOsKey(pending.os ?? '') === 'windows' ? 'powershell' : 'tmux');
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
      device: auditTarget,
      op: 'enrollment',
      action: 'test-registration-ssh',
      target: auditTarget,
      outcome,
      statusCode,
      durationMs: Date.now() - start,
      error: err instanceof Error ? err.message : String(err),
    });
    throw err;
  }

  const probeDevice: DeviceSummary = {
    hostname,
    displayName: hostname,
    transport: 'ssh',
    sessionMode,
    sshUser,
    sshPort,
    tags: [],
    allowedOps: ['exec', 'files-read', 'sessions'],
    allowedRoots: checkedRoots,
  };

  let sshOk = false;
  let sftpOk = false;
  let tmuxOk: boolean | undefined;
  let powershellOk: boolean | undefined;
  let checkedRoot: string | undefined;
  let resolvedRoot: string | undefined;
  let error: string | undefined;

  try {
    if (checkedRoots[0]) {
      checkedRoot = checkedRoots[0];
      const listed = await ctx.transport.listFiles(probeDevice, checkedRoots[0]);
      sshOk = true;
      sftpOk = true;
      resolvedRoot = listed.path;
    } else {
      await ctx.transport.exec(probeDevice, ['uname', '-s'], {
        timeoutMs: ctx.inventory.defaults.connectTimeoutMs,
      });
      sshOk = true;
    }

    if (checkTmux) {
      if (sessionMode === 'powershell' && ctx.transport.probePowerShell) {
        try {
          powershellOk = await ctx.transport.probePowerShell(probeDevice, {
            connectTimeoutMs: ctx.inventory.defaults.connectTimeoutMs,
          });
          if (!powershellOk) {
            error = 'PowerShell did not respond over SSH';
          }
        } catch (psErr) {
          powershellOk = false;
          error = psErr instanceof Error ? psErr.message : String(psErr);
        }
      } else {
        try {
          await ctx.transport.listSessions(probeDevice);
          tmuxOk = true;
        } catch (tmuxErr) {
          tmuxOk = false;
          error = tmuxErr instanceof Error ? tmuxErr.message : String(tmuxErr);
        }
      }
    }
  } catch (probeErr) {
    error = probeErr instanceof Error ? probeErr.message : String(probeErr);
  }

  const sessionCheckOk =
    !checkTmux || (sessionMode === 'powershell' ? powershellOk === true : tmuxOk === true);
  const ok = sshOk && (checkedRoots.length === 0 || sftpOk) && sessionCheckOk;
  const result: SshProbeResult = {
    ok,
    hostname,
    sshUser,
    sshPort,
    latencyMs: Date.now() - start,
    sshOk,
    sftpOk,
    ...(tmuxOk !== undefined ? { tmuxOk } : {}),
    ...(powershellOk !== undefined ? { powershellOk } : {}),
    ...(checkedRoot !== undefined ? { checkedRoot } : {}),
    ...(resolvedRoot !== undefined ? { resolvedRoot } : {}),
    ...(error !== undefined ? { error } : {}),
  };

  await ctx.audit.record({
    ts: new Date().toISOString(),
    requestId: reqCtx.requestId,
    actor: reqCtx.identity.loginName,
    actorNode: reqCtx.identity.nodeName,
    remoteIp: reqCtx.identity.remoteIp,
    device: hostname,
    op: 'enrollment',
    action: 'test-registration-ssh',
    target: checkedRoot ?? hostname,
    outcome: result.ok ? 'allow' : 'error',
    statusCode: 200,
    durationMs: result.latencyMs,
    ...(result.error ? { error: result.error } : {}),
  });

  sendJson(reqCtx.res, 200, { result });
}
