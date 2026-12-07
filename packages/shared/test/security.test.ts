import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  assertCommandAllowed,
  assertDeviceOpAllowed,
  buildSafePosixCommand,
  SecurityError,
  validateAllowedCommandEntry,
  validateArgv,
  validateBindAddress,
  validateMagicDnsHostname,
  validateRemotePath,
  validateSessionName,
  validateSshUsername,
} from '../src/index.js';

describe('validateRemotePath', () => {
  const roots = ['/home/alice', '/srv/data'];

  it('normalizes valid paths inside allowedRoots', () => {
    assert.equal(validateRemotePath('/home/alice/./notes//todo.txt', roots), '/home/alice/notes/todo.txt');
    assert.equal(validateRemotePath('/home/alice/', roots), '/home/alice');
  });

  it('rejects relative paths, NUL bytes, backslashes, and traversal', () => {
    assert.throws(() => validateRemotePath('home/alice/file', roots), SecurityError);
    assert.throws(() => validateRemotePath('/home/alice/../etc/passwd', roots), SecurityError);
    assert.throws(() => validateRemotePath('/home/alice/foo\0bar', roots), SecurityError);
    assert.throws(() => validateRemotePath('/home/alice/\nfoo', roots), SecurityError);
    assert.throws(() => validateRemotePath('/home/alice\\foo', roots), SecurityError);
    assert.throws(
      () => validateRemotePath('/C:/Users/alice/..\\..\\Windows\\win.ini', ['/C:/Users/alice']),
      SecurityError,
    );
  });

  it('rejects prefix-matching siblings outside allowedRoots', () => {
    assert.throws(() => validateRemotePath('/home/alice2/secret', roots), (err) => {
      return err instanceof SecurityError && err.statusCode === 403;
    });
    assert.throws(() => validateRemotePath('/etc/shadow', roots), SecurityError);
  });

  it('fails closed when allowedRoots is empty and still normalizes when omitted', () => {
    assert.throws(() => validateRemotePath('/home/alice', []), (err) => {
      return err instanceof SecurityError && err.statusCode === 403;
    });
    assert.equal(validateRemotePath('/home/alice//notes/'), '/home/alice/notes');
  });

  it('supports Windows OpenSSH SFTP drive-letter paths', () => {
    const winRoots = ['/C:/Users/alice/Projects'];
    assert.equal(
      validateRemotePath('/C:/Users/alice/Projects/app/src', winRoots),
      '/C:/Users/alice/Projects/app/src',
    );
    assert.throws(() => validateRemotePath('/C:/Users/alice/Projects2/app', winRoots), SecurityError);
    assert.throws(() => validateRemotePath('/C:/Users/alice/Projects/../.ssh', winRoots), SecurityError);
  });
});

describe('validateArgv & buildSafePosixCommand', () => {
  it('safely single-quotes arguments containing shell metacharacters', () => {
    const cmd = buildSafePosixCommand(
      ['echo', '$(id)', '; rm -rf /', "it's ok"],
      '/home/alice',
    );
    assert.equal(
      cmd,
      "cd -- '/home/alice' && exec 'echo' '$(id)' '; rm -rf /' 'it'\\''s ok'",
    );
  });

  it('rejects invalid executables and non-array inputs', () => {
    assert.throws(() => validateArgv([]), SecurityError);
    assert.throws(() => validateArgv(['ls; id']), SecurityError);
    assert.throws(() => validateArgv(['-rf']), SecurityError);
    assert.throws(() => validateArgv(['/bin/ls\0']), SecurityError);
  });
});

describe('validateAllowedCommandEntry & assertCommandAllowed', () => {
  it('accepts bare command names and absolute POSIX paths', () => {
    assert.equal(validateAllowedCommandEntry(' git '), 'git');
    assert.equal(validateAllowedCommandEntry('/usr/bin/git'), '/usr/bin/git');
    assert.equal(validateAllowedCommandEntry('python3.12'), 'python3.12');
  });

  it('rejects relative paths, traversal, whitespace, flags, and shell metacharacters', () => {
    for (const bad of ['', '   ', '.', '..', './git', 'bin/git', '/usr/../bin/git', 'git status', 'git;id', '-rf', '/usr/bin/', '/usr//bin/git', 'git\0']) {
      assert.throws(() => validateAllowedCommandEntry(bad), SecurityError, `Expected failure for "${bad}"`);
    }
  });

  it('allows any executable when allowedCommands is undefined and requires exact match when set', () => {
    assert.doesNotThrow(() => assertCommandAllowed({ hostname: 'h.ts.net' }, 'bash'));
    assert.doesNotThrow(() =>
      assertCommandAllowed({ hostname: 'h.ts.net', allowedCommands: ['git', '/usr/bin/rg'] }, 'git'),
    );
    assert.doesNotThrow(() =>
      assertCommandAllowed({ hostname: 'h.ts.net', allowedCommands: ['git', '/usr/bin/rg'] }, '/usr/bin/rg'),
    );
    assert.throws(
      () => assertCommandAllowed({ hostname: 'h.ts.net', allowedCommands: ['git'] }, '/tmp/git'),
      (err) => err instanceof SecurityError && err.statusCode === 403 && err.code === 'COMMAND_NOT_ALLOWED',
    );
    assert.throws(
      () => assertCommandAllowed({ hostname: 'h.ts.net', allowedCommands: [] }, 'git'),
      (err) => err instanceof SecurityError && err.statusCode === 403 && err.code === 'COMMAND_NOT_ALLOWED',
    );
  });
});

