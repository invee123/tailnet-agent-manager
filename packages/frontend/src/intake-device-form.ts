import {
  ALL_DEVICE_OPS,
  type DeviceOp,
  type DeviceSummary,
  type PendingDeviceRegistration,
  type TailscalePeerInfo,
} from '@tailnet-console/shared';
import { addDevice, deleteDevice, listTailscalePeers, updateDevice } from './api.js';
import { el, makeChip, makeField, makeInput, makeOpsCheckboxes, parseLines } from './dom.js';

const ICONS = {
  cpu: 'M9 2v2|M15 2v2|M9 20v2|M15 20v2|M2 9h2|M2 15h2|M20 9h2|M20 15h2|M6 6h12v12H6z|M10 10h4v4h-4z',
} as const;

function svgIcon(pathData: string): SVGSVGElement {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', '16');
  svg.setAttribute('height', '16');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '2');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  for (const d of pathData.split('|')) {
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute('d', d);
    svg.appendChild(path);
  }
  return svg;
}

function markRequired(field: HTMLLabelElement): void {
  field
    .querySelector('.field-label')
    ?.append(el('span', { className: 'intake-req', text: ' *', title: 'Required' }));
}

function defaultRootsForOs(osName: string, sshUser: string): string[] {
  const lower = osName.toLowerCase();
  const user = sshUser || 'user';
  if (lower.includes('win')) return [`/C:/Users/${user}/Projects`];
  if (lower.includes('mac') || lower.includes('darwin')) return [`/Users/${user}`];
  return [`/home/${user}`];
}

export class IntakeDeviceForm {
  readonly element: HTMLElement;
  private devices: DeviceSummary[] = [];
  private registrations: PendingDeviceRegistration[] = [];
  private peers: TailscalePeerInfo[] = [];
  private editingHostname: string | null = null;

  private readonly peersWrap: HTMLDivElement;
  private readonly scanBtn: HTMLButtonElement;
  private readonly formTitleEl: HTMLHeadingElement;
  private readonly editSelectEl: HTMLSelectElement;
  private readonly hostnameInput: HTMLInputElement;
  private readonly displayNameInput: HTMLInputElement;
  private readonly sshUserInput: HTMLInputElement;
  private readonly sshPortInput: HTMLInputElement;
  private readonly tagsInput: HTMLInputElement;
  private readonly rootsTextarea: HTMLTextAreaElement;
  private readonly commandsTextarea: HTMLTextAreaElement;
  private readonly opCheckboxes: Map<DeviceOp, HTMLInputElement>;
  private readonly saveBtn: HTMLButtonElement;
  private readonly deleteBtn: HTMLButtonElement;
  private readonly statusMsgEl: HTMLDivElement;
  private readonly hostnameErrorEl: HTMLDivElement;
  private readonly sshUserErrorEl: HTMLDivElement;

