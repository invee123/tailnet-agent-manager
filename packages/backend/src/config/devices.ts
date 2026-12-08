import fs from 'node:fs/promises';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import {
  ALL_DEVICE_OPS,
  DEVICE_SESSION_MODES,
  DEVICE_TRANSPORTS,
  type DeviceOp,
  type DeviceSessionMode,
  type DeviceSummary,
  type DeviceTransport,
  SecurityError,
  validateAllowedCommandEntry,
  validateMagicDnsHostname,
  validateRemotePath,
  validateSshUsername,
} from '@tailnet-console/shared';
import { expandLocalAllowedRoot } from '../platform/local-paths.js';

export interface InventoryDefaults {
  sshPort: number;
  connectTimeoutMs: number;
  commandTimeoutMs: number;
}

export interface AuthPolicyConfig {
  allowedUsers: string[];
  allowedTags: string[];
  allowedNodes?: string[];
  allowAllTailnetUsers?: boolean;
}

export interface DevicesInventory {
  defaults: InventoryDefaults;
  auth: AuthPolicyConfig;
  devices: Map<string, DeviceSummary>;
}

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
  return expandLocalAllowedRoot(rawRoot);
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
  if (rawAuth.allowAllTailnetUsers !== undefined && typeof rawAuth.allowAllTailnetUsers !== 'boolean') {
    throw new Error('auth.allowAllTailnetUsers must be a boolean');
  }
  const auth: AuthPolicyConfig = {
    allowedUsers: asStringArray(rawAuth.allowedUsers, 'auth.allowedUsers'),
    allowedTags: asStringArray(rawAuth.allowedTags, 'auth.allowedTags'),
    allowedNodes: asStringArray(rawAuth.allowedNodes, 'auth.allowedNodes').map((h) =>
      validateMagicDnsHostname(h),
    ),
    allowAllTailnetUsers: rawAuth.allowAllTailnetUsers === true,
  };

  if (!isRecord(raw.devices)) {
    throw new Error('devices.yaml must contain a "devices" mapping keyed by MagicDNS hostname');
  }

  const devices = new Map<string, DeviceSummary>();
  for (const [rawHostname, rawEntry] of Object.entries(raw.devices)) {
    const hostname = validateMagicDnsHostname(rawHostname);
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

    const allowedCommands =
      rawEntry.allowedCommands !== undefined
        ? parseValidatedCommands(rawEntry.allowedCommands, `devices.${hostname}.allowedCommands`)
        : undefined;

    let sessionMode: DeviceSessionMode | undefined;
    try {
      sessionMode = parseValidatedSessionMode(
        rawEntry.sessionMode,
        `devices.${hostname}.sessionMode`,
      );
    } catch (err) {
      throw new Error(err instanceof Error ? err.message : String(err));
    }
    if (transport === 'local' && sessionMode === 'powershell') {
      throw new Error(`Device "${hostname}" cannot use sessionMode "powershell" with transport "local"`);
    }

    const displayName =
      typeof rawEntry.displayName === 'string' && rawEntry.displayName.trim()
        ? rawEntry.displayName.trim()
        : hostname;

    const summary: DeviceSummary = {
      hostname,
      displayName,
      transport,
      ...(sessionMode !== undefined ? { sessionMode } : {}),
      tags: asStringArray(rawEntry.tags, `devices.${hostname}.tags`),
      allowedOps,
      allowedRoots,
      ...(allowedCommands !== undefined ? { allowedCommands } : {}),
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

/**
 * Serializes the in-memory inventory back to devices.yaml format.
 */
export function serializeDevicesInventoryYaml(inventory: DevicesInventory): string {
  const devicesRecord: Record<string, Record<string, unknown>> = {};
  for (const [hostname, device] of inventory.devices.entries()) {
    const entry: Record<string, unknown> = {
      displayName: device.displayName,
      transport: device.transport,
    };
    if (device.sessionMode !== undefined) {
      entry.sessionMode = device.sessionMode;
    }
    if (device.sshUser !== undefined) {
      entry.sshUser = device.sshUser;
    }
    if (device.sshPort !== undefined) {
      entry.sshPort = device.sshPort;
    }
    entry.tags = device.tags;
    entry.allowedOps = device.allowedOps;
    entry.allowedRoots = device.allowedRoots;
    if (device.allowedCommands !== undefined) {
      entry.allowedCommands = device.allowedCommands;
    }
    devicesRecord[hostname] = entry;
  }

  const authObj: Record<string, unknown> = {
    allowedUsers: inventory.auth.allowedUsers,
    allowedTags: inventory.auth.allowedTags,
    allowedNodes: inventory.auth.allowedNodes ?? [],
  };
  if (inventory.auth.allowAllTailnetUsers) {
    authObj.allowAllTailnetUsers = true;
  }

  return stringifyYaml({
    defaults: inventory.defaults,
    auth: authObj,
    devices: devicesRecord,
  });
}

export function parseValidatedSessionMode(
  rawValue: unknown,
  fieldName = 'sessionMode',
  errorCode = 'INVALID_DEVICE_INPUT',
): DeviceSessionMode | undefined {
  if (rawValue === undefined) return undefined;
  if (typeof rawValue !== 'string') {
    throw new SecurityError(errorCode, `${fieldName} must be a string`, 400);
  }
  const trimmed = rawValue.trim();
  if (!trimmed) return undefined;
  if (!(DEVICE_SESSION_MODES as readonly string[]).includes(trimmed)) {
    throw new SecurityError(
      errorCode,
      `Invalid ${fieldName} "${trimmed}" (expected one of: ${DEVICE_SESSION_MODES.join(', ')})`,
      400,
    );
  }
  return trimmed as DeviceSessionMode;
}

export function parseValidatedOps(
  rawValue: unknown,
  fieldName: string,
  errorCode = 'INVALID_DEVICE_INPUT',
): DeviceOp[] {
  if (!Array.isArray(rawValue) || !rawValue.every((item) => typeof item === 'string')) {
    throw new SecurityError(errorCode, `${fieldName} must be an array of strings`, 400);
  }
  const seen = new Set<DeviceOp>();
  for (const rawOp of rawValue) {
    const op = rawOp.trim();
    if (!(ALL_DEVICE_OPS as readonly string[]).includes(op)) {
      throw new SecurityError(errorCode, `Unknown operation "${op}" in ${fieldName}`, 400);
    }
    seen.add(op as DeviceOp);
  }
  return Array.from(seen);
}

export function parseValidatedRoots(
  rawValue: unknown,
  fieldName: string,
  errorCode = 'INVALID_DEVICE_INPUT',
): string[] {
  if (!Array.isArray(rawValue) || !rawValue.every((item) => typeof item === 'string')) {
    throw new SecurityError(errorCode, `${fieldName} must be an array of path strings`, 400);
  }
  const seen = new Set<string>();
  for (const rawRoot of rawValue) {
    const trimmed = rawRoot.trim();
    if (!trimmed) continue;
    seen.add(validateRemotePath(trimmed));
  }
  return Array.from(seen);
}

export function parseValidatedCommands(
  rawValue: unknown,
  fieldName = 'allowedCommands',
  errorCode = 'INVALID_DEVICE_INPUT',
): string[] | undefined {
  if (rawValue === undefined) return undefined;
  if (!Array.isArray(rawValue) || !rawValue.every((item) => typeof item === 'string')) {
    throw new SecurityError(errorCode, `${fieldName} must be an array of strings`, 400);
  }
  const seen = new Set<string>();
  for (const rawCommand of rawValue) {
    const trimmed = rawCommand.trim();
    if (!trimmed) continue;
    let validated: string;
    try {
      validated = validateAllowedCommandEntry(trimmed);
    } catch (err) {
      if (err instanceof SecurityError) {
        throw new SecurityError(errorCode, err.message, err.statusCode);
      }
      throw err;
    }
    seen.add(validated);
    if (seen.size > 256) {
      throw new SecurityError(errorCode, `${fieldName} cannot exceed 256 entries`, 400);
    }
  }
  return Array.from(seen);
}

export function parseValidatedPort(
  value: unknown,
  fallback: number,
  errorCode = 'INVALID_DEVICE_INPUT',
): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 65535) {
    throw new SecurityError(
      errorCode,
      'sshPort must be an integer between 1 and 65535',
      400,
    );
  }
  return value;
}

