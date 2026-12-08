import type { HubSshPublicKeyResponse } from '@tailnet-console/shared';
import { el } from './dom.js';

const ICONS = {
  copy: 'M9 9h11v11H9z|M5 15H4V4h11v1',
  check: 'M20 6 9 17l-5-5',
} as const;

function svgIcon(pathData: string): SVGSVGElement {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', '12');
  svg.setAttribute('height', '12');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '2.5');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  for (const d of pathData.split('|')) {
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute('d', d);
    svg.appendChild(path);
  }
  return svg;
}

function quotePosix(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function quotePowerShell(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

export function buildWindowsSetupSnippet(pubKey: string): string {
  return [
    'Add-WindowsCapability -Online -Name OpenSSH.Server~~~~0.0.1.0',
    'Set-Service -Name sshd -StartupType Automatic',
    'Start-Service sshd',
    "if (Get-NetFirewallRule -Name 'Tailnet-OpenSSH-In-TCP' -ErrorAction SilentlyContinue) {",
    "  Set-NetFirewallRule -Name 'Tailnet-OpenSSH-In-TCP' -Enabled True -Profile Any -RemoteAddress @('100.64.0.0/10', 'fd7a:115c:a1e0::/48')",
    '} else {',
    "  New-NetFirewallRule -Name 'Tailnet-OpenSSH-In-TCP' -DisplayName 'OpenSSH Server (Tailscale)' -Enabled True -Direction Inbound -Protocol TCP -LocalPort 22 -RemoteAddress @('100.64.0.0/10', 'fd7a:115c:a1e0::/48') -Profile Any -Action Allow | Out-Null",
    '}',
    `$pubKey = ${quotePowerShell(pubKey)}`,
    "$adminKeys = 'C:\\ProgramData\\ssh\\administrators_authorized_keys'",
    'New-Item -ItemType Directory -Force -Path (Split-Path $adminKeys) | Out-Null',
    'if (-not (Test-Path $adminKeys) -or -not ((Get-Content $adminKeys -Raw) -match [regex]::Escape($pubKey))) {',
    '  Add-Content -Path $adminKeys -Value $pubKey -Encoding ascii',
    '}',
    'icacls.exe "$adminKeys" /inheritance:r /grant "Administrators:F" /grant "SYSTEM:F" | Out-Null',
    "$userSshDir = Join-Path $env:USERPROFILE '.ssh'",
    "$userKeys = Join-Path $userSshDir 'authorized_keys'",
    'New-Item -ItemType Directory -Force -Path $userSshDir | Out-Null',
    'if (-not (Test-Path $userKeys) -or -not ((Get-Content $userKeys -Raw) -match [regex]::Escape($pubKey))) {',
    '  Add-Content -Path $userKeys -Value $pubKey -Encoding ascii',
    '}',
    'Restart-Service sshd',
    '$root = "/" + ($env:USERPROFILE -replace "\\\\", "/")',
    'Write-Host "SSH User: $env:USERNAME | SFTP Root: $root"',
  ].join('\n');
}

export function buildWindowsRegistrationSnippet(baseUrl: string): string {
  return (
    `$root = "/" + ($env:USERPROFILE -replace "\\\\", "/"); ` +
    `$body = @{ displayName = $env:COMPUTERNAME; os = "windows"; sessionMode = "powershell"; sshUser = $env:USERNAME; sshPort = 22; suggestedRoots = @($root); suggestedOps = @("files-read","files-write","sessions") } | ConvertTo-Json; ` +
    `Invoke-RestMethod -Method Post -Uri "${baseUrl}/api/registrations" -ContentType "application/json" -Body $body`
  );
}

export function buildWindowsWslUpgradeSnippet(): string {
  return [
    '# 1. Admin PowerShell: install WSL2 Ubuntu (reboot if prompted) & keep default NAT networking',
    'wsl --install -d Ubuntu',
    '',
    '# 2. Inside Ubuntu: enable systemd, install tmux + Tailscale SSH, then restart WSL',
    'printf "[boot]\\nsystemd=true\\n" | sudo tee /etc/wsl.conf >/dev/null',
    'sudo apt-get update && sudo apt-get install -y tmux',
    'curl -fsSL https://tailscale.com/install.sh | sh',
    'sudo tailscale up --ssh',
    '# From PowerShell, restart WSL so systemd takes effect:',
    '# wsl --shutdown',
    '',
    '# 3. PowerShell: keep WSL awake at logon so its tailnet node stays online after reboot',
    '$action = New-ScheduledTaskAction -Execute "wsl.exe" -Argument "-d Ubuntu -- bash -lc `"tailscale status >/dev/null 2>&1; sleep infinity`""',
    '$trigger = New-ScheduledTaskTrigger -AtLogOn',
    'Register-ScheduledTask -TaskName "WSL-Tailscale-KeepAlive" -Action $action -Trigger $trigger -Force | Out-Null',
  ].join('\n');
}

const COPY_BTN_TITLE = 'Copy snippet to clipboard';

function makeCopyButton(getText: () => string, getCode: () => HTMLPreElement): HTMLButtonElement {
  const copyBtn = el(
    'button',
    { type: 'button', className: 'btn small intake-copy-btn', title: COPY_BTN_TITLE },
    svgIcon(ICONS.copy),
    el('span', { className: 'intake-btn-label', text: 'Copy' }),
  );
  let resetTimer = 0;

  const setState = (icon: string, text: string, done: boolean): void => {
    copyBtn.replaceChildren(svgIcon(icon), el('span', { className: 'intake-btn-label', text }));
    copyBtn.classList.toggle('intake-copy-btn--done', done);
    copyBtn.title = COPY_BTN_TITLE;
  };

  copyBtn.addEventListener('click', () => {
    window.clearTimeout(resetTimer);
    const scheduleReset = (): void => {
      resetTimer = window.setTimeout(() => setState(ICONS.copy, 'Copy', false), 1600);
    };
    const selectCode = (): void => {
      const range = document.createRange();
      range.selectNodeContents(getCode());
      const selection = window.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
    };
    const write = navigator.clipboard
      ? navigator.clipboard.writeText(getText())
      : Promise.reject(new Error('Clipboard unavailable'));
    write
      .then(() => {
        setState(ICONS.check, 'Copied', true);
        scheduleReset();
      })
      .catch(() => {
        selectCode();
        setState(ICONS.copy, 'Selected', false);
        copyBtn.title = 'Snippet selected — press Ctrl+C (or Cmd+C) to copy';
        scheduleReset();
      });
  });

  return copyBtn;
}

function makeSnippetRow(title: string, text: string, subtitle?: string, tag?: string): HTMLDivElement {
  const code = el('pre', { className: 'snippet-code', text });
  const row = el(
    'div',
    { className: 'snippet-row intake-snippet-row' },
    el(
      'div',
      { className: 'snippet-head' },
      el(
        'div',
        { className: 'intake-snippet-title' },
        el('strong', { text: title }),
        tag ? el('span', { className: 'chip intake-snippet-tag', text: tag }) : null,
      ),
      makeCopyButton(() => text, () => code),
    ),
  );
  if (subtitle) {
    row.append(el('div', { className: 'muted-text', text: subtitle }));
  }
  row.append(code);
  return row;
}

export interface EnrollmentSnippetsSection {
  element: HTMLDivElement;
  updateHubKey(info: HubSshPublicKeyResponse | null): void;
  showHubKeyUnavailable(): void;
}

export function createEnrollmentSnippetsSection(baseUrl: string): EnrollmentSnippetsSection {
  const wrap = el('div', { className: 'snippet-list' });

  const hubKeyHost = el('div', { className: 'intake-hubkey' });
  const hubKeyTitle = (): HTMLElement =>
    el('div', { className: 'snippet-head' }, el('strong', { text: 'Hub SSH Public Key' }));

  const updateHubKey = (info: HubSshPublicKeyResponse | null): void => {
    hubKeyHost.replaceChildren(hubKeyTitle());

    if (info?.configured && info.publicKey) {
      const pubKey = info.publicKey;
      const head = hubKeyHost.firstElementChild as HTMLDivElement;
      head.append(
        el('span', {
          className: 'intake-hubkey-meta',
          text: [info.keyType, info.fingerprint].filter(Boolean).join(' • '),
        }),
      );
      const installOneLiner =
        `mkdir -p ~/.ssh && chmod 700 ~/.ssh && ` +
        `(grep -qxF ${quotePosix(pubKey)} ~/.ssh/authorized_keys 2>/dev/null || ` +
        `printf '%s\\n' ${quotePosix(pubKey)} >> ~/.ssh/authorized_keys) && ` +
        `chmod 600 ~/.ssh/authorized_keys`;
      hubKeyHost.append(
        makeSnippetRow('Public key (~/.ssh/authorized_keys)', pubKey, undefined, info.keyType ?? 'key'),
        makeSnippetRow('Authorize hub key on macOS / Linux', installOneLiner, undefined, 'sh'),
        makeSnippetRow(
          'Setup OpenSSH + authorize hub key on Windows (Admin PowerShell)',
          buildWindowsSetupSnippet(pubKey),
          'Enables SFTP File Explorer and live PowerShell terminals with zero extra Windows setup (writes key in ASCII).',
          'powershell',
        ),
      );
      return;
    }

    hubKeyHost.append(
      el('p', {
        className: 'muted-text',
        text: 'SSH_PRIVATE_KEY_PATH is not configured on the hub (using Tailscale SSH or ssh-agent).',
      }),
    );
  };

  const showHubKeyUnavailable = (): void => {
    hubKeyHost.replaceChildren(
      hubKeyTitle(),
      el('p', {
        className: 'muted-text',
        text: 'Hub SSH key status unavailable. The hub may still be using Tailscale SSH or ssh-agent.',
      }),
    );
  };

  hubKeyHost.append(
    el('p', { className: 'muted-text intake-pulse', text: 'Checking hub SSH key configuration…' }),
  );
  wrap.appendChild(hubKeyHost);

  const bashCmd =
    `curl -sS -w '\\nHTTP %{http_code}\\n' -X POST ${baseUrl}/api/registrations -H 'Content-Type: application/json' ` +
    `-d "{\\"displayName\\":\\"$(hostname -s)\\",\\"os\\":\\"$(uname -s)\\",\\"sshUser\\":\\"$(whoami)\\",\\"sshPort\\":22,\\"suggestedRoots\\":[\\"$HOME\\"],\\"suggestedOps\\":[\\"exec\\",\\"files-read\\"]}"`;

  const psCmd = buildWindowsRegistrationSnippet(baseUrl);

  const helperCmd =
    `./scripts/register-device.sh --hub ${baseUrl} --user $(whoami) --root "$HOME" --install-hub-key`;

  wrap.append(
    makeSnippetRow(
      'Linux / macOS one-liner',
      bashCmd,
      'Defaults to ~/ ($HOME) and read/exec ops; add files-write or sessions if needed.',
      'bash',
    ),
    makeSnippetRow(
      'Repo helper script (add --install-hub-key when SSH_PRIVATE_KEY_PATH is configured)',
      helperCmd,
      undefined,
      'sh',
    ),
    makeSnippetRow(
      'Windows PowerShell one-liner',
      psCmd,
      'Registers SFTP file access and live PowerShell terminal (sessionMode: powershell) for $env:USERPROFILE.',
      'powershell',
    ),
    makeSnippetRow(
      'Optional: Upgrade Windows with WSL2 + Tailscale (persistent tmux + exec)',
      buildWindowsWslUpgradeSnippet(),
      'Enrolls WSL2 as its own tailnet node with persistent tmux sessions and POSIX exec; keep WSL in default NAT networking.',
      'wsl',
    ),
  );

  wrap.appendChild(
    el('p', {
      className: 'muted-text',
      text:
        'macOS targets: turn on Remote Login (SSH), enable "Allow full disk access for remote users" if exposing Documents/Desktop/Downloads, and run `brew install tmux` for sessions. ' +
        'Windows targets: enable OpenSSH Server, allow TCP port 22 from Tailscale on both Private and Public firewall profiles, authorize the hub key in C:\\ProgramData\\ssh\\administrators_authorized_keys (ASCII/no BOM for Admin accounts), and use `/C:/Users/...` SFTP paths. Live PowerShell terminals work by default (`sessionMode: powershell`); enroll WSL2 later if you want persistent `tmux` sessions and POSIX `exec`.',
    }),
  );

  return {
    element: wrap,
    updateHubKey,
    showHubKeyUnavailable,
  };
}
