import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { DeviceSummary } from '@tailnet-console/shared';
import { formatLiveStatus, getTerminalToolbarState } from '../src/terminal-mode.js';

function makeDevice(overrides: Partial<DeviceSummary> = {}): DeviceSummary {
  return {
    hostname: 'linux-box.tailnet-name.ts.net',
    displayName: 'Linux Box',
    transport: 'ssh',
    tags: [],
    allowedOps: ['exec', 'files-read', 'sessions'],
    allowedRoots: ['/home/alice'],
    ...overrides,
  };
}

describe('getTerminalToolbarState', () => {
  it('returns the none state when no device is selected', () => {
    assert.deepEqual(getTerminalToolbarState(null), {
      mode: 'none',
      showTmuxControls: false,
      attachLabel: 'Attach / Resume',
      detachLabel: 'Detach',
      idleStatus: 'No device selected',
      modeBadgeText: null,
      modeBadgeTitle: null,
      connectBannerLines: [],
    });
  });

  it('returns the disabled state when sessions op is not allowed', () => {
    const state = getTerminalToolbarState(
      makeDevice({ allowedOps: ['exec', 'files-read'] }),
    );
    assert.equal(state.mode, 'disabled');
    assert.equal(state.showTmuxControls, false);
    assert.equal(state.attachLabel, 'Attach / Resume');
    assert.equal(state.detachLabel, 'Detach');
    assert.equal(state.idleStatus, 'sessions op disabled');
    assert.equal(state.modeBadgeText, null);
    assert.equal(state.modeBadgeTitle, null);
    assert.deepEqual(state.connectBannerLines, [
      '[policy] "sessions" op is disabled on linux-box.tailnet-name.ts.net',
    ]);
  });

  it('returns tmux state and defaults to tmux when sessionMode is omitted', () => {
    const withDefault = getTerminalToolbarState(makeDevice());
    const explicit = getTerminalToolbarState(makeDevice({ sessionMode: 'tmux' }));
    for (const state of [withDefault, explicit]) {
      assert.equal(state.mode, 'tmux');
      assert.equal(state.showTmuxControls, true);
      assert.equal(state.attachLabel, 'Attach / Resume');
      assert.equal(state.detachLabel, 'Detach');
      assert.equal(state.idleStatus, 'Disconnected');
      assert.equal(state.modeBadgeText, null);
      assert.equal(state.modeBadgeTitle, null);
      assert.deepEqual(state.connectBannerLines, []);
    }
  });

  it('returns the powershell state with live badge and ephemeral banner lines', () => {
    const state = getTerminalToolbarState(
      makeDevice({
        hostname: 'win-pc.tailnet-name.ts.net',
        displayName: 'Windows PC',
        sessionMode: 'powershell',
      }),
    );
    assert.equal(state.mode, 'powershell');
    assert.equal(state.showTmuxControls, false);
    assert.equal(state.attachLabel, 'Connect PowerShell');
    assert.equal(state.detachLabel, 'Disconnect');
    assert.equal(state.idleStatus, 'Disconnected');
    assert.equal(state.modeBadgeText, 'PowerShell • live');
    assert.equal(
      state.modeBadgeTitle,
      'Live PowerShell terminal (ephemeral; closes on disconnect). Enroll WSL for persistent tmux sessions.',
    );
    assert.equal(state.connectBannerLines.length, 2);
    assert.match(state.connectBannerLines[0], /win-pc\.tailnet-name\.ts\.net/);
    assert.match(state.connectBannerLines[1], /ephemeral/i);
    assert.match(state.connectBannerLines[1], /WSL2/);
  });
});

describe('formatLiveStatus', () => {
  it('reports attached session for tmux mode', () => {
    assert.equal(formatLiveStatus('tmux', 'main'), 'Attached: main');
  });

  it('reports live status for powershell mode', () => {
    assert.equal(formatLiveStatus('powershell', 'powershell'), 'PowerShell: Live');
  });
});
