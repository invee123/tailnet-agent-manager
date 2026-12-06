import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { parse as parseYaml } from 'yaml';
import {
  ALL_DEVICE_OPS,
  DEVICE_TRANSPORTS,
  type DeviceOp,
  type DeviceSummary,
  type DeviceTransport,
  validateRemotePath,
} from '@tailnet-console/shared';

export interface InventoryDefaults {
  sshPort: number;
  connectTimeoutMs: number;
  commandTimeoutMs: number;
}

export interface AuthPolicyConfig {
  allowedUsers: string[];
  allowedTags: string[];
}

export interface DevicesInventory {
  defaults: InventoryDefaults;
  auth: AuthPolicyConfig;
  devices: Map<string, DeviceSummary>;
}

const HOSTNAME_PATTERN = /^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)+$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asStringArray(value: unknown, fieldName: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || !value.every((v) => typeof v === 'string')) {
    throw new Error(`${fieldName} must be an array of strings`);
  }
  return value.map((v) => v.trim()).filter(Boolean);
}

function parsePositiveInt(value: unknown, fallback: number, fieldName: string): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
    throw new Error(`${fieldName} must be a positive integer`);
  }
  return value;
}

function parseTransport(rawValue: unknown, hostname: string): DeviceTransport {
  if (rawValue === undefined) return 'ssh';
  if (typeof rawValue !== 'string' || !(DEVICE_TRANSPORTS as readonly string[]).includes(rawValue.trim())) {
    throw new Error(
      `Device "${hostname}" has invalid transport "${String(rawValue)}" (expected one of: ${DEVICE_TRANSPORTS.join(', ')})`,
    );
  }
  return rawValue.trim() as DeviceTransport;
}

function expandLocalRoot(rawRoot: string): string {
  if (rawRoot === '~') {
    return os.homedir();
  }
  if (rawRoot.startsWith('~/')) {
    return path.posix.join(os.homedir(), rawRoot.slice(2));
  }
  return rawRoot;
}

export function parseDevicesInventoryYaml(yamlText: string): DevicesInventory {
  const raw = parseYaml(yamlText) as unknown;
  if (!isRecord(raw)) {
    throw new Error('devices.yaml must be a YAML mapping');
  }

  const rawDefaults = isRecord(raw.defaults) ? raw.defaults : {};
  const defaults: InventoryDefaults = {
    sshPort: parsePositiveInt(rawDefaults.sshPort, 22, 'defaults.sshPort'),
    connectTimeoutMs: parsePositiveInt(rawDefaults.connectTimeoutMs, 10_000, 'defaults.connectTimeoutMs'),
    commandTimeoutMs: parsePositiveInt(rawDefaults.commandTimeoutMs, 30_000, 'defaults.commandTimeoutMs'),
  };

  const rawAuth = isRecord(raw.auth) ? raw.auth : {};
  const auth: AuthPolicyConfig = {
    allowedUsers: asStringArray(rawAuth.allowedUsers, 'auth.allowedUsers'),
    allowedTags: asStringArray(rawAuth.allowedTags, 'auth.allowedTags'),
  };

  if (!isRecord(raw.devices)) {
    throw new Error('devices.yaml must contain a "devices" mapping keyed by MagicDNS hostname');
  }

  const devices = new Map<string, DeviceSummary>();
  for (const [hostname, rawEntry] of Object.entries(raw.devices)) {
    if (!HOSTNAME_PATTERN.test(hostname)) {
      throw new Error(`Invalid device MagicDNS hostname: "${hostname}"`);
    }
    if (!isRecord(rawEntry)) {
      throw new Error(`Device "${hostname}" entry must be a mapping`);
    }

    const transport = parseTransport(rawEntry.transport, hostname);

    let sshUser: string | undefined;
    if (typeof rawEntry.sshUser === 'string' && rawEntry.sshUser.trim().length > 0) {
      sshUser = rawEntry.sshUser.trim();
    } else if (rawEntry.sshUser !== undefined && typeof rawEntry.sshUser !== 'string') {
      throw new Error(`Device "${hostname}" sshUser must be a string`);
    } else if (transport === 'ssh') {
      throw new Error(`Device "${hostname}" must specify a non-empty sshUser when transport is "ssh"`);
    }

    let sshPort: number | undefined;
    if (transport === 'ssh') {
      sshPort = parsePositiveInt(rawEntry.sshPort, defaults.sshPort, `devices.${hostname}.sshPort`);
    } else if (rawEntry.sshPort !== undefined) {
      sshPort = parsePositiveInt(rawEntry.sshPort, defaults.sshPort, `devices.${hostname}.sshPort`);
    }

    const rawOps = asStringArray(rawEntry.allowedOps, `devices.${hostname}.allowedOps`);
    const allowedOps: DeviceOp[] = [];
    for (const op of rawOps) {
      if (!(ALL_DEVICE_OPS as readonly string[]).includes(op)) {
        throw new Error(`Device "${hostname}" has unknown op "${op}"`);
      }
      allowedOps.push(op as DeviceOp);
    }

    const rawRoots = asStringArray(rawEntry.allowedRoots, `devices.${hostname}.allowedRoots`);
    const allowedRoots = rawRoots.map((root) =>
      validateRemotePath(transport === 'local' ? expandLocalRoot(root) : root),
    );

    const displayName =
      typeof rawEntry.displayName === 'string' && rawEntry.displayName.trim()
        ? rawEntry.displayName.trim()
        : hostname;

    const summary: DeviceSummary = {
      hostname,
      displayName,
      transport,
      tags: asStringArray(rawEntry.tags, `devices.${hostname}.tags`),
      allowedOps,
      allowedRoots,
      ...(sshUser !== undefined ? { sshUser } : {}),
      ...(sshPort !== undefined ? { sshPort } : {}),
    };
    devices.set(hostname, summary);
  }

  return { defaults, auth, devices };
}

export async function loadDevicesInventory(configPath: string): Promise<DevicesInventory> {
  const content = await fs.readFile(configPath, 'utf8');
  return parseDevicesInventoryYaml(content);
}
