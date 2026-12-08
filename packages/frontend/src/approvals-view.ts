import './styles/approvals.css';
import {
  ALL_DEVICE_OPS,
  type DeviceSessionMode,
  type DeviceSummary,
  type PendingDeviceRegistration,
  type PeerDiscoverResult,
  type TailscaleIdentity,
  type TailscalePeerInfo,
} from '@tailnet-console/shared';
import {
  addDevice,
  approveRegistration,
  discoverTailscalePeer,
  getHubSshPublicKey,
  listTailscalePeers,
  rejectRegistration,
  testPendingRegistration,
} from './api.js';
import { el, makeField, makeInput, makeOpsCheckboxes, parseLines } from './dom.js';
import { createEnrollmentSnippetsSection } from './enrollment-snippets.js';
import { buildPeerFormDefaults, formatPeerDiscoverStatus } from './intake-peer-defaults.js';
import { formatRelativeTime, getApprovalRootWarning, isSelfRegistration } from './mobile-state.js';

export type ApprovalsSegment = 'pending' | 'peers' | 'enroll';

export interface ApprovalsViewCallbacks {
  onError: (message: string) => void;
  onInventoryChanged: () => Promise<void>;
  onApproved?: (device: DeviceSummary) => void;
  onRejected?: (hostname: string) => void;
  onTogglePolling?: () => void;
  onRefresh?: () => void;
  onOpenConnectionsModal?: (opts?: { startNew?: boolean }) => void;
}

type PeerFilter = 'all' | 'unconfigured' | 'online';

const ICONS = {
  inbox:
    'M22 12h-6l-2 3h-4l-2-3H2|M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z',
  chevron: 'm6 9 6 6 6-6',
  scan: 'M3 7V5a2 2 0 0 1 2-2h2|M17 3h2a2 2 0 0 1 2 2v2|M21 17v2a2 2 0 0 1-2 2h-2|M7 21H5a2 2 0 0 1-2-2v-2|M7 12h10',
} as const;

