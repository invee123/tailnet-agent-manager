import type { HubSshPublicKeyResponse } from '@tailnet-console/shared';

function quotePosix(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function makeCopyButton(getText: () => string): HTMLButtonElement {
  const copyBtn = document.createElement('button');
  copyBtn.type = 'button';
  copyBtn.className = 'btn small';
  copyBtn.textContent = 'Copy';
  copyBtn.addEventListener('click', () => {
    void navigator.clipboard?.writeText(getText()).then(() => {
      copyBtn.textContent = 'Copied';
      window.setTimeout(() => {
        copyBtn.textContent = 'Copy';
      }, 1500);
    });
  });
  return copyBtn;
}

function makeSnippetRow(title: string, text: string, subtitle?: string): HTMLDivElement {
  const row = document.createElement('div');
  row.className = 'snippet-row';

  const head = document.createElement('div');
  head.className = 'snippet-head';
  const label = document.createElement('strong');
  label.textContent = title;
  head.append(label, makeCopyButton(() => text));

  row.appendChild(head);
  if (subtitle) {
    const sub = document.createElement('div');
    sub.className = 'muted-text';
    sub.textContent = subtitle;
    row.appendChild(sub);
  }

  const code = document.createElement('pre');
  code.className = 'snippet-code';
  code.textContent = text;
  row.appendChild(code);
  return row;
}

export interface EnrollmentSnippetsSection {
  element: HTMLDivElement;
  updateHubKey(info: HubSshPublicKeyResponse | null): void;
}

export function createEnrollmentSnippetsSection(baseUrl: string): EnrollmentSnippetsSection {
  const wrap = document.createElement('div');
  wrap.className = 'snippet-list';

  const hubKeyHost = document.createElement('div');
  hubKeyHost.className = 'snippet-row';

  const updateHubKey = (info: HubSshPublicKeyResponse | null) => {
    hubKeyHost.replaceChildren();

    const head = document.createElement('div');
    head.className = 'snippet-head';
    const label = document.createElement('strong');
    label.textContent = 'Hub SSH Public Key';
    head.appendChild(label);

    if (info?.configured && info.publicKey) {
      const meta = document.createElement('span');
      meta.className = 'muted-text';
      meta.textContent = [info.keyType, info.fingerprint].filter(Boolean).join(' • ');
      head.appendChild(meta);
      hubKeyHost.appendChild(head);

      const pubKey = info.publicKey;
      const pubRow = makeSnippetRow(
        'Public key (~/.ssh/authorized_keys)',
        pubKey,
      );
      const installOneLiner =
        `mkdir -p ~/.ssh && chmod 700 ~/.ssh && ` +
        `(grep -qxF ${quotePosix(pubKey)} ~/.ssh/authorized_keys 2>/dev/null || ` +
        `printf '%s\\n' ${quotePosix(pubKey)} >> ~/.ssh/authorized_keys) && ` +
        `chmod 600 ~/.ssh/authorized_keys`;
      const installRow = makeSnippetRow(
        'Authorize hub key on macOS / Linux',
        installOneLiner,
      );
      hubKeyHost.append(pubRow, installRow);
      return;
    }

    hubKeyHost.appendChild(head);
    const note = document.createElement('p');
    note.className = 'muted-text';
    note.textContent =
      'SSH_PRIVATE_KEY_PATH is not configured on the hub (using Tailscale SSH or ssh-agent).';
    hubKeyHost.appendChild(note);
  };

  updateHubKey(null);
  wrap.appendChild(hubKeyHost);

  const bashCmd =
    `curl -sS -w '\\nHTTP %{http_code}\\n' -X POST ${baseUrl}/api/registrations -H 'Content-Type: application/json' ` +
    `-d "{\\"displayName\\":\\"$(hostname -s)\\",\\"os\\":\\"$(uname -s)\\",\\"sshUser\\":\\"$(whoami)\\",\\"sshPort\\":22,\\"suggestedRoots\\":[\\"$HOME/Projects\\"],\\"suggestedOps\\":[\\"exec\\",\\"files-read\\"]}"`;

  const psCmd =
    `$body = @{ displayName = $env:COMPUTERNAME; os = "windows"; sshUser = $env:USERNAME; sshPort = 22; suggestedRoots = @("/C:/Users/$env:USERNAME/Projects"); suggestedOps = @("exec","files-read") } | ConvertTo-Json; ` +
    `Invoke-RestMethod -Method Post -Uri "${baseUrl}/api/registrations" -ContentType "application/json" -Body $body`;

  const helperCmd =
    `./scripts/register-device.sh --hub ${baseUrl} --user $(whoami) --root "$HOME/Projects" --install-hub-key`;

  wrap.append(
    makeSnippetRow(
      'Linux / macOS one-liner',
      bashCmd,
      'Defaults to ~/Projects and read/exec ops; add files-write or sessions if needed.',
    ),
    makeSnippetRow(
      'Repo helper script (add --install-hub-key when SSH_PRIVATE_KEY_PATH is configured)',
      helperCmd,
    ),
    makeSnippetRow('Windows PowerShell one-liner', psCmd),
  );

  const platformNote = document.createElement('p');
  platformNote.className = 'muted-text';
  platformNote.textContent =
    'macOS targets: turn on Remote Login (SSH), enable "Allow full disk access for remote users" if exposing Documents/Desktop/Downloads, and run `brew install tmux` for sessions. Windows OpenSSH SFTP paths use `/C:/Users/...`.';
  wrap.appendChild(platformNote);

  return {
    element: wrap,
    updateHubKey,
  };
}
