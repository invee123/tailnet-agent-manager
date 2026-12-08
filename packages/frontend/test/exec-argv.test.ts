import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { DeviceSummary } from '@tailnet-console/shared';
import {
  getExecPolicyForDevice,
  isPresetAllowed,
  parseArgvInput,
  QUICK_COMMAND_PRESETS,
  type QuickCommandPreset,
} from '../src/exec-argv.js';

function makeDevice(overrides: Partial<DeviceSummary> = {}): DeviceSummary {
  return {
    hostname: 'node.ts.net',
    displayName: 'node',
    transport: 'ssh',
    tags: [],
    allowedOps: ['exec'],
    allowedRoots: ['/home/grant'],
    ...overrides,
  };
}

function presetById(id: string): QuickCommandPreset {
  const preset = QUICK_COMMAND_PRESETS.find((p) => p.id === id);
  assert.ok(preset, `preset ${id} exists`);
  return preset as QuickCommandPreset;
}

describe('parseArgvInput', () => {
  it('tokenizes basic whitespace-separated arguments', () => {
    const res = parseArgvInput('git status -sb');
    assert.deepEqual(res, { ok: true, argv: ['git', 'status', '-sb'] });
  });

  it('collapses runs of whitespace including tabs and newlines', () => {
    const res = parseArgvInput('  ls \t -la \n ');
    assert.deepEqual(res, { ok: true, argv: ['ls', '-la'] });
  });

  it('treats single-quoted content as fully literal', () => {
    const res = parseArgvInput("echo 'hello world' '$a;b'");
    assert.deepEqual(res, { ok: true, argv: ['echo', 'hello world', '$a;b'] });
  });

  it('supports escaped quotes and backslashes inside double quotes', () => {
    const res = parseArgvInput('echo "say \\"hi\\"" "c:\\\\path"');
    assert.deepEqual(res, { ok: true, argv: ['echo', 'say "hi"', 'c:\\path'] });
  });

  it('keeps other backslash sequences literal inside double quotes', () => {
    const res = parseArgvInput('echo "a\\nb"');
    assert.deepEqual(res, { ok: true, argv: ['echo', 'a\\nb'] });
  });

  it('escapes single characters outside quotes', () => {
    const res = parseArgvInput('echo hello\\ world \\*');
    assert.deepEqual(res, { ok: true, argv: ['echo', 'hello world', '*'] });
  });

  it('rejects empty and whitespace-only input', () => {
    assert.deepEqual(parseArgvInput(''), { ok: false, error: 'Enter a command to run.' });
    assert.deepEqual(parseArgvInput('   \t\n '), { ok: false, error: 'Enter a command to run.' });
  });

  it('rejects unterminated quotes', () => {
    assert.deepEqual(parseArgvInput("echo 'abc"), {
      ok: false,
      error: 'Unterminated quote in command arguments.',
    });
    assert.deepEqual(parseArgvInput('echo "abc'), {
      ok: false,
      error: 'Unterminated quote in command arguments.',
    });
  });

  it('rejects a trailing dangling backslash', () => {
    const res = parseArgvInput('git status\\');
    assert.equal(res.ok, false);
    if (!res.ok) assert.match(res.error, /escape/i);
  });

  it('rejects shell metacharacters in the executable position', () => {
    for (const raw of [';ls', '$(whoami)', 'rm|nc', 'cat`id`']) {
      const res = parseArgvInput(raw);
      assert.equal(res.ok, false, `expected rejection for ${raw}`);
      if (!res.ok) assert.match(res.error, /executable/i);
    }
  });

  it('rejects NUL bytes via validateArgv', () => {
    const res = parseArgvInput('git\0status');
    assert.equal(res.ok, false);
    if (!res.ok) assert.match(res.error, /NUL/i);
  });

  it('rejects an empty executable token', () => {
    const res = parseArgvInput("''");
    assert.equal(res.ok, false);
    if (!res.ok) assert.match(res.error, /executable/i);
  });

  it('allows empty quoted arguments and inert metacharacter arguments', () => {
    assert.deepEqual(parseArgvInput("echo ''"), { ok: true, argv: ['echo', ''] });
    assert.deepEqual(parseArgvInput('echo a > b'), { ok: true, argv: ['echo', 'a', '>', 'b'] });
  });
});

