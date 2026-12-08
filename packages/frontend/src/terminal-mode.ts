import { resolveDeviceSessionMode, type DeviceSummary } from '@tailnet-console/shared';

export type TerminalPanelMode = 'none' | 'disabled' | 'tmux' | 'powershell';

export interface TerminalToolbarState {
  mode: TerminalPanelMode;
  showTmuxControls: boolean;
  attachLabel: string;
  detachLabel: string;
  idleStatus: string;
  modeBadgeText: string | null;
  modeBadgeTitle: string | null;
  connectBannerLines: string[];
}

/**
 * Pure mapping from a selected device (plus its policy + session mode) to the
 * terminal toolbar/banner state. No DOM, no I/O — safe for unit tests.
 */
export function getTerminalToolbarState(device: DeviceSummary | null): TerminalToolbarState {
  if (device === null) {
    return {
      mode: 'none',
      showTmuxControls: false,
      attachLabel: 'Attach / Resume',
      detachLabel: 'Detach',
      idleStatus: 'No device selected',
      modeBadgeText: null,
      modeBadgeTitle: null,
      connectBannerLines: [],
    };
  }

  if (!device.allowedOps.includes('sessions')) {
    return {
      mode: 'disabled',
      showTmuxControls: false,
      attachLabel: 'Attach / Resume',
      detachLabel: 'Detach',
      idleStatus: 'sessions op disabled',
      modeBadgeText: null,
      modeBadgeTitle: null,
      connectBannerLines: [`[policy] "sessions" op is disabled on ${device.hostname}`],
    };
  }

  if (resolveDeviceSessionMode(device) === 'powershell') {
    return {
      mode: 'powershell',
      showTmuxControls: false,
      attachLabel: 'Connect PowerShell',
      detachLabel: 'Disconnect',
      idleStatus: 'Disconnected',
      modeBadgeText: 'PowerShell • live',
      modeBadgeTitle:
        'Live PowerShell terminal (ephemeral; closes on disconnect). Enroll WSL for persistent tmux sessions.',
      connectBannerLines: [
        `PowerShell live terminal is ready for ${device.hostname}.`,
        'This terminal is ephemeral per tab/connection — closing or disconnecting exits the shell. Enroll WSL2 for persistent tmux sessions.',
      ],
    };
  }

  return {
    mode: 'tmux',
    showTmuxControls: true,
    attachLabel: 'Attach / Resume',
    detachLabel: 'Detach',
    idleStatus: 'Disconnected',
    modeBadgeText: null,
    modeBadgeTitle: null,
    connectBannerLines: [],
  };
}

export function formatLiveStatus(mode: 'tmux' | 'powershell', session: string): string {
  return mode === 'powershell' ? 'PowerShell: Live' : `Attached: ${session}`;
}