describe('validateSessionName & assertDeviceOpAllowed', () => {
  it('validates tmux session names strictly', () => {
    assert.equal(validateSessionName('main-dev_1.0'), 'main-dev_1.0');
    assert.throws(() => validateSessionName('-bad'), SecurityError);
    assert.throws(() => validateSessionName('bad;id'), SecurityError);
    assert.throws(() => validateSessionName(''), SecurityError);
  });

  it('fails closed when op is missing from allowedOps', () => {
    assert.doesNotThrow(() =>
      assertDeviceOpAllowed({ hostname: 'h.ts.net', allowedOps: ['files-read'] }, 'files-read'),
    );
    assert.throws(
      () => assertDeviceOpAllowed({ hostname: 'h.ts.net', allowedOps: [] }, 'exec'),
      (err) => err instanceof SecurityError && err.statusCode === 403,
    );
  });
});

describe('validateBindAddress', () => {
  it('rejects wildcard and non-tailnet addresses', () => {
    assert.throws(() => validateBindAddress('0.0.0.0', { allowLoopback: true }), SecurityError);
    assert.throws(() => validateBindAddress('::', { allowLoopback: true }), SecurityError);
    assert.throws(() => validateBindAddress('192.168.1.10', { allowLoopback: true }), SecurityError);
    assert.throws(() => validateBindAddress('127.0.0.1', { allowLoopback: false }), SecurityError);
  });

  it('accepts Tailscale CGNAT/ULA IPs and local-dev loopback', () => {
    assert.equal(validateBindAddress('100.64.0.1', { allowLoopback: false }), '100.64.0.1');
    assert.equal(validateBindAddress('100.127.255.254', { allowLoopback: false }), '100.127.255.254');
    assert.equal(validateBindAddress('fd7a:115c:a1e0::1', { allowLoopback: false }), 'fd7a:115c:a1e0::1');
    assert.equal(validateBindAddress('127.0.0.1', { allowLoopback: true }), '127.0.0.1');
  });
});

describe('validateMagicDnsHostname & validateSshUsername', () => {
  it('normalizes trailing dot and case on valid MagicDNS hostnames', () => {
    assert.equal(
      validateMagicDnsHostname('  Linux-Box.Tailnet-Name.ts.net. '),
      'linux-box.tailnet-name.ts.net',
    );
    assert.equal(validateMagicDnsHostname('h.ts.net'), 'h.ts.net');
  });

  it('rejects non-ts.net, IP addresses, single-label, whitespace, and malformed hostnames', () => {
    assert.throws(() => validateMagicDnsHostname('localhost'), SecurityError);
    assert.throws(() => validateMagicDnsHostname('ts.net'), SecurityError);
    assert.throws(() => validateMagicDnsHostname('example.com'), SecurityError);
    assert.throws(() => validateMagicDnsHostname('169.254.169.254'), SecurityError);
    assert.throws(() => validateMagicDnsHostname('127.0.0.1'), SecurityError);
    assert.throws(() => validateMagicDnsHostname('bad host.ts.net'), SecurityError);
    assert.throws(() => validateMagicDnsHostname('-bad.ts.net'), SecurityError);
    assert.throws(() => validateMagicDnsHostname(''), SecurityError);
  });

  it('validates SSH usernames strictly', () => {
    assert.equal(validateSshUsername(' alice_1.dev-ops '), 'alice_1.dev-ops');
    assert.throws(() => validateSshUsername(''), SecurityError);
    assert.throws(() => validateSshUsername('alice;id'), SecurityError);
    assert.throws(() => validateSshUsername('bad user'), SecurityError);
  });
});