  constructor(
    private readonly onError: (message: string) => void,
    private readonly onInventoryChanged: () => Promise<void>,
  ) {
    this.peersWrap = el('div', { className: 'peer-grid intake-peer-grid' });
    this.formTitleEl = el('h4', { text: 'Add Remote SSH Device' });
    this.editSelectEl = el('select', {
      className: 'select',
      on: {
        change: () => {
          const selected = this.editSelectEl.value;
          if (!selected) {
            this.resetForm();
          } else {
            const found = this.devices.find((d) => d.hostname === selected);
            if (found) this.loadDeviceIntoForm(found);
          }
        },
      },
    });

    this.hostnameInput = makeInput('MagicDNS hostname (e.g. linux-box.tailnet.ts.net)');
    this.displayNameInput = makeInput('Display name (optional)');
    this.sshUserInput = makeInput('SSH username (e.g. youruser)');
    this.sshPortInput = makeInput('22', { type: 'number', min: '1', max: '65535', value: '22' });
    this.tagsInput = makeInput('Tags comma-separated (e.g. linux, gpu)');
    this.rootsTextarea = el('textarea', {
      className: 'input textarea',
      rows: 3,
      placeholder: '/home/youruser\n/Users/youruser',
    });
    this.commandsTextarea = el('textarea', {
      className: 'input textarea',
      rows: 2,
      placeholder:
        'Optional command allowlist (one executable per line, e.g. git, npm, rg). Leave empty to allow any command when exec is enabled.',
    });

    const ops = makeOpsCheckboxes(() => true);
    this.opCheckboxes = ops.map;

    this.saveBtn = el('button', { type: 'submit', className: 'btn primary', text: 'Add Remote Device' });
    const resetBtn = el('button', {
      type: 'button',
      className: 'btn',
      text: 'New Device',
      on: { click: () => this.resetForm() },
    });
    this.deleteBtn = el('button', {
      type: 'button',
      className: 'btn danger hidden',
      text: 'Remove Device',
      on: { click: () => void this.handleDelete() },
    });
    this.statusMsgEl = el('div', { className: 'muted-text intake-form-status' });
    this.hostnameErrorEl = el('div', {
      className: 'intake-field-error hidden',
      text: 'Hostname is required — use the MagicDNS name, e.g. node.tailnet.ts.net.',
    });
    this.sshUserErrorEl = el('div', {
      className: 'intake-field-error hidden',
      text: 'SSH user is required — the account to log in as on the remote node.',
    });
    this.hostnameInput.addEventListener('input', () => this.clearFieldError(this.hostnameInput, this.hostnameErrorEl));
    this.sshUserInput.addEventListener('input', () => this.clearFieldError(this.sshUserInput, this.sshUserErrorEl));

    const hostnameField = makeField('MagicDNS Hostname', this.hostnameInput);
    markRequired(hostnameField);
    hostnameField.append(this.hostnameErrorEl);
    const sshUserField = makeField('SSH User', this.sshUserInput);
    markRequired(sshUserField);
    sshUserField.append(this.sshUserErrorEl);
    const opsField = makeField('Allowed Operations', ops.row);
    opsField.classList.add('intake-field-wide');
    const rootsField = makeField('Allowed Roots (one absolute POSIX path per line)', this.rootsTextarea);
    rootsField.classList.add('intake-field-wide');
    const commandsField = makeField('Allowed Commands (optional, one per line)', this.commandsTextarea);
    commandsField.classList.add('intake-field-wide');

    const form = el(
      'form',
      {
        className: 'device-form',
        on: {
          submit: (e) => {
            e.preventDefault();
            void this.handleSubmit();
          },
        },
      },
      hostnameField,
      makeField('Display Name', this.displayNameInput),
      sshUserField,
      makeField('SSH Port', this.sshPortInput),
      makeField('Tags', this.tagsInput),
      opsField,
      rootsField,
      commandsField,
      el('div', { className: 'toolbar' }, this.saveBtn, resetBtn, this.deleteBtn),
      this.statusMsgEl,
    );

    this.scanBtn = el('button', {
      type: 'button',
      className: 'btn small',
      text: 'Scan Tailscale Peers',
      on: { click: () => void this.scanPeers() },
    });

    this.element = el(
      'section',
      { className: 'card-section' },
      el(
        'div',
        { className: 'section-header' },
        el(
          'div',
          { className: 'intake-section-heading' },
          el('h3', { text: 'Tailscale Peer Discovery & Manual Config' }),
          el('p', {
            className: 'muted-text',
            text: 'Scan the tailnet for machines to enroll, or configure a remote SSH device by hand.',
          }),
        ),
        this.scanBtn,
      ),
      this.peersWrap,
      el('div', { className: 'section-header' }, this.formTitleEl, this.editSelectEl),
      form,
    );

    this.renderPeers();
    this.refreshEditSelector();
  }

  setState(devices: DeviceSummary[], registrations: PendingDeviceRegistration[]): void {
    this.devices = devices;
    this.registrations = registrations;
    this.refreshEditSelector();
    if (this.peers.length > 0) this.renderPeers();
  }

  startNewDevice(): void {
    this.resetForm();
    this.hostnameInput.scrollIntoView({ block: 'center' });
    this.hostnameInput.focus();
  }

  private refreshEditSelector(): void {
    const prev = this.editingHostname ?? '';
    this.editSelectEl.replaceChildren(
      el('option', { value: '', text: '+ New Remote Device' }),
      ...this.devices
        .filter((dev) => dev.transport === 'ssh')
        .map((dev) =>
          el('option', { value: dev.hostname, text: `Edit: ${dev.displayName} (${dev.hostname})` }),
        ),
    );
    this.editSelectEl.value = this.devices.some((d) => d.hostname === prev && d.transport === 'ssh')
      ? prev
      : '';
  }

