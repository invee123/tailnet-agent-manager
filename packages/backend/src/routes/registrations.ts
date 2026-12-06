import crypto from 'node:crypto';
import {
  ALL_DEVICE_OPS,
  type DeviceOp,
  type DeviceSummary,
  type PendingDeviceRegistration,
  SecurityError,
  type SshProbeResult,
  validateMagicDnsHostname,
  validateRemotePath,
  validateSshUsername,
} from '@tailnet-console/shared';
import { discoverTailscalePeers } from '../auth/tailscale-peers.js';
import { parseValidatedTags, validateRemoteDeviceInput } from '../config/devices.js';
import { type HttpRouter, readJsonBody, sendJson } from '../router.js';
import { readHubSshPublicKey } from '../ssh/public-key.js';
import { runAuditedControlOp } from './helpers.js';

function parseOptionalString(value: unknown, fieldName: string, maxLen: number): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') {
    throw new SecurityError('INVALID_REGISTRATION_INPUT', `${fieldName} must be a string`, 400);
  }
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (trimmed.length > maxLen) {
    throw new SecurityError(
      'INVALID_REGISTRATION_INPUT',
      `${fieldName} must be <= ${maxLen} characters`,
      400,
    );
  }
  return trimmed;
}

function parseSuggestedRoots(value: unknown): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || !value.every((v) => typeof v === 'string')) {
    throw new SecurityError(
      'INVALID_REGISTRATION_INPUT',
      'suggestedRoots must be an array of path strings',
      400,
    );
  }
  const roots = new Set<string>();
  for (const item of value) {
    const trimmed = item.trim();
    if (!trimmed) continue;
    roots.add(validateRemotePath(trimmed));
  }
  return Array.from(roots);
}

function parseSuggestedOps(value: unknown): DeviceOp[] {
  if (value === undefined) return ['files-read'];
  if (!Array.isArray(value) || !value.every((v) => typeof v === 'string')) {
    throw new SecurityError(
      'INVALID_REGISTRATION_INPUT',
      'suggestedOps must be an array of operation names',
      400,
    );
  }
  const ops = new Set<DeviceOp>();
  for (const item of value) {
    const trimmed = item.trim();
    if (!(ALL_DEVICE_OPS as readonly string[]).includes(trimmed)) {
      throw new SecurityError(
        'INVALID_REGISTRATION_INPUT',
        `Unknown operation "${trimmed}" in suggestedOps`,
        400,
      );
    }
    ops.add(trimmed as DeviceOp);
  }
  return Array.from(ops);
}

function parsePort(value: unknown, fallback: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 65535) {
    throw new SecurityError(
      'INVALID_REGISTRATION_INPUT',
      'sshPort must be an integer between 1 and 65535',
      400,
    );
  }
  return value;
}

function normalizeIdentityNode(nodeName: string): string | null {
  if (!nodeName.trim()) return null;
  try {
    return validateMagicDnsHostname(nodeName);
  } catch {
    return null;
  }
}

