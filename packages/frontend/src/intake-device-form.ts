import {
  ALL_DEVICE_OPS,
  type DeviceOp,
  type DeviceSummary,
  type PendingDeviceRegistration,
  type TailscalePeerInfo,
} from '@tailnet-console/shared';
import { addDevice, deleteDevice, listTailscalePeers, updateDevice } from './api.js';
import { el, makeChip, makeField, makeInput, makeOpsCheckboxes, parseLines } from './dom.js';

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

  constructor(
    private readonly onError: (message: string) => void,
    private readonly onInventoryChanged: () => Promise<void>,
  ) {
    this.peersWrap = el('div', { className: 'peer-grid' });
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

    this.hostnameInput = makeInput('MagicDNS hostname (e.g. linux-box.tailnet.ts.net)', {
      required: true,
    });
    this.displayNameInput = makeInput('Display name (optional)');
    this.sshUserInput = makeInput('SSH username (e.g. youruser)', { required: true });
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

    const ops = makeOpsCheckboxes((op) => op === 'exec' || op === 'files-read');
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
    this.statusMsgEl = el('div', { className: 'muted-text' });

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
      makeField('MagicDNS Hostname', this.hostnameInput),
      makeField('Display Name', this.displayNameInput),
      makeField('SSH User', this.sshUserInput),
      makeField('SSH Port', this.sshPortInput),
      makeField('Tags', this.tagsInput),
      makeField('Allowed Operations', ops.row),
      makeField('Allowed Roots (one absolute POSIX path per line)', this.rootsTextarea),
      makeField('Allowed Commands (optional, one per line)', this.commandsTextarea),
      el('div', { className: 'toolbar' }, this.saveBtn, resetBtn, this.deleteBtn),
      this.statusMsgEl,
    );

    this.element = el(
      'section',
      { className: 'card-section' },
      el(
        'div',
        { className: 'section-header' },
        el('h3', { text: 'Tailscale Peer Discovery & Manual Config' }),
        el('button', {
          type: 'button',
          className: 'btn small',
          text: 'Scan Tailscale Peers',
          on: { click: () => void this.scanPeers() },
        }),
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
    this.statusMsgEl.textContent = '';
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
    for (const [op, cb] of this.opCheckboxes.entries()) {
      cb.checked = op === 'exec' || op === 'files-read';
    }
    this.saveBtn.textContent = 'Add Remote Device';
    this.deleteBtn.classList.add('hidden');
    this.statusMsgEl.textContent = '';
  }

  private async scanPeers(): Promise<void> {
    try {
      this.peers = await listTailscalePeers();
      this.renderPeers();
    } catch (err) {
      this.onError(err instanceof Error ? err.message : 'Failed to scan Tailscale peers');
    }
  }

  private renderPeers(): void {
    this.peersWrap.replaceChildren();
    if (this.peers.length === 0) {
      this.peersWrap.append(
        el('div', {
          className: 'muted-text',
          text: 'Click "Scan Tailscale Peers" to list tailnet machines visible to this hub.',
        }),
      );
      return;
    }

    const configuredSet = new Set(this.devices.map((d) => d.hostname));
    const pendingSet = new Set(this.registrations.map((r) => r.hostname));

    for (const peer of this.peers) {
      const statusLabel = configuredSet.has(peer.hostname)
        ? 'configured'
        : pendingSet.has(peer.hostname)
          ? 'pending'
          : 'click to prefill';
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
        el('div', {
          className: 'peer-title',
          text: `${peer.online ? '●' : '○'} ${peer.hostNameLabel} (${peer.os})`,
        }),
        el('div', { className: 'device-host', text: peer.hostname }),
        el(
          'div',
          { className: 'chip-row' },
          peer.isSelf ? makeChip('hub') : null,
          makeChip(statusLabel),
          peer.tailscaleIps[0] ? makeChip(peer.tailscaleIps[0]) : null,
        ),
      );
      this.peersWrap.append(card);
    }
  }

  private async handleSubmit(): Promise<void> {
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
        this.statusMsgEl.textContent = `Updated ${updated.hostname}.`;
      } else {
        const created = await addDevice({ hostname: this.hostnameInput.value.trim(), ...body });
        this.statusMsgEl.textContent = `Added ${created.hostname} to devices.yaml.`;
        this.resetForm();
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
      this.statusMsgEl.textContent = `Removed ${target}.`;
      await this.onInventoryChanged();
    } catch (err) {
      this.onError(err instanceof Error ? err.message : 'Failed to remove device');
    }
  }
}
