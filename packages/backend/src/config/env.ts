import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export type AuthMode = 'tailscale-whois' | 'local-dev';
export type SshMode = 'ssh2' | 'mock';
export type HostKeyCheckingMode = 'disabled-tailscale' | 'strict';
export type LocalApiMode = 'macos-tcp' | 'unix' | 'windows-pipe';

/** Tailscale service named pipe. Only Administrators can create pipes under this prefix. */
export const DEFAULT_WINDOWS_TAILSCALE_PIPE =
  '\\\\.\\pipe\\ProtectedPrefix\\Administrators\\Tailscale\\tailscaled';

export interface BackendEnvConfig {
  host?: string;
  port: number;
  authMode: AuthMode;
  sshMode: SshMode;
  tailscaleLocalApi: LocalApiMode;
  tailscaleSocket: string;
  tailscaleWindowsPipe: string;
  tailscaleLocalApiDir: string;
  tailscaleLocalApiPort?: number;
  tailscaleLocalApiProofFile?: string;
  bindRetries: number;
  bindRetryDelayMs: number;
  devicesConfigPath: string;
  envFilePath?: string;
  pendingDevicesPath: string;
  auditLogPath: string;
  sshPrivateKeyPath?: string;
  hostKeyChecking: HostKeyCheckingMode;
  frontendDistDir: string;
}

const DEFAULT_FRONTEND_DIST = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../../frontend/dist',
);

function parsePort(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) {
    throw new Error(`Invalid TAILNET_CONSOLE_PORT: "${raw}"`);
  }
  return parsed;
}

function parseOptionalPort(raw: string | undefined, name: string): number | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  const parsed = Number(trimmed);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
    throw new Error(`Invalid ${name}: "${trimmed}" (expected 1..65535)`);
  }
  return parsed;
}

function parseIntInRange(
  raw: string | undefined,
  fallback: number,
  min: number,
  name: string,
): number {
  const trimmed = raw?.trim();
  if (!trimmed) return fallback;
  const parsed = Number(trimmed);
  if (!Number.isInteger(parsed) || parsed < min) {
    throw new Error(`Invalid ${name}: "${trimmed}" (expected integer >= ${min})`);
  }
  return parsed;
}

function parseEnum<T extends string>(
  raw: string | undefined,
  allowed: readonly T[],
  fallback: T,
  name: string,
): T {
  const trimmed = raw?.trim();
  if (!trimmed) return fallback;
  if ((allowed as readonly string[]).includes(trimmed)) {
    return trimmed as T;
  }
  throw new Error(`Invalid ${name}: "${trimmed}" (expected one of: ${allowed.join(', ')})`);
}

function expandHomePath(rawPath: string, homeDir: string): string {
  if (rawPath === '~') {
    return path.resolve(homeDir);
  }
  if (rawPath.startsWith('~/')) {
    return path.resolve(path.join(homeDir, rawPath.slice(2)));
  }
  return path.resolve(rawPath);
}

export function loadBackendEnv(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): BackendEnvConfig {
  const authMode = parseEnum(
    env.TAILNET_CONSOLE_AUTH_MODE,
    ['tailscale-whois', 'local-dev'] as const,
    'tailscale-whois',
    'TAILNET_CONSOLE_AUTH_MODE',
  );
  const sshMode = parseEnum(
    env.TAILNET_CONSOLE_SSH_MODE,
    ['ssh2', 'mock'] as const,
    'ssh2',
    'TAILNET_CONSOLE_SSH_MODE',
  );
  const hostKeyChecking = parseEnum(
    env.SSH_HOST_KEY_CHECKING,
    ['disabled-tailscale', 'strict'] as const,
    'disabled-tailscale',
    'SSH_HOST_KEY_CHECKING',
  );
  const defaultLocalApi: LocalApiMode =
    platform === 'darwin' ? 'macos-tcp' : platform === 'win32' ? 'windows-pipe' : 'unix';
  const tailscaleLocalApi = parseEnum(
    env.TAILSCALE_LOCALAPI,
    ['macos-tcp', 'unix', 'windows-pipe'] as const,
    defaultLocalApi,
    'TAILSCALE_LOCALAPI',
  );

  const proofOverrideRaw = env.TAILSCALE_LOCALAPI_PROOF_FILE?.trim();
  const sshKeyOverrideRaw = env.SSH_PRIVATE_KEY_PATH?.trim();
  const envFileOverrideRaw = env.TAILNET_CONSOLE_ENV_FILE?.trim();
  const homeDir = env.HOME?.trim() || os.homedir();

  const devicesConfigPath = expandHomePath(
    env.DEVICES_CONFIG_PATH?.trim() || './config/devices.yaml',
    homeDir,
  );
  const pendingDevicesRaw = env.PENDING_DEVICES_PATH?.trim();

  return {
    host: env.TAILNET_CONSOLE_HOST?.trim() || undefined,
    port: parsePort(env.TAILNET_CONSOLE_PORT, 8420),
    authMode,
    sshMode,
    tailscaleLocalApi,
    tailscaleSocket: env.TAILSCALE_SOCKET?.trim() || '/var/run/tailscale/tailscaled.sock',
    tailscaleWindowsPipe: env.TAILSCALE_WINDOWS_PIPE?.trim() || DEFAULT_WINDOWS_TAILSCALE_PIPE,
    tailscaleLocalApiDir: expandHomePath(
      env.TAILSCALE_LOCALAPI_DIR?.trim() || '/Library/Tailscale',
      homeDir,
    ),
    tailscaleLocalApiPort: parseOptionalPort(env.TAILSCALE_LOCALAPI_PORT, 'TAILSCALE_LOCALAPI_PORT'),
    tailscaleLocalApiProofFile: proofOverrideRaw ? expandHomePath(proofOverrideRaw, homeDir) : undefined,
    bindRetries: parseIntInRange(env.TAILNET_CONSOLE_BIND_RETRIES, 6, 0, 'TAILNET_CONSOLE_BIND_RETRIES'),
    bindRetryDelayMs: parseIntInRange(
      env.TAILNET_CONSOLE_BIND_RETRY_MS,
      1000,
      1,
      'TAILNET_CONSOLE_BIND_RETRY_MS',
    ),
    devicesConfigPath,
    envFilePath: envFileOverrideRaw ? expandHomePath(envFileOverrideRaw, homeDir) : undefined,
    pendingDevicesPath: pendingDevicesRaw
      ? expandHomePath(pendingDevicesRaw, homeDir)
      : path.join(path.dirname(devicesConfigPath), 'pending-devices.json'),
    auditLogPath: expandHomePath(env.AUDIT_LOG_PATH?.trim() || './logs/audit.jsonl', homeDir),
    sshPrivateKeyPath: sshKeyOverrideRaw ? expandHomePath(sshKeyOverrideRaw, homeDir) : undefined,
    hostKeyChecking,
    frontendDistDir: expandHomePath(env.FRONTEND_DIST_DIR?.trim() || DEFAULT_FRONTEND_DIST, homeDir),
  };
}
