import WebSocket from 'ws';
import {
  type DeviceSessionMode,
  type DeviceSummary,
  type ExecRequest,
  type ExecResult,
  type FileListResponse,
  type FileReadResponse,
  type FileWriteRequest,
  type FileWriteResponse,
  parseTerminalServerMessage,
  type SessionStartResponse,
  validateSessionName,
} from '@tailnet-console/shared';

export interface AttachSessionOptions {
  device: string;
  name: string;
  input?: string;
  waitMs?: number;
  cols?: number;
  rows?: number;
  stripAnsi?: boolean;
}

export interface AttachSessionResult {
  device: string;
  session: string;
  sessionMode: DeviceSessionMode;
  persistent: boolean;
  output: string;
  wsUrl: string;
  webUrl: string;
  exited: boolean;
  exitCode: number | null;
}

const ANSI_ESCAPE_RE = /\u001b\[[0-?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g;
const MAX_SNAPSHOT_BYTES = 1024 * 1024;

export function cleanTerminalOutput(raw: string, stripAnsi: boolean): string {
  return stripAnsi ? raw.replace(ANSI_ESCAPE_RE, '') : raw;
}

export class BackendClient {
  private readonly baseUrl: string;
  private readonly wsBaseUrl: string;

  constructor(baseUrl = process.env.TAILNET_CONSOLE_URL ?? 'http://127.0.0.1:8420') {
    const parsed = new URL(baseUrl);
    this.baseUrl = parsed.toString().replace(/\/$/, '');
    const wsProto = parsed.protocol === 'https:' ? 'wss:' : 'ws:';
    this.wsBaseUrl = `${wsProto}//${parsed.host}`;
  }

  private async requestJson<T>(path: string, init?: RequestInit): Promise<T> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 35_000);
    try {
      const res = await fetch(`${this.baseUrl}${path}`, {
        ...init,
        signal: controller.signal,
      });
      const text = await res.text();
      let parsed: unknown;
      try {
        parsed = text ? JSON.parse(text) : {};
      } catch {
        throw new Error(`Backend HTTP ${res.status}: ${text.slice(0, 300)}`);
      }
      if (!res.ok) {
        const msg =
          typeof parsed === 'object' &&
          parsed !== null &&
          'error' in parsed &&
          typeof (parsed as { error?: { message?: string } }).error?.message === 'string'
            ? (parsed as { error: { message: string } }).error.message
            : `Backend HTTP ${res.status}`;
        throw new Error(msg);
      }
      return parsed as T;
    } finally {
      clearTimeout(timer);
    }
  }

  async listDevices(): Promise<DeviceSummary[]> {
    const data = await this.requestJson<{ devices: DeviceSummary[] }>('/api/devices');
    return data.devices;
  }

  async runCommand(device: string, body: ExecRequest): Promise<ExecResult> {
    return this.requestJson<ExecResult>(
      `/api/devices/${encodeURIComponent(device)}/exec`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      },
    );
  }

  async listFiles(device: string, remotePath: string): Promise<FileListResponse> {
    const params = new URLSearchParams({ path: remotePath });
    return this.requestJson<FileListResponse>(
      `/api/devices/${encodeURIComponent(device)}/files?${params.toString()}`,
    );
  }

  async readFile(device: string, remotePath: string): Promise<FileReadResponse> {
    const params = new URLSearchParams({ path: remotePath });
    return this.requestJson<FileReadResponse>(
      `/api/devices/${encodeURIComponent(device)}/files/read?${params.toString()}`,
    );
  }

  async writeFile(device: string, body: FileWriteRequest): Promise<FileWriteResponse> {
    return this.requestJson<FileWriteResponse>(
      `/api/devices/${encodeURIComponent(device)}/files/write`,
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      },
    );
  }

  async startSession(device: string, name: string, cwd?: string): Promise<SessionStartResponse> {
    const validName = validateSessionName(name);
    return this.requestJson<SessionStartResponse>(
      `/api/devices/${encodeURIComponent(device)}/sessions`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(cwd !== undefined ? { name: validName, cwd } : { name: validName }),
      },
    );
  }

  async attachSessionSnapshot(options: AttachSessionOptions): Promise<AttachSessionResult> {
    const session = validateSessionName(options.name);
    const cols = options.cols ?? 120;
    const rows = options.rows ?? 36;
    const waitMs = Math.min(10_000, Math.max(50, Math.trunc(options.waitMs ?? 500)));
    const stripAnsi = options.stripAnsi ?? true;

    const params = new URLSearchParams({ cols: String(cols), rows: String(rows) });
    const wsUrl = `${this.wsBaseUrl}/api/devices/${encodeURIComponent(options.device)}/sessions/${encodeURIComponent(session)}/ws?${params.toString()}`;

    return new Promise((resolve, reject) => {
      const ws = new WebSocket(wsUrl);
      const chunks: string[] = [];
      let collectedBytes = 0;
      let ready = false;
      let sessionMode: DeviceSessionMode = 'tmux';
      let settled = false;
      let exited = false;
      let exitCode: number | null = null;
      let settleTimer: ReturnType<typeof setTimeout> | undefined;

      const finish = (err?: Error) => {
        if (settled) return;
        settled = true;
        if (settleTimer) clearTimeout(settleTimer);
        if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
          ws.close(1000, 'MCP snapshot complete');
        }
        if (err) {
          reject(err);
        } else {
          resolve({
            device: options.device,
            session,
            sessionMode,
            persistent: sessionMode === 'tmux',
            output: cleanTerminalOutput(chunks.join(''), stripAnsi),
            wsUrl,
            webUrl: this.baseUrl,
            exited,
            exitCode,
          });
        }
      };

      const connectTimeout = setTimeout(() => {
        finish(new Error(`Timed out connecting to session WebSocket ${wsUrl}`));
      }, 10_000);

      ws.on('message', (raw) => {
        const text = typeof raw === 'string' ? raw : raw.toString('utf8');
        const msg = parseTerminalServerMessage(text);
        if (!msg) return;

        if (msg.type === 'ready') {
          clearTimeout(connectTimeout);
          ready = true;
          sessionMode = msg.sessionMode ?? 'tmux';
          if (options.input !== undefined && options.input.length > 0) {
            ws.send(JSON.stringify({ type: 'input', data: options.input }));
          }
          settleTimer = setTimeout(() => finish(), waitMs);
        } else if (msg.type === 'output') {
          if (collectedBytes < MAX_SNAPSHOT_BYTES) {
            const remaining = MAX_SNAPSHOT_BYTES - collectedBytes;
            const buf = Buffer.from(msg.data, 'utf8');
            if (buf.length <= remaining) {
              chunks.push(msg.data);
              collectedBytes += buf.length;
            } else {
              chunks.push(buf.subarray(0, remaining).toString('utf8'));
              collectedBytes = MAX_SNAPSHOT_BYTES;
            }
          }
        } else if (msg.type === 'exit') {
          exited = true;
          exitCode = msg.code;
          clearTimeout(connectTimeout);
          finish();
        } else if (msg.type === 'error') {
          clearTimeout(connectTimeout);
          finish(new Error(msg.message));
        }
      });

      ws.on('error', (err) => {
        clearTimeout(connectTimeout);
        finish(err instanceof Error ? err : new Error(String(err)));
      });

      ws.on('close', (code, reason) => {
        clearTimeout(connectTimeout);
        if (!ready && !settled) {
          finish(new Error(`WebSocket closed before ready (code=${code}, reason=${reason.toString()})`));
        } else {
          finish();
        }
      });
    });
  }
}
