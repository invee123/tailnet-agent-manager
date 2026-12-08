import './styles.css';
import './styles/mobile-shell.css';
import type {
  DeviceSummary,
  PendingDeviceRegistration,
  TailscaleIdentity,
} from '@tailnet-console/shared';
import { ApprovalsView } from './approvals-view.js';
import { deleteDevice, getWhoAmI, listDevices, listPendingRegistrations } from './api.js';
import { DeviceIntakeView } from './device-intake-view.js';
import { DevicePicker } from './device-picker.js';
import { DevicesView } from './devices-view.js';
import { el } from './dom.js';
import { ExecView } from './exec-view.js';
import { FilesView } from './files-view.js';
import { detectNewRegistrations, parseInitialView, type WorkspaceView } from './mobile-state.js';
import { initPwa } from './pwa.js';
import { TerminalView } from './terminal-view.js';

const MOBILE_QUERY = '(max-width: 720px)';
const POLL_INTERVAL_MS = 15_000;
const TOAST_DISMISS_MS = 6_000;
const DESKTOP_TAB_ORDER: readonly WorkspaceView[] = ['terminal', 'files', 'exec', 'approvals'];

function byId<T extends HTMLElement>(id: string): T {
  const element = document.getElementById(id);
  if (!element) throw new Error(`Missing element #${id}`);
  return element as T;
}

const whoamiBadge = byId<HTMLDivElement>('whoami-badge');
const activeDeviceBadge = byId<HTMLSpanElement>('active-device-badge');
const errorBanner = byId<HTMLDivElement>('error-banner');
const refreshDevicesBtn = byId<HTMLButtonElement>('refresh-devices-btn');
const addDeviceBtn = byId<HTMLButtonElement>('add-device-btn');
const deviceListEl = byId<HTMLDivElement>('device-list');
const sidebarEl = byId<HTMLElement>('sidebar');
const sidebarScrim = byId<HTMLDivElement>('sidebar-scrim');
const sidebarToggleBtn = byId<HTMLButtonElement>('sidebar-toggle-btn');
const tabTerminal = byId<HTMLButtonElement>('tab-terminal');
const tabFiles = byId<HTMLButtonElement>('tab-files');
const tabExec = byId<HTMLButtonElement>('tab-exec');
const tabApprovals = byId<HTMLButtonElement>('tab-approvals');
const tabApprovalsPill = byId<HTMLSpanElement>('tab-approvals-pill');
const installAppBtn = byId<HTMLButtonElement>('install-app-btn');
const connectionsMenuBtn = byId<HTMLButtonElement>('connections-menu-btn');
const pendingCountPill = byId<HTMLSpanElement>('pending-count-pill');
const panelTerminal = byId<HTMLElement>('panel-terminal');
const panelFiles = byId<HTMLElement>('panel-files');
const panelApprovals = byId<HTMLElement>('panel-approvals');
const panelDevices = byId<HTMLElement>('panel-devices');
const panelExec = byId<HTMLElement>('panel-exec');
const connectionsModalBackdrop = byId<HTMLDivElement>('connections-modal-backdrop');
const connectionsModalCloseBtn = byId<HTMLButtonElement>('connections-modal-close-btn');
const connectionsModalBody = byId<HTMLDivElement>('connections-modal-body');
const toastRegion = byId<HTMLDivElement>('toast-region');
const mobileApprovalsBadge = byId<HTMLSpanElement>('mobile-approvals-badge');
const mobileNavBtns = Array.from(
  document.querySelectorAll<HTMLButtonElement>('#mobile-bottom-nav [data-view]'),
);

let errorTimer: number | null = null;
let connectionsModalReturnFocus: HTMLElement | null = null;
let pollInFlight = false;

let currentIdentity: TailscaleIdentity | null = null;
let currentDevices: DeviceSummary[] = [];
let currentRegistrations: PendingDeviceRegistration[] = [];
let selectedDevice: DeviceSummary | null = null;
let activeView: WorkspaceView = 'terminal';
let pollingEnabled = true;
let lastPollAt: Date | null = null;
let seenPendingHostnames: Set<string> | null = null;
let initialViewResolved = false;

function isMobileViewport(): boolean {
  return window.matchMedia(MOBILE_QUERY).matches;
}

