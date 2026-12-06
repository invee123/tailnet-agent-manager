import '@xterm/xterm/css/xterm.css';
import { FitAddon } from '@xterm/addon-fit';
import { Terminal } from '@xterm/xterm';
import {
  type DeviceSummary,
  parseTerminalServerMessage,
  type TerminalClientMessage,
  type TmuxSessionInfo,
} from '@tailnet-console/shared';
import { killSession, listSessions, sessionWsUrl } from './api.js';

export class TerminalView {
  private device: DeviceSummary | null = null;
  private socket: WebSocket | null = null;
  private activeSession: string | null = null;
  private readonly terminal: Terminal;
  private readonly fitAddon: FitAddon;
  private readonly resizeObserver: ResizeObserver;

  private readonly sessionSelect: HTMLSelectElement;
  private readonly sessionInput: HTMLInputElement;
  private readonly attachBtn: HTMLButtonElement;
  private readonly detachBtn: HTMLButtonElement;
  private readonly killBtn: HTMLButtonElement;
  private readonly refreshBtn: HTMLButtonElement;
  private readonly statusBadge: HTMLSpanElement;
  private readonly termContainer: HTMLDivElement;

  constructor(
    container: HTMLElement,
    private readonly onError: (message: string) => void,
  ) {
    const toolbar = document.createElement('div');
    toolbar.className = 'toolbar';

    this.sessionSelect = document.createElement('select');
    this.sessionSelect.className = 'select';
    this.sessionSelect.addEventListener('change', () => {
      if (this.sessionSelect.value) {
        this.sessionInput.value = this.sessionSelect.value;
      }
    });

    this.sessionInput = document.createElement('input');
    this.sessionInput.className = 'input';
    this.sessionInput.placeholder = 'tmux session name';
    this.sessionInput.value = 'main';

    this.attachBtn = document.createElement('button');
    this.attachBtn.type = 'button';
    this.attachBtn.className = 'btn primary';
    this.attachBtn.textContent = 'Attach / Resume';

    this.detachBtn = document.createElement('button');
    this.detachBtn.type = 'button';
    this.detachBtn.className = 'btn';
    this.detachBtn.textContent = 'Detach';
    this.detachBtn.disabled = true;

    this.killBtn = document.createElement('button');
    this.killBtn.type = 'button';
    this.killBtn.className = 'btn danger';
    this.killBtn.textContent = 'Kill Session';

    this.refreshBtn = document.createElement('button');
    this.refreshBtn.type = 'button';
    this.refreshBtn.className = 'btn';
    this.refreshBtn.textContent = 'Refresh Sessions';

    this.statusBadge = document.createElement('span');
    this.statusBadge.className = 'badge muted';
    this.statusBadge.textContent = 'Disconnected';

    toolbar.append(
      this.sessionSelect,
      this.sessionInput,
      this.attachBtn,
      this.detachBtn,
      this.killBtn,
      this.refreshBtn,
      this.statusBadge,
    );

    this.termContainer = document.createElement('div');
    this.termContainer.className = 'terminal-host';
    container.append(toolbar, this.termContainer);

    this.terminal = new Terminal({
      cursorBlink: true,
      fontSize: 13,
      fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
      theme: { background: '#000000', foreground: '#e6edf3' },
    });
    this.fitAddon = new FitAddon();
    this.terminal.loadAddon(this.fitAddon);
    this.terminal.open(this.termContainer);

    this.terminal.onData((data) => {
      this.sendWs({ type: 'input', data });
    });

    this.resizeObserver = new ResizeObserver(() => this.fit());
    this.resizeObserver.observe(this.termContainer);

    this.attachBtn.addEventListener('click', () => this.attach());
    this.detachBtn.addEventListener('click', () => this.detach());
    this.refreshBtn.addEventListener('click', () => void this.refreshSessions());
    this.killBtn.addEventListener('click', () => void this.killCurrentSession());
  }

  setDevice(device: DeviceSummary | null): void {
    this.detach();
    this.device = device;
    this.terminal.reset();
    const canSessions = Boolean(device && device.allowedOps.includes('sessions'));
    this.attachBtn.disabled = !canSessions;
    this.killBtn.disabled = !canSessions;
    this.refreshBtn.disabled = !canSessions;

    if (!device) {
      this.statusBadge.textContent = 'No device';
      return;
    }
    if (!canSessions) {
      this.statusBadge.textContent = 'sessions op disabled';
      this.terminal.writeln(`\r\n[policy] "sessions" op is disabled on ${device.hostname}`);
      return;
    }
    this.statusBadge.textContent = 'Disconnected';
    void this.refreshSessions();
  }

