import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { SecurityError } from '@tailnet-console/shared';
import {
  expandLocalAllowedRoot,
  fsPathToLocalApiPath,
  localApiPathToFsPath,
  localExecSearchDirs,
  localPtyUnavailableMessage,
  tmuxMissingMessage,
} from '../src/platform/local-paths.js';
import { buildLocalExecEnv } from '../src/ssh/local-pty.js';

describe('cross-platform local hub paths', () => {
  it('keeps POSIX local roots unchanged', () => {
    assert.equal(expandLocalAllowedRoot('~/models', 'linux', '/home/ada'), '/home/ada/models');
    assert.equal(expandLocalAllowedRoot('~', 'darwin', '/Users/ada'), '/Users/ada');
    assert.equal(expandLocalAllowedRoot('/srv/models', 'linux', '/home/ada'), '/srv/models');
  });

  it('stores Windows local roots as /C:/... so backslashes never reach the path validator', () => {
    assert.equal(
      expandLocalAllowedRoot('~', 'win32', 'C:\\Users\\ada'),
      '/C:/Users/ada',
    );
    assert.equal(
      expandLocalAllowedRoot('~/models', 'win32', 'C:\\Users\\ada'),
      '/C:/Users/ada/models',
    );
    assert.equal(
      expandLocalAllowedRoot('D:\\llm\\weights', 'win32', 'C:\\Users\\ada'),
      '/D:/llm/weights',
    );
    assert.equal(localApiPathToFsPath('/C:/Users/ada/models', 'win32'), 'C:\\Users\\ada\\models');
    assert.equal(fsPathToLocalApiPath('c:\\Users\\ada', 'win32'), '/C:/Users/ada');
  });

  it('rejects Windows paths that are not drive paths', () => {
    assert.throws(
      () => fsPathToLocalApiPath('\\\\server\\share\\models', 'win32'),
      (err: unknown) => err instanceof SecurityError && err.code === 'PATH_NOT_WINDOWS',
    );
    assert.throws(
      () => localApiPathToFsPath('/home/ada', 'win32'),
      (err: unknown) => err instanceof SecurityError && err.code === 'PATH_NOT_WINDOWS',
    );
  });

  it('uses platform search paths and session hints', () => {
    assert.deepEqual(localExecSearchDirs('linux', '/home/ada'), [
      '/opt/homebrew/bin',
      '/usr/local/bin',
      '/usr/bin',
      '/bin',
      '/usr/sbin',
      '/sbin',
      '/home/ada/.local/bin',
    ]);
    assert.ok(localExecSearchDirs('win32', 'C:\\Users\\ada', { SystemRoot: 'C:\\Windows' })[0]?.endsWith('System32'));
    assert.match(tmuxMissingMessage('darwin'), /brew install tmux/);
    assert.match(tmuxMissingMessage('linux'), /apt install tmux/);
    assert.match(tmuxMissingMessage('win32'), /native Windows hubs/);
    assert.match(localPtyUnavailableMessage('win32'), /POSIX PTY/);
    assert.match(localPtyUnavailableMessage('linux'), /python3 not found/);
  });

  it('preserves TEMP, TMP, SystemRoot, USERPROFILE, and Path on Windows while stripping secrets', () => {
    const sanitized = buildLocalExecEnv(
      {
        Path: 'C:\\Tools\\Ollama',
        SystemRoot: 'C:\\Windows',
        TEMP: 'C:\\Users\\ada\\AppData\\Local\\Temp',
        TMP: 'C:\\Users\\ada\\AppData\\Local\\Temp',
        USERPROFILE: 'C:\\Users\\ada',
        TAILNET_SECRET: 'should-be-stripped',
        SSH_PRIVATE_KEY_PATH: 'C:\\Users\\ada\\.ssh\\id_ed25519',
      },
      'win32',
    );
    assert.equal(sanitized.TEMP, 'C:\\Users\\ada\\AppData\\Local\\Temp');
    assert.equal(sanitized.TMP, 'C:\\Users\\ada\\AppData\\Local\\Temp');
    assert.equal(sanitized.SystemRoot, 'C:\\Windows');
    assert.equal(sanitized.USERPROFILE, 'C:\\Users\\ada');
    assert.ok(sanitized.PATH?.includes('C:\\Windows\\System32'));
    assert.ok(sanitized.PATH?.includes('C:\\Tools\\Ollama'));
    assert.equal('Path' in sanitized, false);
    assert.equal(sanitized.TAILNET_SECRET, undefined);
    assert.equal(sanitized.SSH_PRIVATE_KEY_PATH, undefined);
  });
});
