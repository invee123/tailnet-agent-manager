import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { TmuxSessionInfo } from '@tailnet-console/shared';
import {
  buildTmuxMenuModel,
  LastSessionStore,
  RECONNECT_LAST_OPTION_VALUE,
  resolveAutoReconnectSession,
  type StorageLike,
} from '../src/last-session-store.js';

function createMockStorage(initial: Record<string, string> = {}): StorageLike {
  const data = new Map<string, string>(Object.entries(initial));
  return {
    getItem(key: string): string | null {
      return data.get(key) ?? null;
    },
    setItem(key: string, value: string): void {
      data.set(key, value);
    },
  };
}

describe('LastSessionStore', () => {
  it('stores and isolates last accessed sessions per device and persists across instances', () => {
    const storage = createMockStorage();
    const store1 = new LastSessionStore(storage);

    store1.set('macbook.tailnet.ts.net', 'dev');
    store1.set('linux-box.tailnet.ts.net', 'gpu-train');

    assert.equal(store1.get('macbook.tailnet.ts.net'), 'dev');
    assert.equal(store1.get('linux-box.tailnet.ts.net'), 'gpu-train');
    assert.equal(store1.get('unknown.tailnet.ts.net'), null);

    const store2 = new LastSessionStore(storage);
    assert.equal(store2.get('macbook.tailnet.ts.net'), 'dev');
    assert.equal(store2.get('linux-box.tailnet.ts.net'), 'gpu-train');
    assert.deepEqual(store2.getAll(), {
      'macbook.tailnet.ts.net': 'dev',
      'linux-box.tailnet.ts.net': 'gpu-train',
    });
  });

  it('ignores blank or whitespace hostnames and session names', () => {
    const storage = createMockStorage();
    const store = new LastSessionStore(storage);

    store.set('', 'main');
    store.set('   ', 'main');
    store.set('box.tailnet.ts.net', '');
    store.set('box.tailnet.ts.net', '   ');

    assert.deepEqual(store.getAll(), {});
    assert.equal(store.get('  '), null);
  });

  it('supports conditional and unconditional clear per device', () => {
    const storage = createMockStorage();
    const store = new LastSessionStore(storage);

    store.set('host-a', 'work');
    store.set('host-b', 'logs');

    // Mismatched ifMatches should not clear
    store.clear('host-a', 'other');
    assert.equal(store.get('host-a'), 'work');

    // Matching ifMatches clears only that device
    store.clear('host-a', 'work');
    assert.equal(store.get('host-a'), null);
    assert.equal(store.get('host-b'), 'logs');

    // Unconditional clear removes remaining entry
    store.clear('host-b');
    assert.equal(store.get('host-b'), null);
    assert.deepEqual(new LastSessionStore(storage).getAll(), {});
  });

  it('handles malformed JSON and throwing storage safely', () => {
    const badStorage = createMockStorage({
      'tailnet-console:last-tmux-sessions:v1': '{not-valid-json',
    });
    const storeFromBad = new LastSessionStore(badStorage);
    assert.deepEqual(storeFromBad.getAll(), {});

    const throwingStorage: StorageLike = {
      getItem(): string | null {
        throw new Error('storage blocked');
      },
      setItem(): void {
        throw new Error('quota exceeded');
      },
    };
    const resilientStore = new LastSessionStore(throwingStorage);
    resilientStore.set('host-a', 'main');
    assert.equal(resilientStore.get('host-a'), 'main');
  });
});

describe('buildTmuxMenuModel', () => {
  const sampleSessions: TmuxSessionInfo[] = [
    { name: 'main', windows: 2, attached: true, createdAt: '2026-01-01T00:00:00.000Z' },
    { name: 'deploy', windows: 1, attached: false, createdAt: '2026-01-01T01:00:00.000Z' },
  ];

  it('handles empty sessions with no last session', () => {
    const model = buildTmuxMenuModel([], null);
    assert.equal(model.placeholder, 'No active tmux sessions');
    assert.equal(model.reconnectOption, null);
    assert.deepEqual(model.activeOptions, []);
  });

  it('offers reconnect last (new) when no active sessions exist but last session is saved', () => {
    const model = buildTmuxMenuModel([], 'dev');
    assert.equal(model.placeholder, 'No active tmux sessions (reconnect last below)');
    assert.deepEqual(model.reconnectOption, {
      value: RECONNECT_LAST_OPTION_VALUE,
      label: '↺ Reconnect last: dev (new)',
      sessionName: 'dev',
      isRunning: false,
    });
    assert.deepEqual(model.activeOptions, []);
  });

  it('marks matching active session as last and omits (new) suffix when running', () => {
    const model = buildTmuxMenuModel(sampleSessions, 'main');
    assert.equal(model.placeholder, 'Select tmux session...');
    assert.deepEqual(model.reconnectOption, {
      value: RECONNECT_LAST_OPTION_VALUE,
      label: '↺ Reconnect last: main',
      sessionName: 'main',
      isRunning: true,
    });
    assert.deepEqual(model.activeOptions, [
      { value: 'main', label: 'main (2w, attached, last)', isLast: true },
      { value: 'deploy', label: 'deploy (1w)', isLast: false },
    ]);
  });

  it('offers (new) reconnect option when active sessions exist without the last session', () => {
    const model = buildTmuxMenuModel(sampleSessions, 'agent');
    assert.equal(model.placeholder, 'Select tmux session...');
    assert.deepEqual(model.reconnectOption, {
      value: RECONNECT_LAST_OPTION_VALUE,
      label: '↺ Reconnect last: agent (new)',
      sessionName: 'agent',
      isRunning: false,
    });
    assert.deepEqual(model.activeOptions, [
      { value: 'main', label: 'main (2w, attached)', isLast: false },
      { value: 'deploy', label: 'deploy (1w)', isLast: false },
    ]);
  });
});

describe('resolveAutoReconnectSession', () => {
  const sampleSessions: TmuxSessionInfo[] = [
    { name: 'main', windows: 2, attached: true, createdAt: '2026-01-01T00:00:00.000Z' },
    { name: 'deploy', windows: 1, attached: false, createdAt: '2026-01-01T01:00:00.000Z' },
  ];

  it('returns the saved session name when a matching session is running', () => {
    assert.equal(resolveAutoReconnectSession(sampleSessions, 'deploy'), 'deploy');
    assert.equal(resolveAutoReconnectSession(sampleSessions, '  main  '), 'main');
  });

  it('returns null when the saved session is not running', () => {
    assert.equal(resolveAutoReconnectSession(sampleSessions, 'agent'), null);
  });

  it('returns null when there are no active sessions', () => {
    assert.equal(resolveAutoReconnectSession([], 'main'), null);
  });

  it('returns null when lastSession is null or blank', () => {
    assert.equal(resolveAutoReconnectSession(sampleSessions, null), null);
    assert.equal(resolveAutoReconnectSession(sampleSessions, ''), null);
    assert.equal(resolveAutoReconnectSession(sampleSessions, '   '), null);
  });
});
