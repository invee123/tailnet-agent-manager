import { EventEmitter } from 'node:events';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { Readable } from 'node:stream';

export function listenHttp(server: http.Server): Promise<AddressInfo> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        reject(new Error('Unexpected server address'));
        return;
      }
      resolve(addr);
    });
  });
}

export function closeHttp(server: http.Server): Promise<void> {
  return new Promise((resolve, reject) => {
    if (!server.listening) {
      resolve();
      return;
    }
    server.closeAllConnections?.();
    server.close((err) => (err ? reject(err) : resolve()));
  });
}

export async function dispatchHttp(
  httpServer: http.Server,
  opts: {
    method: string;
    url: string;
    remoteAddress: string;
    remotePort: number;
    headers?: Record<string, string>;
    body?: unknown;
    defaultHost?: string;
  },
): Promise<{ statusCode: number; headers: Record<string, string>; json: Record<string, unknown> }> {
  const isJsonObj = opts.body !== undefined && typeof opts.body !== 'string';
  const payload =
    opts.body === undefined ? '' : typeof opts.body === 'string' ? opts.body : JSON.stringify(opts.body);
  const req = Readable.from(payload ? [Buffer.from(payload, 'utf8')] : []) as unknown as http.IncomingMessage;
  req.method = opts.method;
  req.url = opts.url;
  req.headers = {
    ...(opts.defaultHost ? { host: opts.defaultHost } : {}),
    ...(isJsonObj ? { 'content-type': 'application/json' } : {}),
    ...(opts.headers ?? {}),
  };
  (req as unknown as { socket: { remoteAddress: string; remotePort: number } }).socket = {
    remoteAddress: opts.remoteAddress,
    remotePort: opts.remotePort,
  };

  return new Promise((resolve) => {
    const resEmitter = new EventEmitter();
    const chunks: Buffer[] = [];
    let statusCode = 200;
    let respHeaders: Record<string, string> = {};

    const fakeRes = Object.assign(resEmitter, {
      statusCode: 200,
      writeHead(code: number, hdrs: Record<string, string> = {}) {
        statusCode = code;
        respHeaders = hdrs;
        return this;
      },
      write(chunk: Buffer | string) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        return true;
      },
      end(chunk?: Buffer | string) {
        if (chunk !== undefined) {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        }
        const text = Buffer.concat(chunks).toString('utf8');
        resolve({
          statusCode,
          headers: respHeaders,
          json: text ? (JSON.parse(text) as Record<string, unknown>) : {},
        });
        return this;
      },
    }) as unknown as http.ServerResponse;

    httpServer.emit('request', req, fakeRes);
  });
}