  fit(): void {
    if (this.termContainer.clientWidth === 0 || this.termContainer.clientHeight === 0) {
      return;
    }
    this.fitAddon.fit();
    this.sendWs({ type: 'resize', cols: this.terminal.cols, rows: this.terminal.rows });
  }

  private sendWs(msg: TerminalClientMessage): void {
    if (this.socket && this.socket.readyState === WebSocket.OPEN) {
      this.socket.send(JSON.stringify(msg));
    }
  }

  private async refreshSessions(): Promise<void> {
    if (!this.device || !this.device.allowedOps.includes('sessions')) return;
    try {
      const sessions = await listSessions(this.device.hostname);
      this.renderSessions(sessions);
    } catch (err) {
      this.onError(err instanceof Error ? err.message : 'Failed to list tmux sessions');
    }
  }

  private renderSessions(sessions: TmuxSessionInfo[]): void {
    this.sessionSelect.replaceChildren();
    const placeholder = document.createElement('option');
    placeholder.value = '';
    placeholder.textContent = sessions.length > 0 ? 'Select tmux session...' : 'No active tmux sessions';
    this.sessionSelect.appendChild(placeholder);

    for (const s of sessions) {
      const opt = document.createElement('option');
      opt.value = s.name;
      opt.textContent = `${s.name} (${s.windows}w${s.attached ? ', attached' : ''})`;
      this.sessionSelect.appendChild(opt);
    }
  }

  private attach(): void {
    if (!this.device) return;
    const session = this.sessionInput.value.trim();
    if (!session) {
      this.onError('Enter a tmux session name before attaching');
      return;
    }

    this.detach();
    this.fitAddon.fit();
    const cols = Math.max(20, this.terminal.cols || 100);
    const rows = Math.max(5, this.terminal.rows || 30);
    const url = sessionWsUrl(this.device.hostname, session, cols, rows);

    this.activeSession = session;
    this.statusBadge.textContent = `Connecting: ${session}`;
    this.detachBtn.disabled = false;

    const ws = new WebSocket(url);
    this.socket = ws;

    ws.addEventListener('message', (event) => {
      if (typeof event.data !== 'string') return;
      const msg = parseTerminalServerMessage(event.data);
      if (!msg) return;
      if (msg.type === 'ready') {
        this.statusBadge.textContent = `Attached: ${msg.session}`;
        this.terminal.focus();
        void this.refreshSessions();
      } else if (msg.type === 'output') {
        this.terminal.write(msg.data);
      } else if (msg.type === 'exit') {
        this.terminal.writeln(`\r\n[session exited code=${msg.code ?? 'null'}]`);
        this.detach();
        void this.refreshSessions();
      } else if (msg.type === 'error') {
        this.onError(msg.message);
        this.terminal.writeln(`\r\n[error] ${msg.message}`);
      }
    });

    ws.addEventListener('close', () => {
      if (this.socket === ws) {
        this.socket = null;
        this.activeSession = null;
        this.detachBtn.disabled = true;
        this.statusBadge.textContent = 'Disconnected';
      }
    });

    ws.addEventListener('error', () => {
      this.onError(`WebSocket error attaching to ${session}`);
    });
  }

  detach(): void {
    if (this.socket) {
      const ws = this.socket;
      this.socket = null;
      ws.close(1000, 'Client detached');
    }
    this.activeSession = null;
    this.detachBtn.disabled = true;
    if (this.device) {
      this.statusBadge.textContent = 'Disconnected';
    }
  }

  private async killCurrentSession(): Promise<void> {
    if (!this.device) return;
    const target = this.activeSession || this.sessionInput.value.trim();
    if (!target) return;
    try {
      this.detach();
      await killSession(this.device.hostname, target);
      this.terminal.writeln(`\r\n[killed tmux session "${target}"]`);
      await this.refreshSessions();
    } catch (err) {
      this.onError(err instanceof Error ? err.message : 'Failed to kill tmux session');
    }
  }
}