function svgIcon(pathData: string, size = 14): SVGSVGElement {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.5');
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

function resolvedSessionMode(reg: PendingDeviceRegistration): DeviceSessionMode {
  return reg.sessionMode ?? (reg.os?.toLowerCase().includes('win') ? 'powershell' : 'tmux');
}

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

export class ApprovalsView {
  private devices: DeviceSummary[] = [];
  private registrations: PendingDeviceRegistration[] = [];
  private identity: TailscaleIdentity | null = null;
  private segment: ApprovalsSegment = 'pending';
  private peers: TailscalePeerInfo[] = [];
  private peerFilter: PeerFilter = 'all';
  private peersScanned = false;
  private lastPendingSignature: string | null = null;
  private readonly rejectTimers = new Set<number>();

  private readonly countPill: HTMLSpanElement;
  private readonly pendingTab: HTMLButtonElement;
  private readonly tabs: Record<ApprovalsSegment, HTMLButtonElement>;
  private readonly panes: Record<ApprovalsSegment, HTMLElement>;
  private readonly pendingList: HTMLDivElement;
  private readonly pollBtn: HTMLButtonElement;
  private readonly pollLabel: HTMLSpanElement;
  private readonly updatedEl: HTMLSpanElement;
  private readonly peersStatus: HTMLDivElement;
  private readonly peerList: HTMLDivElement;
  private readonly scanBtn: HTMLButtonElement;
  private readonly filterBtns: Record<PeerFilter, HTMLButtonElement>;

  constructor(
    container: HTMLElement,
    private readonly callbacks: ApprovalsViewCallbacks,
  ) {
    this.countPill = el('span', { className: 'badge approvals-count hidden' });
    this.pollLabel = el('span', { text: 'Paused' });
    this.pollBtn = el(
      'button',
      {
        type: 'button',
        className: 'btn approvals-poll-btn',
        attrs: { 'aria-pressed': 'false', title: 'Toggle live polling' },
      },
      el('span', { className: 'approvals-poll-dot', attrs: { 'aria-hidden': 'true' } }),
      this.pollLabel,
    );
    this.pollBtn.addEventListener('click', () => this.callbacks.onTogglePolling?.());
    this.updatedEl = el('span', { className: 'approvals-updated approvals-mono', text: 'Not yet updated' });
    const refreshBtn = el('button', { type: 'button', className: 'btn', text: 'Refresh' });
    refreshBtn.addEventListener('click', () => this.callbacks.onRefresh?.());

    const header = el(
      'div',
      { className: 'approvals-header' },
      el('h2', { className: 'approvals-title', text: 'Approval Requests' }),
      this.countPill,
      el(
        'div',
        { className: 'approvals-header-actions' },
        this.pollBtn,
        refreshBtn,
        this.updatedEl,
      ),
    );

    this.pendingTab = el('button', {
      type: 'button',
      className: 'approvals-tab',
      text: 'Pending (0)',
      attrs: { role: 'tab', 'aria-selected': 'true', 'aria-controls': 'approvals-pane-pending', id: 'approvals-tab-pending' },
    });
    const peersTab = el('button', {
      type: 'button',
      className: 'approvals-tab',
      text: 'Tailnet Peers',
      attrs: { role: 'tab', 'aria-selected': 'false', 'aria-controls': 'approvals-pane-peers', id: 'approvals-tab-peers' },
    });
    const enrollTab = el('button', {
      type: 'button',
      className: 'approvals-tab',
      text: 'Enroll',
      attrs: { role: 'tab', 'aria-selected': 'false', 'aria-controls': 'approvals-pane-enroll', id: 'approvals-tab-enroll' },
    });
    this.tabs = { pending: this.pendingTab, peers: peersTab, enroll: enrollTab };

    this.pendingList = el('div', { className: 'approvals-pending-list' });
    this.pendingList.id = 'approvals-pane-pending';
    this.pendingList.setAttribute('role', 'tabpanel');
    this.pendingList.setAttribute('aria-labelledby', 'approvals-tab-pending');
    this.pendingList.classList.add('approvals-pane');
    this.renderPending();

    this.peersStatus = el('div', {
      className: 'approvals-peers-status hidden',
      attrs: { role: 'status', 'aria-live': 'polite' },
    });
    this.peerList = el('div', { className: 'approvals-peer-list' });
    this.scanBtn = el('button', { type: 'button', className: 'btn' }, svgIcon(ICONS.scan), 'Scan Tailnet Peers');
    this.scanBtn.addEventListener('click', () => void this.scanPeers());
    this.filterBtns = {
      all: this.makeFilterBtn('all', 'All'),
      unconfigured: this.makeFilterBtn('unconfigured', 'Unconfigured'),
      online: this.makeFilterBtn('online', 'Online'),
    };
    const peersPane = el(
      'div',
      { className: 'approvals-pane hidden', attrs: { role: 'tabpanel', 'aria-labelledby': 'approvals-tab-peers', id: 'approvals-pane-peers' } },
      el('div', { className: 'approvals-peers-toolbar' }, this.scanBtn, ...Object.values(this.filterBtns)),
      this.peersStatus,
      this.peerList,
      el('p', { className: 'muted-text', text: 'Scan the tailnet to discover nodes that can enroll with this hub.' }),
    );

    const snippets = createEnrollmentSnippetsSection(window.location.origin);
    const openManagerBtn = el('button', { type: 'button', className: 'btn', text: 'Open Full Device Manager' });
    openManagerBtn.addEventListener('click', () => this.callbacks.onOpenConnectionsModal?.());
    const enrollPane = el(
      'div',
      { className: 'approvals-pane hidden approvals-enroll', attrs: { role: 'tabpanel', 'aria-labelledby': 'approvals-tab-enroll', id: 'approvals-pane-enroll' } },
      el('div', { className: 'toolbar approvals-enroll-toolbar' }, openManagerBtn),
      snippets.element,
    );
    void getHubSshPublicKey()
      .then((info) => snippets.updateHubKey(info))
      .catch(() => snippets.showHubKeyUnavailable());

    this.panes = { pending: this.pendingList, peers: peersPane, enroll: enrollPane };
    for (const [key, tab] of Object.entries(this.tabs)) {
      tab.addEventListener('click', () => this.setSegment(key as ApprovalsSegment));
    }
    container.append(
      header,
      el('div', { className: 'approvals-tabs', attrs: { role: 'tablist', 'aria-label': 'Approval sections' } },
        this.pendingTab, peersTab, enrollTab),
      this.pendingList, peersPane, enrollPane,
    );
    this.setSegment('pending');
  }

  private computePendingSignature(
    registrations: readonly PendingDeviceRegistration[],
    identity: TailscaleIdentity | null,
  ): string {
    return JSON.stringify({
      identityNode: identity?.nodeName ?? '',
      registrations: registrations.map((reg) => ({
        hostname: reg.hostname,
        displayName: reg.displayName,
        updatedAt: reg.updatedAt,
        sshUser: reg.sshUser,
        sshPort: reg.sshPort,
        sessionMode: reg.sessionMode ?? '',
        suggestedOps: reg.suggestedOps,
        suggestedRoots: reg.suggestedRoots,
        notes: reg.notes ?? '',
      })),
    });
  }

  setState(devices: DeviceSummary[], registrations: PendingDeviceRegistration[], identity: TailscaleIdentity | null): void {
    this.devices = devices;
    this.registrations = registrations;
    this.identity = identity;
    const signature = this.computePendingSignature(registrations, identity);
    if (signature !== this.lastPendingSignature) {
      this.lastPendingSignature = signature;
      this.renderPending();
    }
  }

  setPollState(pollingEnabled: boolean, lastUpdatedAt: Date | null): void {
    this.pollLabel.textContent = pollingEnabled ? 'Live · 15s' : 'Paused';
    this.pollBtn.classList.toggle('approvals-poll-btn--live', pollingEnabled);
    this.pollBtn.setAttribute('aria-pressed', String(pollingEnabled));
    this.updatedEl.textContent = lastUpdatedAt
      ? `Updated ${pad2(lastUpdatedAt.getHours())}:${pad2(lastUpdatedAt.getMinutes())}:${pad2(lastUpdatedAt.getSeconds())}`
      : 'Not yet updated';
  }

  setSegment(segment: ApprovalsSegment): void {
    this.segment = segment;
    for (const [key, tab] of Object.entries(this.tabs)) {
      const active = key === segment;
      tab.classList.toggle('active', active);
      tab.setAttribute('aria-selected', String(active));
      tab.tabIndex = active ? 0 : -1;
      this.panes[key as ApprovalsSegment].classList.toggle('hidden', !active);
    }
  }

  private makeFilterBtn(filter: PeerFilter, label: string): HTMLButtonElement {
    const btn = el('button', {
      type: 'button',
      className: `btn small${filter === 'all' ? ' active' : ''}`,
      text: label,
      attrs: { 'aria-pressed': String(filter === 'all') },
    });
    btn.addEventListener('click', () => {
      this.peerFilter = filter;
      for (const [key, other] of Object.entries(this.filterBtns)) {
        other.classList.toggle('active', key === filter);
        other.setAttribute('aria-pressed', String(key === filter));
      }
      this.renderPeers();
    });
    return btn;
  }

  private clearRejectTimers(): void {
    for (const timer of this.rejectTimers) window.clearTimeout(timer);
    this.rejectTimers.clear();
  }

  private renderPending(): void {
    this.clearRejectTimers();
    const count = this.registrations.length;
    this.pendingTab.textContent = `Pending (${count})`;
    this.countPill.textContent = `${count} pending`;
    this.countPill.classList.toggle('hidden', count === 0);
    this.pendingList.replaceChildren();
    if (count === 0) {
      this.pendingList.append(
        el(
          'div',
          { className: 'approvals-empty' },
          svgIcon(ICONS.inbox, 26),
          el('span', { className: 'approvals-empty-title', text: 'All clear — no pending requests' }),
          el(
            'div',
            { className: 'toolbar approvals-empty-actions' },
            el('button', { type: 'button', className: 'btn small', text: 'Tailnet Peers', on: { click: () => this.setSegment('peers') } }),
            el('button', { type: 'button', className: 'btn small', text: 'Enroll', on: { click: () => this.setSegment('enroll') } }),
          ),
        ),
      );
      return;
    }
    for (const reg of this.registrations) this.pendingList.append(this.buildApprovalCard(reg));
  }

  private buildApprovalCard(reg: PendingDeviceRegistration): HTMLElement {
    const mode = resolvedSessionMode(reg);
    const userInput = makeInput('SSH user', { value: reg.sshUser });
    const portInput = makeInput('22', { type: 'number', value: String(reg.sshPort) });
    const modeSelect = el('select', { className: 'select' },
      el('option', { value: 'tmux', text: 'tmux (persistent)' }),
      el('option', { value: 'powershell', text: 'powershell (live)' }),
    );
    modeSelect.value = mode;
    const { row: opsRow, map: opMap } = makeOpsCheckboxes((op) => reg.suggestedOps.includes(op));
    const rootsBox = el('textarea', { className: 'input textarea', rows: 2, value: reg.suggestedRoots.join('\n') });

    const summarySsh = el('span', { className: 'approvals-policy-value approvals-mono' });
    const summaryOps = el('span', { className: 'approvals-policy-value approvals-mono' });
    const summaryRoots = el('span', { className: 'approvals-policy-value approvals-mono' });
    const warningEl = el('div', { className: 'approval-warning hidden', attrs: { role: 'alert' } });
    const syncPolicy = (): void => {
      const roots = parseLines(rootsBox.value);
      summarySsh.textContent = `${userInput.value.trim() || '?'}@:${portInput.value || '?'}`;
      summaryOps.textContent = ALL_DEVICE_OPS.filter((op) => opMap.get(op)?.checked).join(' · ') || 'none';
      summaryRoots.textContent = roots.join(', ') || 'none';
      const warning = getApprovalRootWarning(roots);
      warningEl.textContent = warning?.message ?? '';
      warningEl.classList.toggle('hidden', !warning);
      warningEl.classList.toggle('approval-warning--error', warning?.level === 'error');
      warningEl.classList.toggle('approval-warning--warn', warning?.level === 'warn');
    };
    for (const control of [userInput, portInput, rootsBox]) control.addEventListener('input', syncPolicy);
    modeSelect.addEventListener('change', syncPolicy);
    for (const cb of opMap.values()) cb.addEventListener('change', syncPolicy);

    const isSelf = isSelfRegistration(this.identity?.nodeName, reg.hostname);
    const guardBanner = isSelf
      ? el('div', { className: 'approval-guard', text: 'Cannot approve from the same tailnet node; open on another authorized device.' })
      : null;

    const editor = el('div', { className: 'approval-editor hidden' },
      makeField('SSH User', userInput),
      makeField('SSH Port', portInput),
      makeField('Session Mode', modeSelect),
      makeField('Allowed Operations', opsRow),
      makeField('Allowed Roots (one absolute path per line)', rootsBox),
    );
    editor.id = `approval-editor-${reg.hostname}`;
    const editBtn = el('button', {
      type: 'button',
      className: 'btn small approval-edit-toggle',
      attrs: { 'aria-expanded': 'false', 'aria-controls': editor.id },
    }, svgIcon(ICONS.chevron), el('span', { text: 'Edit Permissions & SSH' }));
    const setEditorOpen = (open: boolean): void => {
      editor.classList.toggle('hidden', !open);
      editBtn.classList.toggle('active', open);
      editBtn.setAttribute('aria-expanded', String(open));
    };
    editBtn.addEventListener('click', () => setEditorOpen(editor.classList.contains('hidden')));

    const probeEl = el('div', { className: 'probe-status hidden', attrs: { role: 'status', 'aria-live': 'polite' } });
    const testBtn = el('button', { type: 'button', className: 'btn', text: 'Test SSH' });
    const rejectBtn = el('button', { type: 'button', className: 'btn danger', text: 'Reject' });
    const approveBtn = el('button', { type: 'button', className: 'btn primary', text: 'Approve' });
    approveBtn.disabled = isSelf;
    const setBusy = (busy: boolean): void => {
      testBtn.disabled = busy;
      rejectBtn.disabled = busy;
      approveBtn.disabled = busy || isSelf;
    };

    testBtn.addEventListener('click', () => {
      setBusy(true);
      testBtn.textContent = 'Testing…';
      probeEl.className = 'probe-status';
      probeEl.textContent = 'Probing SSH connection…';
      void testPendingRegistration(reg.hostname, {
        sessionMode: modeSelect.value as DeviceSessionMode,
        sshUser: userInput.value.trim(),
        sshPort: Number(portInput.value || 22),
        allowedRoots: parseLines(rootsBox.value),
        checkTmux: Boolean(opMap.get('sessions')?.checked),
      })
        .then((res) => {
          if (res.ok) {
            const parts = ['SSH OK'];
            if (res.sftpOk) parts.push('SFTP OK');
            if (res.tmuxOk !== undefined) parts.push(res.tmuxOk ? 'tmux OK' : 'tmux missing');
            if (res.powershellOk !== undefined) parts.push(res.powershellOk ? 'PowerShell OK' : 'PowerShell unavailable');
            parts.push(`${res.latencyMs}ms`);
            probeEl.className = 'probe-status probe-ok';
            probeEl.textContent = parts.join(' · ');
          } else {
            probeEl.className = 'probe-status probe-fail';
            probeEl.textContent = `SSH probe failed: ${res.error ?? 'Unknown error'}`;
          }
        })
        .catch((err) => {
          probeEl.className = 'probe-status probe-fail';
          probeEl.textContent = `SSH probe error: ${err instanceof Error ? err.message : 'Request failed'}`;
        })
        .finally(() => {
          setBusy(false);
          testBtn.textContent = 'Test SSH';
        });
    });

    let rejectTimer = 0;
    const disarmReject = (): void => {
      window.clearTimeout(rejectTimer);
      this.rejectTimers.delete(rejectTimer);
      rejectBtn.classList.remove('approval-reject-armed');
      rejectBtn.textContent = 'Reject';
    };
    rejectBtn.addEventListener('click', () => {
      if (!rejectBtn.classList.contains('approval-reject-armed')) {
        rejectBtn.classList.add('approval-reject-armed');
        rejectBtn.textContent = 'Confirm Reject?';
        rejectTimer = window.setTimeout(disarmReject, 4000);
        this.rejectTimers.add(rejectTimer);
        return;
      }
      disarmReject();
      setBusy(true);
      rejectBtn.textContent = 'Rejecting…';
      void rejectRegistration(reg.hostname)
        .then(() => this.callbacks.onInventoryChanged())
        .then(() => this.callbacks.onRejected?.(reg.hostname))
        .catch((err) => this.callbacks.onError(err instanceof Error ? err.message : 'Failed to reject registration'))
        .finally(() => {
          setBusy(false);
          rejectBtn.textContent = 'Reject';
        });
    });

    approveBtn.addEventListener('click', () => {
      const allowedRoots = parseLines(rootsBox.value);
      if (allowedRoots.length === 0) {
        this.callbacks.onError('At least one Allowed Root path is required before approving.');
        setEditorOpen(true);
        rootsBox.focus();
        return;
      }
      setBusy(true);
      approveBtn.textContent = 'Approving…';
      void approveRegistration(reg.hostname, {
        sessionMode: modeSelect.value as DeviceSessionMode,
        sshUser: userInput.value.trim(),
        sshPort: Number(portInput.value || 22),
        allowedOps: ALL_DEVICE_OPS.filter((op) => opMap.get(op)?.checked),
        allowedRoots,
      })
        .then(async (created) => {
          await this.callbacks.onInventoryChanged();
          this.callbacks.onApproved?.(created);
        })
        .catch((err) => this.callbacks.onError(err instanceof Error ? err.message : 'Failed to approve registration'))
        .finally(() => {
          setBusy(false);
          approveBtn.textContent = 'Approve';
        });
    });

    syncPolicy();
    if (getApprovalRootWarning(parseLines(rootsBox.value))) setEditorOpen(true);

    return el('div', { className: 'approval-card', dataset: { hostname: reg.hostname } },
      el('div', { className: 'approval-head' },
        el('span', { className: 'approval-dot', title: 'Awaiting review' }),
        el('strong', { className: 'approval-name', text: reg.displayName }),
        el('span', { className: 'badge approval-mode-badge approvals-mono', text: `${reg.os ?? 'unknown'} · ${mode}` }),
        el('span', { className: 'approval-time', text: formatRelativeTime(reg.updatedAt) }),
      ),
      el('div', { className: 'approval-hostline approvals-mono', text: reg.hostname }),
      el('div', { className: 'approval-provenance approvals-mono', text: `Submitted by ${reg.submittedBy} · ${reg.submittedFromIp}` }),
      reg.notes ? el('div', { className: 'approval-notes', text: reg.notes }) : null,
      el('div', { className: 'approval-policy' },
        el('div', { className: 'approval-policy-cell' }, el('span', { className: 'approval-policy-key', text: 'SSH' }), summarySsh),
        el('div', { className: 'approval-policy-cell' }, el('span', { className: 'approval-policy-key', text: 'Ops' }), summaryOps),
        el('div', { className: 'approval-policy-cell approval-policy-wide' }, el('span', { className: 'approval-policy-key', text: 'Roots' }), summaryRoots),
      ),
      warningEl,
      guardBanner,
      editBtn,
      editor,
      probeEl,
      el('div', { className: 'approval-actions' }, testBtn, rejectBtn, approveBtn),
    );
  }

  private setPeersStatus(text: string | null, tone: 'error' | null): void {
    this.peersStatus.textContent = text ?? '';
    this.peersStatus.classList.toggle('hidden', !text);
    this.peersStatus.classList.toggle('approvals-peers-status--error', tone === 'error');
  }

  private async scanPeers(): Promise<void> {
    this.scanBtn.disabled = true;
    this.setPeersStatus('Scanning tailnet peers…', null);
    try {
      this.peers = await listTailscalePeers();
      this.peersScanned = true;
      this.setPeersStatus(null, null);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to scan tailnet peers';
      this.setPeersStatus(message, 'error');
      this.callbacks.onError(message);
    } finally {
      this.scanBtn.disabled = false;
      this.renderPeers();
    }
  }

  private renderPeers(): void {
    this.peerList.replaceChildren();
    const visible = this.peers.filter((peer) => {
      if (this.peerFilter === 'unconfigured') return !peer.configured;
      if (this.peerFilter === 'online') return peer.online;
      return true;
    });
    if (!this.peersScanned) return;
    if (visible.length === 0) {
      this.peerList.append(el('p', { className: 'muted-text', text: 'No peers match this filter.' }));
      return;
    }
    for (const peer of visible) this.peerList.append(this.buildPeerRow(peer));
  }

  private buildPeerRow(peer: TailscalePeerInfo): HTMLElement {
    const statusLabel = peer.configured ? 'Configured' : peer.pending ? 'Pending' : 'Available';
    const statusTone = peer.configured ? 'ok' : peer.pending ? 'warn' : 'muted';
    const probeEl = el('div', { className: 'approvals-peer-probe hidden', attrs: { role: 'status', 'aria-live': 'polite' } });
    const actionSlot = el('div', { className: 'approvals-peer-actions' });

    const discoverBtn = el('button', { type: 'button', className: 'btn small', text: 'Discover SSH' });
    let nextBtn: HTMLButtonElement | null = null;
    discoverBtn.addEventListener('click', () => {
      discoverBtn.disabled = true;
      probeEl.className = 'approvals-peer-probe';
      probeEl.textContent = 'Probing SSH…';
      void discoverTailscalePeer(peer.hostname, {
        os: peer.os,
        sshUser: peer.suggestedSshUser,
        sshPort: peer.suggestedSshPort,
      })
        .then((result) => {
          const { text, tone } = formatPeerDiscoverStatus(result);
          probeEl.className = `approvals-peer-probe approvals-peer-probe--${tone}`;
          probeEl.textContent = text;
          nextBtn?.remove();
          nextBtn = result.sshOk && result.sftpOk
            ? el('button', { type: 'button', className: 'btn small primary', text: 'Add to Hub' })
            : el('button', { type: 'button', className: 'btn small', text: 'Configure Manually' });
          nextBtn.addEventListener('click', () => {
            if (result.sshOk && result.sftpOk) {
              void this.addDiscoveredPeer(peer, result);
            } else {
              this.callbacks.onOpenConnectionsModal?.({ startNew: true });
            }
          });
          actionSlot.append(nextBtn);
        })
        .catch((err) => {
          probeEl.className = 'approvals-peer-probe approvals-peer-probe--error';
          probeEl.textContent = err instanceof Error ? err.message : 'Discovery failed';
        })
        .finally(() => {
          discoverBtn.disabled = false;
        });
    });
    if (!peer.configured && !peer.isSelf) actionSlot.append(discoverBtn);

    return el('div', { className: 'approvals-peer-row', dataset: { hostname: peer.hostname } },
      el('span', { className: `approvals-peer-dot${peer.online ? ' approvals-peer-dot--online' : ''}`, title: peer.online ? 'Online' : 'Offline' }),
      el('div', { className: 'approvals-peer-main' },
        el('div', { className: 'approvals-peer-labelrow' },
          el('span', { className: 'approvals-peer-label', text: peer.hostNameLabel }),
          el('span', { className: `badge approvals-peer-status approvals-peer-status--${statusTone}`, text: statusLabel }),
        ),
        el('div', { className: 'approvals-peer-hostline approvals-mono', text: `${peer.hostname} · ${peer.os}` }),
      ),
      el('div', { className: 'approvals-peer-side' }, actionSlot, probeEl),
    );
  }

  private async addDiscoveredPeer(peer: TailscalePeerInfo, result: PeerDiscoverResult): Promise<void> {
    const defaults = buildPeerFormDefaults(peer, undefined, this.devices);
    const sshUser = result.sshUser?.trim() || defaults.sshUser;
    try {
      await addDevice({
        hostname: defaults.hostname,
        displayName: defaults.displayName,
        transport: 'ssh',
        sessionMode: result.recommendedSessionMode ?? defaults.sessionMode,
        sshUser: sshUser || undefined,
        sshPort: result.sshPort || defaults.sshPort,
        tags: defaults.tags,
        allowedOps: result.recommendedOps.length > 0 ? result.recommendedOps : defaults.allowedOps,
        allowedRoots: result.recommendedRoots.length > 0 ? result.recommendedRoots : defaults.allowedRoots,
      });
      await this.callbacks.onInventoryChanged();
      this.peers = this.peers.map((p) =>
        p.hostname === peer.hostname ? { ...p, configured: true, pending: false } : p,
      );
      this.renderPeers();
    } catch (err) {
      this.callbacks.onError(err instanceof Error ? err.message : 'Failed to add device');
    }
  }
}
