import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { SecurityError, type TailscaleIdentity, validateBindAddress } from '@tailnet-console/shared';
import { AuditLogger } from './audit/audit-logger.js';
import {
  collectLocalHubHostnames,
  validateHostHeader,
  validateRequestOrigin,
} from './auth/request-guard.js';
import {
  createLocalApiConfigFromEnv,
  normalizeSocketIp,
  TailscaleAuthenticator,
  TailscaleLocalApiClient,
} from './auth/tailscale-whois.js';
import type { DevicesInventory } from './config/devices.js';
import type { BackendEnvConfig } from './config/env.js';
import { InventoryStore } from './config/inventory-store.js';
import { RegistrationStore } from './config/registration-store.js';
import {
  type BackendContext,
  createRequestId,
  HttpRouter,
  sendError,
  sendJson,
} from './router.js';
import { registerDeviceRoutes } from './routes/devices.js';
import { registerExecRoutes } from './routes/exec.js';
import { registerFileRoutes } from './routes/files.js';
import { registerRegistrationRoutes } from './routes/registrations.js';
import { registerSessionRoutes } from './routes/sessions.js';
import { attachSessionWebSocketHandler } from './routes/session-ws.js';
import { serveStaticAsset } from './routes/static.js';
import { LocalTransport } from './ssh/local-transport.js';
import { MockSshTransport } from './ssh/mock-transport.js';
import { Ssh2Transport } from './ssh/ssh2-transport.js';
import { RoutingTransport, type SshTransport } from './ssh/transport.js';

export interface CreateBackendServerOptions {
  env: BackendEnvConfig;
  host: string;
  inventory: DevicesInventory;
  inventoryStore?: InventoryStore;
  registrationStore?: RegistrationStore;
  transport?: SshTransport;
  localApiClient?: TailscaleLocalApiClient;
}

export interface RunningBackendServer {
  httpServer: http.Server;
  context: BackendContext;
  start(): Promise<AddressInfo>;
  stop(): Promise<void>;
}

export function createBackendServer(options: CreateBackendServerOptions): RunningBackendServer {
  const bindHost = validateBindAddress(options.host, {
    allowLoopback: options.env.authMode === 'local-dev',
  });

  const audit = new AuditLogger(options.env.auditLogPath);
  const localApiClient =
    options.localApiClient ?? new TailscaleLocalApiClient(createLocalApiConfigFromEnv(options.env));
  const authenticator = new TailscaleAuthenticator(
    options.env.authMode,
    localApiClient,
    options.inventory.auth,
  );
  const inventoryStore = options.inventoryStore ?? new InventoryStore(options.inventory);
  const registrationStore = options.registrationStore ?? new RegistrationStore();
  const allowPeerDiscovery =
    options.env.authMode === 'tailscale-whois' || options.localApiClient !== undefined;
  const protectedFilePaths = Array.from(
    new Set(
      [
        options.env.devicesConfigPath,
        options.env.pendingDevicesPath,
        options.env.auditLogPath,
        path.join(path.dirname(options.env.devicesConfigPath), 'env'),
        options.env.envFilePath,
        options.env.sshPrivateKeyPath,
        options.env.tailscaleLocalApiProofFile,
      ].filter((p): p is string => Boolean(p)),
    ),
  );
  const protectedDirPaths = [options.env.tailscaleLocalApiDir];
  const transport: SshTransport =
    options.transport ??
    (options.env.sshMode === 'mock'
      ? new MockSshTransport()
      : new RoutingTransport({
          ssh: new Ssh2Transport({
            connectTimeoutMs: options.inventory.defaults.connectTimeoutMs,
            hostKeyChecking: options.env.hostKeyChecking,
            privateKeyPath: options.env.sshPrivateKeyPath,
            localApiClient,
          }),
          local: new LocalTransport({
            defaultTimeoutMs: options.inventory.defaults.commandTimeoutMs,
            protectedFilePaths,
            protectedDirPaths,
          }),
        }));

  const context: BackendContext = {
    authMode: options.env.authMode,
    boundHost: bindHost,
    inventory: inventoryStore.inventory,
    inventoryStore,
    registrationStore,
    authenticator,
    localApiClient,
    allowPeerDiscovery,
    sshPrivateKeyPath: options.env.sshPrivateKeyPath,
    transport,
    audit,
    frontendDistDir: options.env.frontendDistDir,
  };

  const router = new HttpRouter();
  registerDeviceRoutes(router);
  registerRegistrationRoutes(router);
  registerExecRoutes(router);
  registerFileRoutes(router);
  registerSessionRoutes(router);

  const httpServer = http.createServer((req, res) => {
    void handleHttpRequest(req, res, router, context);
  });
  const wss = attachSessionWebSocketHandler(httpServer, context);

  return {
    httpServer,
    context,
    start() {
      return new Promise((resolve, reject) => {
        const onError = (err: Error) => {
          reject(err);
        };
        httpServer.once('error', onError);
        httpServer.listen(options.env.port, bindHost, () => {
          httpServer.off('error', onError);
          const addr = httpServer.address();
          if (!addr || typeof addr === 'string') {
            reject(new Error('Unexpected server address type'));
            return;
          }
          resolve(addr);
        });
      });
    },
    async stop() {
      for (const client of wss.clients) {
        client.close(1001, 'Server shutting down');
      }
      await new Promise<void>((resolve, reject) => {
        wss.close(() => {
          if (!httpServer.listening) {
            resolve();
            return;
          }
          httpServer.close((err) => {
            if (err) reject(err);
            else resolve();
          });
        });
      });
      await transport.close?.();
      await audit.flush();
    },
  };
}

