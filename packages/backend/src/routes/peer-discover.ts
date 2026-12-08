import {
  type DeviceOp,
  type DeviceSessionMode,
  type DeviceSummary,
  type PeerDiscoverResult,
  SecurityError,
  validateMagicDnsHostname,
  validateRemotePath,
  validateSshUsername,
} from '@tailnet-console/shared';
import {
  buildSshUserCandidates,
  defaultOpsForOs,
  defaultRootsForOs,
  defaultSessionModeForOs,
  lookupTailscalePeerMetadata,
  normalizeOsKey,
  safeHubOsUsername,
} from '../auth/tailscale-peers.js';
import { parseOptionalBoundedString, parseValidatedPort } from '../config/devices.js';
import { type BackendContext, readJsonBody, type RequestContext, sendJson } from '../router.js';
import { assertNotSelfTarget } from './helpers.js';

const MAX_DISCOVER_CONNECT_TIMEOUT_MS = 5_000;

function buildFailureHint(
  errorCode: string,
  effectiveOs: string,
  triedUsers: readonly string[],
): string {
  const isWin = normalizeOsKey(effectiveOs) === 'windows';
  switch (errorCode) {
    case 'SSH_CONNECT_TIMEOUT':
      return isWin
        ? 'TCP port 22 timed out. Tailscale SSH does not run on Windows — verify OpenSSH Server (sshd) is running and Windows Defender Firewall allows inbound TCP port 22 on both Private and Public (Tailscale) profiles.'
        : 'TCP port 22 timed out. Verify the host is awake, an SSH server is running, and its firewall allows TCP port 22 from your tailnet.';
    case 'SSH_UNREACHABLE':
      return 'Connection refused or unreachable on the SSH port. Verify OpenSSH Server / Remote Login / Tailscale SSH is enabled on the target.';
    case 'HOST_KEY_NOT_FOUND':
    case 'HOST_KEY_LOCALAPI_REQUIRED':
      return 'Strict host-key checking requires Tailscale SSH host keys. Enable Tailscale SSH on the target or set SSH_HOST_KEY_CHECKING=disabled-tailscale for OpenSSH-only peers.';
    case 'SSH_AUTH_FAILED':
      return (
        `Port 22 is reachable, but SSH authentication failed (tried: ${triedUsers.join(', ')}). ` +
        'Verify the SSH username and install the hub public key on the target' +
        (isWin
          ? ' (for Windows admin accounts, add it to C:\\ProgramData\\ssh\\administrators_authorized_keys).'
          : '.')
      );
    default:
      return 'Verify SSH connectivity and credentials for this host, then try again.';
  }
}

function buildSuccessHint(
  sftpOk: boolean,
  execOk: boolean,
  tmuxOk: boolean,
  powershellOk: boolean,
  effectiveOs: string,
): string | undefined {
  if (sftpOk && !execOk && powershellOk) {
    return 'Connected via Windows OpenSSH (SFTP + PowerShell live terminal). Enroll WSL later for persistent tmux sessions and POSIX exec.';
  }
  if (sftpOk && !execOk && !powershellOk && normalizeOsKey(effectiveOs) === 'windows') {
    return 'Connected via Windows OpenSSH SFTP; PowerShell probe failed and POSIX exec/tmux were unchecked (use WSL SSH for POSIX shell/tmux).';
  }
  if (execOk && !tmuxOk) {
    return 'SSH verified, but tmux was not found on the remote host so sessions was unchecked.';
  }
  if (!sftpOk && execOk) {
    return 'SSH exec verified, but SFTP subsystem is unavailable so file ops were unchecked.';
  }
  return undefined;
}

/**
 * Probes a Tailscale peer over SSH/SFTP to auto-detect SSH username, home root, and supported ops.
 */
