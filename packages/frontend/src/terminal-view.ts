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
import { el, makeInput } from './dom.js';
import {
  buildTmuxMenuModel,
  LastSessionStore,
  RECONNECT_LAST_OPTION_VALUE,
  resolveAutoReconnectSession,
} from './last-session-store.js';

export class TerminalView {
  private device: DeviceSummary | null = null;
  private socket: WebSocket | null = null;
  private activeSession: string | null = null;
  private sessions: TmuxSessionInfo[] = [];
  private deviceSelectionSeq = 0;
  private autoReconnectPending = false;
  private sessionsAbortController: AbortController | null = null;
  private readonly terminal: Terminal;
  private readonly fitAddon: FitAddon;
  private readonly resizeObserver: ResizeObserver;

  private readonly sessionSelect: HTMLSelectElement;
  private readonly sessionInput: HTMLInputElement;
  private readonly attachBtn: HTMLButtonElement;
  private readonly reconnectLastBtn: HTMLButtonElement;
  private readonly detachBtn: HTMLButtonElement;
  private readonly killBtn: HTMLButtonElement;
  private readonly refreshBtn: HTMLButtonElement;
  private readonly statusBadge: HTMLSpanElement;
  private readonly termContainer: HTMLDivElement;

  constructor(
    container: HTMLElement,
    private readonly onError: (message: string) => void,
    private readonly lastSessionStore: LastSessionStore = new LastSessionStore(),
    private readonly onClearError?: () => void,
  ) {
    this.sessionSelect = el('select', {
      className: 'select',
      on: {
        change: () => {
          if (this.sessionSelect.value === RECONNECT_LAST_OPTION_VALUE) {
            this.sessionSelect.value = '';
            this.reconnectLastSession();
            return;
          }
          if (this.sessionSelect.value) {
            this.sessionInput.value = this.sessionSelect.value;
          }
        },
      },
    });
    this.sessionInput = makeInput('tmux session name', { value: 'main' });
    this.attachBtn = el('button', {
      type: 'button',
      className: 'btn primary',
      text: 'Attach / Resume',
      on: { click: () => this.attach() },
    });
    this.reconnectLastBtn = el('button', {
      type: 'button',
      className: 'btn',
      text: 'Reconnect Last',
      disabled: true,
      on: { click: () => this.reconnectLastSession() },
    });
    this.detachBtn = el('button', {
      type: 'button',
      className: 'btn',
      text: 'Detach',
      disabled: true,
      on: { click: () => this.detach() },
    });
    this.killBtn = el('button', {
      type: 'button',
      className: 'btn danger',
      text: 'Kill Session',
      on: { click: () => void this.killCurrentSession() },
    });
    this.refreshBtn = el('button', {
      type: 'button',
      className: 'btn',
      text: 'Refresh Sessions',
      on: { click: () => void this.refreshSessions() },
    });
    this.statusBadge = el('span', { className: 'badge muted', text: 'Disconnected' });

    const toolbar = el(
      'div',
      { className: 'toolbar' },
      this.sessionSelect,
      this.sessionInput,
      this.attachBtn,
      this.reconnectLastBtn,
      this.detachBtn,
      this.killBtn,
      this.refreshBtn,
      this.statusBadge,
    );

    this.termContainer = el('div', { className: 'terminal-host' });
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
  }

  setDevice(device: DeviceSummary | null): void {
    this.deviceSelectionSeq += 1;
    this.autoReconnectPending = false;
    this.sessionsAbortController?.abort();
    this.sessionsAbortController = null;
    this.detach();
    this.device = device;
    this.sessions = [];
    this.terminal.reset();
    const canSessions = Boolean(device && device.allowedOps.includes('sessions'));
    this.attachBtn.disabled = !canSessions;
    this.killBtn.disabled = !canSessions;
    this.refreshBtn.disabled = !canSessions;

    const lastSession = device ? this.lastSessionStore.get(device.hostname) : null;
    this.sessionInput.value = lastSession ?? 'main';
    this.renderSessions([]);

    if (!device) {
      this.statusBadge.textContent = 'No device';
      return;
    }
    if (!canSessions) {
      this.statusBadge.textContent = 'sessions op disabled';
      this.terminal.writeln(`\r\n[policy] "sessions" op is disabled on ${device.hostname}`);
      return;
    }
    const willTryAutoReconnect = lastSession !== null;
    this.autoReconnectPending = willTryAutoReconnect;
    this.statusBadge.textContent = willTryAutoReconnect ? 'Checking sessions...' : 'Disconnected';
    void this.refreshSessions({ autoReconnect: willTryAutoReconnect });
  }