function clearError(): void {
  if (errorTimer !== null) {
    window.clearTimeout(errorTimer);
    errorTimer = null;
  }
  errorBanner.textContent = '';
  errorBanner.classList.add('hidden');
}

function showError(message: string): void {
  if (errorTimer !== null) {
    window.clearTimeout(errorTimer);
  }
  errorBanner.textContent = message;
  errorBanner.classList.remove('hidden');
  errorTimer = window.setTimeout(() => {
    clearError();
  }, 8000);
}

function createCloseIcon(): SVGSVGElement {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('width', '12');
  svg.setAttribute('height', '12');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.5');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  path.setAttribute('d', 'm4 4 8 8M12 4l-8 8');
  svg.append(path);
  return svg;
}

interface ToastOptions {
  tone?: 'info' | 'ok' | 'warn';
  actionLabel?: string;
  onAction?: () => void;
}

function showToast(message: string, opts?: ToastOptions): void {
  const actionLabel = opts?.actionLabel;
  const onAction = opts?.onAction;
  const toast = el('div', { className: `toast${opts?.tone ? ` toast-${opts.tone}` : ''}` });
  toast.append(el('span', { className: 'toast-message', text: message }));
  if (actionLabel && onAction) {
    const actionBtn = el('button', {
      type: 'button',
      className: 'toast-action',
      text: actionLabel,
    });
    actionBtn.addEventListener('click', () => {
      dismiss();
      onAction();
    });
    toast.append(actionBtn);
  }
  const closeBtn = el('button', {
    type: 'button',
    className: 'toast-close',
    attrs: { 'aria-label': 'Dismiss notification' },
  });
  closeBtn.append(createCloseIcon());
  closeBtn.addEventListener('click', () => dismiss());
  toast.append(closeBtn);
  toastRegion.append(toast);
  const timer = window.setTimeout(dismiss, TOAST_DISMISS_MS);
  function dismiss(): void {
    window.clearTimeout(timer);
    toast.remove();
  }
}

function setSidebarOpen(open: boolean): void {
  sidebarEl.classList.toggle('open', open);
  sidebarScrim.classList.toggle('hidden', !open);
  sidebarToggleBtn.setAttribute('aria-expanded', String(open));
  sidebarToggleBtn.setAttribute('aria-label', open ? 'Hide device list' : 'Show device list');
}

const terminalView = new TerminalView(panelTerminal, showError, undefined, clearError);
const filesView = new FilesView(panelFiles, showError);
const execView = new ExecView(panelExec, showError, () => switchView('terminal'));
execView.setDevice(null);

const approvalsView = new ApprovalsView(panelApprovals, {
  onError: showError,
  onInventoryChanged: () => refreshInventoryState({ notifyNew: false }),
  onApproved: (device) => {
    showToast(`Approved ${device.displayName}`, {
      tone: 'ok',
      actionLabel: 'Open Terminal',
      onAction: () => {
        selectDevice(device, { syncPicker: true });
        switchView('terminal');
      },
    });
  },
  onRejected: (hostname) => showToast(`Rejected ${hostname}`, { tone: 'info' }),
  onTogglePolling: () => {
    pollingEnabled = !pollingEnabled;
    syncPollUi();
    if (pollingEnabled) void pollPendingRegistrations();
  },
  onRefresh: () => {
    void refreshInventoryState({ notifyNew: false }).catch((err) =>
      showError(err instanceof Error ? err.message : 'Failed to refresh approvals'),
    );
  },
  onOpenConnectionsModal: (opts) => openConnectionsModal(opts),
});

const devicesView = new DevicesView(panelDevices, {
  onSelectAndOpen: (device, view) => {
    selectDevice(device, { syncPicker: true });
    switchView(view);
  },
  onSelectDevice: (device) => {
    selectDevice(device, { syncPicker: true });
  },
  onRemoveDevice: removeDevice,
  onOpenApprovals: () => switchView('approvals'),
  onAddDevice: () => openConnectionsModal({ startNew: true }),
  onRefresh: () => {
    void refreshInventoryState({ notifyNew: false }).catch((err) =>
      showError(err instanceof Error ? err.message : 'Failed to refresh devices'),
    );
  },
});

const intakeView = new DeviceIntakeView(connectionsModalBody, showError, () =>
  refreshInventoryState({ notifyNew: false }),
);

