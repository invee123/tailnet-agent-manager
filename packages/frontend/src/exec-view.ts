import type { DeviceSummary, ExecResult } from '@tailnet-console/shared';
import { execCommand } from './api.js';
import { el } from './dom.js';
import {
  getExecPolicyForDevice,
  isPresetAllowed,
  parseArgvInput,
  QUICK_COMMAND_PRESETS,
} from './exec-argv.js';
import './styles/exec.css';

const SVG_NS = 'http://www.w3.org/2000/svg';
const MAX_HISTORY_PER_DEVICE = 8;

interface ExecHistoryEntry {
  raw: string;
  result: ExecResult;
}

const ICONS = {
  lock: [
    'M4.75 7.25h6.5c.55 0 1 .45 1 1v4.5c0 .55-.45 1-1 1h-6.5c-.55 0-1-.45-1-1v-4.5c0-.55.45-1 1-1Z',
    'M5.75 7.25V5.5a2.25 2.25 0 0 1 4.5 0v1.75',
  ],
  terminal: ['M2.5 4.5 6 8l-3.5 3.5', 'M8 11.5h5.5'],
} as const;

type IconName = keyof typeof ICONS;

function makeIcon(name: IconName, className = '', size = 16): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.5');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  if (className) svg.setAttribute('class', className);
  for (const d of ICONS[name]) {
    const path = document.createElementNS(SVG_NS, 'path');
    path.setAttribute('d', d);
    svg.append(path);
  }
  return svg;
}

function exitLabel(result: ExecResult): string {
  if (result.exitCode !== null) return `exit ${result.exitCode}`;
  return result.signal ? `signal ${result.signal}` : 'exit null';
}

export class ExecView {
  private device: DeviceSummary | null = null;
  private readonly history = new Map<string, ExecHistoryEntry[]>();
  private requestToken = 0;
  private inputValue = '';
  private cwdValue = '';
  private lastResult: ExecResult | null = null;
  private inputEl: HTMLInputElement | null = null;
  private runBtn: HTMLButtonElement | null = null;
  private previewEl: HTMLDivElement | null = null;
  private outputEl: HTMLDivElement | null = null;

  constructor(
    private readonly container: HTMLElement,
    private readonly onError: (message: string) => void,
    private readonly onOpenTerminal?: () => void,
  ) {}

  setDevice(device: DeviceSummary | null): void {
    const hostnameChanged = (device?.hostname ?? null) !== (this.device?.hostname ?? null);
    this.device = device;
    this.requestToken += 1; // invalidate any in-flight run for the old device
    if (hostnameChanged) {
      this.inputValue = '';
      this.cwdValue = '';
      this.lastResult = null;
    }
    this.render();
  }

  /** Refresh the selected device in place (policy or allowlist may have changed). */
  updateDevice(device: DeviceSummary): void {
    this.device = device;
    this.render();
  }

  private render(): void {
    const device = this.device;
    const policy = getExecPolicyForDevice(device);
    this.inputEl = null;
    this.runBtn = null;
    this.previewEl = null;
    this.outputEl = null;
    this.container.replaceChildren();

    if (!device || policy.status === 'none') {
      this.container.append(
        el(
          'div',
          { className: 'exec-root' },
          this.lockedPanel(
            makeIcon('terminal', 'exec-locked-icon', 22),
            policy.reason ?? 'Select a device to run commands.',
            null,
          ),
        ),
      );
      return;
    }

    const root = el('div', { className: 'exec-root' }, this.header(device, policy));
    if (policy.status === 'disabled') {
      root.append(
        this.lockedPanel(
          makeIcon('lock', 'exec-locked-icon', 22),
          policy.reason ?? 'Exec is disabled for this device.',
          device.allowedOps.includes('sessions') && this.onOpenTerminal
            ? el(
                'button',
                {
                  className: 'btn exec-locked-action',
                  type: 'button',
                  on: { click: () => this.onOpenTerminal?.() },
                },
                makeIcon('terminal', '', 14),
                'Switch to Terminal',
              )
            : null,
        ),
      );
    } else {
      root.append(this.builder(device, policy));
    }
    this.container.append(root);
  }

