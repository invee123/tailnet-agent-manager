import '@xterm/xterm/css/xterm.css';
import './styles/terminal.css';
import { FitAddon } from '@xterm/addon-fit';
import { Terminal } from '@xterm/xterm';
import {
  type DeviceSummary,
  parseTerminalServerMessage,
  resolveDeviceSessionMode,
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
import { applyStickyCtrl, TerminalKeybar } from './terminal-keys.js';
import {
  formatLiveStatus,
  getTerminalToolbarState,
  type TerminalToolbarState,
} from './terminal-mode.js';

const SVG_NS = 'http://www.w3.org/2000/svg';

type TermStatusState = 'none' | 'idle' | 'checking' | 'connecting' | 'live' | 'warn' | 'error';

function createTermEmptyIcon(): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, 'svg');
  for (const [k, v] of [
    ['viewBox', '0 0 24 24'],
    ['width', '26'],
    ['height', '26'],
    ['fill', 'none'],
    ['stroke', 'currentColor'],
    ['stroke-width', '1.5'],
    ['stroke-linecap', 'round'],
    ['stroke-linejoin', 'round'],
    ['aria-hidden', 'true'],
  ] as const) {
    svg.setAttribute(k, v);
  }
  const frame = document.createElementNS(SVG_NS, 'rect');
  frame.setAttribute('x', '2.75');
  frame.setAttribute('y', '4.25');
  frame.setAttribute('width', '18.5');
  frame.setAttribute('height', '15.5');
  frame.setAttribute('rx', '2.5');
  svg.appendChild(frame);
  const prompt = document.createElementNS(SVG_NS, 'path');
  prompt.setAttribute('d', 'm7 9.5 3 2.5-3 2.5');
  svg.appendChild(prompt);
  const cursorLine = document.createElementNS(SVG_NS, 'path');
  cursorLine.setAttribute('d', 'M13 14.5h4');
  svg.appendChild(cursorLine);
  return svg;
}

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
  private readonly toolbarSep: HTMLSpanElement;
  private readonly modeBadge: HTMLSpanElement;
  private readonly attachBtn: HTMLButtonElement;
  private readonly reconnectLastBtn: HTMLButtonElement;
  private readonly detachBtn: HTMLButtonElement;
  private readonly killBtn: HTMLButtonElement;
  private readonly refreshBtn: HTMLButtonElement;
  private readonly statusBadge: HTMLSpanElement;
  private readonly statusText: HTMLSpanElement;
  private readonly termContainer: HTMLDivElement;
  private readonly termEmpty: HTMLDivElement;
  private readonly toolbar: HTMLDivElement;
  private readonly mobileControlsBtn: HTMLButtonElement;
  private readonly keybar: TerminalKeybar;

  constructor(
    container: HTMLElement,
    private readonly onError: (message: string) => void,
    private readonly lastSessionStore: LastSessionStore = new LastSessionStore(),
    private readonly onClearError?: () => void,
  ) {
    this.sessionSelect = el('select', {
      className: 'select term-session-ctl',
      attrs: { 'aria-label': 'tmux session' },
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
    this.sessionInput = makeInput('tmux session name', {
      className: 'input term-session-ctl',
      value: 'main',
      attrs: { 'aria-label': 'tmux session name' },
    });
    this.attachBtn = el('button', {
      type: 'button',
      className: 'btn primary',
      text: 'Attach / Resume',
      on: { click: () => this.attach() },
    });
    this.reconnectLastBtn = el('button', {
      type: 'button',
      className: 'btn term-session-ctl',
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
      className: 'btn danger term-session-ctl',
      text: 'Kill Session',
      on: { click: () => void this.killCurrentSession() },
    });
    this.refreshBtn = el('button', {
      type: 'button',
      className: 'btn term-session-ctl',
      text: 'Refresh Sessions',
      on: { click: () => void this.refreshSessions() },
    });
    this.statusBadge = el('span', {
      className: 'badge term-status',
      attrs: { role: 'status', 'aria-live': 'polite' },
    });
    this.statusText = el('span', { className: 'term-status-text', text: 'No device selected' });
    this.statusBadge.append(
      el('span', { className: 'term-status-dot', attrs: { 'aria-hidden': 'true' } }),
      this.statusText,
    );

    this.toolbarSep = el('span', {
      className: 'term-toolbar-sep term-session-ctl',
      attrs: { 'aria-hidden': 'true' },
    });
    this.modeBadge = el('span', { className: 'badge term-mode-badge hidden' });

    this.mobileControlsBtn = el('button', {
      type: 'button',
      className: 'btn term-mobile-controls-btn hidden',
      text: 'Sessions',
      attrs: { 'aria-expanded': 'false', 'aria-label': 'Toggle session controls' },
      on: { click: () => this.toggleMobileControls() },
    });
    this.toolbar = el(
      'div',
      { className: 'toolbar term-toolbar' },
      this.sessionSelect,
      this.sessionInput,
      this.toolbarSep,
      this.modeBadge,
      this.attachBtn,
      this.reconnectLastBtn,
      this.detachBtn,
      this.refreshBtn,
      this.killBtn,
      this.mobileControlsBtn,
      this.statusBadge,
    );

    this.termContainer = el('div', { className: 'terminal-host' });
    this.termEmpty = el(
      'div',
      { className: 'term-empty' },
      createTermEmptyIcon(),
      el('p', { className: 'term-empty-title', text: 'No device selected' }),
      el('p', {
        className: 'term-empty-hint',
        text: 'Choose a device in the sidebar, then attach to a tmux session.',
      }),
    );
    const termStage = el('div', { className: 'term-stage' }, this.termContainer, this.termEmpty);
    this.keybar = new TerminalKeybar({
      onSendData: (data) => this.sendWs({ type: 'input', data }),
      onAdjustFont: (delta) => this.adjustFontSize(delta),
    });
    container.append(this.toolbar, termStage, this.keybar.element);

    this.terminal = new Terminal({
      cursorBlink: true,
      fontSize: 13,
      fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
      lineHeight: 1.3,
      scrollback: 5000,
      theme: {
        background: '#000000',
        foreground: '#e6edf3',
        cursor: '#58a6ff',
        cursorAccent: '#000000',
        selectionBackground: 'rgba(56, 139, 253, 0.32)',
        black: '#484f58',
        red: '#ff7b72',
        green: '#3fb950',
        yellow: '#d29922',
        blue: '#58a6ff',
        magenta: '#bc8cff',
        cyan: '#39c5cf',
        white: '#b1bac4',
        brightBlack: '#6e7681',
        brightRed: '#ffa198',
        brightGreen: '#56d364',
        brightYellow: '#e3b341',
        brightBlue: '#79c0ff',
        brightMagenta: '#d2a8ff',
        brightCyan: '#56d4dd',
        brightWhite: '#f0f6fc',
      },
    });
    this.fitAddon = new FitAddon();
    this.terminal.loadAddon(this.fitAddon);
    this.terminal.open(this.termContainer);
    this.terminal.onData((data) => {
      if (this.keybar.isCtrlArmed()) {
        const ctrl = applyStickyCtrl(data);
        this.keybar.disarmCtrl();
        if (ctrl !== null) {
          this.sendWs({ type: 'input', data: ctrl });
          return;
        }
      }
      this.sendWs({ type: 'input', data });
    });

    this.resizeObserver = new ResizeObserver(() => this.fit());
    this.resizeObserver.observe(this.termContainer);

    this.terminal.options.disableStdin = true;
    this.attachBtn.disabled = true;
    this.killBtn.disabled = true;
    this.refreshBtn.disabled = true;
    this.applyToolbarState(getTerminalToolbarState(null));
    this.syncKeybar(false);
    this.setStatus('none', 'No device selected');
  }

  private applyToolbarState(state: TerminalToolbarState): void {
    const hideTmux = !state.showTmuxControls;
    this.sessionSelect.classList.toggle('hidden', hideTmux);
    this.sessionInput.classList.toggle('hidden', hideTmux);
    this.toolbarSep.classList.toggle('hidden', hideTmux);
    this.reconnectLastBtn.classList.toggle('hidden', hideTmux);
    this.refreshBtn.classList.toggle('hidden', hideTmux);
    this.killBtn.classList.toggle('hidden', hideTmux);
    this.mobileControlsBtn.classList.toggle('hidden', hideTmux);

    this.modeBadge.classList.toggle('hidden', state.modeBadgeText === null);
    this.modeBadge.textContent = state.modeBadgeText ?? '';
    this.modeBadge.title = state.modeBadgeTitle ?? '';

    this.attachBtn.textContent = state.attachLabel;
    this.detachBtn.textContent = state.detachLabel;
  }

  /** Mobile-only: expand/collapse the secondary session controls. */
  private toggleMobileControls(): void {
    const expanded = this.toolbar.classList.toggle('term-toolbar-expanded');
    this.mobileControlsBtn.setAttribute('aria-expanded', String(expanded));
  }

  private syncKeybar(enabled: boolean): void {
    this.keybar.setEnabled(enabled);
    this.keybar.element.classList.toggle('hidden', !enabled);
  }

  private adjustFontSize(delta: number): void {
    const current = this.terminal.options.fontSize ?? 13;
    this.terminal.options.fontSize = Math.min(20, Math.max(10, current + delta));
    this.fit();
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
    this.terminal.options.disableStdin = device === null;
    this.termEmpty.classList.toggle('hidden', device !== null);
    if (!device) {
      this.terminal.blur();
    }

    const toolbarState = getTerminalToolbarState(device);
    this.applyToolbarState(toolbarState);
    this.toolbar.classList.remove('term-toolbar-expanded');
    this.mobileControlsBtn.setAttribute('aria-expanded', 'false');

    const canSessions = toolbarState.mode === 'tmux' || toolbarState.mode === 'powershell';
    this.attachBtn.disabled = !canSessions;
    this.killBtn.disabled = toolbarState.mode !== 'tmux';
    this.refreshBtn.disabled = toolbarState.mode !== 'tmux';
    this.syncKeybar(canSessions);

    const lastSession =
      device && toolbarState.mode === 'tmux' ? this.lastSessionStore.get(device.hostname) : null;
    this.sessionInput.value = lastSession ?? 'main';
    this.renderSessions([]);

    if (toolbarState.mode === 'none') {
      this.setStatus('none', toolbarState.idleStatus);
      return;
    }
    if (toolbarState.mode === 'disabled') {
      this.setStatus('warn', toolbarState.idleStatus);
      for (const line of toolbarState.connectBannerLines) {
        this.terminal.writeln(`\r\n${line}`);
      }
      return;
    }
    if (toolbarState.mode === 'powershell') {
      this.setStatus('idle', toolbarState.idleStatus);
      toolbarState.connectBannerLines.forEach((line, idx) => {
        this.terminal.writeln(idx === 0 ? `\r\n${line}` : line);
      });
      this.syncReconnectControls();
      return;
    }

    const willTryAutoReconnect = lastSession !== null;
    this.autoReconnectPending = willTryAutoReconnect;
    this.setStatus(
      willTryAutoReconnect ? 'checking' : 'idle',
      willTryAutoReconnect ? 'Checking sessions...' : 'Disconnected',
    );
    void this.refreshSessions({ autoReconnect: willTryAutoReconnect });
  }

  updateDevice(device: DeviceSummary): void {
    if (this.device?.hostname !== device.hostname) return;
    const prevCanSessions = this.device.allowedOps.includes('sessions');
    const canSessions = device.allowedOps.includes('sessions');
    const prevMode = resolveDeviceSessionMode(this.device);
    const nextMode = resolveDeviceSessionMode(device);

    if (prevCanSessions !== canSessions || prevMode !== nextMode) {
      this.setDevice(device);
      return;
    }

    this.device = device;
    this.syncKeybar(canSessions);
    this.syncReconnectControls();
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

  private setStatus(state: TermStatusState, label: string): void {
    this.statusBadge.dataset.state = state;
    this.statusText.textContent = label;
  }

  private syncReconnectControls(): void {
    const canTmux = Boolean(
      this.device &&
        this.device.allowedOps.includes('sessions') &&
        resolveDeviceSessionMode(this.device) === 'tmux',
    );
    const lastSession =
      this.device && canTmux ? this.lastSessionStore.get(this.device.hostname) : null;
    this.reconnectLastBtn.textContent = lastSession ? `Reconnect: ${lastSession}` : 'Reconnect Last';
    this.reconnectLastBtn.title = lastSession
      ? `Reconnect to last accessed tmux session (${lastSession})`
      : 'No previously accessed tmux session for this device';
    this.reconnectLastBtn.disabled =
      !canTmux || !lastSession || this.activeSession === lastSession;
  }

  private async refreshSessions(options?: {
    autoReconnect?: boolean;
    silent?: boolean;
  }): Promise<void> {
    if (
      !this.device ||
      !this.device.allowedOps.includes('sessions') ||
      resolveDeviceSessionMode(this.device) !== 'tmux'
    ) {
      return;
    }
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
        this.setStatus('idle', 'Disconnected');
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
        this.setStatus('idle', 'Disconnected');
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
    if (
      !this.device ||
      !this.device.allowedOps.includes('sessions') ||
      resolveDeviceSessionMode(this.device) !== 'tmux'
    ) {
      return;
    }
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
    const mode = resolveDeviceSessionMode(this.device);
    const session = mode === 'powershell' ? 'powershell' : (explicitSession ?? this.sessionInput.value).trim();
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
    this.setStatus(
      'connecting',
      mode === 'powershell' ? 'Connecting: PowerShell' : `Connecting: ${session}`,
    );
    this.detachBtn.disabled = false;
    this.syncReconnectControls();

    const ws = new WebSocket(url);
    this.socket = ws;
    let receivedServerError = false;
    let transportErrored = false;

    ws.addEventListener('message', (event) => {
      if (this.socket !== ws || typeof event.data !== 'string') return;
      const msg = parseTerminalServerMessage(event.data);
      if (!msg) return;
      if (msg.type === 'ready') {
        this.onClearError?.();
        const readyMode = msg.sessionMode ?? mode;
        this.activeSession = msg.session;
        if (readyMode === 'tmux') {
          this.lastSessionStore.set(deviceHostname, msg.session);
          this.sessionInput.value = msg.session;
          void this.refreshSessions({ silent: true });
        }
        this.setStatus('live', formatLiveStatus(readyMode, msg.session));
        this.syncReconnectControls();
        if (this.termContainer.clientWidth > 0 && this.termContainer.clientHeight > 0) {
          this.terminal.focus();
        }
      } else if (msg.type === 'output') {
        this.terminal.write(msg.data);
      } else if (msg.type === 'exit') {
        this.terminal.writeln(
          mode === 'powershell'
            ? `\r\n[powershell exited code=${msg.code ?? 'null'}]`
            : `\r\n[session exited code=${msg.code ?? 'null'}]`,
        );
        this.detach();
        if (mode === 'tmux') {
          void this.refreshSessions();
        }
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
        if (!transportErrored) {
          this.setStatus('idle', 'Disconnected');
        }
        this.syncReconnectControls();
      }
    });

    ws.addEventListener('error', () => {
      if (this.socket !== ws || receivedServerError) return;
      transportErrored = true;
      this.setStatus('error', 'Connection error');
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
      this.setStatus('idle', 'Disconnected');
    }
    this.syncReconnectControls();
  }

  private async killCurrentSession(): Promise<void> {
    if (!this.device || resolveDeviceSessionMode(this.device) !== 'tmux') return;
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