const picker = new DevicePicker(deviceListEl, selectDevice, removeDevice, (device) => {
  selectedDevice = device;
  terminalView.updateDevice(device);
  filesView.updateDevice(device);
  execView.updateDevice(device);
});

function notifyNewRegistrations(items: readonly PendingDeviceRegistration[]): void {
  for (const item of items) {
    showToast(`New approval request: ${item.displayName}`, {
      tone: 'warn',
      actionLabel: 'Review',
      onAction: () => switchView('approvals'),
    });
  }
}

function syncBadges(): void {
  const count = currentRegistrations.length;
  pendingCountPill.textContent = String(count);
  pendingCountPill.classList.toggle('hidden', count === 0);
  tabApprovalsPill.textContent = String(count);
  tabApprovalsPill.classList.toggle('hidden', count === 0);
  mobileApprovalsBadge.textContent = String(count);
  mobileApprovalsBadge.classList.toggle('hidden', count === 0);
  document.title = count > 0 ? `(${count}) Tailnet Console` : 'Tailnet Console';
}

function syncPollUi(): void {
  approvalsView.setPollState(pollingEnabled, lastPollAt);
}

function syncRegistrationViews(): void {
  const selectedHostname = selectedDevice?.hostname ?? null;
  approvalsView.setState(currentDevices, currentRegistrations, currentIdentity);
  devicesView.setState(
    currentDevices,
    selectedHostname,
    currentRegistrations.length,
    currentIdentity,
  );
  intakeView.setState(currentDevices, currentRegistrations);
  syncBadges();
}

async function refreshInventoryState(opts: { notifyNew?: boolean } = {}): Promise<void> {
  let regsOk = true;
  const [devices, registrations] = await Promise.all([
    listDevices(),
    listPendingRegistrations().catch(() => {
      regsOk = false;
      return [] as PendingDeviceRegistration[];
    }),
  ]);
  currentDevices = devices;
  currentRegistrations = registrations;
  if (opts.notifyNew && seenPendingHostnames !== null) {
    notifyNewRegistrations(detectNewRegistrations(seenPendingHostnames, registrations));
  }
  seenPendingHostnames = new Set(registrations.map((reg) => reg.hostname));
  picker.setDevices(devices);
  syncRegistrationViews();
  if (regsOk) {
    lastPollAt = new Date();
    syncPollUi();
  }
}

async function pollPendingRegistrations(): Promise<void> {
  if (pollInFlight) return;
  pollInFlight = true;
  try {
    const registrations = await listPendingRegistrations();
    currentRegistrations = registrations;
    lastPollAt = new Date();
    if (seenPendingHostnames !== null) {
      notifyNewRegistrations(detectNewRegistrations(seenPendingHostnames, registrations));
    }
    seenPendingHostnames = new Set(registrations.map((reg) => reg.hostname));
    syncRegistrationViews();
    syncPollUi();
  } catch {
    // Transient failure: keep the last known state and retry on the next tick.
  } finally {
    pollInFlight = false;
  }
}

function selectDevice(device: DeviceSummary | null, opts?: { syncPicker?: boolean }): void {
  clearError();
  setSidebarOpen(false);
  selectedDevice = device;
  if (!device) {
    activeDeviceBadge.textContent = 'No device selected';
    activeDeviceBadge.classList.add('muted');
  } else {
    activeDeviceBadge.textContent = device.hostname;
    activeDeviceBadge.classList.remove('muted');
  }
  terminalView.setDevice(device);
  filesView.setDevice(device);
  execView.setDevice(device);
  if (opts?.syncPicker) {
    picker.setSelectedHostname(device?.hostname ?? null);
  }
  devicesView.setState(
    currentDevices,
    device?.hostname ?? null,
    currentRegistrations.length,
    currentIdentity,
  );
}

async function removeDevice(device: DeviceSummary): Promise<void> {
  const label = `${device.displayName} (${device.hostname})`;
  if (!window.confirm(`Remove ${label} from this hub?`)) return;
  try {
    await deleteDevice(device.hostname);
    await refreshInventoryState({ notifyNew: false });
  } catch (err) {
    showError(err instanceof Error ? err.message : 'Failed to remove device');
  }
}

