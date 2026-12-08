import path from 'node:path';
import {
  type DeviceSummary,
  type ExecResult,
  type FileEntry,
  SecurityError,
  type TmuxSessionInfo,
  validateArgv,
  validateRemotePath,
  validateSessionName,
} from '@tailnet-console/shared';
import type {
  PtyChannel,
  ReadFileBytesResult,
  SshTransport,
  WriteFileBytesResult,
} from './transport.js';

interface MockFileNode {
  bytes: Buffer;
  mtimeMs: number;
}

interface MockHostState {
  files: Map<string, MockFileNode>;
  dirs: Set<string>;
  sessions: Map<string, TmuxSessionInfo>;
}

export class MockSshTransport implements SshTransport {
  private readonly hosts = new Map<string, MockHostState>();

  private getHostState(device: DeviceSummary): MockHostState {
    let state = this.hosts.get(device.hostname);
    if (state) return state;

    const baseRoot = device.allowedRoots[0] ?? '/';
    const dirs = new Set<string>(['/']);
    const parts = baseRoot.split('/').filter(Boolean);
    let current = '';
    for (const part of parts) {
      current += `/${part}`;
      dirs.add(current);
    }

    const sampleDir = path.posix.join(baseRoot, 'notes');
    dirs.add(sampleDir);

    const files = new Map<string, MockFileNode>();
    const readmePath = path.posix.join(baseRoot, 'README.txt');
    files.set(readmePath, {
      bytes: Buffer.from(
        `Mock tailnet host: ${device.hostname}\nUser: ${device.sshUser ?? 'local'}\nOps: ${device.allowedOps.join(', ')}\n`,
        'utf8',
      ),
      mtimeMs: Date.now(),
    });
    files.set(path.posix.join(sampleDir, 'status.log'), {
      bytes: Buffer.from('[mock-sftp] tailscaled active\n[mock-tmux] ready\n', 'utf8'),
      mtimeMs: Date.now(),
    });

    const sessions = new Map<string, TmuxSessionInfo>();
    sessions.set('main', {
      name: 'main',
      windows: 1,
      attached: false,
      createdAt: new Date().toISOString(),
    });

    state = { files, dirs, sessions };
    this.hosts.set(device.hostname, state);
    return state;
  }

  async exec(
    device: DeviceSummary,
    argv: string[],
    options: { cwd?: string; timeoutMs: number },
  ): Promise<ExecResult> {
    const start = Date.now();
    const checked = validateArgv(argv);
    const cwd =
      options.cwd !== undefined
        ? validateRemotePath(options.cwd, device.allowedRoots)
        : device.allowedRoots[0] ?? '/';

    const [exe, ...rest] = checked;
    let stdout = `[mock:${device.hostname} cwd=${cwd}] $ ${checked.join(' ')}\n`;
    if (exe === 'uname') {
      stdout = 'Linux mock-host x86_64 GNU/Linux\n';
    } else if (exe === 'echo') {
      stdout = `${rest.join(' ')}\n`;
    } else if (exe === 'pwd') {
      stdout = `${cwd}\n`;
    }

    return {
      device: device.hostname,
      argv: checked,
      exitCode: 0,
      signal: null,
      stdout,
      stderr: '',
      durationMs: Date.now() - start,
      truncated: false,
    };
  }

  async listFiles(
    device: DeviceSummary,
    remotePath: string,
  ): Promise<{ path: string; entries: FileEntry[] }> {
    const validated = validateRemotePath(remotePath, device.allowedRoots);
    const state = this.getHostState(device);
    if (!state.dirs.has(validated)) {
      throw new SecurityError('FILE_NOT_FOUND', `Directory not found: ${validated}`, 404);
    }

    const entries: FileEntry[] = [];
    for (const dirPath of state.dirs) {
      if (dirPath !== validated && path.posix.dirname(dirPath) === validated) {
        entries.push({
          name: path.posix.basename(dirPath),
          path: dirPath,
          kind: 'dir',
          size: 4096,
          mtimeMs: Date.now(),
          mode: '0755',
        });
      }
    }

    for (const [filePath, node] of state.files.entries()) {
      if (path.posix.dirname(filePath) === validated) {
        entries.push({
          name: path.posix.basename(filePath),
          path: filePath,
          kind: 'file',
          size: node.bytes.length,
          mtimeMs: node.mtimeMs,
          mode: '0644',
        });
      }
    }

    entries.sort((a, b) => {
      if (a.kind === 'dir' && b.kind !== 'dir') return -1;
      if (a.kind !== 'dir' && b.kind === 'dir') return 1;
      return a.name.localeCompare(b.name);
    });

    return { path: validated, entries };
  }

