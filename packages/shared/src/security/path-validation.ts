import { SecurityError } from '../errors.js';

function normalizeAbsolutePosixPath(rawPath: string): string {
  if (typeof rawPath !== 'string' || rawPath.length === 0) {
    throw new SecurityError('PATH_EMPTY', 'Remote path must be a non-empty string', 400);
  }
  if (rawPath.includes('\0') || rawPath.includes('\r') || rawPath.includes('\n')) {
    throw new SecurityError('PATH_CONTROL_CHAR', 'Remote path contains forbidden control characters', 400);
  }
  if (rawPath.includes('\\')) {
    throw new SecurityError(
      'PATH_BACKSLASH_FORBIDDEN',
      'Remote path must use POSIX forward slashes ("/") and must not contain backslashes',
      400,
    );
  }
  if (!rawPath.startsWith('/')) {
    throw new SecurityError('PATH_NOT_ABSOLUTE', `Remote path must be absolute: ${rawPath}`, 400);
  }

  const rawSegments = rawPath.split('/');
  const cleanSegments: string[] = [];
  for (const segment of rawSegments) {
    if (segment === '' || segment === '.') {
      continue;
    }
    if (segment === '..') {
      throw new SecurityError('PATH_TRAVERSAL', `Path traversal ("..") is forbidden: ${rawPath}`, 400);
    }
    cleanSegments.push(segment);
  }

  return cleanSegments.length === 0 ? '/' : `/${cleanSegments.join('/')}`;
}

export function isPathWithinRoots(normalizedPath: string, allowedRoots?: readonly string[]): boolean {
  if (allowedRoots === undefined) {
    return true;
  }
  if (allowedRoots.length === 0) {
    return false;
  }
  return allowedRoots.some((root) => {
    const normalizedRoot = normalizeAbsolutePosixPath(root);
    if (normalizedRoot === '/') {
      return normalizedPath.startsWith('/');
    }
    return normalizedPath === normalizedRoot || normalizedPath.startsWith(`${normalizedRoot}/`);
  });
}

export function validateRemotePath(rawPath: string, allowedRoots?: readonly string[]): string {
  const normalized = normalizeAbsolutePosixPath(rawPath);
  if (!isPathWithinRoots(normalized, allowedRoots)) {
    throw new SecurityError(
      'PATH_OUTSIDE_ROOT',
      `Path "${normalized}" is outside the configured allowedRoots for this device`,
      403,
    );
  }
  return normalized;
}