function tabForView(view: WorkspaceView): HTMLButtonElement | null {
  switch (view) {
    case 'terminal':
      return tabTerminal;
    case 'files':
      return tabFiles;
    case 'exec':
      return tabExec;
    case 'approvals':
      return tabApprovals;
    default:
      return null;
  }
}

function switchView(view: WorkspaceView, opts?: { updateUrl?: boolean }): void {
  let nextView = view;
  if (!isMobileViewport() && nextView === 'devices') {
    nextView = 'terminal';
  }
  activeView = nextView;

  for (const candidate of DESKTOP_TAB_ORDER) {
    const tab = tabForView(candidate);
    if (!tab) continue;
    const active = candidate === nextView;
    tab.classList.toggle('active', active);
    tab.setAttribute('aria-selected', String(active));
    tab.tabIndex = active ? 0 : -1;
  }
  for (const btn of mobileNavBtns) {
    const active = btn.dataset.view === nextView;
    btn.classList.toggle('active', active);
    if (active) {
      btn.setAttribute('aria-current', 'page');
    } else {
      btn.removeAttribute('aria-current');
    }
  }

  panelApprovals.classList.toggle('hidden', nextView !== 'approvals');
  panelDevices.classList.toggle('hidden', nextView !== 'devices');
  panelExec.classList.toggle('hidden', nextView !== 'exec');
  panelTerminal.classList.toggle('hidden', nextView !== 'terminal');
  panelFiles.classList.toggle('hidden', nextView !== 'files');

  filesView.setVisible(nextView === 'files');
  if (nextView === 'terminal') {
    terminalView.fit();
  }

  if (opts?.updateUrl !== false) {
    const url = new URL(window.location.href);
    url.searchParams.set('view', nextView);
    url.hash = '';
    window.history.replaceState(window.history.state, '', url);
  }
}

function isWorkspaceView(value: string | undefined): value is WorkspaceView {
  return (
    value === 'approvals' ||
    value === 'devices' ||
    value === 'terminal' ||
    value === 'files' ||
    value === 'exec'
  );
}

function handleTablistKeydown(event: KeyboardEvent): void {
  const keys = ['ArrowLeft', 'ArrowRight', 'Home', 'End'];
  if (!keys.includes(event.key)) return;
  event.preventDefault();
  const count = DESKTOP_TAB_ORDER.length;
  const currentIndex = DESKTOP_TAB_ORDER.indexOf(activeView);
  const index = currentIndex < 0 ? 0 : currentIndex;
  let nextIndex: number;
  if (event.key === 'Home') nextIndex = 0;
  else if (event.key === 'End') nextIndex = count - 1;
  else if (event.key === 'ArrowRight') nextIndex = (index + 1) % count;
  else nextIndex = (index - 1 + count) % count;
  const next = DESKTOP_TAB_ORDER[nextIndex] ?? 'terminal';
  switchView(next);
  tabForView(next)?.focus();
}

function openConnectionsModal(options?: { startNew?: boolean }): void {
  connectionsModalReturnFocus =
    document.activeElement instanceof HTMLElement ? document.activeElement : null;
  setSidebarOpen(false);
  connectionsModalBackdrop.classList.remove('hidden');
  connectionsMenuBtn.classList.add('active');
  connectionsMenuBtn.setAttribute('aria-expanded', 'true');
  if (options?.startNew) {
    intakeView.startNewDevice();
  } else {
    connectionsModalBody.scrollTop = 0;
    connectionsModalCloseBtn.focus();
  }
}

function closeConnectionsModal(): void {
  if (connectionsModalBackdrop.classList.contains('hidden')) return;
  connectionsModalBackdrop.classList.add('hidden');
  connectionsMenuBtn.classList.remove('active');
  connectionsMenuBtn.setAttribute('aria-expanded', 'false');
  const returnTarget = connectionsModalReturnFocus;
  connectionsModalReturnFocus = null;
  if (returnTarget && sidebarEl.contains(returnTarget) && isMobileViewport()) {
    sidebarToggleBtn.focus();
  } else if (returnTarget?.isConnected) {
    returnTarget.focus();
  } else {
    connectionsMenuBtn.focus();
  }
  if (activeView === 'terminal') {
    terminalView.fit();
  }
}

