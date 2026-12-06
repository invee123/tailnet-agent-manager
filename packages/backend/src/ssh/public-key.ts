import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import type { HubSshPublicKeyResponse } from '@tailnet-console/shared';
import ssh2 from 'ssh2';

const OPENSSH_PUBKEY_RE =
  /^(ssh-(?:ed25519|rsa)|ecdsa-sha2-nistp(?:256|384|521)|sk-ssh-ed25519@openssh\.com|sk-ecdsa-sha2-nistp256@openssh\.com)\s+([A-Za-z0-9+/=]+)(?:\s+([^\r\n]+))?$/;

const ALLOWED_KEY_TYPES = new Set<string>([
  'ssh-ed25519',
  'ssh-rsa',
  'ecdsa-sha2-nistp256',
  'ecdsa-sha2-nistp384',
  'ecdsa-sha2-nistp521',
  'sk-ssh-ed25519@openssh.com',
  'sk-ecdsa-sha2-nistp256@openssh.com',
]);

function computeSha256Fingerprint(pubBlob: Buffer): string {
  const hash = crypto.createHash('sha256').update(pubBlob).digest('base64').replace(/=+$/, '');
  return `SHA256:${hash}`;
}

function parseOpenSshPublicKeyLine(raw: string): HubSshPublicKeyResponse | null {
  const firstLine = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0 && !line.startsWith('#'));
  if (!firstLine || /PRIVATE KEY/i.test(firstLine)) {
    return null;
  }

  const match = OPENSSH_PUBKEY_RE.exec(firstLine);
  if (!match) {
    return null;
  }

  const keyType = match[1] ?? '';
  const keyBase64 = match[2] ?? '';
  const comment = match[3]?.trim();
  if (!ALLOWED_KEY_TYPES.has(keyType) || !keyBase64) {
    return null;
  }

  const pubBlob = Buffer.from(keyBase64, 'base64');
  if (pubBlob.length === 0) {
    return null;
  }

  const normalizedKey = comment
    ? `${keyType} ${keyBase64} ${comment}`
    : `${keyType} ${keyBase64}`;

  return {
    configured: true,
    publicKey: normalizedKey,
    fingerprint: computeSha256Fingerprint(pubBlob),
    keyType,
  };
}

function deriveFromPrivateKeyBuffer(raw: Buffer): HubSshPublicKeyResponse {
  try {
    const parsed = ssh2.utils.parseKey(raw) as unknown;
    const candidate = Array.isArray(parsed) ? parsed[0] : parsed;
    if (
      !candidate ||
      candidate instanceof Error ||
      typeof candidate !== 'object' ||
      typeof (candidate as { getPublicSSH?: unknown }).getPublicSSH !== 'function'
    ) {
      return { configured: false };
    }

    const parsedKey = candidate as {
      type?: unknown;
      comment?: unknown;
      getPublicSSH(): Buffer;
    };
    const keyType = typeof parsedKey.type === 'string' ? parsedKey.type : '';
    if (!ALLOWED_KEY_TYPES.has(keyType)) {
      return { configured: false };
    }

    const pubBlob = parsedKey.getPublicSSH();
    if (!Buffer.isBuffer(pubBlob) || pubBlob.length === 0) {
      return { configured: false };
    }

    const rawComment = typeof parsedKey.comment === 'string' ? parsedKey.comment.replace(/[\r\n]+/g, ' ').trim() : '';
    const base64Blob = pubBlob.toString('base64');
    const publicKey = rawComment ? `${keyType} ${base64Blob} ${rawComment}` : `${keyType} ${base64Blob}`;

    return {
      configured: true,
      publicKey,
      fingerprint: computeSha256Fingerprint(pubBlob),
      keyType,
    };
  } catch {
    // Never surface private key parser errors or raw file content.
    return { configured: false };
  }
}

/**
 * Reads the hub's configured SSH public key from `${privateKeyPath}.pub` or derives it from `privateKeyPath`.
 * Returns `{ configured: false }` on missing/encrypted/invalid keys without exposing private key data.
 */
export async function readHubSshPublicKey(privateKeyPath?: string): Promise<HubSshPublicKeyResponse> {
  const trimmed = privateKeyPath?.trim();
  if (!trimmed) {
    return { configured: false };
  }

  try {
    const pubText = await fs.readFile(`${trimmed}.pub`, 'utf8');
    return parseOpenSshPublicKeyLine(pubText) ?? { configured: false };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code !== 'ENOENT') {
      return { configured: false };
    }
  }

  try {
    const privBuf = await fs.readFile(trimmed);
    return deriveFromPrivateKeyBuffer(privBuf);
  } catch {
    return { configured: false };
  }
}
