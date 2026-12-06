import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { type BackendEnvConfig, DEFAULT_WINDOWS_TAILSCALE_PIPE, type LocalApiMode } from '../config/env.js';

export interface TailscaleLocalApiConfig {
  mode: LocalApiMode;
  socketPath?: string;
  pipePath?: string;
  macosDir?: string;
  portOverride?: number;
  proofFileOverride?: string;
  cacheTtlMs?: number;
  timeoutMs?: number;
}

interface CachedMacOsCredentials {
  port: number;
  token: string;
  expiresAt: number;
}

class LocalApiHttpError extends Error {
  constructor(
    readonly statusCode: number,
    message: string,
  ) {
    super(message);
    this.name = 'LocalApiHttpError';
  }
}

const DEFAULT_MACOS_DIR = '/Library/Tailscale';
const DEFAULT_SOCKET_PATH = '/var/run/tailscale/tailscaled.sock';
const DEFAULT_CACHE_TTL_MS = 5000;
const DEFAULT_TIMEOUT_MS = 3000;

const RETRYABLE_NET_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'EPIPE',
  'ETIMEDOUT',
  'EHOSTUNREACH',
]);

export function sanitizeSecret(text: string, secret?: string): string {
  if (!secret) return text;
  let cleaned = text.split(secret).join('[REDACTED]');
  const basicWithColon = Buffer.from(`:${secret}`, 'utf8').toString('base64');
  const basicRaw = Buffer.from(secret, 'utf8').toString('base64');
  cleaned = cleaned.split(basicWithColon).join('[REDACTED]');
  if (basicRaw !== basicWithColon) {
    cleaned = cleaned.split(basicRaw).join('[REDACTED]');
  }
  return cleaned;
}

export function createLocalApiConfigFromEnv(env: BackendEnvConfig): TailscaleLocalApiConfig {
  return {
    mode: env.tailscaleLocalApi,
    socketPath: env.tailscaleSocket,
    pipePath: env.tailscaleWindowsPipe,
    macosDir: env.tailscaleLocalApiDir,
    ...(env.tailscaleLocalApiPort !== undefined ? { portOverride: env.tailscaleLocalApiPort } : {}),
    ...(env.tailscaleLocalApiProofFile !== undefined
      ? { proofFileOverride: env.tailscaleLocalApiProofFile }
      : {}),
  };
}

function isRetryableLocalApiError(err: unknown): boolean {
  if (err instanceof LocalApiHttpError) {
    return err.statusCode === 401;
  }
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  return typeof code === 'string' && RETRYABLE_NET_CODES.has(code);
}

function parsePortFromLinkTarget(linkTarget: string): number {
  const trimmed = linkTarget.trim();
  const base = path.basename(trimmed);
  if (!/^\d+$/.test(base)) {
    throw new Error('Invalid Tailscale ipnport symlink target');
  }
  const port = Number(base);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('Out-of-range port in Tailscale ipnport symlink');
  }
  return port;
}

export class TailscaleLocalApiClient {
  private cached?: CachedMacOsCredentials;

  constructor(private readonly config: TailscaleLocalApiConfig) {}

  clearCache(): void {
    this.cached = undefined;
  }

  private async loadMacOsCredentials(forceRefresh: boolean): Promise<{ port: number; token: string }> {
    const cacheTtlMs = this.config.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
    if (!forceRefresh && this.cached && Date.now() < this.cached.expiresAt) {
      return { port: this.cached.port, token: this.cached.token };
    }

    const macosDir = this.config.macosDir ?? DEFAULT_MACOS_DIR;
    const port =
      this.config.portOverride ??
      parsePortFromLinkTarget(await fs.readlink(path.join(macosDir, 'ipnport')));

    const proofFile = this.config.proofFileOverride ?? path.join(macosDir, `sameuserproof-${port}`);
    const token = (await fs.readFile(proofFile, 'utf8')).trim();
    if (!token) {
      throw new Error('Tailscale LocalAPI proof file is empty');
    }

    this.cached = {
      port,
      token,
      expiresAt: Date.now() + cacheTtlMs,
    };
    return { port, token };
  }

  private performRequest<T>(requestOptions: http.RequestOptions, apiPath: string, secret?: string): Promise<T> {
    const timeoutMs = this.config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    return new Promise((resolve, reject) => {
      const req = http.request(requestOptions, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          const statusCode = res.statusCode ?? 500;
          if (statusCode >= 400) {
            reject(
              new LocalApiHttpError(
                statusCode,
                `Tailscale LocalAPI ${apiPath} returned HTTP ${statusCode}`,
              ),
            );
            return;
          }
          const body = Buffer.concat(chunks).toString('utf8');
          try {
            resolve(JSON.parse(body) as T);
          } catch (err) {
            const safeMsg = sanitizeSecret((err as Error).message, secret);
            reject(new Error(`Invalid JSON from Tailscale LocalAPI ${apiPath}: ${safeMsg}`));
          }
        });
      });

      req.setTimeout(timeoutMs, () => {
        req.destroy(new Error(`Tailscale LocalAPI ${apiPath} timed out after ${timeoutMs}ms`));
      });
      req.on('error', (err) => {
        const errnoErr = err as NodeJS.ErrnoException;
        const sanitized = new Error(sanitizeSecret(err.message, secret)) as NodeJS.ErrnoException;
        if (errnoErr.code) {
          sanitized.code = errnoErr.code;
        }
        reject(sanitized);
      });
      req.end();
    });
  }

  private async queryMacOsTcpOnce<T>(apiPath: string, forceRefresh: boolean): Promise<T> {
    const { port, token } = await this.loadMacOsCredentials(forceRefresh);
    const basicAuth = Buffer.from(`:${token}`, 'utf8').toString('base64');
    try {
      return await this.performRequest<T>(
        {
          host: '127.0.0.1',
          port,
          path: apiPath,
          method: 'GET',
          headers: {
            Authorization: `Basic ${basicAuth}`,
            'Sec-Tailscale': 'localapi',
          },
        },
        apiPath,
        token,
      );
    } catch (err) {
      const safe = new Error(sanitizeSecret((err as Error).message, token)) as NodeJS.ErrnoException;
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code) safe.code = code;
      if (err instanceof LocalApiHttpError) {
        throw new LocalApiHttpError(err.statusCode, safe.message);
      }
      throw safe;
    }
  }

  async queryJson<T>(apiPath: string): Promise<T> {
    if (this.config.mode === 'unix' || this.config.mode === 'windows-pipe') {
      const isPipe = this.config.mode === 'windows-pipe';
      const socketPath = isPipe
        ? (this.config.pipePath ?? DEFAULT_WINDOWS_TAILSCALE_PIPE)
        : (this.config.socketPath ?? DEFAULT_SOCKET_PATH);
      return this.performRequest<T>(
        {
          socketPath,
          path: apiPath,
          method: 'GET',
          headers: {
            Host: isPipe ? 'local-tailscaled.pipe' : 'local-tailscaled.sock',
            'Sec-Tailscale': 'localapi',
          },
        },
        apiPath,
      );
    }

    try {
      return await this.queryMacOsTcpOnce<T>(apiPath, false);
    } catch (err) {
      if (!isRetryableLocalApiError(err)) {
        throw err;
      }
      this.clearCache();
      return this.queryMacOsTcpOnce<T>(apiPath, true);
    }
  }
}