export function registerRegistrationRoutes(router: HttpRouter): void {
  router.add('GET', '/api/enrollment/ssh-pubkey', async (ctx, reqCtx) => {
    const keyInfo = await runAuditedControlOp(
      ctx,
      reqCtx,
      {
        device: '*',
        op: 'enrollment',
        action: 'get-hub-ssh-pubkey',
        target: 'ssh-pubkey',
      },
      async () => readHubSshPublicKey(ctx.sshPrivateKeyPath),
    );
    sendJson(reqCtx.res, 200, keyInfo);
  });

  router.add('GET', '/api/tailscale/peers', async (ctx, reqCtx) => {
    const peers = await runAuditedControlOp(
      ctx,
      reqCtx,
      {
        device: '*',
        op: 'inventory',
        action: 'list-tailscale-peers',
        target: '*',
      },
      async () => {
        if (!ctx.allowPeerDiscovery) {
          return [];
        }
        const configured = new Set(ctx.inventory.devices.keys());
        const pending = new Set(ctx.registrationStore.list().map((r) => r.hostname));
        return discoverTailscalePeers(ctx.localApiClient, configured, pending);
      },
    );
    sendJson(reqCtx.res, 200, { peers });
  });

  router.add('GET', '/api/registrations', async (ctx, reqCtx) => {
    const registrations = await runAuditedControlOp(
      ctx,
      reqCtx,
      {
        device: '*',
        op: 'enrollment',
        action: 'list-registrations',
        target: '*',
      },
      async () => ctx.registrationStore.list(),
    );
    sendJson(reqCtx.res, 200, { registrations });
  });

  router.add('POST', '/api/registrations', async (ctx, reqCtx) => {
    const body = await readJsonBody(reqCtx.req);
    const targetForAudit =
      (typeof body.hostname === 'string' && body.hostname.trim()) ||
      reqCtx.identity.nodeName ||
      '*';

    const registration = await runAuditedControlOp(
      ctx,
      reqCtx,
      {
        device: targetForAudit,
        op: 'enrollment',
        action: 'submit-registration',
        target: targetForAudit,
        statusCode: 202,
      },
      async () => {
        let hostname: string;
        if (ctx.authMode === 'tailscale-whois') {
          const identityHost = normalizeIdentityNode(reqCtx.identity.nodeName);
          if (!identityHost) {
            throw new SecurityError(
              'AUTH_NODE_HOSTNAME_REQUIRED',
              'Tailscale WhoIs did not provide a valid MagicDNS node name for caller',
              403,
            );
          }
          if (body.hostname !== undefined) {
            if (typeof body.hostname !== 'string') {
              throw new SecurityError('INVALID_HOSTNAME', 'hostname must be a string', 400);
            }
            const requested = validateMagicDnsHostname(body.hostname);
            if (requested !== identityHost) {
              throw new SecurityError(
                'REGISTRATION_HOSTNAME_MISMATCH',
                `Caller "${identityHost}" cannot register a different hostname "${requested}"`,
                403,
              );
            }
          }
          hostname = identityHost;
        } else {
          if (typeof body.hostname !== 'string') {
            throw new SecurityError(
              'INVALID_HOSTNAME',
              'hostname is required in local-dev registration mode',
              400,
            );
          }
          hostname = validateMagicDnsHostname(body.hostname);
        }

        if (ctx.inventory.devices.has(hostname)) {
          throw new SecurityError(
            'DEVICE_ALREADY_CONFIGURED',
            `Device "${hostname}" is already configured on the hub`,
            409,
          );
        }

        if (typeof body.sshUser !== 'string') {
          throw new SecurityError('INVALID_SSH_USER', 'sshUser is required', 400);
        }
        const sshUser = validateSshUsername(body.sshUser);
        const sshPort = parsePort(body.sshPort, ctx.inventory.defaults.sshPort);
        const displayName = parseOptionalString(body.displayName, 'displayName', 100) ?? hostname;
        const os = parseOptionalString(body.os, 'os', 32);
        const tags = parseValidatedTags(body.tags, 'tags');
        const suggestedRoots = parseSuggestedRoots(body.suggestedRoots);
        const suggestedOps = parseSuggestedOps(body.suggestedOps);
        const notes = parseOptionalString(body.notes, 'notes', 240);

        const now = new Date().toISOString();
        const existing = ctx.registrationStore.get(hostname);
        const entry: PendingDeviceRegistration = {
          id: existing?.id ?? crypto.randomUUID(),
          hostname,
          displayName,
          ...(os !== undefined ? { os } : {}),
          sshUser,
          sshPort,
          tags,
          suggestedRoots,
          suggestedOps,
          ...(notes !== undefined ? { notes } : {}),
          submittedBy: reqCtx.identity.loginName,
          submittedFromNode: reqCtx.identity.nodeName || hostname,
          submittedFromIp: reqCtx.identity.remoteIp,
          submittedAt: existing?.submittedAt ?? now,
          updatedAt: now,
        };
        return ctx.registrationStore.upsert(entry);
      },
    );

    sendJson(reqCtx.res, 202, { status: 'pending', registration });
  });

  router.add('POST', '/api/registrations/:hostname/test', async (ctx, reqCtx) => {
    const rawHost = reqCtx.params.hostname ?? '';
    const body = await readJsonBody(reqCtx.req);
    const start = Date.now();
    const auditTarget = rawHost.trim() || '*';

    let hostname: string;
    let sshUser: string;
    let sshPort: number;
    let checkedRoots: string[];
    let checkTmux: boolean;

    try {
      hostname = validateMagicDnsHostname(rawHost);
      if (ctx.authMode === 'tailscale-whois') {
        const callerHost = normalizeIdentityNode(reqCtx.identity.nodeName);
        if (!callerHost) {
          throw new SecurityError(
            'AUTH_NODE_HOSTNAME_REQUIRED',
            'Tailscale WhoIs did not provide a valid MagicDNS node name for caller',
            403,
          );
        }
        if (callerHost === hostname) {
          throw new SecurityError(
            'SELF_APPROVAL_FORBIDDEN',
            'A device cannot probe its own registration; test it from the hub or another admin device',
            403,
          );
        }
      }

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
      sshPort = parsePort(body.sshPort ?? pending.sshPort, ctx.inventory.defaults.sshPort);
      checkedRoots = parseSuggestedRoots(body.allowedRoots ?? pending.suggestedRoots);
      if (body.checkTmux !== undefined && typeof body.checkTmux !== 'boolean') {
        throw new SecurityError('INVALID_REGISTRATION_INPUT', 'checkTmux must be a boolean', 400);
      }
      checkTmux = body.checkTmux ?? pending.suggestedOps.includes('sessions');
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
      sshUser,
      sshPort,
      tags: [],
      allowedOps: ['exec', 'files-read', 'sessions'],
      allowedRoots: checkedRoots,
    };

    let sshOk = false;
    let sftpOk = false;
    let tmuxOk: boolean | undefined;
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
        try {
          await ctx.transport.listSessions(probeDevice);
          tmuxOk = true;
        } catch (tmuxErr) {
          tmuxOk = false;
          error = tmuxErr instanceof Error ? tmuxErr.message : String(tmuxErr);
        }
      }
    } catch (probeErr) {
      error = probeErr instanceof Error ? probeErr.message : String(probeErr);
    }

    const ok = sshOk && (checkedRoots.length === 0 || sftpOk) && (!checkTmux || tmuxOk === true);
    const result: SshProbeResult = {
      ok,
      hostname,
      sshUser,
      sshPort,
      latencyMs: Date.now() - start,
      sshOk,
      sftpOk,
      ...(tmuxOk !== undefined ? { tmuxOk } : {}),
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
  });

  router.add('POST', '/api/registrations/:hostname/approve', async (ctx, reqCtx) => {
    const rawHost = reqCtx.params.hostname ?? '';
    const body = await readJsonBody(reqCtx.req);

    const device = await runAuditedControlOp(
      ctx,
      reqCtx,
      {
        device: rawHost.trim() || '*',
        op: 'enrollment',
        action: 'approve-registration',
        target: rawHost.trim() || '*',
        statusCode: 201,
      },
      async () => {
        const hostname = validateMagicDnsHostname(rawHost);
        if (ctx.authMode === 'tailscale-whois') {
          const callerHost = normalizeIdentityNode(reqCtx.identity.nodeName);
          if (!callerHost) {
            throw new SecurityError(
              'AUTH_NODE_HOSTNAME_REQUIRED',
              'Tailscale WhoIs did not provide a valid MagicDNS node name for caller',
              403,
            );
          }
          if (callerHost === hostname) {
            throw new SecurityError(
              'SELF_APPROVAL_FORBIDDEN',
              'A device cannot approve its own registration; approve it from the hub or another admin device',
              403,
            );
          }
        }

        const pending = ctx.registrationStore.get(hostname);
        if (!pending) {
          throw new SecurityError(
            'REGISTRATION_NOT_FOUND',
            `No pending registration found for "${hostname}"`,
            404,
          );
        }

        const merged = {
          displayName: body.displayName ?? pending.displayName,
          transport: 'ssh',
          sshUser: body.sshUser ?? pending.sshUser,
          sshPort: body.sshPort ?? pending.sshPort,
          tags: body.tags ?? pending.tags,
          allowedOps: body.allowedOps ?? ['files-read'],
          allowedRoots: body.allowedRoots ?? pending.suggestedRoots,
        };
        const validated = validateRemoteDeviceInput(
          hostname,
          merged,
          ctx.inventory.defaults.sshPort,
        );
        const created = await ctx.inventoryStore.addRemoteDevice(validated);
        await ctx.registrationStore.delete(hostname);
        return created;
      },
    );

    sendJson(reqCtx.res, 201, { device });
  });

  router.add('DELETE', '/api/registrations/:hostname', async (ctx, reqCtx) => {
    const rawHost = reqCtx.params.hostname ?? '';
    const rejected = await runAuditedControlOp(
      ctx,
      reqCtx,
      {
        device: rawHost.trim() || '*',
        op: 'enrollment',
        action: 'reject-registration',
        target: rawHost.trim() || '*',
      },
      async () => {
        const hostname = validateMagicDnsHostname(rawHost);
        const removed = await ctx.registrationStore.delete(hostname);
        if (!removed) {
          throw new SecurityError(
            'REGISTRATION_NOT_FOUND',
            `No pending registration found for "${hostname}"`,
            404,
          );
        }
        return hostname;
      },
    );
    sendJson(reqCtx.res, 200, { rejected });
  });
}
