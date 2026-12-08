import crypto from 'node:crypto';
import {
  type PendingDeviceRegistration,
  SecurityError,
  validateMagicDnsHostname,
  validateSshUsername,
} from '@tailnet-console/shared';
import { discoverTailscalePeers, safeHubOsUsername } from '../auth/tailscale-peers.js';
import {
  parseOptionalBoundedString,
  parseValidatedOps,
  parseValidatedPort,
  parseValidatedRoots,
  parseValidatedSessionMode,
  parseValidatedTags,
  validateRemoteDeviceInput,
} from '../config/devices.js';
import { type HttpRouter, readJsonBody, sendJson } from '../router.js';
import { readHubSshPublicKey } from '../ssh/public-key.js';
import {
  assertNotSelfTarget,
  normalizeIdentityNode,
  runAuditedControlOp,
} from './helpers.js';
import { handlePeerDiscover } from './peer-discover.js';
import { handleRegistrationProbe } from './registration-probe.js';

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
        return discoverTailscalePeers(ctx.localApiClient, configured, pending, {
          devices: ctx.inventory.devices.values(),
          registrations: ctx.registrationStore.list(),
          defaultSshPort: ctx.inventory.defaults.sshPort,
          hubOsUser: safeHubOsUsername(),
          callerLogin: reqCtx.identity.loginName,
        });
      },
    );
    sendJson(reqCtx.res, 200, { peers });
  });

  router.add('POST', '/api/tailscale/peers/:hostname/discover', handlePeerDiscover);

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
        const sshPort = parseValidatedPort(
          body.sshPort,
          ctx.inventory.defaults.sshPort,
          'INVALID_REGISTRATION_INPUT',
        );
        const displayName =
          parseOptionalBoundedString(
            body.displayName,
            'displayName',
            100,
            'INVALID_REGISTRATION_INPUT',
          ) ?? hostname;
        const os = parseOptionalBoundedString(
          body.os,
          'os',
          32,
          'INVALID_REGISTRATION_INPUT',
        );
        const sessionMode = parseValidatedSessionMode(
          body.sessionMode,
          'sessionMode',
          'INVALID_REGISTRATION_INPUT',
        );
        const tags = parseValidatedTags(body.tags, 'tags');
        const suggestedRoots =
          body.suggestedRoots === undefined
            ? []
            : parseValidatedRoots(
                body.suggestedRoots,
                'suggestedRoots',
                'INVALID_REGISTRATION_INPUT',
              );
        const suggestedOps =
          body.suggestedOps === undefined
            ? (['files-read'] as const)
            : parseValidatedOps(
                body.suggestedOps,
                'suggestedOps',
                'INVALID_REGISTRATION_INPUT',
              );
        const notes = parseOptionalBoundedString(
          body.notes,
          'notes',
          240,
          'INVALID_REGISTRATION_INPUT',
        );

        const now = new Date().toISOString();
        const existing = ctx.registrationStore.get(hostname);
        const entry: PendingDeviceRegistration = {
          id: existing?.id ?? crypto.randomUUID(),
          hostname,
          displayName,
          ...(os !== undefined ? { os } : {}),
          ...(sessionMode !== undefined ? { sessionMode } : {}),
          sshUser,
          sshPort,
          tags,
          suggestedRoots,
          suggestedOps: [...suggestedOps],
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

  router.add('POST', '/api/registrations/:hostname/test', handleRegistrationProbe);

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
        assertNotSelfTarget(
          ctx,
          reqCtx,
          hostname,
          'A device cannot approve its own registration; approve it from the hub or another admin device',
        );

        const pending = ctx.registrationStore.get(hostname);
        if (!pending) {
          throw new SecurityError(
            'REGISTRATION_NOT_FOUND',
            `No pending registration found for "${hostname}"`,
            404,
          );
        }

        const resolvedSessionMode = body.sessionMode ?? pending.sessionMode;
        const merged = {
          displayName: body.displayName ?? pending.displayName,
          transport: 'ssh',
          ...(resolvedSessionMode !== undefined ? { sessionMode: resolvedSessionMode } : {}),
          sshUser: body.sshUser ?? pending.sshUser,
          sshPort: body.sshPort ?? pending.sshPort,
          tags: body.tags ?? pending.tags,
          allowedOps: body.allowedOps ?? ['files-read'],
          allowedRoots: body.allowedRoots ?? pending.suggestedRoots,
          ...(body.allowedCommands !== undefined ? { allowedCommands: body.allowedCommands } : {}),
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
