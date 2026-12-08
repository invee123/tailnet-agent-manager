import {
  type DeviceSummary,
  type ExecResult,
  type FileEntry,
  SecurityError,
  type TmuxSessionInfo,
} from '@tailnet-console/shared';

export interface PtyChannel {
  write(data: string): void;
  resize(cols: number, rows: number): void;
  close(): void;
  onData(cb: (chunk: string) => void): void;
  onExit(cb: (code: number | null, signal: string | null) => void): void;
  onError(cb: (err: Error) => void): void;
}

export interface ReadFileBytesResult {
  path: string;
  bytes: Buffer;
  mtimeMs: number;
}

export interface WriteFileBytesResult {
  path: string;
  bytesWritten: number;
}

export interface SshTransport {
  exec(
    device: DeviceSummary,
    argv: string[],
    options: { cwd?: string; timeoutMs: number },
  ): Promise<ExecResult>;

  listFiles(device: DeviceSummary, remotePath: string): Promise<{ path: string; entries: FileEntry[] }>;

  readFile(device: DeviceSummary, remotePath: string): Promise<ReadFileBytesResult>;

  writeFile(device: DeviceSummary, remotePath: string, data: Buffer): Promise<WriteFileBytesResult>;

  listSessions(device: DeviceSummary): Promise<TmuxSessionInfo[]>;

  startSession(device: DeviceSummary, sessionName: string, cwd?: string): Promise<void>;

  killSession(device: DeviceSummary, sessionName: string): Promise<void>;

  openSessionPty(
    device: DeviceSummary,
    sessionName: string,
    cols: number,
    rows: number,
  ): Promise<PtyChannel>;

  resolveHomeDir?(device: DeviceSummary, options?: { connectTimeoutMs?: number }): Promise<string>;

  probePowerShell?(device: DeviceSummary, options?: { connectTimeoutMs?: number }): Promise<boolean>;

  close?(): Promise<void> | void;
}

export class RoutingTransport implements SshTransport {
  constructor(
    private readonly transports: {
      ssh: SshTransport;
      local: SshTransport;
    },
  ) {}

  private pick(device: DeviceSummary): SshTransport {
    return device.transport === 'local' ? this.transports.local : this.transports.ssh;
  }

  exec(
    device: DeviceSummary,
    argv: string[],
    options: { cwd?: string; timeoutMs: number },
  ): Promise<ExecResult> {
    return this.pick(device).exec(device, argv, options);
  }

  listFiles(device: DeviceSummary, remotePath: string): Promise<{ path: string; entries: FileEntry[] }> {
    return this.pick(device).listFiles(device, remotePath);
  }

  readFile(device: DeviceSummary, remotePath: string): Promise<ReadFileBytesResult> {
    return this.pick(device).readFile(device, remotePath);
  }

  writeFile(device: DeviceSummary, remotePath: string, data: Buffer): Promise<WriteFileBytesResult> {
    return this.pick(device).writeFile(device, remotePath, data);
  }

  listSessions(device: DeviceSummary): Promise<TmuxSessionInfo[]> {
    return this.pick(device).listSessions(device);
  }

  startSession(device: DeviceSummary, sessionName: string, cwd?: string): Promise<void> {
    return this.pick(device).startSession(device, sessionName, cwd);
  }

  killSession(device: DeviceSummary, sessionName: string): Promise<void> {
    return this.pick(device).killSession(device, sessionName);
  }

  openSessionPty(
    device: DeviceSummary,
    sessionName: string,
    cols: number,
    rows: number,
  ): Promise<PtyChannel> {
    return this.pick(device).openSessionPty(device, sessionName, cols, rows);
  }

  resolveHomeDir(
    device: DeviceSummary,
    options?: { connectTimeoutMs?: number },
  ): Promise<string> {
    const target = this.pick(device);
    if (!target.resolveHomeDir) {
      return Promise.reject(
        new SecurityError('RESOLVE_HOME_UNSUPPORTED', 'Transport does not support resolveHomeDir', 501),
      );
    }
    return target.resolveHomeDir(device, options);
  }

  probePowerShell(
    device: DeviceSummary,
    options?: { connectTimeoutMs?: number },
  ): Promise<boolean> {
    const target = this.pick(device);
    return target.probePowerShell ? target.probePowerShell(device, options) : Promise.resolve(false);
  }

  async close(): Promise<void> {
    await Promise.all([this.transports.ssh.close?.(), this.transports.local.close?.()]);
  }
}
