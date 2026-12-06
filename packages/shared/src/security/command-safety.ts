import { SecurityError } from '../errors.js';

const MAX_ARGV_COUNT = 256;
const MAX_ARG_LENGTH = 16 * 1024;
const MAX_TOTAL_ARGV_LENGTH = 64 * 1024;
const EXECUTABLE_PATTERN = /^[a-zA-Z0-9._/@:+][a-zA-Z0-9._/@:+-]*$/;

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