export function parseOptionalBoundedString(
  value: unknown,
  fieldName: string,
  maxLen: number,
  errorCode = 'INVALID_DEVICE_INPUT',
): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') {
    throw new SecurityError(errorCode, `${fieldName} must be a string`, 400);
  }
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (trimmed.length > maxLen) {
    throw new SecurityError(errorCode, `${fieldName} must be <= ${maxLen} characters`, 400);
  }
  return trimmed;
}

export function parseValidatedTags(rawValue: unknown, fieldName = 'tags'): string[] {
  if (rawValue === undefined) return [];
  if (!Array.isArray(rawValue) || !rawValue.every((item) => typeof item === 'string')) {
    throw new SecurityError('INVALID_DEVICE_INPUT', `${fieldName} must be an array of strings`, 400);
  }
  const seen = new Set<string>();
  for (const rawTag of rawValue) {
    const tag = rawTag.trim();
    if (!tag) continue;
    if (tag.length > 48) {
      throw new SecurityError('INVALID_DEVICE_INPUT', `${fieldName} entries must be <= 48 characters`, 400);
    }
    seen.add(tag);
    if (seen.size > 16) {
      throw new SecurityError('INVALID_DEVICE_INPUT', `${fieldName} cannot exceed 16 entries`, 400);
    }
  }
  return Array.from(seen);
}