  async readFile(device: DeviceSummary, remotePath: string): Promise<ReadFileBytesResult> {
    const validated = validateRemotePath(remotePath, device.allowedRoots);
    const state = this.getHostState(device);
    if (state.dirs.has(validated)) {
      throw new SecurityError('PATH_IS_DIRECTORY', `Cannot read directory as file: ${validated}`, 400);
    }
    const node = state.files.get(validated);
    if (!node) {
      throw new SecurityError('FILE_NOT_FOUND', `File not found: ${validated}`, 404);
    }
    return { path: validated, bytes: node.bytes, mtimeMs: node.mtimeMs };
  }

  async writeFile(
    device: DeviceSummary,
    remotePath: string,
    data: Buffer,
  ): Promise<WriteFileBytesResult> {
    const validated = validateRemotePath(remotePath, device.allowedRoots);
    const state = this.getHostState(device);
    const parent = path.posix.dirname(validated);
    if (!state.dirs.has(parent)) {
      throw new SecurityError('PARENT_NOT_FOUND', `Parent directory does not exist: ${parent}`, 404);
    }
    state.files.set(validated, { bytes: Buffer.from(data), mtimeMs: Date.now() });
    return { path: validated, bytesWritten: data.length };
  }

  async resolveHomeDir(device: DeviceSummary): Promise<string> {
    const firstRoot = device.allowedRoots[0];
    if (firstRoot && firstRoot !== '/') {
      return firstRoot;
    }
    const user = device.sshUser?.trim() || 'user';
    const tags = device.tags.map((t) => t.toLowerCase());
    if (tags.includes('windows')) {
      return `/C:/Users/${user}`;
    }
    if (tags.includes('macos') || tags.includes('darwin')) {
      return `/Users/${user}`;
    }
    return `/home/${user}`;
  }

  async listSessions(device: DeviceSummary): Promise<TmuxSessionInfo[]> {
    const state = this.getHostState(device);
    return Array.from(state.sessions.values());
  }

  async startSession(device: DeviceSummary, sessionName: string): Promise<void> {
    const valid = validateSessionName(sessionName);
    const state = this.getHostState(device);
    if (!state.sessions.has(valid)) {
      state.sessions.set(valid, {
        name: valid,
        windows: 1,
        attached: false,
        createdAt: new Date().toISOString(),
      });
    }
  }

  async killSession(device: DeviceSummary, sessionName: string): Promise<void> {
    const valid = validateSessionName(sessionName);
    this.getHostState(device).sessions.delete(valid);
  }

  async openSessionPty(
    device: DeviceSummary,
    sessionName: string,
    cols: number,
    rows: number,
  ): Promise<PtyChannel> {
    const valid = validateSessionName(sessionName);
    await this.startSession(device, valid);
    const state = this.getHostState(device);
    const info = state.sessions.get(valid)!;
    info.attached = true;

    const dataListeners: Array<(chunk: string) => void> = [];
    const exitListeners: Array<(code: number | null, signal: string | null) => void> = [];
    const errorListeners: Array<(err: Error) => void> = [];
    let closed = false;
    let lineBuffer = '';

    const emitData = (chunk: string) => {
      for (const cb of dataListeners) cb(chunk);
    };

    const banner = setTimeout(() => {
      if (!closed) {
        emitData(
          `\r\n[mock-tmux] attached to "${valid}" on ${device.hostname} (${cols}x${rows})\r\n${device.sshUser ?? 'local'}@${device.hostname}:~$ `,
        );
      }
    }, 10);

    return {
      write(data: string) {
        if (closed) return;
        for (const ch of data) {
          if (ch === '\r' || ch === '\n') {
            const cmd = lineBuffer.trim();
            lineBuffer = '';
            if (cmd === 'exit') {
              emitData('\r\n[mock-tmux] detached\r\n');
              closed = true;
              info.attached = false;
              for (const cb of exitListeners) cb(0, null);
              return;
            }
            const response = cmd ? `\r\n[mock-pty] ran: ${cmd}\r\n` : '\r\n';
            emitData(`${response}${device.sshUser ?? 'local'}@${device.hostname}:~$ `);
          } else if (ch === '\u007f') {
            if (lineBuffer.length > 0) {
              lineBuffer = lineBuffer.slice(0, -1);
              emitData('\b \b');
            }
          } else {
            lineBuffer += ch;
            emitData(ch);
          }
        }
      },
      resize(nextCols: number, nextRows: number) {
        if (!closed) {
          emitData(`\r\n[mock-tmux] resized ${nextCols}x${nextRows}\r\n`);
        }
      },
      close() {
        if (closed) return;
        closed = true;
        clearTimeout(banner);
        info.attached = false;
        for (const cb of exitListeners) cb(0, null);
      },
      onData(cb) {
        dataListeners.push(cb);
      },
      onExit(cb) {
        exitListeners.push(cb);
      },
      onError(cb) {
        errorListeners.push(cb);
      },
    };
  }
}
