import { SecurityError } from '../errors.js';

const SESSION_NAME_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

export function validateSessionName(name: unknown): string {
  if (typeof name !== 'string' || !SESSION_NAME_PATTERN.test(name)) {
    throw new SecurityError(
      'INVALID_SESSION_NAME',
      'Session name must be 1-64 chars of [a-zA-Z0-9._-] starting with an alphanumeric character',
      400,
    );
  }
  return name;
}