/**
 * Validates and normalizes remote device fields for API creation/update/approval.
 */
export function validateRemoteDeviceInput(
  rawHostname: string,
  raw: Record<string, unknown>,
  defaultSshPort: number,
): DeviceSummary {
  const hostname = validateMagicDnsHostname(rawHostname);

  const rawTransport = raw.transport === undefined ? 'ssh' : raw.transport;
  if (typeof rawTransport !== 'string') {
    throw new SecurityError('INVALID_DEVICE_INPUT', 'transport must be a string', 400);
  }
  const transport = rawTransport.trim();
  if (transport === 'local') {
    throw new SecurityError(
      'LOCAL_TRANSPORT_CONFIG_ONLY',
      'Local hub devices must be configured directly in devices.yaml',
      403,
    );
  }
  if (transport !== 'ssh') {
    throw new SecurityError(
      'INVALID_DEVICE_INPUT',
      `Invalid transport "${transport}" (expected "ssh")`,
      400,
    );
  }

  if (typeof raw.sshUser !== 'string') {
    throw new SecurityError('INVALID_SSH_USER', 'sshUser is required for remote ssh devices', 400);
  }
  const sshUser = validateSshUsername(raw.sshUser);

  const sshPort = parseValidatedPort(raw.sshPort, defaultSshPort);
  const displayName = parseOptionalBoundedString(raw.displayName, 'displayName', 100) ?? hostname;

  const allowedOps = parseValidatedOps(raw.allowedOps ?? [], 'allowedOps');
  const allowedRoots = parseValidatedRoots(raw.allowedRoots ?? [], 'allowedRoots');
  if (allowedRoots.length === 0) {
    throw new SecurityError(
      'ALLOWED_ROOTS_REQUIRED',
      'At least one allowedRoots path is required for remote ssh devices',
      400,
    );
  }
  const allowedCommands = parseValidatedCommands(raw.allowedCommands, 'allowedCommands');
  const sessionMode = parseValidatedSessionMode(raw.sessionMode, 'sessionMode');
  const tags = parseValidatedTags(raw.tags, 'tags');

  return {
    hostname,
    displayName,
    transport: 'ssh',
    ...(sessionMode !== undefined ? { sessionMode } : {}),
    sshUser,
    sshPort,
    tags,
    allowedOps,
    allowedRoots,
    ...(allowedCommands !== undefined ? { allowedCommands } : {}),
  };
}
