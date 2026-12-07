import './styles.css';
import type { DeviceSummary } from '@tailnet-console/shared';
import { deleteDevice, getWhoAmI, listDevices, listPendingRegistrations } from './api.js';
import { DeviceIntakeView } from './device-intake-view.js';
import { DevicePicker } from './device-picker.js';
import { FilesView } from './files-view.js';
import { initPwa } from './pwa.js';
import { TerminalView } from './terminal-view.js';

function byId<T extends HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) throw new Error(`Missing element #${id}`);
  return el as T;
}

const whoamiBadge = byId<HTMLDivElement>('whoami-badge');
const activeDeviceBadge = byId<HTMLSpanElement>('active-device-badge');
const errorBanner = byId<HTMLDivElement>('error-banner');
const refreshDevicesBtn = byId<HTMLButtonElement>('refresh-devices-btn');
const addDeviceBtn = byId<HTMLButtonElement>('add-device-btn');
const deviceListEl = byId<HTMLDivElement>('device-list');
const tabTerminal = byId<HTMLButtonElement>('tab-terminal');
const tabFiles = byId<HTMLButtonElement>('tab-files');
const installAppBtn = byId<HTMLButtonElement>('install-app-btn');
const connectionsMenuBtn = byId<HTMLButtonElement>('connections-menu-btn');
const pendingCountPill = byId<HTMLSpanElement>('pending-count-pill');
const panelTerminal = byId<HTMLElement>('panel-terminal');
const panelFiles = byId<HTMLElement>('panel-files');
const connectionsModalBackdrop = byId<HTMLDivElement>('connections-modal-backdrop');
const connectionsModalCloseBtn = byId<HTMLButtonElement>('connections-modal-close-btn');
const connectionsModalBody = byId<HTMLDivElement>('connections-modal-body');

let errorTimer: number | null = null;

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

const terminalView = new TerminalView(panelTerminal, showError, undefined, clearError);
const filesView = new FilesView(panelFiles, showError);

async function refreshInventoryState(): Promise<void> {
  const [devices, registrations] = await Promise.all([
    listDevices(),
    listPendingRegistrations().catch(() => []),
  ]);
  picker.setDevices(devices);
  intakeView.setState(devices, registrations);
  pendingCountPill.textContent = String(registrations.length);
  pendingCountPill.classList.toggle('hidden', registrations.length === 0);
}

const intakeView = new DeviceIntakeView(connectionsModalBody, showError, refreshInventoryState);

function selectDevice(device: DeviceSummary | null): void {
  clearError();
  if (!device) {
    activeDeviceBadge.textContent = 'No device selected';
    activeDeviceBadge.classList.add('muted');
    terminalView.setDevice(null);
    filesView.setDevice(null);
    return;
  }
  activeDeviceBadge.textContent = device.hostname;
  activeDeviceBadge.classList.remove('muted');
  terminalView.setDevice(device);
  filesView.setDevice(device);
}

async function removeDevice(device: DeviceSummary): Promise<void> {
  const label = `${device.displayName} (${device.hostname})`;
  if (!window.confirm(`Remove ${label} from this hub?`)) return;
  try {
    await deleteDevice(device.hostname);
    await refreshInventoryState();
  } catch (err) {
    showError(err instanceof Error ? err.message : 'Failed to remove device');
  }
}

const picker = new DevicePicker(deviceListEl, selectDevice, removeDevice, (device) => {
  terminalView.updateDevice(device);
  filesView.updateDevice(device);
});

function switchTab(tab: 'terminal' | 'files'): void {
  const isTerm = tab === 'terminal';
  const isFiles = tab === 'files';
  tabTerminal.classList.toggle('active', isTerm);
  tabFiles.classList.toggle('active', isFiles);
  panelTerminal.classList.toggle('hidden', !isTerm);
  panelFiles.classList.toggle('hidden', !isFiles);
  filesView.setVisible(isFiles);
  if (isTerm) {
    terminalView.fit();
  }
}

function openConnectionsModal(options?: { startNew?: boolean }): void {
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
  if (!panelTerminal.classList.contains('hidden')) {
    terminalView.fit();
  }
}

tabTerminal.addEventListener('click', () => switchTab('terminal'));
tabFiles.addEventListener('click', () => switchTab('files'));
connectionsMenuBtn.addEventListener('click', () => openConnectionsModal());
addDeviceBtn.addEventListener('click', () => openConnectionsModal({ startNew: true }));
connectionsModalCloseBtn.addEventListener('click', () => closeConnectionsModal());
connectionsModalBackdrop.addEventListener('click', (event) => {
  if (event.target === connectionsModalBackdrop) {
    closeConnectionsModal();
  }
});
window.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && !connectionsModalBackdrop.classList.contains('hidden')) {
    closeConnectionsModal();
  }
});

async function loadInitialState(): Promise<void> {
  try {
    const identity = await getWhoAmI();
    whoamiBadge.textContent = `${identity.loginName} (${identity.authMode})`;
    await refreshInventoryState();
  } catch (err) {
    whoamiBadge.textContent = 'Auth error';
    showError(err instanceof Error ? err.message : 'Failed to load tailnet console state');
  }
}

refreshDevicesBtn.addEventListener('click', () => {
  void refreshInventoryState().catch((err) =>
    showError(err instanceof Error ? err.message : 'Failed to refresh devices'),
  );
});

initPwa(installAppBtn);
void loadInitialState();
