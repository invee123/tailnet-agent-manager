import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  DEVICE_SESSION_MODES,
  parseTerminalServerMessage,
  resolveDeviceSessionMode,
} from '../src/index.js';

describe('DEVICE_SESSION_MODES & resolveDeviceSessionMode', () => {
  it('contains tmux and powershell modes', () => {
    assert.ok(DEVICE_SESSION_MODES.includes('tmux'));
    assert.ok(DEVICE_SESSION_MODES.includes('powershell'));
    assert.deepEqual([...DEVICE_SESSION_MODES], ['tmux', 'powershell']);
  });

  it('defaults to tmux when sessionMode is omitted', () => {
    assert.equal(resolveDeviceSessionMode({}), 'tmux');
  });

  it('honors an explicit sessionMode', () => {
    assert.equal(resolveDeviceSessionMode({ sessionMode: 'tmux' }), 'tmux');
    assert.equal(resolveDeviceSessionMode({ sessionMode: 'powershell' }), 'powershell');
  });
});

describe('parseTerminalServerMessage ready frames', () => {
  const baseReady = {
    type: 'ready',
    device: 'win-pc.tailnet-name.ts.net',
    session: 'dev',
    cols: 120,
    rows: 30,
  };

  it('parses a ready frame with sessionMode powershell', () => {
    const msg = parseTerminalServerMessage(
      JSON.stringify({ ...baseReady, sessionMode: 'powershell' }),
    );
    assert.deepEqual(msg, {
      type: 'ready',
      device: 'win-pc.tailnet-name.ts.net',
      session: 'dev',
      sessionMode: 'powershell',
      cols: 120,
      rows: 30,
    });
  });

  it('parses a ready frame with sessionMode tmux', () => {
    const msg = parseTerminalServerMessage(JSON.stringify({ ...baseReady, sessionMode: 'tmux' }));
    assert.deepEqual(msg, {
      type: 'ready',
      device: 'win-pc.tailnet-name.ts.net',
      session: 'dev',
      sessionMode: 'tmux',
      cols: 120,
      rows: 30,
    });
  });

  it('parses a ready frame with omitted sessionMode', () => {
    const msg = parseTerminalServerMessage(JSON.stringify(baseReady));
    assert.deepEqual(msg, {
      type: 'ready',
      device: 'win-pc.tailnet-name.ts.net',
      session: 'dev',
      cols: 120,
      rows: 30,
    });
  });

  it('rejects a ready frame with an invalid sessionMode', () => {
    assert.equal(
      parseTerminalServerMessage(JSON.stringify({ ...baseReady, sessionMode: 'zsh' })),
      null,
    );
    assert.equal(
      parseTerminalServerMessage(JSON.stringify({ ...baseReady, sessionMode: 42 })),
      null,
    );
  });
});
