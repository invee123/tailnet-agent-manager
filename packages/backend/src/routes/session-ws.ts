import http from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocket, WebSocketServer } from 'ws';
import {
  assertDeviceOpAllowed,
  clampTerminalSize,
  parseTerminalClientMessage,
  SecurityError,
  type TerminalServerMessage,
  validateSessionName,
} from '@tailnet-console/shared';
import { type BackendContext, createRequestId } from '../router.js';
import { normalizeSocketIp } from '../auth/tailscale-whois.js';
import { requireDevice } from './helpers.js';

const WS_SESSION_PATTERN = /^\/api\/devices\/([^/]+)\/sessions\/([^/]+)\/ws$/;

function writeHttpRejection(socket: Duplex, statusCode: number, message: string): void {
  const reason = statusCode === 401 ? 'Unauthorized' : statusCode === 403 ? 'Forbidden' : statusCode === 404 ? 'Not Found' : 'Bad Request';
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

  server.on('upgrade', (req, socket, head) => {
    void (async () => {
      const requestId = createRequestId();
      const url = new URL(req.url ?? '/', 'http://localhost');
      const match = WS_SESSION_PATTERN.exec(url.pathname);
      if (!match) {
        writeHttpRejection(socket, 404, 'WebSocket route not found');
        return;
      }

      const rawDevice = decodeURIComponent(match[1] ?? '');
      const rawSession = decodeURIComponent(match[2] ?? '');

      try {
        const identity = await ctx.authenticator.authenticate(req);
        const device = requireDevice(ctx, rawDevice);
        assertDeviceOpAllowed(device, 'sessions');
        const session = validateSessionName(rawSession);
        const colsParam = Number(url.searchParams.get('cols') ?? '100');
        const rowsParam = Number(url.searchParams.get('rows') ?? '30');
        const size = clampTerminalSize(colsParam, rowsParam);

        wss.handleUpgrade(req, socket, head, (ws) => {
          void handleTerminalSocket(ws, ctx, {
            requestId,
            identity,
            device,
            session,
            cols: size.cols,
            rows: size.rows,
          });
        });
      } catch (err) {
        const statusCode = err instanceof SecurityError ? err.statusCode : 500;
        const message = err instanceof Error ? err.message : 'Upgrade rejected';
        await ctx.audit.record({
          ts: new Date().toISOString(),
          requestId,
          actor: 'unauthenticated',
          actorNode: '',
          remoteIp: normalizeSocketIp(req.socket.remoteAddress),
          device: rawDevice || '*',
          op: 'sessions',
          action: 'session-attach',
          target: rawSession || '*',
          outcome: 'deny',
          statusCode,
          error: message,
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
      cols: opts.cols,
      rows: opts.rows,
    });

    pty.onData((chunk) => sendWsMessage(ws, { type: 'output', data: chunk }));
    pty.onError((err) => {
      sendWsMessage(ws, { type: 'error', message: err.message });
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
    const message = err instanceof Error ? err.message : 'Failed to open remote tmux session';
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
      error: message,
    });
    sendWsMessage(ws, { type: 'error', message });
    ws.close(1011, 'Attach failed');
  }
}
