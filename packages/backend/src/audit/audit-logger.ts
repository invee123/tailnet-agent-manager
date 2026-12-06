import fs from 'node:fs/promises';
import path from 'node:path';
import type { AuditEvent } from '@tailnet-console/shared';

export class AuditLogger {
  private dirReady = false;
  private queue: Promise<void> = Promise.resolve();

  constructor(private readonly filePath: string) {}

  record(event: AuditEvent): Promise<void> {
    const line = `${JSON.stringify(event)}\n`;
    const next = this.queue.then(async () => {
      if (!this.dirReady) {
        await fs.mkdir(path.dirname(this.filePath), { recursive: true, mode: 0o700 });
        this.dirReady = true;
      }
      await fs.appendFile(this.filePath, line, { encoding: 'utf8', flag: 'a', mode: 0o600 });
    });
    this.queue = next.catch((err) => {
      console.error('[audit] failed to append audit event:', err);
    });
    return this.queue;
  }

  async flush(): Promise<void> {
    await this.queue;
  }
}