tabTerminal.addEventListener('click', () => switchView('terminal'));
tabFiles.addEventListener('click', () => switchView('files'));
tabExec.addEventListener('click', () => switchView('exec'));
tabApprovals.addEventListener('click', () => switchView('approvals'));
tabTerminal.parentElement?.addEventListener('keydown', handleTablistKeydown);

for (const btn of mobileNavBtns) {
  btn.addEventListener('click', () => {
    const view = btn.dataset.view;
    if (isWorkspaceView(view)) {
      switchView(view);
    }
  });
}

activeDeviceBadge.setAttribute('role', 'button');
activeDeviceBadge.tabIndex = 0;
activeDeviceBadge.title = 'Open the device list';
activeDeviceBadge.addEventListener('click', () => {
  if (isMobileViewport()) {
    switchView('devices');
    return;
  }
  const firstDeviceBtn = deviceListEl.querySelector<HTMLButtonElement>('.device-card-select');
  if (firstDeviceBtn) {
    firstDeviceBtn.focus();
  } else {
    setSidebarOpen(true);
  }
});
activeDeviceBadge.addEventListener('keydown', (event) => {
  if (event.key === 'Enter' || event.key === ' ') {
    event.preventDefault();
    activeDeviceBadge.click();
  }
});

sidebarToggleBtn.addEventListener('click', () =>
  setSidebarOpen(!sidebarEl.classList.contains('open')),
);
sidebarScrim.addEventListener('click', () => setSidebarOpen(false));
connectionsMenuBtn.addEventListener('click', () => openConnectionsModal());
addDeviceBtn.addEventListener('click', () => openConnectionsModal({ startNew: true }));
connectionsModalCloseBtn.addEventListener('click', () => closeConnectionsModal());
connectionsModalBackdrop.addEventListener('click', (event) => {
  if (event.target === connectionsModalBackdrop) {
    closeConnectionsModal();
  }
});
window.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape') return;
  if (!connectionsModalBackdrop.classList.contains('hidden')) {
    closeConnectionsModal();
  } else if (sidebarEl.classList.contains('open')) {
    setSidebarOpen(false);
    sidebarToggleBtn.focus();
  }
});

refreshDevicesBtn.addEventListener('click', () => {
  void refreshInventoryState({ notifyNew: false }).catch((err) =>
    showError(err instanceof Error ? err.message : 'Failed to refresh devices'),
  );
});

window.setInterval(() => {
  if (pollingEnabled && !document.hidden) {
    void pollPendingRegistrations();
  }
}, POLL_INTERVAL_MS);

document.addEventListener('visibilitychange', () => {
  if (!document.hidden && pollingEnabled) {
    void pollPendingRegistrations();
  }
});

const visualViewport = window.visualViewport;
if (visualViewport) {
  visualViewport.addEventListener('resize', () => {
    if (!isMobileViewport()) return;
    const keyboardOpen = window.innerHeight - visualViewport.height > 140;
    document.body.classList.toggle('mobile-keyboard-open', keyboardOpen);
    terminalView.fit();
  });
}

window.matchMedia(MOBILE_QUERY).addEventListener('change', (event) => {
  if (!event.matches) {
    document.body.classList.remove('mobile-keyboard-open');
    if (activeView === 'devices') {
      switchView('terminal');
    }
  }
  terminalView.fit();
});

async function loadInitialState(): Promise<void> {
  let loaded = false;
  try {
    const identity = await getWhoAmI();
    currentIdentity = identity;
    whoamiBadge.textContent = `${identity.loginName} (${identity.authMode})`;
    await refreshInventoryState({ notifyNew: false });
    loaded = true;
  } catch (err) {
    whoamiBadge.textContent = 'Auth error';
    currentDevices = [];
    currentRegistrations = [];
    picker.setDevices([]);
    showError(err instanceof Error ? err.message : 'Failed to load tailnet console state');
  }
  if (!initialViewResolved) {
    initialViewResolved = true;
    if (seenPendingHostnames === null) {
      seenPendingHostnames = new Set(currentRegistrations.map((reg) => reg.hostname));
    }
    if (!loaded) {
      syncRegistrationViews();
    }
    const initialView = parseInitialView(
      window.location.search,
      window.location.hash,
      isMobileViewport(),
      currentRegistrations.length,
    );
    switchView(initialView, { updateUrl: false });
  }
}

syncPollUi();
initPwa(installAppBtn);
void loadInitialState();
