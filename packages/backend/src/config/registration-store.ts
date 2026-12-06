import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { type PendingDeviceRegistration, SecurityError } from '@tailnet-console/shared';

const MAX_PENDING_REGISTRATIONS = 100;

/**
 * Promise-serialized store for pending remote device self-registrations.
 */
export class RegistrationStore {
  private readonly entries = new Map<string, PendingDeviceRegistration>();
  private writeChain: Promise<void> = Promise.resolve();

  constructor(private readonly persistPath?: string) {}

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.writeChain.then(fn, fn);
    this.writeChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async persist(): Promise<void> {
    if (!this.persistPath) return;
    const dir = path.dirname(this.persistPath);
    await fs.mkdir(dir, { recursive: true });
    const tmpPath = path.join(dir, `.pending-devices.tmp-${process.pid}-${crypto.randomUUID()}`);
    const payload = JSON.stringify(this.list(), null, 2);
    await fs.writeFile(tmpPath, payload, { encoding: 'utf8', mode: 0o640 });
    await fs.rename(tmpPath, this.persistPath);
  }

  async load(): Promise<void> {
    if (!this.persistPath) return;
    try {
      const raw = await fs.readFile(this.persistPath, 'utf8');
      const parsed = JSON.parse(raw) as unknown;
      if (!Array.isArray(parsed)) {
        throw new Error('pending-devices.json must contain a JSON array');
      }
      this.entries.clear();
      for (const item of parsed) {
        if (
          typeof item === 'object' &&
          item !== null &&
          typeof (item as PendingDeviceRegistration).hostname === 'string'
        ) {
          const entry = item as PendingDeviceRegistration;
          this.entries.set(entry.hostname, entry);
        }
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') {
        return;
      }
      throw err;
    }
  }

  list(): PendingDeviceRegistration[] {
    return Array.from(this.entries.values()).sort((a, b) =>
      b.updatedAt.localeCompare(a.updatedAt),
    );
  }

  get(hostname: string): PendingDeviceRegistration | undefined {
    return this.entries.get(hostname);
  }

  upsert(reg: PendingDeviceRegistration): Promise<PendingDeviceRegistration> {
    return this.enqueue(async () => {
      const existing = this.entries.get(reg.hostname);
      if (!existing && this.entries.size >= MAX_PENDING_REGISTRATIONS) {
        throw new SecurityError(
          'REGISTRATION_QUEUE_FULL',
          `Pending registration queue is at capacity (${MAX_PENDING_REGISTRATIONS})`,
          429,
        );
      }
      this.entries.set(reg.hostname, reg);
      try {
        await this.persist();
      } catch (err) {
        if (existing) {
          this.entries.set(reg.hostname, existing);
        } else {
          this.entries.delete(reg.hostname);
        }
        throw err;
      }
      return reg;
    });
  }

  delete(hostname: string): Promise<boolean> {
    return this.enqueue(async () => {
      const existing = this.entries.get(hostname);
      if (!existing) {
        return false;
      }
      this.entries.delete(hostname);
      try {
        await this.persist();
      } catch (err) {
        this.entries.set(hostname, existing);
        throw err;
      }
      return true;
    });
  }
}
