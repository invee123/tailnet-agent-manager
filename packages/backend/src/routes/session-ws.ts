import http from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocket, WebSocketServer } from 'ws';
import {
  assertDeviceOpAllowed,
  clampTerminalSize,
  parseTerminalClientMessage,
  resolveDeviceSessionMode,
  SecurityError,
  type TailscaleIdentity,
  type TerminalServerMessage,
  validateSessionName,
} from '@tailnet-console/shared';
import {
  collectLocalHubHostnames,
  validateHostHeader,
  validateRequestOrigin,
} from '../auth/request-guard.js';
import { type BackendContext, createRequestId } from '../router.js';
import { normalizeSocketIp } from '../auth/tailscale-whois.js';
import { requireDevice } from './helpers.js';

const WS_SESSION_PATTERN = /^\/api\/devices\/([^/]+)\/sessions\/([^/]+)\/ws$/;
const MAX_CONCURRENT_WS_SESSIONS = 32;

function writeHttpRejection(socket: Duplex, statusCode: number, message: string): void {
  const reasonMap: Record<number, string> = {
    400: 'Bad Request',
    401: 'Unauthorized',
    403: 'Forbidden',
    404: 'Not Found',
    415: 'Unsupported Media Type',
    429: 'Too Many Requests',
    500: 'Internal Server Error',
  };
  const reason = reasonMap[statusCode] ?? 'Bad Request';
  socket.write(
    `HTTP/1.1 ${statusCode} ${reason}\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\n${message}\n`,
  );
  socket.destroy();
}

function sendWsMessage(ws: WebSocket, msg: TerminalServerMessage): void {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(msg));
  }
}

export function attachSessionWebSocketHandler(
  server: http.Server,
  ctx: BackendContext,
): WebSocketServer {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 });
  let reservedSessions = 0;

  server.on('upgrade', (req, socket, head) => {
    void (async () => {
      const requestId = createRequestId();
      const url = new URL(req.url ?? '/', 'http://localhost');
      const match = WS_SESSION_PATTERN.exec(url.pathname);
      if (!match) {
        writeHttpRejection(socket, 404, 'WebSocket route not found');
        return;
      }

      const rawDeviceEnc = match[1] ?? '';
      const rawSessionEnc = match[2] ?? '';
      let rawDevice = rawDeviceEnc;
      let rawSession = rawSessionEnc;
      let identity: TailscaleIdentity | undefined;
      let releaseReservation = (): void => {};

      try {
        try {
          rawDevice = decodeURIComponent(rawDeviceEnc);
          rawSession = decodeURIComponent(rawSessionEnc);
        } catch (err) {
          if (err instanceof URIError) {
            throw new SecurityError('INVALID_URI', 'Malformed percent-encoding in WebSocket path', 400);
          }
          throw err;
        }

        if (wss.clients.size + reservedSessions >= MAX_CONCURRENT_WS_SESSIONS) {
          throw new SecurityError(
            'TOO_MANY_SESSIONS',
            'Too many concurrent terminal WebSocket connections',
            429,
          );
        }
        reservedSessions += 1;
        let reservationHeld = true;
        releaseReservation = () => {
          if (!reservationHeld) return;
          reservationHeld = false;
          reservedSessions -= 1;
        };

        const normalizedHost = validateHostHeader(req, {
          boundHost: ctx.boundHost,
          authMode: ctx.authMode,
          allowedHostnames: collectLocalHubHostnames(ctx.inventory.devices.values()),
        });
        validateRequestOrigin(req, normalizedHost, { isWebSocket: true });

        identity = await ctx.authenticator.authenticate(req);
        const device = requireDevice(ctx, rawDevice);
        assertDeviceOpAllowed(device, 'sessions');
        const session = validateSessionName(rawSession);
        const colsParam = Number(url.searchParams.get('cols') ?? '100');
        const rowsParam = Number(url.searchParams.get('rows') ?? '30');
        const size = clampTerminalSize(colsParam, rowsParam);
        const verifiedIdentity = identity;

        wss.handleUpgrade(req, socket, head, (ws) => {
          releaseReservation();
          void handleTerminalSocket(ws, ctx, {
            requestId,
            identity: verifiedIdentity,
            device,
            session,
            cols: size.cols,
            rows: size.rows,
          });
        });
      } catch (err) {
        releaseReservation();
        const statusCode = err instanceof SecurityError ? err.statusCode : 500;
        const message = err instanceof SecurityError ? err.message : 'Upgrade rejected';
        await ctx.audit.record({
          ts: new Date().toISOString(),
          requestId,
          actor: identity?.loginName ?? 'unauthenticated',
          actorNode: identity?.nodeName ?? '',
          remoteIp: normalizeSocketIp(req.socket.remoteAddress),
          device: rawDevice || '*',
          op: 'sessions',
          action: 'session-attach',
          target: rawSession || '*',
          outcome: 'deny',
          statusCode,
          error: err instanceof Error ? err.message : message,
        });
        writeHttpRejection(socket, statusCode, message);
      }
    })();
  });

  return wss;
}

