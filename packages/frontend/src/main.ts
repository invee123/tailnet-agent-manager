import './styles.css';
import type { DeviceSummary } from '@tailnet-console/shared';
import { getWhoAmI, listDevices, listPendingRegistrations } from './api.js';
import { DeviceIntakeView } from './device-intake-view.js';
import { DevicePicker } from './device-picker.js';
import { FilesView } from './files-view.js';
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
const tabEnroll = byId<HTMLButtonElement>('tab-enroll');
const pendingCountPill = byId<HTMLSpanElement>('pending-count-pill');
const panelTerminal = byId<HTMLElement>('panel-terminal');
const panelFiles = byId<HTMLElement>('panel-files');
const panelEnroll = byId<HTMLElement>('panel-enroll');

function showError(message: string): void {
  errorBanner.textContent = message;
  errorBanner.classList.remove('hidden');
  window.setTimeout(() => {
    if (errorBanner.textContent === message) {
      errorBanner.classList.add('hidden');
    }
  }, 8000);
}

const terminalView = new TerminalView(panelTerminal, showError);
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

const intakeView = new DeviceIntakeView(panelEnroll, showError, refreshInventoryState);

function selectDevice(device: DeviceSummary): void {
  activeDeviceBadge.textContent = device.hostname;
  activeDeviceBadge.classList.remove('muted');
  terminalView.setDevice(device);
  filesView.setDevice(device);
}

const picker = new DevicePicker(deviceListEl, selectDevice);

function switchTab(tab: 'terminal' | 'files' | 'enroll'): void {
  const isTerm = tab === 'terminal';
  const isFiles = tab === 'files';
  const isEnroll = tab === 'enroll';
  tabTerminal.classList.toggle('active', isTerm);
  tabFiles.classList.toggle('active', isFiles);
  tabEnroll.classList.toggle('active', isEnroll);
  panelTerminal.classList.toggle('hidden', !isTerm);
  panelFiles.classList.toggle('hidden', !isFiles);
  panelEnroll.classList.toggle('hidden', !isEnroll);
  if (isTerm) {
    terminalView.fit();
  }
}

tabTerminal.addEventListener('click', () => switchTab('terminal'));
tabFiles.addEventListener('click', () => switchTab('files'));
tabEnroll.addEventListener('click', () => switchTab('enroll'));
addDeviceBtn.addEventListener('click', () => {
  switchTab('enroll');
  intakeView.startNewDevice();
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

void loadInitialState();
