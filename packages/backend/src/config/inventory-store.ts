import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { type DeviceSummary, SecurityError } from '@tailnet-console/shared';
import { type DevicesInventory, serializeDevicesInventoryYaml } from './devices.js';

/**
 * Thread-safe (promise-serialized) inventory store with atomic devices.yaml persistence.
 */
export class InventoryStore {
  private writeChain: Promise<void> = Promise.resolve();

  constructor(
    readonly inventory: DevicesInventory,
    private readonly configPath?: string,
  ) {}

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.writeChain.then(fn, fn);
    this.writeChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async persist(): Promise<void> {
    if (!this.configPath) return;
    const dir = path.dirname(this.configPath);
    await fs.mkdir(dir, { recursive: true });
    const tmpPath = path.join(dir, `.devices.yaml.tmp-${process.pid}-${crypto.randomUUID()}`);
    const yamlText = serializeDevicesInventoryYaml(this.inventory);
    await fs.writeFile(tmpPath, yamlText, { encoding: 'utf8', mode: 0o640 });
    await fs.rename(tmpPath, this.configPath);
  }

  addRemoteDevice(device: DeviceSummary): Promise<DeviceSummary> {
    return this.enqueue(async () => {
      if (device.transport !== 'ssh') {
        throw new SecurityError(
          'LOCAL_TRANSPORT_CONFIG_ONLY',
          'Local hub devices must be configured directly in devices.yaml',
          403,
        );
      }
      if (this.inventory.devices.has(device.hostname)) {
        throw new SecurityError(
          'DEVICE_ALREADY_EXISTS',
          `Device "${device.hostname}" is already configured`,
          409,
        );
      }
      this.inventory.devices.set(device.hostname, device);
      try {
        await this.persist();
      } catch (err) {
        this.inventory.devices.delete(device.hostname);
        throw err;
      }
      return device;
    });
  }

  updateRemoteDevice(hostname: string, updated: DeviceSummary): Promise<DeviceSummary> {
    return this.enqueue(async () => {
      const existing = this.inventory.devices.get(hostname);
      if (!existing) {
        throw new SecurityError('DEVICE_NOT_FOUND', `Unknown device "${hostname}"`, 404);
      }
      if (existing.transport === 'local') {
        throw new SecurityError(
          'LOCAL_DEVICE_IMMUTABLE',
          'Local hub devices cannot be modified via the API; edit devices.yaml directly',
          403,
        );
      }
      if (updated.transport !== 'ssh') {
        throw new SecurityError(
          'LOCAL_TRANSPORT_CONFIG_ONLY',
          'Local hub devices must be configured directly in devices.yaml',
          403,
        );
      }
      this.inventory.devices.set(hostname, updated);
      try {
        await this.persist();
      } catch (err) {
        this.inventory.devices.set(hostname, existing);
        throw err;
      }
      return updated;
    });
  }

  deleteRemoteDevice(hostname: string): Promise<DeviceSummary> {
    return this.enqueue(async () => {
      const existing = this.inventory.devices.get(hostname);
      if (!existing) {
        throw new SecurityError('DEVICE_NOT_FOUND', `Unknown device "${hostname}"`, 404);
      }
      if (existing.transport === 'local') {
        throw new SecurityError(
          'LOCAL_DEVICE_IMMUTABLE',
          'Local hub devices cannot be removed via the API; edit devices.yaml directly',
          403,
        );
      }
      this.inventory.devices.delete(hostname);
      try {
        await this.persist();
      } catch (err) {
        this.inventory.devices.set(hostname, existing);
        throw err;
      }
      return existing;
    });
  }
}
