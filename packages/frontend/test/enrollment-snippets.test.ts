import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  buildWindowsRegistrationSnippet,
  buildWindowsSetupSnippet,
  buildWindowsWslUpgradeSnippet,
} from '../src/enrollment-snippets.js';

describe('enrollment-snippets Windows PowerShell and WSL builders', () => {
  it('builds the default Windows OpenSSH + key authorization snippet safely', () => {
    const snippet = buildWindowsSetupSnippet("ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITestKey user's-hub");
    assert.match(snippet, /OpenSSH\.Server/);
    assert.match(snippet, /Tailnet-OpenSSH-In-TCP/);
    assert.match(snippet, /-Profile Any/);
    assert.match(snippet, /administrators_authorized_keys/);
    assert.match(snippet, /user''s-hub/);
  });

  it('builds the Windows registration snippet with PowerShell live sessions by default', () => {
    const snippet = buildWindowsRegistrationSnippet('http://100.64.0.1:8420');
    assert.match(snippet, /sessionMode = "powershell"/);
    assert.match(snippet, /suggestedOps = @\("files-read","files-write","sessions"\)/);
    assert.match(snippet, /http:\/\/100\.64\.0\.1:8420\/api\/registrations/);
  });

  it('builds the optional WSL2 upgrade snippet with systemd, tmux, Tailscale SSH, and keepalive task', () => {
    const snippet = buildWindowsWslUpgradeSnippet();
    assert.match(snippet, /wsl --install -d Ubuntu/);
    assert.match(snippet, /systemd=true/);
    assert.match(snippet, /apt-get install -y tmux/);
    assert.match(snippet, /tailscale up --ssh/);
    assert.match(snippet, /Register-ScheduledTask/);
  });
});
