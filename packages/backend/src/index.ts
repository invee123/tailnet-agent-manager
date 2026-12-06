import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SecurityError } from '@tailnet-console/shared';
import {
  createLocalApiConfigFromEnv,
  discoverLocalTailscaleIp,
  type TailscaleLocalApiConfig,
} from './auth/tailscale-whois.js';
import { type DevicesInventory, loadDevicesInventory } from './config/devices.js';
import { type BackendEnvConfig, loadBackendEnv } from './config/env.js';
import { InventoryStore } from './config/inventory-store.js';
import { RegistrationStore } from './config/registration-store.js';
import {
  createBackendServer,
  type CreateBackendServerOptions,
  type RunningBackendServer,
} from './server.js';

export interface StartWithRetryDeps {
  discoverIp?: (localApi: TailscaleLocalApiConfig) => Promise<string | null>;
  createServer?: (options: CreateBackendServerOptions) => RunningBackendServer;
  sleep?: (ms: number) => Promise<void>;
  log?: (message: string) => void;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function startBackendWithBindRetry(
  env: BackendEnvConfig,
  inventory: DevicesInventory,
  deps: StartWithRetryDeps = {},
  stores?: { inventoryStore?: InventoryStore; registrationStore?: RegistrationStore },
): Promise<{ server: RunningBackendServer; addr: AddressInfo; host: string }> {
  const discoverIp = deps.discoverIp ?? ((cfg) => discoverLocalTailscaleIp(cfg));
  const createServer = deps.createServer ?? createBackendServer;
  const sleep = deps.sleep ?? defaultSleep;
  const log = deps.log ?? ((msg: string) => console.warn(msg));
  const localApiConfig = createLocalApiConfigFromEnv(env);

  for (let attempt = 0; attempt <= env.bindRetries; attempt += 1) {
    let host = env.host;
    if (!host) {
      host = (await discoverIp(localApiConfig)) ?? undefined;
    }
    if (!host && env.authMode === 'local-dev') {
      host = '127.0.0.1';
    }

    if (!host) {
      if (attempt < env.bindRetries) {
        const delayMs = Math.min(15_000, env.bindRetryDelayMs * 2 ** attempt);
        log(
          `[tailnet-console] Tailscale IP not ready yet; retrying in ${delayMs}ms (${attempt + 1}/${env.bindRetries})`,
        );
        await sleep(delayMs);
        continue;
      }
      throw new Error(
        'Unable to determine Tailscale bind IP from Tailscale LocalAPI or local tailnet interfaces; set TAILNET_CONSOLE_HOST to your 100.x.y.z Tailscale IP',
      );
    }

    const server = createServer({
      env,
      host,
      inventory,
      inventoryStore: stores?.inventoryStore,
      registrationStore: stores?.registrationStore,
    });
    try {
      const addr = await server.start();
      return { server, addr, host };
    } catch (err) {
      await server.stop().catch(() => undefined);
      if (err instanceof SecurityError) {
        throw err;
      }
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code === 'EADDRNOTAVAIL' && attempt < env.bindRetries) {
        const delayMs = Math.min(15_000, env.bindRetryDelayMs * 2 ** attempt);
        log(
          `[tailnet-console] Tailnet address ${host} unavailable (${code}); retrying in ${delayMs}ms (${attempt + 1}/${env.bindRetries})`,
        );
        await sleep(delayMs);
        continue;
      }
      throw err;
    }
  }

  throw new Error('Exhausted retries binding to Tailscale interface');
}

async function main(): Promise<void> {
  const env = loadBackendEnv();
  const inventory = await loadDevicesInventory(env.devicesConfigPath);
  const inventoryStore = new InventoryStore(inventory, env.devicesConfigPath);
  const registrationStore = new RegistrationStore(env.pendingDevicesPath);
  await registrationStore.load();
  const { server, addr } = await startBackendWithBindRetry(env, inventory, {}, {
    inventoryStore,
    registrationStore,
  });

  console.log(
    `[tailnet-console] listening on http://${addr.address}:${addr.port} ` +
      `(auth=${env.authMode}, localApi=${env.tailscaleLocalApi}, ssh=${env.sshMode}, devices=${inventory.devices.size})`,
  );

  let stopping = false;
  const shutdown = (signal: string) => {
    if (stopping) return;
    stopping = true;
    console.log(`[tailnet-console] received ${signal}, shutting down...`);
    server.stop().then(
      () => process.exit(0),
      (err) => {
        console.error('[tailnet-console] shutdown error:', err);
        process.exit(1);
      },
    );
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

function isEntrypoint(): boolean {
  if (!process.argv[1]) return false;
  try {
    const entry = fs.realpathSync(path.resolve(process.argv[1]));
    const self = fs.realpathSync(fileURLToPath(import.meta.url));
    return entry === self;
  } catch {
    return false;
  }
}

if (isEntrypoint()) {
  main().catch((err) => {
    console.error('[tailnet-console] fatal startup error:', err);
    process.exit(1);
  });
}