async function handleHttpRequest(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  router: HttpRouter,
  ctx: BackendContext,
): Promise<void> {
  const requestId = createRequestId();
  const url = new URL(req.url ?? '/', 'http://localhost');
  const method = req.method ?? 'GET';
  let identity: TailscaleIdentity | undefined;

  try {
    const normalizedHost = validateHostHeader(req, {
      boundHost: ctx.boundHost,
      authMode: ctx.authMode,
      allowedHostnames: collectLocalHubHostnames(ctx.inventory.devices.values()),
    });
    validateRequestOrigin(req, normalizedHost, {
      isApi: url.pathname.startsWith('/api/'),
    });
    identity = await ctx.authenticator.authenticate(req);
    const matched = router.match(method, url.pathname);
    if (matched) {
      await matched.handler(ctx, {
        req,
        res,
        url,
        params: matched.params,
        requestId,
        identity,
      });
      return;
    }

    if (!url.pathname.startsWith('/api/') && (method === 'GET' || method === 'HEAD')) {
      const served = await serveStaticAsset(ctx.frontendDistDir, url.pathname, res);
      if (served) return;
    }

    sendJson(res, 404, {
      error: { code: 'NOT_FOUND', message: `Route ${method} ${url.pathname} not found`, requestId },
    });
  } catch (err) {
    const isPreRouteGuardError =
      err instanceof SecurityError &&
      (err.code.startsWith('AUTH_') ||
        err.code.startsWith('CSRF_') ||
        err.code.startsWith('HOST_') ||
        err.code === 'INVALID_HOST');
    if (isPreRouteGuardError) {
      await ctx.audit.record({
        ts: new Date().toISOString(),
        requestId,
        actor: identity?.loginName ?? 'unauthenticated',
        actorNode: identity?.nodeName ?? '',
        remoteIp: normalizeSocketIp(req.socket.remoteAddress),
        device: '*',
        op: 'auth',
        action: `${method} ${url.pathname}`,
        target: url.pathname,
        outcome: 'deny',
        statusCode: err.statusCode,
        error: err.message,
      });
    }
    sendError(res, err, requestId);
  }
}