  private loadDeviceIntoForm(device: DeviceSummary): void {
    this.editingHostname = device.hostname;
    this.formTitleEl.textContent = `Edit Remote Device: ${device.hostname}`;
    this.hostnameInput.value = device.hostname;
    this.hostnameInput.disabled = true;
    this.displayNameInput.value = device.displayName;
    this.sshUserInput.value = device.sshUser ?? '';
    this.sshPortInput.value = String(device.sshPort ?? 22);
    this.tagsInput.value = device.tags.join(', ');
    this.rootsTextarea.value = device.allowedRoots.join('\n');
    this.commandsTextarea.value = (device.allowedCommands ?? []).join('\n');
    for (const [op, cb] of this.opCheckboxes.entries()) {
      cb.checked = device.allowedOps.includes(op);
    }
    this.saveBtn.textContent = 'Save Changes';
    this.deleteBtn.classList.remove('hidden');
    this.setStatus('');
    this.clearValidation();
  }

  private resetForm(): void {
    this.editingHostname = null;
    this.editSelectEl.value = '';
    this.formTitleEl.textContent = 'Add Remote SSH Device';
    this.hostnameInput.value = '';
    this.hostnameInput.disabled = false;
    this.displayNameInput.value = '';
    this.sshUserInput.value = '';
    this.sshPortInput.value = '22';
    this.tagsInput.value = '';
    this.rootsTextarea.value = '';
    this.commandsTextarea.value = '';
    for (const [, cb] of this.opCheckboxes.entries()) {
      cb.checked = true;
    }
    this.saveBtn.textContent = 'Add Remote Device';
    this.deleteBtn.classList.add('hidden');
    this.setStatus('');
    this.clearValidation();
  }

  private setStatus(message: string, ok = false): void {
    this.statusMsgEl.textContent = message;
    this.statusMsgEl.classList.toggle('intake-form-status--ok', ok && message !== '');
  }

  private clearFieldError(input: HTMLInputElement, errorEl: HTMLDivElement): void {
    input.classList.remove('is-invalid');
    input.removeAttribute('aria-invalid');
    errorEl.classList.add('hidden');
  }

  private clearValidation(): void {
    this.clearFieldError(this.hostnameInput, this.hostnameErrorEl);
    this.clearFieldError(this.sshUserInput, this.sshUserErrorEl);
  }

  private validateForm(): boolean {
    const invalid: HTMLInputElement[] = [];
    const check = (input: HTMLInputElement, errorEl: HTMLDivElement, message: string): void => {
      const bad = input.value.trim() === '';
      input.classList.toggle('is-invalid', bad);
      if (bad) {
        input.setAttribute('aria-invalid', 'true');
        errorEl.textContent = message;
        errorEl.classList.remove('hidden');
        invalid.push(input);
      } else {
        this.clearFieldError(input, errorEl);
      }
    };
    check(
      this.hostnameInput,
      this.hostnameErrorEl,
      'Hostname is required — use the MagicDNS name, e.g. node.tailnet.ts.net.',
    );
    check(this.sshUserInput, this.sshUserErrorEl, 'SSH user is required — the account to log in as on the remote node.');
    const first = invalid[0];
    if (first) {
      first.focus();
      return false;
    }
    return true;
  }

  private async scanPeers(): Promise<void> {
    this.scanBtn.disabled = true;
    this.scanBtn.textContent = 'Scanning…';
    try {
      this.peers = await listTailscalePeers();
      this.renderPeers();
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to scan Tailscale peers';
      this.onError(message);
      this.peersWrap.replaceChildren(
        el(
          'div',
          { className: 'intake-empty intake-peer-error' },
          el('span', { className: 'intake-empty-title', text: 'Peer scan failed' }),
          el('span', { text: message }),
          el('span', { text: 'Check that the hub can reach the Tailscale LocalAPI, then scan again.' }),
        ),
      );
    } finally {
      this.scanBtn.disabled = false;
      this.scanBtn.textContent = 'Scan Tailscale Peers';
    }
  }