  private header(device: DeviceSummary, policy: ReturnType<typeof getExecPolicyForDevice>): HTMLElement {
    const badgeText =
      policy.status === 'disabled'
        ? 'exec disabled'
        : policy.allowedCommands !== undefined
          ? `allowlist: ${policy.allowedCommands.length} cmds`
          : 'exec · argv[]';
    return el(
      'div',
      { className: 'exec-header' },
      el(
        'div',
        { className: 'exec-device' },
        el('span', { className: 'exec-device-name', text: device.displayName || device.hostname }),
        el('span', { className: 'exec-device-host', text: `${device.hostname} · ${device.transport}` }),
      ),
      el('span', {
        className: policy.status === 'disabled' ? 'exec-badge exec-badge--danger' : 'exec-badge',
        text: badgeText,
      }),
    );
  }

  private lockedPanel(icon: SVGSVGElement, reason: string, action: HTMLElement | null): HTMLElement {
    return el(
      'div',
      { className: 'exec-locked' },
      icon,
      el('p', { className: 'exec-locked-reason', text: reason }),
      action,
    );
  }

  private builder(device: DeviceSummary, policy: ReturnType<typeof getExecPolicyForDevice>): HTMLElement {
    const wrap = el('div', { className: 'exec-builder' });

    const roots = device.allowedRoots.length > 0 ? device.allowedRoots : ['/'];
    if (!roots.includes(this.cwdValue)) this.cwdValue = device.allowedRoots[0] ?? '/';
    const cwdSelect = el(
      'select',
      {
        className: 'input exec-cwd-select',
        on: { change: (ev) => { this.cwdValue = (ev.target as HTMLSelectElement).value; } },
      },
      ...roots.map((root) => el('option', { value: root, text: root })),
    );
    cwdSelect.value = this.cwdValue;

    const input = el('input', {
      className: 'input exec-input',
      type: 'text',
      placeholder: 'e.g. git status -sb',
      value: this.inputValue,
      attrs: { spellcheck: 'false', autocomplete: 'off', 'aria-label': 'Command arguments' },
      on: {
        input: (ev) => {
          this.inputValue = (ev.target as HTMLInputElement).value;
          this.updatePreview();
        },
      },
    });
    this.inputEl = input;
    this.runBtn = el('button', { className: 'btn primary exec-run', type: 'submit', text: 'Run' });
    this.previewEl = el('div', { className: 'exec-preview' });

    const form = el(
      'form',
      {
        className: 'exec-form',
        on: { submit: (ev) => { ev.preventDefault(); void this.run(); } },
      },
      el('div', { className: 'exec-input-row' }, input, this.runBtn),
      el('label', { className: 'exec-cwd-row' }, el('span', { className: 'exec-cwd-label', text: 'cwd' }), cwdSelect),
      this.previewEl,
    );
    wrap.append(form);
    this.updatePreview();

    wrap.append(this.chipRow('Quick commands', QUICK_COMMAND_PRESETS.map((preset) => {
      const allowed = isPresetAllowed(preset, device);
      const title = allowed
        ? preset.description
        : !device.allowedOps.includes('exec')
          ? 'Exec is disabled for this device'
          : `"${preset.argv[0]}" is not in this device's allowed commands`;
      return el('button', {
        className: 'exec-chip',
        type: 'button',
        text: preset.label,
        title,
        disabled: !allowed,
        on: { click: () => void this.run(preset.argv.join(' ')) },
      });
    })));

    if (policy.allowedCommands !== undefined && policy.allowedCommands.length > 0) {
      wrap.append(this.chipRow('Allowed Commands', policy.allowedCommands.map((cmd) =>
        el('button', {
          className: 'exec-chip exec-chip--allow',
          type: 'button',
          text: cmd,
          title: `Fill "${cmd}" into the command input`,
          on: {
            click: () => {
              this.inputValue = cmd;
              if (this.inputEl) this.inputEl.value = cmd;
              this.updatePreview();
              this.inputEl?.focus();
            },
          },
        }),
      )));
    }

    this.outputEl = el('div', { className: 'exec-output' });
    wrap.append(this.outputEl);
    if (this.lastResult) this.renderResult(this.lastResult);
    else this.outputEl.append(el('p', { className: 'exec-output-empty', text: 'No commands run yet. Pick a preset or type a command above.' }));

    const entries = this.history.get(device.hostname) ?? [];
    if (entries.length > 0) {
      wrap.append(
        this.chipRow(
          'Recent',
          entries.map((entry) =>
            el('button', {
              className: 'exec-chip exec-chip--history',
              type: 'button',
              title: `Re-run "${entry.raw}"`,
              text: `${entry.raw} · ${exitLabel(entry.result)} · ${entry.result.durationMs}ms`,
              on: {
                click: () => {
                  this.inputValue = entry.raw;
                  if (this.inputEl) this.inputEl.value = entry.raw;
                  this.updatePreview();
                  this.renderResult(entry.result);
                },
              },
            }),
          ),
        ),
      );
    }
    return wrap;
  }

