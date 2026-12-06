import {
  ALL_DEVICE_OPS,
  type DeviceOp,
  type DeviceSummary,
  type PendingDeviceRegistration,
  type TailscalePeerInfo,
} from '@tailnet-console/shared';
import {
  addDevice,
  approveRegistration,
  deleteDevice,
  getHubSshPublicKey,
  listTailscalePeers,
  rejectRegistration,
  testPendingRegistration,
  updateDevice,
} from './api.js';
import { createEnrollmentSnippetsSection } from './enrollment-snippets.js';

function parseLines(raw: string): string[] {
  return raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

function parseTags(raw: string): string[] {
  return raw
    .split(',')
    .map((tag) => tag.trim())
    .filter(Boolean);
}

function defaultRootsForOs(osName: string, sshUser: string): string[] {
  const lower = osName.toLowerCase();
  const user = sshUser || 'user';
  if (lower.includes('win')) {
    return [`/C:/Users/${user}/Projects`];
  }
  if (lower.includes('mac') || lower.includes('darwin')) {
    return [`/Users/${user}/Projects`];
  }
  return [`/home/${user}/Projects`];
}

function getBroadRootsWarning(roots: string[]): string | null {
  if (roots.length === 0) {
    return 'At least one Allowed Root path is required before approving.';
  }
  const hasBroadRoot = roots.some(
    (root) => root === '/' || /^\/(?:home|Users)\/[^/]+$/.test(root),
  );
  if (hasBroadRoot) {
    return 'Broad root detected (/ or home directory); consider narrowing to a project folder (e.g. ~/Projects).';
  }
  return null;
}

export class DeviceIntakeView {
  private devices: DeviceSummary[] = [];
  private registrations: PendingDeviceRegistration[] = [];
  private peers: TailscalePeerInfo[] = [];
  private editingHostname: string | null = null;

  private readonly pendingWrap: HTMLDivElement;
  private readonly peersWrap: HTMLDivElement;
  private readonly formTitleEl: HTMLHeadingElement;
  private readonly editSelectEl: HTMLSelectElement;
  private readonly hostnameInput: HTMLInputElement;
  private readonly displayNameInput: HTMLInputElement;
  private readonly sshUserInput: HTMLInputElement;
  private readonly sshPortInput: HTMLInputElement;
  private readonly tagsInput: HTMLInputElement;
  private readonly rootsTextarea: HTMLTextAreaElement;
  private readonly opCheckboxes = new Map<DeviceOp, HTMLInputElement>();
  private readonly saveBtn: HTMLButtonElement;
  private readonly deleteBtn: HTMLButtonElement;
  private readonly resetBtn: HTMLButtonElement;
  private readonly statusMsgEl: HTMLDivElement;

  constructor(
    container: HTMLElement,
    private readonly onError: (message: string) => void,
    private readonly onInventoryChanged: () => Promise<void>,
  ) {
    container.classList.add('enroll-panel');

    const pendingSection = document.createElement('section');
    pendingSection.className = 'card-section';
    const pendingHead = document.createElement('div');
    pendingHead.className = 'section-header';
    const pendingTitle = document.createElement('h3');
    pendingTitle.textContent = 'Pending Remote Approvals';
    const pendingHint = document.createElement('span');
    pendingHint.className = 'muted-text';
    pendingHint.textContent = 'Self-registered tailnet nodes await review before access is enabled.';
    pendingHead.append(pendingTitle, pendingHint);
    this.pendingWrap = document.createElement('div');
    this.pendingWrap.className = 'pending-list';
    pendingSection.append(pendingHead, this.pendingWrap);

    const scriptSection = document.createElement('section');
    scriptSection.className = 'card-section';
    const scriptTitle = document.createElement('h3');
    scriptTitle.textContent = 'Enroll a Remote Device';
    const scriptHint = document.createElement('p');
    scriptHint.className = 'muted-text';
    scriptHint.textContent =
      'Run one of these on any remote Linux, macOS, or Windows node connected to your tailnet. Tailscale WhoIs automatically verifies its identity.';
    const snippetsSection = createEnrollmentSnippetsSection(window.location.origin);
    scriptSection.append(scriptTitle, scriptHint, snippetsSection.element);
    void getHubSshPublicKey()
      .then((info) => snippetsSection.updateHubKey(info))
      .catch(() => undefined);

    const manualSection = document.createElement('section');
    manualSection.className = 'card-section';

    const discoveryHead = document.createElement('div');
    discoveryHead.className = 'section-header';
    const discoveryTitle = document.createElement('h3');
    discoveryTitle.textContent = 'Tailscale Peer Discovery & Manual Config';
    const scanBtn = document.createElement('button');
    scanBtn.type = 'button';
    scanBtn.className = 'btn small';
    scanBtn.textContent = 'Scan Tailscale Peers';
    scanBtn.addEventListener('click', () => void this.scanPeers());
    discoveryHead.append(discoveryTitle, scanBtn);

    this.peersWrap = document.createElement('div');
    this.peersWrap.className = 'peer-grid';
    this.renderPeers();

    const formHeader = document.createElement('div');
    formHeader.className = 'section-header';
    this.formTitleEl = document.createElement('h4');
    this.formTitleEl.textContent = 'Add Remote SSH Device';
    this.editSelectEl = document.createElement('select');
    this.editSelectEl.className = 'select';
    this.editSelectEl.addEventListener('change', () => {
      const selected = this.editSelectEl.value;
      if (!selected) {
        this.resetForm();
      } else {
        const found = this.devices.find((d) => d.hostname === selected);
        if (found) this.loadDeviceIntoForm(found);
      }
    });
    formHeader.append(this.formTitleEl, this.editSelectEl);

    const form = document.createElement('form');
    form.className = 'device-form';
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      void this.handleSubmit();
    });

    this.hostnameInput = this.makeInput('MagicDNS hostname (e.g. linux-box.tailnet.ts.net)');
    this.hostnameInput.required = true;
    this.displayNameInput = this.makeInput('Display name (optional)');
    this.sshUserInput = this.makeInput('SSH username (e.g. youruser)');
    this.sshUserInput.required = true;
    this.sshPortInput = this.makeInput('22');
    this.sshPortInput.type = 'number';
    this.sshPortInput.min = '1';
    this.sshPortInput.max = '65535';
    this.sshPortInput.value = '22';
    this.tagsInput = this.makeInput('Tags comma-separated (e.g. linux, gpu)');
    this.rootsTextarea = document.createElement('textarea');
    this.rootsTextarea.className = 'input textarea';
    this.rootsTextarea.rows = 3;
    this.rootsTextarea.placeholder = '/home/alice/Projects\n/srv/projects';

    const opsRow = document.createElement('div');
    opsRow.className = 'ops-row';
    for (const op of ALL_DEVICE_OPS) {
      const label = document.createElement('label');
      label.className = 'check-label';
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.checked = op === 'exec' || op === 'files-read';
      this.opCheckboxes.set(op, cb);
      label.append(cb, document.createTextNode(op));
      opsRow.appendChild(label);
    }

    const actionsRow = document.createElement('div');
    actionsRow.className = 'toolbar';
    this.saveBtn = document.createElement('button');
    this.saveBtn.type = 'submit';
    this.saveBtn.className = 'btn primary';
    this.saveBtn.textContent = 'Add Remote Device';

    this.resetBtn = document.createElement('button');
    this.resetBtn.type = 'button';
    this.resetBtn.className = 'btn';
    this.resetBtn.textContent = 'New Device';
    this.resetBtn.addEventListener('click', () => this.resetForm());

    this.deleteBtn = document.createElement('button');
    this.deleteBtn.type = 'button';
    this.deleteBtn.className = 'btn danger hidden';
    this.deleteBtn.textContent = 'Remove Device';
    this.deleteBtn.addEventListener('click', () => void this.handleDelete());

    this.statusMsgEl = document.createElement('div');
    this.statusMsgEl.className = 'muted-text';

    actionsRow.append(this.saveBtn, this.resetBtn, this.deleteBtn);

    form.append(
      this.makeField('MagicDNS Hostname', this.hostnameInput),
      this.makeField('Display Name', this.displayNameInput),
      this.makeField('SSH User', this.sshUserInput),
      this.makeField('SSH Port', this.sshPortInput),
      this.makeField('Tags', this.tagsInput),
      this.makeField('Allowed Operations', opsRow),
      this.makeField('Allowed Roots (one absolute POSIX path per line)', this.rootsTextarea),
      actionsRow,
      this.statusMsgEl,
    );

    manualSection.append(discoveryHead, this.peersWrap, formHeader, form);
    container.append(pendingSection, scriptSection, manualSection);
    this.renderPending();
    this.refreshEditSelector();
  }

  private makeInput(placeholder: string): HTMLInputElement {
    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'input';
    input.placeholder = placeholder;
    return input;
  }

  private makeField(labelText: string, control: HTMLElement): HTMLLabelElement {
    const label = document.createElement('label');
    label.className = 'form-field';
    const span = document.createElement('span');
    span.className = 'field-label';
    span.textContent = labelText;
    label.append(span, control);
    return label;
  }

  setState(devices: DeviceSummary[], registrations: PendingDeviceRegistration[]): void {
    this.devices = devices;
    this.registrations = registrations;
    this.renderPending();
    this.refreshEditSelector();
    if (this.peers.length > 0) {
      this.renderPeers();
    }
  }

  startNewDevice(): void {
    this.resetForm();
    this.hostnameInput.focus();
  }

  private refreshEditSelector(): void {
    const prev = this.editingHostname ?? '';
    this.editSelectEl.replaceChildren();
    const newOpt = document.createElement('option');
    newOpt.value = '';
    newOpt.textContent = '+ New Remote Device';
    this.editSelectEl.appendChild(newOpt);

    for (const dev of this.devices) {
      if (dev.transport !== 'ssh') continue;
      const opt = document.createElement('option');
      opt.value = dev.hostname;
      opt.textContent = `Edit: ${dev.displayName} (${dev.hostname})`;
      this.editSelectEl.appendChild(opt);
    }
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
      const hint = document.createElement('div');
      hint.className = 'muted-text';
      hint.textContent = 'Click "Scan Tailscale Peers" to list tailnet machines visible to this hub.';
      this.peersWrap.appendChild(hint);
      return;
    }

    const configuredSet = new Set(this.devices.map((d) => d.hostname));
    const pendingSet = new Set(this.registrations.map((r) => r.hostname));

    for (const peer of this.peers) {
      const card = document.createElement('button');
      card.type = 'button';
      card.className = 'peer-chip';
      const isConfigured = configuredSet.has(peer.hostname);
      const isPending = pendingSet.has(peer.hostname);

      const title = document.createElement('div');
      title.className = 'peer-title';
      title.textContent = `${peer.online ? '●' : '○'} ${peer.hostNameLabel} (${peer.os})`;

      const sub = document.createElement('div');
      sub.className = 'device-host';
      sub.textContent = peer.hostname;

      const meta = document.createElement('div');
      meta.className = 'chip-row';
      if (peer.isSelf) {
        meta.appendChild(this.makeChip('hub'));
      }
      if (isConfigured) {
        meta.appendChild(this.makeChip('configured'));
      } else if (isPending) {
        meta.appendChild(this.makeChip('pending'));
      } else {
        meta.appendChild(this.makeChip('click to prefill'));
      }
      if (peer.tailscaleIps[0]) {
        meta.appendChild(this.makeChip(peer.tailscaleIps[0]));
      }

      card.append(title, sub, meta);
      card.disabled = peer.isSelf;
      card.addEventListener('click', () => {
        const existing = this.devices.find((d) => d.hostname === peer.hostname);
        if (existing && existing.transport === 'ssh') {
          this.loadDeviceIntoForm(existing);
          return;
        }
        this.resetForm();
        this.hostnameInput.value = peer.hostname;
        this.displayNameInput.value = peer.hostNameLabel;
        const guessUser = this.sshUserInput.value.trim() || 'youruser';
        this.sshUserInput.value = guessUser;
        this.tagsInput.value = [peer.os.toLowerCase(), ...peer.tags].filter(Boolean).join(', ');
        this.rootsTextarea.value = defaultRootsForOs(peer.os, guessUser).join('\n');
      });
      this.peersWrap.appendChild(card);
    }
  }

  private makeChip(text: string): HTMLSpanElement {
    const chip = document.createElement('span');
    chip.className = 'chip';
    chip.textContent = text;
    return chip;
  }

  private renderPending(): void {
    this.pendingWrap.replaceChildren();
    if (this.registrations.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'muted-text';
      empty.textContent = 'No pending remote device registrations.';
      this.pendingWrap.appendChild(empty);
      return;
    }

    for (const reg of this.registrations) {
      const card = document.createElement('div');
      card.className = 'pending-card';

      const head = document.createElement('div');
      head.className = 'pending-head';
      const title = document.createElement('strong');
      title.textContent = `${reg.displayName} (${reg.hostname})`;
      const meta = document.createElement('span');
      meta.className = 'muted-text';
      meta.textContent = `${reg.os ?? 'unknown OS'} • from ${reg.submittedBy} (${reg.submittedFromIp})`;
      head.append(title, meta);

      const grid = document.createElement('div');
      grid.className = 'pending-fields';

      const userInput = this.makeInput('SSH user');
      userInput.value = reg.sshUser;
      const portInput = this.makeInput('22');
      portInput.type = 'number';
      portInput.value = String(reg.sshPort);

      const opsRow = document.createElement('div');
      opsRow.className = 'ops-row';
      const opMap = new Map<DeviceOp, HTMLInputElement>();
      for (const op of ALL_DEVICE_OPS) {
        const lbl = document.createElement('label');
        lbl.className = 'check-label';
        const cb = document.createElement('input');
        cb.type = 'checkbox';
        cb.checked = reg.suggestedOps.includes(op);
        opMap.set(op, cb);
        lbl.append(cb, document.createTextNode(op));
        opsRow.appendChild(lbl);
      }

      const rootsBox = document.createElement('textarea');
      rootsBox.className = 'input textarea';
      rootsBox.rows = 2;
      rootsBox.value = reg.suggestedRoots.join('\n');

      const rootsWarnEl = document.createElement('div');
      rootsWarnEl.className = 'warn-text hidden';
      const syncRootsWarning = () => {
        const warning = getBroadRootsWarning(parseLines(rootsBox.value));
        if (warning) {
          rootsWarnEl.textContent = warning;
          rootsWarnEl.classList.remove('hidden');
        } else {
          rootsWarnEl.textContent = '';
          rootsWarnEl.classList.add('hidden');
        }
      };
      rootsBox.addEventListener('input', syncRootsWarning);
      syncRootsWarning();

      const rootsFieldWrap = document.createElement('div');
      rootsFieldWrap.className = 'form-field';
      rootsFieldWrap.append(rootsBox, rootsWarnEl);

      grid.append(
        this.makeField('SSH User', userInput),
        this.makeField('SSH Port', portInput),
        this.makeField('Allowed Operations (requested by node)', opsRow),
        this.makeField('Allowed Roots', rootsFieldWrap),
      );

      if (reg.notes) {
        const noteEl = document.createElement('div');
        noteEl.className = 'muted-text';
        noteEl.textContent = `Notes: ${reg.notes}`;
        card.append(head, noteEl, grid);
      } else {
        card.append(head, grid);
      }

      const probeStatusEl = document.createElement('div');
      probeStatusEl.className = 'probe-status hidden';

      const actions = document.createElement('div');
      actions.className = 'toolbar';

      const testBtn = document.createElement('button');
      testBtn.type = 'button';
      testBtn.className = 'btn';
      testBtn.textContent = 'Test SSH';
      testBtn.addEventListener('click', () => {
        const sshPort = Number(portInput.value || 22);
        const allowedRoots = parseLines(rootsBox.value);
        const checkTmux = Boolean(opMap.get('sessions')?.checked);
        testBtn.disabled = true;
        probeStatusEl.className = 'probe-status';
        probeStatusEl.textContent = 'Testing SSH connection...';
        void testPendingRegistration(reg.hostname, {
          sshUser: userInput.value.trim(),
          sshPort,
          allowedRoots,
          checkTmux,
        })
          .then((res) => {
            if (res.ok) {
              const parts = ['SSH OK'];
              if (res.sftpOk) {
                parts.push(res.resolvedRoot ? `SFTP OK (${res.resolvedRoot})` : 'SFTP OK');
              }
              if (res.tmuxOk !== undefined) {
                parts.push(res.tmuxOk ? 'tmux OK' : 'tmux missing');
              }
              parts.push(`${res.latencyMs}ms`);
              probeStatusEl.className = 'probe-status probe-ok';
              probeStatusEl.textContent = parts.join(' • ');
            } else {
              probeStatusEl.className = 'probe-status probe-fail';
              probeStatusEl.textContent = `SSH probe failed: ${res.error ?? 'Unknown error'}`;
            }
          })
          .catch((err) => {
            probeStatusEl.className = 'probe-status probe-fail';
            probeStatusEl.textContent = `SSH probe error: ${err instanceof Error ? err.message : 'Request failed'}`;
          })
          .finally(() => {
            testBtn.disabled = false;
          });
      });

      const approveBtn = document.createElement('button');
      approveBtn.type = 'button';
      approveBtn.className = 'btn primary';
      approveBtn.textContent = 'Approve & Add Device';
      approveBtn.addEventListener('click', () => {
        const allowedOps = ALL_DEVICE_OPS.filter((op) => opMap.get(op)?.checked);
        const allowedRoots = parseLines(rootsBox.value);
        if (allowedRoots.length === 0) {
          this.onError('At least one Allowed Root path is required before approving.');
          return;
        }
        const sshPort = Number(portInput.value || 22);
        void approveRegistration(reg.hostname, {
          sshUser: userInput.value.trim(),
          sshPort,
          allowedOps,
          allowedRoots,
        })
          .then(() => this.onInventoryChanged())
          .catch((err) =>
            this.onError(err instanceof Error ? err.message : 'Failed to approve registration'),
          );
      });

      const rejectBtn = document.createElement('button');
      rejectBtn.type = 'button';
      rejectBtn.className = 'btn danger';
      rejectBtn.textContent = 'Reject';
      rejectBtn.addEventListener('click', () => {
        void rejectRegistration(reg.hostname)
          .then(() => this.onInventoryChanged())
          .catch((err) =>
            this.onError(err instanceof Error ? err.message : 'Failed to reject registration'),
          );
      });

      actions.append(testBtn, approveBtn, rejectBtn);
      card.append(actions, probeStatusEl);
      this.pendingWrap.appendChild(card);
    }
  }

  private async handleSubmit(): Promise<void> {
    const allowedOps = ALL_DEVICE_OPS.filter((op) => this.opCheckboxes.get(op)?.checked);
    const sshPort = Number(this.sshPortInput.value || 22);
    const body = {
      displayName: this.displayNameInput.value.trim() || undefined,
      transport: 'ssh' as const,
      sshUser: this.sshUserInput.value.trim(),
      sshPort,
      tags: parseTags(this.tagsInput.value),
      allowedOps,
      allowedRoots: parseLines(this.rootsTextarea.value),
    };

    try {
      if (this.editingHostname) {
        const updated = await updateDevice(this.editingHostname, body);
        this.statusMsgEl.textContent = `Updated ${updated.hostname}.`;
      } else {
        const created = await addDevice({
          hostname: this.hostnameInput.value.trim(),
          ...body,
        });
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