export async function handlePeerDiscover(
  ctx: BackendContext,
  reqCtx: RequestContext,
): Promise<void> {
  const rawHost = reqCtx.params.hostname ?? '';
  const body = await readJsonBody(reqCtx.req);
  const start = Date.now();
  const auditTarget = rawHost.trim() || '*';

  let hostname: string;
  let explicitUser: string | undefined;
  let sshPort: number;
  let bodyOs: string | undefined;

  try {
    hostname = validateMagicDnsHostname(rawHost);
    assertNotSelfTarget(
      ctx,
      reqCtx,
      hostname,
      'A device cannot discover itself; probe it from the hub or another admin device',
    );

    if (body.sshUser !== undefined) {
      if (typeof body.sshUser !== 'string') {
        throw new SecurityError('INVALID_SSH_USER', 'sshUser must be a string', 400);
      }
      if (body.sshUser.trim().length > 0) {
        explicitUser = validateSshUsername(body.sshUser);
      }
    }

    sshPort = parseValidatedPort(
      body.sshPort,
      ctx.inventory.defaults.sshPort,
      'INVALID_DISCOVERY_INPUT',
    );
    bodyOs = parseOptionalBoundedString(body.os, 'os', 32, 'INVALID_DISCOVERY_INPUT');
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
      action: 'discover-peer-ssh',
      target: auditTarget,
      outcome,
      statusCode,
      durationMs: Date.now() - start,
      error: err instanceof Error ? err.message : String(err),
    });
    throw err;
  }

  let peerMeta: Awaited<ReturnType<typeof lookupTailscalePeerMetadata>> = null;
  if (ctx.allowPeerDiscovery) {
    try {
      peerMeta = await lookupTailscalePeerMetadata(ctx.localApiClient, hostname);
    } catch {
      peerMeta = null;
    }
  }

  const effectiveOs = peerMeta?.os ?? bodyOs ?? 'unknown';
  const pending = ctx.registrationStore.get(hostname);
  const candidates = buildSshUserCandidates({
    explicitUser,
    pendingUser: pending?.sshUser,
    peerOs: effectiveOs,
    devices: ctx.inventory.devices.values(),
    hubOsUser: safeHubOsUsername(),
    ownerLogin: peerMeta?.ownerLogin,
    ownerDisplayName: peerMeta?.ownerDisplayName,
    callerLogin: reqCtx.identity.loginName,
  });

  let result: PeerDiscoverResult;

  if (candidates.length === 0) {
    result = {
      ok: false,
      hostname,
      ...(effectiveOs !== 'unknown' ? { os: effectiveOs } : {}),
      reachable: false,
      sshOk: false,
      sftpOk: false,
      execOk: false,
      tmuxOk: false,
      powershellOk: false,
      recommendedSessionMode: defaultSessionModeForOs(effectiveOs),
      sshPort,
      recommendedRoots: [],
      recommendedOps: defaultOpsForOs(effectiveOs),
      triedUsers: [],
      latencyMs: Date.now() - start,
      errorCode: 'SSH_USER_REQUIRED',
      error: 'No SSH username candidates available',
      hint: 'Enter an SSH username and click Test & Auto-fill SSH.',
    };
  } else {
    const probeTimeoutMs = Math.min(
      ctx.inventory.defaults.connectTimeoutMs,
      MAX_DISCOVER_CONNECT_TIMEOUT_MS,
    );
    const triedUsers: string[] = [];
    let matchedUser: string | undefined;
    let resolvedRoot: string | undefined;
    let sshOk = false;
    let sftpOk = false;
    let execOk = false;
    let fatalError: SecurityError | undefined;

    for (const candidate of candidates) {
      triedUsers.push(candidate);
      const probeDevice: DeviceSummary = {
        hostname,
        displayName: hostname,
        transport: 'ssh',
        sshUser: candidate,
        sshPort,
        tags: effectiveOs !== 'unknown' ? [effectiveOs.toLowerCase()] : [],
        allowedOps: ['exec', 'files-read', 'sessions'],
        allowedRoots: ['/'],
      };

      if (ctx.transport.resolveHomeDir) {
        try {
          resolvedRoot = await ctx.transport.resolveHomeDir(probeDevice, {
            connectTimeoutMs: probeTimeoutMs,
          });
          sshOk = true;
          sftpOk = true;
          matchedUser = candidate;
          break;
        } catch (err) {
          if (err instanceof SecurityError) {
            if (err.code === 'SSH_AUTH_FAILED') {
              continue;
            }
            fatalError = err;
            break;
          }
          // Non-SecurityError (e.g., SFTP subsystem unavailable): fall back to exec probe.
        }
      }

      try {
        const execRes = await ctx.transport.exec(probeDevice, ['uname', '-s'], {
          timeoutMs: probeTimeoutMs,
        });
        sshOk = true;
        matchedUser = candidate;
        if (execRes.exitCode === 0) {
          execOk = execRes.stdout.trim().length > 0;
          try {
            const pwdRes = await ctx.transport.exec(probeDevice, ['pwd'], {
              timeoutMs: probeTimeoutMs,
            });
            const line = pwdRes.stdout.trim().split(/\r?\n/)[0]?.trim();
            if (pwdRes.exitCode === 0 && line) {
              resolvedRoot = validateRemotePath(line);
            }
          } catch {
            // Keep default OS root fallback if pwd fails.
          }
        }
        break;
      } catch (execErr) {
        if (execErr instanceof SecurityError) {
          if (execErr.code === 'SSH_AUTH_FAILED') {
            continue;
          }
          fatalError = execErr;
          break;
        }
        fatalError = new SecurityError(
          'SSH_CONNECTION_FAILED',
          execErr instanceof Error ? execErr.message : String(execErr),
          502,
        );
        break;
      }
    }

    if (sshOk && matchedUser) {
      const recommendedRoots = resolvedRoot
        ? [resolvedRoot]
        : defaultRootsForOs(effectiveOs, matchedUser);
      const verifiedDevice: DeviceSummary = {
        hostname,
        displayName: hostname,
        transport: 'ssh',
        sshUser: matchedUser,
        sshPort,
        tags: effectiveOs !== 'unknown' ? [effectiveOs.toLowerCase()] : [],
        allowedOps: ['exec', 'files-read', 'sessions'],
        allowedRoots: recommendedRoots,
      };

      if (!execOk) {
        try {
          const execRes = await ctx.transport.exec(verifiedDevice, ['uname', '-s'], {
            timeoutMs: probeTimeoutMs,
          });
          execOk = execRes.exitCode === 0 && execRes.stdout.trim().length > 0;
        } catch {
          execOk = false;
        }
      }

      let tmuxOk = false;
      if (execOk) {
        try {
          await ctx.transport.listSessions(verifiedDevice);
          tmuxOk = true;
        } catch {
          tmuxOk = false;
        }
      }

      let powershellOk = false;
      const looksLikeWindows =
        normalizeOsKey(effectiveOs) === 'windows' ||
        (resolvedRoot?.startsWith('/C:') ?? false) ||
        /^\/[A-Za-z]:\//.test(resolvedRoot ?? '');
      if (!tmuxOk && looksLikeWindows && ctx.transport.probePowerShell) {
        try {
          powershellOk = await ctx.transport.probePowerShell(verifiedDevice, {
            connectTimeoutMs: probeTimeoutMs,
          });
        } catch {
          powershellOk = false;
        }
      }

      const recommendedSessionMode: DeviceSessionMode = tmuxOk
        ? 'tmux'
        : powershellOk
          ? 'powershell'
          : defaultSessionModeForOs(effectiveOs);

      const recommendedOps: DeviceOp[] = [];
      if (execOk) recommendedOps.push('exec');
      if (sftpOk) recommendedOps.push('files-read', 'files-write');
      if (tmuxOk || powershellOk) recommendedOps.push('sessions');
      if (recommendedOps.length === 0) {
        recommendedOps.push(...defaultOpsForOs(effectiveOs));
      }

      const hint = buildSuccessHint(sftpOk, execOk, tmuxOk, powershellOk, effectiveOs);
      result = {
        ok: true,
        hostname,
        ...(effectiveOs !== 'unknown' ? { os: effectiveOs } : {}),
        reachable: true,
        sshOk: true,
        sftpOk,
        execOk,
        tmuxOk,
        powershellOk,
        recommendedSessionMode,
        sshUser: matchedUser,
        sshPort,
        ...(resolvedRoot ? { resolvedRoot } : {}),
        recommendedRoots,
        recommendedOps,
        triedUsers,
        latencyMs: Date.now() - start,
        ...(hint ? { hint } : {}),
      };
    } else {
      const errorCode = fatalError?.code ?? 'SSH_AUTH_FAILED';
      const reachable = errorCode === 'SSH_AUTH_FAILED' || errorCode === 'SSH_HANDSHAKE_FAILED';
      const error =
        fatalError?.message ??
        `SSH authentication failed for "${hostname}" (tried: ${triedUsers.join(', ')})`;
      const hint = buildFailureHint(errorCode, effectiveOs, triedUsers);

      result = {
        ok: false,
        hostname,
        ...(effectiveOs !== 'unknown' ? { os: effectiveOs } : {}),
        reachable,
        sshOk: false,
        sftpOk: false,
        execOk: false,
        tmuxOk: false,
        powershellOk: false,
        recommendedSessionMode: defaultSessionModeForOs(effectiveOs),
        sshPort,
        recommendedRoots: triedUsers[0] ? defaultRootsForOs(effectiveOs, triedUsers[0]) : [],
        recommendedOps: defaultOpsForOs(effectiveOs),
        triedUsers,
        latencyMs: Date.now() - start,
        errorCode,
        error,
        hint,
      };
    }
  }

  await ctx.audit.record({
    ts: new Date().toISOString(),
    requestId: reqCtx.requestId,
    actor: reqCtx.identity.loginName,
    actorNode: reqCtx.identity.nodeName,
    remoteIp: reqCtx.identity.remoteIp,
    device: hostname,
    op: 'enrollment',
    action: 'discover-peer-ssh',
    target: result.resolvedRoot ?? hostname,
    outcome: result.ok ? 'allow' : 'error',
    statusCode: 200,
    durationMs: result.latencyMs,
    ...(result.error ? { error: result.error } : {}),
  });

  sendJson(reqCtx.res, 200, { result });
}