  private chipRow(label: string, chips: HTMLElement[]): HTMLElement {
    return el(
      'div',
      { className: 'exec-chip-group', attrs: { role: 'group', 'aria-label': label } },
      el('span', { className: 'exec-chip-label', text: label }),
      el('div', { className: 'exec-chip-row' }, ...chips),
    );
  }

  private updatePreview(): void {
    if (!this.previewEl) return;
    this.previewEl.replaceChildren();
    if (this.inputValue.trim().length === 0) {
      this.previewEl.className = 'exec-preview';
      this.previewEl.append(el('span', { className: 'exec-preview-hint', text: 'Tokens are parsed locally and run with shell:false — no pipes, redirects, or expansion.' }));
      return;
    }
    const parsed = parseArgvInput(this.inputValue);
    if (parsed.ok) {
      this.previewEl.className = 'exec-preview';
      this.previewEl.append(
        el('span', { className: 'exec-preview-label', text: 'argv:' }),
        el('code', { className: 'exec-preview-argv', text: JSON.stringify(parsed.argv) }),
      );
    } else {
      this.previewEl.className = 'exec-preview exec-preview--error';
      this.previewEl.append(el('span', { text: parsed.error }));
    }
  }

  private async run(rawOverride?: string): Promise<void> {
    const device = this.device;
    if (!device) return;
    if (rawOverride !== undefined) {
      this.inputValue = rawOverride;
      if (this.inputEl) this.inputEl.value = rawOverride;
    }
    this.updatePreview();
    const parsed = parseArgvInput(this.inputValue);
    if (!parsed.ok) {
      this.onError(parsed.error);
      return;
    }
    const cwd = this.cwdValue;
    const token = ++this.requestToken;
    this.setRunning(true);
    try {
      const result = await execCommand(device.hostname, {
        argv: parsed.argv,
        ...(cwd ? { cwd } : {}),
      });
      if (token !== this.requestToken) return; // device changed mid-flight
      const list = this.history.get(device.hostname) ?? [];
      list.unshift({ raw: this.inputValue.trim(), result });
      if (list.length > MAX_HISTORY_PER_DEVICE) list.length = MAX_HISTORY_PER_DEVICE;
      this.history.set(device.hostname, list);
      this.lastResult = result;
      this.render();
    } catch (err) {
      if (token !== this.requestToken) return;
      this.onError(err instanceof Error ? err.message : 'Command failed');
    } finally {
      if (token === this.requestToken) this.setRunning(false);
    }
  }

  private setRunning(running: boolean): void {
    if (!this.runBtn) return;
    this.runBtn.disabled = running;
    this.runBtn.textContent = running ? 'Running…' : 'Run';
  }

  private renderResult(result: ExecResult): void {
    if (!this.outputEl) return;
    const copyText = result.stdout.length > 0 ? result.stdout : `${result.stdout}${result.stderr}`;
    const copyBtn = el('button', {
      className: 'btn small exec-copy',
      type: 'button',
      text: 'Copy',
      disabled: copyText.length === 0,
      on: {
        click: (ev) => {
          const btn = ev.currentTarget as HTMLButtonElement;
          navigator.clipboard
            .writeText(copyText)
            .then(() => {
              btn.textContent = 'Copied';
              window.setTimeout(() => { btn.textContent = 'Copy'; }, 1200);
            })
            .catch(() => this.onError('Clipboard access failed.'));
        },
      },
    });
    this.outputEl.replaceChildren(
      el(
        'div',
        { className: 'exec-status' },
        el('span', {
          className: result.exitCode === 0 ? 'exec-exit exec-exit--ok' : 'exec-exit exec-exit--danger',
          text: exitLabel(result),
        }),
        el('span', { className: 'exec-duration', text: `${result.durationMs}ms` }),
        result.truncated
          ? el('span', { className: 'exec-truncated', title: 'Output exceeded the backend cap and was truncated.', text: 'output truncated' })
          : null,
        el('span', { className: 'exec-status-spacer' }),
        copyBtn,
      ),
      result.stdout.length > 0
        ? el('pre', { className: 'exec-pre', text: result.stdout })
        : el('pre', { className: 'exec-pre exec-pre--empty', text: '(no stdout)' }),
      result.stderr.length > 0
        ? el('pre', { className: 'exec-pre exec-pre--stderr', text: result.stderr })
        : el('pre', { className: 'exec-pre exec-pre--empty', text: '(no stderr)' }),
    );
  }
}
