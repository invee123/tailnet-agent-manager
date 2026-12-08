import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type {
  DeviceSummary,
  PeerDiscoverResult,
  PendingDeviceRegistration,
  TailscalePeerInfo,
} from '@tailnet-console/shared';
import {
  buildPeerFormDefaults,
  defaultOpsForOs,
  defaultRootsForOs,
  defaultSessionModeForOs,
  formatPeerDiscoverStatus,
} from '../src/intake-peer-defaults.js';

describe('intake-peer-defaults', () => {
  it('derives OS-appropriate default roots, ops, and sessionMode without placeholder usernames', () => {
    assert.deepEqual(defaultRootsForOs('windows', 'alex'), ['/C:/Users/alex']);
    assert.deepEqual(defaultRootsForOs('macOS', 'alexcarter'), ['/Users/alexcarter']);
    assert.deepEqual(defaultRootsForOs('linux', 'ops'), ['/home/ops']);

    assert.deepEqual(defaultOpsForOs('windows'), ['files-read', 'files-write', 'sessions']);
    assert.deepEqual(defaultOpsForOs('linux'), ['exec', 'files-read', 'files-write', 'sessions']);
    assert.deepEqual(defaultOpsForOs('macOS'), ['exec', 'files-read', 'files-write', 'sessions']);

    assert.equal(defaultSessionModeForOs('windows'), 'powershell');
    assert.equal(defaultSessionModeForOs('linux'), 'tmux');
    assert.equal(defaultSessionModeForOs('macOS'), 'tmux');
  });

  it('pre-fills every form field for Windows, macOS, and Linux peers without "youruser"', () => {
    const winPeer: TailscalePeerInfo = {
      hostname: 'win-pc.tailnet-test.ts.net',
      hostNameLabel: 'WinPC',
      os: 'windows',
      tailscaleIps: ['100.64.0.21'],
      online: true,
      tags: ['tag:gpu'],
      isSelf: false,
      configured: false,
      pending: false,
      tailscaleSsh: false,
      suggestedSessionMode: 'powershell',
      suggestedSshUser: 'alex',
      suggestedSshPort: 22,
      suggestedRoots: ['/C:/Users/alex'],
      suggestedOps: ['files-read', 'files-write', 'sessions'],
    };

    const winDefaults = buildPeerFormDefaults(winPeer, undefined, []);
    assert.deepEqual(winDefaults, {
      hostname: 'win-pc.tailnet-test.ts.net',
      displayName: 'WinPC',
      sessionMode: 'powershell',
      sshUser: 'alex',
      sshPort: 22,
      tags: ['windows', 'tag:gpu'],
      allowedOps: ['files-read', 'files-write', 'sessions'],
      allowedRoots: ['/C:/Users/alex'],
      rootsAutoSynced: true,
    });
    assert.equal(winDefaults.allowedRoots.join('\n').includes('youruser'), false);

    const macPeer: TailscalePeerInfo = {
      hostname: 'mac-laptop.tailnet-test.ts.net',
      hostNameLabel: 'MacLaptop',
      os: 'macOS',
      tailscaleIps: ['100.64.0.22'],
      online: true,
      tags: [],
      isSelf: false,
      configured: false,
      pending: false,
      suggestedSshUser: 'alexcarter',
      suggestedSshPort: 22,
      suggestedRoots: ['/Users/alexcarter'],
      suggestedOps: ['exec', 'files-read', 'files-write', 'sessions'],
    };
    const macDefaults = buildPeerFormDefaults(macPeer, undefined, []);
    assert.deepEqual(macDefaults.allowedRoots, ['/Users/alexcarter']);
    assert.deepEqual(macDefaults.allowedOps, ['exec', 'files-read', 'files-write', 'sessions']);
    assert.deepEqual(macDefaults.tags, ['macos']);

    const linuxPeer: TailscalePeerInfo = {
      hostname: 'linux-box.tailnet-test.ts.net',
      hostNameLabel: 'linux-box',
      os: 'linux',
      tailscaleIps: ['100.64.0.23'],
      online: true,
      tags: [],
      isSelf: false,
      configured: false,
      pending: false,
      suggestedSshUser: 'ops',
    };
    const linuxDefaults = buildPeerFormDefaults(linuxPeer, undefined, []);
    assert.deepEqual(linuxDefaults.allowedRoots, ['/home/ops']);
    assert.deepEqual(linuxDefaults.allowedOps, ['exec', 'files-read', 'files-write', 'sessions']);
  });

  it('prefers pending registration fields over peer suggestions', () => {
    const peer: TailscalePeerInfo = {
      hostname: 'devbox.tailnet.ts.net',
      hostNameLabel: 'devbox',
      os: 'linux',
      tailscaleIps: ['100.64.0.10'],
      online: true,
      tags: [],
      isSelf: false,
      configured: false,
      pending: true,
      suggestedSshUser: 'fallback',
      suggestedSshPort: 22,
      suggestedRoots: ['/home/fallback'],
      suggestedOps: ['exec', 'files-read', 'files-write', 'sessions'],
    };

    const pending: PendingDeviceRegistration = {
      id: 'reg-1',
      hostname: 'devbox.tailnet.ts.net',
      displayName: 'Dev Workstation',
      os: 'linux',
      sshUser: 'alice',
      sshPort: 2222,
      tags: ['linux', 'docker'],
      suggestedRoots: ['/srv/workspaces/alice'],
      suggestedOps: ['exec', 'files-read'],
      submittedBy: 'owner@example.com',
      submittedFromNode: 'devbox.tailnet.ts.net',
      submittedFromIp: '100.64.0.10',
      submittedAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    };

    const defaults = buildPeerFormDefaults(peer, pending, []);
    assert.deepEqual(defaults, {
      hostname: 'devbox.tailnet.ts.net',
      displayName: 'Dev Workstation',
      sessionMode: 'tmux',
      sshUser: 'alice',
      sshPort: 2222,
      tags: ['linux', 'docker'],
      allowedOps: ['exec', 'files-read'],
      allowedRoots: ['/srv/workspaces/alice'],
      rootsAutoSynced: false,
    });
  });

  it('falls back to existing configured device sshUser matching OS then frequency', () => {
    const peer: TailscalePeerInfo = {
      hostname: 'win2.tailnet.ts.net',
      hostNameLabel: 'win2',
      os: 'windows',
      tailscaleIps: ['100.64.0.11'],
      online: true,
      tags: [],
      isSelf: false,
      configured: false,
      pending: false,
    };

    const devices: DeviceSummary[] = [
      {
        hostname: 'linux1.tailnet.ts.net',
        displayName: 'Linux 1',
        transport: 'ssh',
        sshUser: 'ops',
        sshPort: 22,
        tags: ['linux'],
        allowedOps: ['exec', 'files-read'],
        allowedRoots: ['/home/ops'],
      },
      {
        hostname: 'linux2.tailnet.ts.net',
        displayName: 'Linux 2',
        transport: 'ssh',
        sshUser: 'ops',
        sshPort: 22,
        tags: ['linux'],
        allowedOps: ['exec', 'files-read'],
        allowedRoots: ['/home/ops'],
      },
      {
        hostname: 'win1.tailnet.ts.net',
        displayName: 'Win 1',
        transport: 'ssh',
        sshUser: 'alex',
        sshPort: 22,
        tags: ['windows'],
        allowedOps: ['files-read', 'files-write'],
        allowedRoots: ['/C:/Users/alex'],
      },
    ];

    const defaults = buildPeerFormDefaults(peer, undefined, devices);
    assert.equal(defaults.sshUser, 'alex');
    assert.deepEqual(defaults.allowedRoots, ['/C:/Users/alex']);
    assert.equal(defaults.rootsAutoSynced, true);
  });

  it('formats live peer discovery status messages and tones', () => {
    const fullOk: PeerDiscoverResult = {
      ok: true,
      hostname: 'linux.tailnet.ts.net',
      os: 'linux',
      reachable: true,
      sshOk: true,
      sftpOk: true,
      execOk: true,
      tmuxOk: true,
      sshUser: 'alice',
      sshPort: 22,
      resolvedRoot: '/home/alice',
      recommendedRoots: ['/home/alice'],
      recommendedOps: ['exec', 'files-read', 'files-write', 'sessions'],
      triedUsers: ['alice'],
      latencyMs: 42,
    };
    const okFmt = formatPeerDiscoverStatus(fullOk);
    assert.equal(okFmt.tone, 'ok');
    assert.match(okFmt.text, /SSH OK \(alice\)/);
    assert.match(okFmt.text, /SFTP OK \(\/home\/alice\)/);
    assert.match(okFmt.text, /exec OK/);
    assert.match(okFmt.text, /tmux OK/);
    assert.match(okFmt.text, /42ms/);

    const winPowerShellOk: PeerDiscoverResult = {
      ...fullOk,
      hostname: 'win-ps.tailnet.ts.net',
      os: 'windows',
      execOk: false,
      tmuxOk: false,
      powershellOk: true,
      recommendedSessionMode: 'powershell',
      resolvedRoot: '/C:/Users/alex',
      recommendedRoots: ['/C:/Users/alex'],
      recommendedOps: ['files-read', 'files-write', 'sessions'],
      hint: 'Connected via Windows OpenSSH (SFTP + PowerShell live terminal). Enroll WSL later for persistent tmux sessions and POSIX exec.',
    };
    const psOkFmt = formatPeerDiscoverStatus(winPowerShellOk);
    assert.equal(psOkFmt.tone, 'ok');
    assert.match(psOkFmt.text, /PowerShell OK/);
    assert.match(psOkFmt.text, /Windows OpenSSH/);

    const winPartial: PeerDiscoverResult = {
      ...fullOk,
      hostname: 'win.tailnet.ts.net',
      os: 'windows',
      execOk: false,
      tmuxOk: false,
      powershellOk: false,
      recommendedSessionMode: 'powershell',
      resolvedRoot: '/C:/Users/alex',
      recommendedRoots: ['/C:/Users/alex'],
      recommendedOps: ['files-read', 'files-write'],
      hint: 'Connected via Windows OpenSSH SFTP; PowerShell probe failed and POSIX exec/tmux were unchecked (use WSL SSH for POSIX shell/tmux).',
    };
    const warnFmt = formatPeerDiscoverStatus(winPartial);
    assert.equal(warnFmt.tone, 'warn');
    assert.match(warnFmt.text, /Windows OpenSSH SFTP/);

    const failed: PeerDiscoverResult = {
      ...fullOk,
      ok: false,
      reachable: false,
      sshOk: false,
      sftpOk: false,
      execOk: false,
      tmuxOk: false,
      resolvedRoot: undefined,
      recommendedRoots: [],
      errorCode: 'SSH_CONNECT_TIMEOUT',
      error: 'SSH connection timed out',
      hint: 'Verify OpenSSH Server is running and port 22 is open.',
    };
    const errFmt = formatPeerDiscoverStatus(failed);
    assert.equal(errFmt.tone, 'error');
    assert.match(errFmt.text, /SSH connection timed out/);
    assert.match(errFmt.text, /Verify OpenSSH Server/);
  });
});