  updateDevice(device: DeviceSummary): void {
    if (this.device?.hostname !== device.hostname) return;
    const prevCanSessions = this.device.allowedOps.includes('sessions');
    const canSessions = device.allowedOps.includes('sessions');
    this.device = device;
    this.attachBtn.disabled = !canSessions;
    this.killBtn.disabled = !canSessions;
    this.refreshBtn.disabled = !canSessions;
    this.syncReconnectControls();

    if (!canSessions) {
      this.detach();
      this.statusBadge.textContent = 'sessions op disabled';
      return;
    }
    if (!prevCanSessions && canSessions) {
      this.statusBadge.textContent = 'Disconnected';
      void this.refreshSessions();
    }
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

  private syncReconnectControls(): void {
    const canSessions = Boolean(this.device && this.device.allowedOps.includes('sessions'));
    const lastSession = this.device ? this.lastSessionStore.get(this.device.hostname) : null;
    this.reconnectLastBtn.textContent = lastSession ? `Reconnect: ${lastSession}` : 'Reconnect Last';
    this.reconnectLastBtn.title = lastSession
      ? `Reconnect to last accessed tmux session (${lastSession})`
      : 'No previously accessed tmux session for this device';
    this.reconnectLastBtn.disabled =
      !canSessions || !lastSession || this.activeSession === lastSession;
  }

  private async refreshSessions(options?: {
    autoReconnect?: boolean;
    silent?: boolean;
  }): Promise<void> {
    if (!this.device || !this.device.allowedOps.includes('sessions')) return;
    const targetHostname = this.device.hostname;
    const selectionSeq = this.deviceSelectionSeq;
    this.sessionsAbortController?.abort();
    const controller = new AbortController();
    this.sessionsAbortController = controller;
    try {
      const sessions = await listSessions(targetHostname, controller.signal);
      if (
        controller.signal.aborted ||
        this.device?.hostname !== targetHostname ||
        selectionSeq !== this.deviceSelectionSeq
      ) {
        return;
      }
      if (!options?.silent) {
        this.onClearError?.();
      }
      this.renderSessions(sessions);

      const shouldAutoReconnect =
        options?.autoReconnect === true &&
        this.autoReconnectPending &&
        !this.socket &&
        !this.activeSession;
      if (options?.autoReconnect) {
        this.autoReconnectPending = false;
      }
      if (shouldAutoReconnect) {
        const lastSession = this.lastSessionStore.get(targetHostname);
        const targetSession = resolveAutoReconnectSession(sessions, lastSession);
        if (targetSession) {
          this.sessionInput.value = targetSession;
          this.attach(targetSession);
          return;
        }
        this.statusBadge.textContent = 'Disconnected';
      }
    } catch (err) {
      if (
        controller.signal.aborted ||
        (err instanceof DOMException && err.name === 'AbortError') ||
        this.device?.hostname !== targetHostname ||
        selectionSeq !== this.deviceSelectionSeq
      ) {
        return;
      }
      if (options?.autoReconnect) {
        this.autoReconnectPending = false;
      }
      if (!this.socket && !this.activeSession) {
        this.statusBadge.textContent = 'Disconnected';
      }
      if (!options?.silent) {
        this.onError(err instanceof Error ? err.message : 'Failed to list tmux sessions');
      }
    } finally {
      if (this.sessionsAbortController === controller) {
        this.sessionsAbortController = null;
      }
    }
  }

  private renderSessions(sessions: TmuxSessionInfo[]): void {
    this.sessions = sessions;
    const lastSession = this.device ? this.lastSessionStore.get(this.device.hostname) : null;
    const model = buildTmuxMenuModel(this.sessions, lastSession);

    this.sessionSelect.replaceChildren(el('option', { value: '', text: model.placeholder }));

    if (model.reconnectOption) {
      this.sessionSelect.append(
        el(
          'optgroup',
          { label: 'Last Accessed' },
          el('option', {
            value: model.reconnectOption.value,
            text: model.reconnectOption.label,
            dataset: { action: 'reconnect-last' },
          }),
        ),
      );
    }

    if (model.activeOptions.length > 0) {
      const opts = model.activeOptions.map((item) =>
        el('option', { value: item.value, text: item.label }),
      );
      if (model.reconnectOption) {
        this.sessionSelect.append(el('optgroup', { label: 'Active Sessions' }, ...opts));
      } else {
        this.sessionSelect.append(...opts);
      }
    }

    this.syncReconnectControls();
  }

  private reconnectLastSession(): void {
    if (!this.device || !this.device.allowedOps.includes('sessions')) return;
    const lastSession = this.lastSessionStore.get(this.device.hostname);
    if (!lastSession) {
      this.onError(`No previously accessed tmux session recorded for ${this.device.hostname}`);
      return;
    }
    this.sessionInput.value = lastSession;
    this.attach(lastSession);
  }

  private attach(explicitSession?: string): void {
    if (!this.device) return;
    const session = (explicitSession ?? this.sessionInput.value).trim();
    if (!session) {
      this.onError('Enter a tmux session name before attaching');
      return;
    }

    const deviceHostname = this.device.hostname;
    this.detach();
    if (this.termContainer.clientWidth > 0 && this.termContainer.clientHeight > 0) {
      this.fitAddon.fit();
    }
    const cols = Math.max(20, this.terminal.cols || 100);
    const rows = Math.max(5, this.terminal.rows || 30);
    const url = sessionWsUrl(deviceHostname, session, cols, rows);

    this.activeSession = session;
    this.statusBadge.textContent = `Connecting: ${session}`;
    this.detachBtn.disabled = false;
    this.syncReconnectControls();

    const ws = new WebSocket(url);
    this.socket = ws;
    let receivedServerError = false;

    ws.addEventListener('message', (event) => {
      if (this.socket !== ws || typeof event.data !== 'string') return;
      const msg = parseTerminalServerMessage(event.data);
      if (!msg) return;
      if (msg.type === 'ready') {
        this.onClearError?.();
        this.lastSessionStore.set(deviceHostname, msg.session);
        this.activeSession = msg.session;
        this.sessionInput.value = msg.session;
        this.statusBadge.textContent = `Attached: ${msg.session}`;
        this.syncReconnectControls();
        if (this.termContainer.clientWidth > 0 && this.termContainer.clientHeight > 0) {
          this.terminal.focus();
        }
        void this.refreshSessions({ silent: true });
      } else if (msg.type === 'output') {
        this.terminal.write(msg.data);
      } else if (msg.type === 'exit') {
        this.terminal.writeln(`\r\n[session exited code=${msg.code ?? 'null'}]`);
        this.detach();
        void this.refreshSessions();
      } else if (msg.type === 'error') {
        receivedServerError = true;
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
        this.syncReconnectControls();
      }
    });

    ws.addEventListener('error', () => {
      if (this.socket !== ws || receivedServerError) return;
      this.onError(`WebSocket error attaching to ${session}`);
    });
  }

  detach(): void {
    this.autoReconnectPending = false;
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
    this.syncReconnectControls();
  }

  private async killCurrentSession(): Promise<void> {
    if (!this.device) return;
    const targetHostname = this.device.hostname;
    const target = this.activeSession || this.sessionInput.value.trim();
    if (!target) return;
    try {
      this.detach();
      await killSession(targetHostname, target);
      this.lastSessionStore.clear(targetHostname, target);
      if (this.device?.hostname === targetHostname) {
        if (this.sessionInput.value.trim() === target) {
          this.sessionInput.value = this.lastSessionStore.get(targetHostname) ?? 'main';
        }
        this.terminal.writeln(`\r\n[killed tmux session "${target}"]`);
        await this.refreshSessions();
      }
    } catch (err) {
      this.onError(err instanceof Error ? err.message : 'Failed to kill tmux session');
    }
  }
}