async function handleTerminalSocket(
  ws: WebSocket,
  ctx: BackendContext,
  opts: {
    requestId: string;
    identity: Awaited<ReturnType<BackendContext['authenticator']['authenticate']>>;
    device: ReturnType<typeof requireDevice>;
    session: string;
    cols: number;
    rows: number;
  },
): Promise<void> {
  const attachedAt = Date.now();
  try {
    const pty = await ctx.transport.openSessionPty(
      opts.device,
      opts.session,
      opts.cols,
      opts.rows,
    );

    await ctx.audit.record({
      ts: new Date().toISOString(),
      requestId: opts.requestId,
      actor: opts.identity.loginName,
      actorNode: opts.identity.nodeName,
      remoteIp: opts.identity.remoteIp,
      device: opts.device.hostname,
      op: 'sessions',
      action: 'session-attach',
      target: opts.session,
      outcome: 'allow',
      statusCode: 101,
    });

    sendWsMessage(ws, {
      type: 'ready',
      device: opts.device.hostname,
      session: opts.session,
      sessionMode: resolveDeviceSessionMode(opts.device),
      cols: opts.cols,
      rows: opts.rows,
    });

    pty.onData((chunk) => sendWsMessage(ws, { type: 'output', data: chunk }));
    pty.onError((err) => {
      const message = err instanceof SecurityError ? err.message : 'Terminal session error';
      sendWsMessage(ws, { type: 'error', message });
      ws.close(1011, 'PTY error');
    });
    pty.onExit((code, signal) => {
      sendWsMessage(ws, { type: 'exit', code, signal });
      if (ws.readyState === WebSocket.OPEN) {
        ws.close(1000, 'Session ended');
      }
    });

    ws.on('message', (rawData) => {
      const text = typeof rawData === 'string' ? rawData : rawData.toString('utf8');
      const msg = parseTerminalClientMessage(text);
      if (!msg) {
        sendWsMessage(ws, { type: 'error', message: 'Invalid WebSocket frame' });
        return;
      }
      if (msg.type === 'input') {
        pty.write(msg.data);
      } else if (msg.type === 'resize') {
        pty.resize(msg.cols, msg.rows);
      } else if (msg.type === 'ping') {
        sendWsMessage(ws, { type: 'pong' });
      }
    });

    ws.on('close', () => {
      pty.close();
      void ctx.audit.record({
        ts: new Date().toISOString(),
        requestId: opts.requestId,
        actor: opts.identity.loginName,
        actorNode: opts.identity.nodeName,
        remoteIp: opts.identity.remoteIp,
        device: opts.device.hostname,
        op: 'sessions',
        action: 'session-detach',
        target: opts.session,
        outcome: 'allow',
        durationMs: Date.now() - attachedAt,
      });
    });
  } catch (err) {
    const message =
      err instanceof SecurityError ? err.message : 'Failed to open remote terminal session';
    const auditError = err instanceof Error ? err.message : message;
    await ctx.audit.record({
      ts: new Date().toISOString(),
      requestId: opts.requestId,
      actor: opts.identity.loginName,
      actorNode: opts.identity.nodeName,
      remoteIp: opts.identity.remoteIp,
      device: opts.device.hostname,
      op: 'sessions',
      action: 'session-attach',
      target: opts.session,
      outcome: 'error',
      durationMs: Date.now() - attachedAt,
      error: auditError,
    });
    sendWsMessage(ws, { type: 'error', message });
    ws.close(1011, 'Attach failed');
  }
}