  private renderPeers(): void {
    this.peersWrap.replaceChildren();
    if (this.peers.length === 0) {
      this.peersWrap.append(
        el(
          'div',
          { className: 'intake-empty' },
          svgIcon(ICONS.cpu),
          el('span', { className: 'intake-empty-title', text: 'No peers scanned yet' }),
          el('span', { text: 'Run "Scan Tailscale Peers" to list tailnet machines visible to this hub.' }),
        ),
      );
      return;
    }

    const configuredSet = new Set(this.devices.map((d) => d.hostname));
    const pendingSet = new Set(this.registrations.map((r) => r.hostname));

    for (const peer of this.peers) {
      let statusLabel = 'not enrolled';
      let statusClass = 'chip intake-peer-status';
      if (configuredSet.has(peer.hostname)) {
        statusLabel = 'configured';
        statusClass += ' intake-peer-status--configured';
      } else if (pendingSet.has(peer.hostname)) {
        statusLabel = 'pending review';
        statusClass += ' intake-peer-status--pending';
      }
      const card = el(
        'button',
        {
          type: 'button',
          className: 'peer-chip',
          disabled: peer.isSelf,
          on: {
            click: () => {
              const existing = this.devices.find((d) => d.hostname === peer.hostname);
              if (existing && existing.transport === 'ssh') {
                this.loadDeviceIntoForm(existing);
                return;
              }
              this.resetForm();
              this.hostnameInput.value = peer.hostname;
              this.displayNameInput.value = peer.hostNameLabel;
              const guessUser = this.sshUserInput.value.trim();
              this.sshUserInput.value = guessUser;
              this.tagsInput.value = [peer.os.toLowerCase(), ...peer.tags].filter(Boolean).join(', ');
              this.rootsTextarea.value = defaultRootsForOs(peer.os, guessUser || 'youruser').join('\n');
            },
          },
        },
        el(
          'div',
          { className: 'peer-title' },
          el('span', {
            className: peer.online ? 'intake-dot intake-dot--ok' : 'intake-dot',
            title: peer.online ? 'Online' : 'Offline',
          }),
          el('span', { text: `${peer.hostNameLabel} (${peer.os})` }),
        ),
        el('div', { className: 'device-host', text: peer.hostname }),
        el(
          'div',
          { className: 'chip-row' },
          peer.isSelf ? makeChip('hub') : null,
          makeChip(statusLabel, statusClass),
          peer.tailscaleIps[0] ? makeChip(peer.tailscaleIps[0]) : null,
        ),
      );
      this.peersWrap.append(card);
    }
  }

  private async handleSubmit(): Promise<void> {
    if (!this.validateForm()) return;
    const allowedCommands = parseLines(this.commandsTextarea.value);
    const body = {
      displayName: this.displayNameInput.value.trim() || undefined,
      transport: 'ssh' as const,
      sshUser: this.sshUserInput.value.trim(),
      sshPort: Number(this.sshPortInput.value || 22),
      tags: this.tagsInput.value
        .split(',')
        .map((tag) => tag.trim())
        .filter(Boolean),
      allowedOps: ALL_DEVICE_OPS.filter((op) => this.opCheckboxes.get(op)?.checked),
      allowedRoots: parseLines(this.rootsTextarea.value),
      ...(allowedCommands.length > 0 ? { allowedCommands } : {}),
    };

    try {
      if (this.editingHostname) {
        const updated = await updateDevice(this.editingHostname, body);
        this.setStatus(`Updated ${updated.hostname}.`, true);
      } else {
        const created = await addDevice({ hostname: this.hostnameInput.value.trim(), ...body });
        this.resetForm();
        this.setStatus(`Added ${created.hostname} to devices.yaml.`, true);
      }
      await this.onInventoryChanged();
    } catch (err) {
      this.onError(err instanceof Error ? err.message : 'Failed to save device');
    }
  }

  private async handleDelete(): Promise<void> {
    if (!this.editingHostname) return;
    const target = this.editingHostname;
    try {
      await deleteDevice(target);
      this.resetForm();
      this.setStatus(`Removed ${target}.`, true);
      await this.onInventoryChanged();
    } catch (err) {
      this.onError(err instanceof Error ? err.message : 'Failed to remove device');
    }
  }
}