describe('getExecPolicyForDevice', () => {
  it('returns none for a null device', () => {
    assert.deepEqual(getExecPolicyForDevice(null), {
      status: 'none',
      reason: 'Select a device to run commands.',
    });
  });

  it('reports disabled when the exec op is missing', () => {
    const policy = getExecPolicyForDevice(makeDevice({ allowedOps: ['files-read'] }));
    assert.equal(policy.status, 'disabled');
    assert.ok(policy.reason && policy.reason.length > 0);
  });

  it('hints at the Windows PowerShell live Terminal for powershell devices', () => {
    const policy = getExecPolicyForDevice(
      makeDevice({ allowedOps: [], sessionMode: 'powershell' }),
    );
    assert.equal(policy.status, 'disabled');
    assert.ok(policy.reason && /PowerShell/i.test(policy.reason));
    assert.ok(policy.reason && /Terminal/i.test(policy.reason));
  });

  it('is ready with no allowlist when allowedCommands is undefined', () => {
    const policy = getExecPolicyForDevice(makeDevice());
    assert.equal(policy.status, 'ready');
    assert.equal(policy.allowedCommands, undefined);
  });

  it('is ready and carries the allowlist when allowedCommands is defined', () => {
    const policy = getExecPolicyForDevice(makeDevice({ allowedCommands: ['uptime', 'df'] }));
    assert.equal(policy.status, 'ready');
    assert.deepEqual(policy.allowedCommands, ['uptime', 'df']);
  });
});

describe('isPresetAllowed', () => {
  const uptime = presetById('uptime');
  const df = presetById('df');

  it('is false for a null device', () => {
    assert.equal(isPresetAllowed(uptime, null), false);
  });

  it('is false when exec is disabled', () => {
    assert.equal(isPresetAllowed(uptime, makeDevice({ allowedOps: ['sessions'] })), false);
  });

  it('is true for any preset when exec is unrestricted', () => {
    assert.equal(isPresetAllowed(uptime, makeDevice()), true);
    assert.equal(isPresetAllowed(df, makeDevice()), true);
  });

  it('checks the allowlist by executable', () => {
    const device = makeDevice({ allowedCommands: ['uptime', 'git'] });
    assert.equal(isPresetAllowed(uptime, device), true);
    assert.equal(isPresetAllowed(df, device), false);
  });

  it('is false for every preset when the allowlist is empty', () => {
    const device = makeDevice({ allowedCommands: [] });
    for (const preset of QUICK_COMMAND_PRESETS) {
      assert.equal(isPresetAllowed(preset, device), false, `preset ${preset.id} denied`);
    }
  });
});

describe('QUICK_COMMAND_PRESETS', () => {
  it('contains the expected presets', () => {
    const byId = new Map(QUICK_COMMAND_PRESETS.map((p) => [p.id, p]));
    assert.deepEqual(byId.get('uptime')?.argv, ['uptime']);
    assert.deepEqual(byId.get('df')?.argv, ['df', '-h']);
    assert.deepEqual(byId.get('free')?.argv, ['free', '-h']);
    assert.deepEqual(byId.get('uname')?.argv, ['uname', '-a']);
    assert.deepEqual(byId.get('git-status')?.argv, ['git', 'status', '-sb']);
    assert.deepEqual(byId.get('ls')?.argv, ['ls', '-la']);
    assert.deepEqual(byId.get('tailscale-status')?.argv, ['tailscale', 'status']);
  });

  it('every preset label and description is non-empty', () => {
    for (const preset of QUICK_COMMAND_PRESETS) {
      assert.ok(preset.label.length > 0);
      assert.ok(preset.description.length > 0);
      assert.ok(preset.argv.length > 0);
    }
  });
});
