import { SecurityError } from '../errors.js';
import type { DeviceSummary } from '../types.js';

const MAX_ARGV_COUNT = 256;
const MAX_ARG_LENGTH = 16 * 1024;
const MAX_TOTAL_ARGV_LENGTH = 64 * 1024;
const MAX_ALLOWED_COMMAND_LENGTH = 256;
const EXECUTABLE_PATTERN = /^[a-zA-Z0-9._/@:+][a-zA-Z0-9._/@:+-]*$/;
const BARE_COMMAND_PATTERN = /^[a-zA-Z0-9._@:+][a-zA-Z0-9._@:+-]*$/;

export function validateArgv(argv: unknown): string[] {
  if (!Array.isArray(argv) || argv.length === 0) {
    throw new SecurityError('INVALID_ARGV', 'argv must be a non-empty array of strings', 400);
  }
  if (argv.length > MAX_ARGV_COUNT) {
    throw new SecurityError('INVALID_ARGV', `argv exceeds maximum argument count (${MAX_ARGV_COUNT})`, 400);
  }

  let totalLength = 0;
  const validated: string[] = [];

  for (let i = 0; i < argv.length; i += 1) {
    const item = argv[i];
    if (typeof item !== 'string') {
      throw new SecurityError('INVALID_ARGV', `argv[${i}] must be a string`, 400);
    }
    if (item.includes('\0')) {
      throw new SecurityError('INVALID_ARGV', `argv[${i}] contains forbidden NUL byte`, 400);
    }
    if (item.length > MAX_ARG_LENGTH) {
      throw new SecurityError('INVALID_ARGV', `argv[${i}] exceeds maximum length`, 400);
    }
    totalLength += item.length;
    if (totalLength > MAX_TOTAL_ARGV_LENGTH) {
      throw new SecurityError('INVALID_ARGV', 'Total argv length exceeds maximum limit', 400);
    }
    validated.push(item);
  }

  const exe = validated[0];
  if (!exe || !EXECUTABLE_PATTERN.test(exe) || exe.includes('..')) {
    throw new SecurityError(
      'INVALID_EXECUTABLE',
      'argv[0] must be a safe executable name or path without whitespace or shell characters',
      400,
    );
  }

  return validated;
}

export function quotePosixArg(arg: string): string {
  if (arg.includes('\0')) {
    throw new SecurityError('INVALID_ARGV', 'Argument contains forbidden NUL byte', 400);
  }
  return `'${arg.replace(/'/g, "'\\''")}'`;
}

export function buildSafePosixCommand(argv: readonly string[], validatedCwd?: string): string {
  const checked = validateArgv(argv);
  const quoted = checked.map(quotePosixArg).join(' ');
  if (validatedCwd !== undefined) {
    return `cd -- ${quotePosixArg(validatedCwd)} && exec ${quoted}`;
  }
  return `exec ${quoted}`;
}

export function validateAllowedCommandEntry(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw new SecurityError('INVALID_ALLOWED_COMMAND', 'allowedCommands entry must be a string', 400);
  }
  const entry = raw.trim();
  if (entry.length === 0 || entry.length > MAX_ALLOWED_COMMAND_LENGTH) {
    throw new SecurityError(
      'INVALID_ALLOWED_COMMAND',
      `allowedCommands entry must be 1-${MAX_ALLOWED_COMMAND_LENGTH} characters`,
      400,
    );
  }
  if (
    entry.includes('\0') ||
    /\s/.test(entry) ||
    entry === '.' ||
    entry === '..' ||
    entry.includes('..') ||
    entry === '/' ||
    entry.endsWith('/') ||
    entry.includes('//')
  ) {
    throw new SecurityError(
      'INVALID_ALLOWED_COMMAND',
      `Invalid allowedCommands entry: "${entry}"`,
      400,
    );
  }
  if (entry.startsWith('/')) {
    if (!EXECUTABLE_PATTERN.test(entry)) {
      throw new SecurityError(
        'INVALID_ALLOWED_COMMAND',
        `Invalid allowedCommands executable path: "${entry}"`,
        400,
      );
    }
    return entry;
  }
  if (entry.includes('/') || !BARE_COMMAND_PATTERN.test(entry)) {
    throw new SecurityError(
      'INVALID_ALLOWED_COMMAND',
      `allowedCommands entry must be a bare executable name or absolute POSIX path: "${entry}"`,
      400,
    );
  }
  return entry;
}

export function assertCommandAllowed(
  device: Pick<DeviceSummary, 'hostname' | 'allowedCommands'>,
  executable: string,
): void {
  if (device.allowedCommands === undefined) {
    return;
  }
  if (!device.allowedCommands.includes(executable)) {
    throw new SecurityError(
      'COMMAND_NOT_ALLOWED',
      `Command "${executable}" is not permitted for device "${device.hostname}"`,
      403,
    );
  }
}
