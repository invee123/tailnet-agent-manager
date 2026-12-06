import path from 'node:path';
import {
  type FileWriteRequest,
  SecurityError,
  validateRemotePath,
} from '@tailnet-console/shared';
import { assertContentType } from '../auth/request-guard.js';
import { type HttpRouter, readJsonBody, readRawBody, sendJson } from '../router.js';
import { requireDevice, runAuditedDeviceOp } from './helpers.js';

const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;
const utf8Decoder = new TextDecoder('utf-8', { fatal: true });

function encodeReadPayload(bytes: Buffer): { content: string; encoding: 'utf8' | 'base64' } {
  if (!bytes.includes(0)) {
    try {
      return { content: utf8Decoder.decode(bytes), encoding: 'utf8' };
    } catch {
      // Fall through to base64 for non-UTF-8 files.
    }
  }
  return { content: bytes.toString('base64'), encoding: 'base64' };
}

export function registerFileRoutes(router: HttpRouter): void {
  router.add('GET', '/api/devices/:device/files', async (ctx, reqCtx) => {
    const device = requireDevice(ctx, reqCtx.params.device);
    const rawPath = reqCtx.url.searchParams.get('path') ?? device.allowedRoots[0] ?? '/';
    const result = await runAuditedDeviceOp(
      ctx,
      reqCtx,
      { device, op: 'files-read', action: 'list-files', target: rawPath },
      async () => {
        const validated = validateRemotePath(rawPath, device.allowedRoots);
        const listed = await ctx.transport.listFiles(device, validated);
        return { device: device.hostname, path: listed.path, entries: listed.entries };
      },
    );
    sendJson(reqCtx.res, 200, result);
  });

  router.add('GET', '/api/devices/:device/files/read', async (ctx, reqCtx) => {
    const device = requireDevice(ctx, reqCtx.params.device);
    const rawPath = reqCtx.url.searchParams.get('path') ?? '';
    const result = await runAuditedDeviceOp(
      ctx,
      reqCtx,
      { device, op: 'files-read', action: 'read-file', target: rawPath || '<empty>' },
      async () => {
        const validated = validateRemotePath(rawPath, device.allowedRoots);
        const read = await ctx.transport.readFile(device, validated);
        const encoded = encodeReadPayload(read.bytes);
        return {
          device: device.hostname,
          path: read.path,
          content: encoded.content,
          encoding: encoded.encoding,
          size: read.bytes.length,
          mtimeMs: read.mtimeMs,
        };
      },
    );
    sendJson(reqCtx.res, 200, result);
  });

  router.add('GET', '/api/devices/:device/files/download', async (ctx, reqCtx) => {
    const device = requireDevice(ctx, reqCtx.params.device);
    const rawPath = reqCtx.url.searchParams.get('path') ?? '';
    const file = await runAuditedDeviceOp(
      ctx,
      reqCtx,
      { device, op: 'files-read', action: 'download-file', target: rawPath || '<empty>' },
      async () => {
        const validated = validateRemotePath(rawPath, device.allowedRoots);
        return ctx.transport.readFile(device, validated);
      },
    );

    const filename = path.posix.basename(file.path).replace(/["\r\n]/g, '_');
    reqCtx.res.writeHead(200, {
      'Content-Type': 'application/octet-stream',
      'Content-Disposition': `attachment; filename="${filename}"`,
      'Content-Length': String(file.bytes.length),
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    });
    reqCtx.res.end(file.bytes);
  });

  router.add('PUT', '/api/devices/:device/files/write', async (ctx, reqCtx) => {
    const device = requireDevice(ctx, reqCtx.params.device);
    const body = await readJsonBody<Partial<FileWriteRequest>>(reqCtx.req, MAX_UPLOAD_BYTES + 1024 * 1024);
    const rawPath = typeof body.path === 'string' ? body.path : '';
    const result = await runAuditedDeviceOp(
      ctx,
      reqCtx,
      { device, op: 'files-write', action: 'write-file', target: rawPath || '<empty>' },
      async () => {
        const validated = validateRemotePath(rawPath, device.allowedRoots);
        if (typeof body.content !== 'string') {
          throw new SecurityError('INVALID_CONTENT', 'content must be a string', 400);
        }
        const encoding = body.encoding ?? 'utf8';
        if (encoding !== 'utf8' && encoding !== 'base64') {
          throw new SecurityError('INVALID_ENCODING', 'encoding must be "utf8" or "base64"', 400);
        }
        const buf = Buffer.from(body.content, encoding);
        const written = await ctx.transport.writeFile(device, validated, buf);
        return { device: device.hostname, path: written.path, bytesWritten: written.bytesWritten };
      },
    );
    sendJson(reqCtx.res, 200, result);
  });

  router.add('POST', '/api/devices/:device/files/upload', async (ctx, reqCtx) => {
    const device = requireDevice(ctx, reqCtx.params.device);
    const rawPath = reqCtx.url.searchParams.get('path') ?? '';
    const result = await runAuditedDeviceOp(
      ctx,
      reqCtx,
      { device, op: 'files-write', action: 'upload-file', target: rawPath || '<empty>' },
      async () => {
        assertContentType(reqCtx.req, 'application/octet-stream');
        const validated = validateRemotePath(rawPath, device.allowedRoots);
        const bytes = await readRawBody(reqCtx.req, MAX_UPLOAD_BYTES);
        const written = await ctx.transport.writeFile(device, validated, bytes);
        return { device: device.hostname, path: written.path, bytesWritten: written.bytesWritten };
      },
    );
    sendJson(reqCtx.res, 200, result);
  });
}
