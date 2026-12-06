import './styles.css';
import type { DeviceSummary } from '@tailnet-console/shared';
import { getWhoAmI, listDevices } from './api.js';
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
const deviceListEl = byId<HTMLDivElement>('device-list');
const tabTerminal = byId<HTMLButtonElement>('tab-terminal');
const tabFiles = byId<HTMLButtonElement>('tab-files');
const panelTerminal = byId<HTMLElement>('panel-terminal');
const panelFiles = byId<HTMLElement>('panel-files');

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

function selectDevice(device: DeviceSummary): void {
  activeDeviceBadge.textContent = device.hostname;
  activeDeviceBadge.classList.remove('muted');
  terminalView.setDevice(device);
  filesView.setDevice(device);
}

const picker = new DevicePicker(deviceListEl, selectDevice);

function switchTab(tab: 'terminal' | 'files'): void {
  const isTerm = tab === 'terminal';
  tabTerminal.classList.toggle('active', isTerm);
  tabFiles.classList.toggle('active', !isTerm);
  panelTerminal.classList.toggle('hidden', !isTerm);
  panelFiles.classList.toggle('hidden', isTerm);
  if (isTerm) {
    terminalView.fit();
  }
}

tabTerminal.addEventListener('click', () => switchTab('terminal'));
tabFiles.addEventListener('click', () => switchTab('files'));

async function loadInitialState(): Promise<void> {
  try {
    const [identity, devices] = await Promise.all([getWhoAmI(), listDevices()]);
    whoamiBadge.textContent = `${identity.loginName} (${identity.authMode})`;
    picker.setDevices(devices);
  } catch (err) {
    whoamiBadge.textContent = 'Auth error';
    showError(err instanceof Error ? err.message : 'Failed to load tailnet console state');
  }
}

refreshDevicesBtn.addEventListener('click', () => {
  void listDevices()
    .then((devices) => picker.setDevices(devices))
    .catch((err) => showError(err instanceof Error ? err.message : 'Failed to refresh devices'));
});

void loadInitialState();
