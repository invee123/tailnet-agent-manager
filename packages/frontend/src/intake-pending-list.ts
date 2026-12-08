import {
  ALL_DEVICE_OPS,
  type DeviceSessionMode,
  type PendingDeviceRegistration,
} from '@tailnet-console/shared';
import { approveRegistration, rejectRegistration, testPendingRegistration } from './api.js';
import { el, makeField, makeInput, makeOpsCheckboxes, parseLines } from './dom.js';

const ICONS = {
  check: 'M20 6 9 17l-5-5',
  x: 'M18 6 6 18|M6 6l12 12',
  pulse: 'M22 12h-4l-3 9L9 3l-3 9H2',
  inbox:
    'M22 12h-6l-2 3h-4l-2-3H2|M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z',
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

function makeActionBtn(
  variantClass: string,
  icon: string,
  label: string,
  onClick: () => void,
): HTMLButtonElement {
  const btn = el(
    'button',
    { type: 'button', className: `btn intake-btn ${variantClass}` },
    svgIcon(icon),
    el('span', { className: 'intake-btn-label', text: label }),
  );
  btn.addEventListener('click', onClick);
  return btn;
}

function setBtnLabel(btn: HTMLButtonElement, label: string): void {
  const labelEl = btn.querySelector('.intake-btn-label');
  if (labelEl) labelEl.textContent = label;
}

function getBroadRootsWarning(roots: string[]): string | null {
  if (roots.length === 0) {
    return 'At least one Allowed Root path is required before approving.';
  }
  return roots.some((root) => root === '/')
    ? 'Broad root detected (/); consider narrowing to a home or project directory.'
    : null;
}

export class IntakePendingList {
  readonly element: HTMLElement;
  private readonly listWrap: HTMLDivElement;
  private readonly countEl: HTMLSpanElement;

  constructor(
    private readonly onError: (message: string) => void,
    private readonly onInventoryChanged: () => Promise<void>,
  ) {
    this.listWrap = el('div', { className: 'pending-list intake-pending-list' });
    this.countEl = el('span', { className: 'badge intake-count hidden' });
    this.element = el(
      'section',
      { className: 'card-section' },
      el(
        'div',
        { className: 'section-header' },
        el(
          'div',
          { className: 'intake-section-heading' },
          el(
            'div',
            { className: 'intake-heading-row' },
            el('h3', { text: 'Pending Remote Approvals' }),
            this.countEl,
          ),
          el('p', {
            className: 'muted-text',
            text: 'Self-registered tailnet nodes await review before access is enabled.',
          }),
        ),
      ),
      this.listWrap,
    );
    this.render([]);
  }

  render(registrations: PendingDeviceRegistration[]): void {
    const count = registrations.length;
    this.countEl.textContent = `${count} pending`;
    this.countEl.classList.toggle('hidden', count === 0);

    this.listWrap.replaceChildren();
    if (count === 0) {
      this.listWrap.append(
        el(
          'div',
          { className: 'intake-empty' },
          svgIcon(ICONS.inbox),
          el('span', { className: 'intake-empty-title', text: 'No pending registrations' }),
          el('span', {
            text: 'Tailnet nodes that self-register with this hub will appear here for review.',
          }),
        ),
      );
      return;
    }

    for (const reg of registrations) {
      this.listWrap.append(this.buildCard(reg));
    }
  }

  private buildCard(reg: PendingDeviceRegistration): HTMLDivElement {
    const userInput = makeInput('SSH user', { value: reg.sshUser });
    const portInput = makeInput('22', { type: 'number', value: String(reg.sshPort) });
    const sessionMode: DeviceSessionMode =
      reg.sessionMode ?? (reg.os?.toLowerCase().includes('win') ? 'powershell' : 'tmux');
    const { row: opsRow, map: opMap } = makeOpsCheckboxes((op) => reg.suggestedOps.includes(op));

    const rootsWarnEl = el('div', { className: 'warn-text hidden' });
    const rootsBox = el('textarea', {
      className: 'input textarea',
      rows: 2,
      value: reg.suggestedRoots.join('\n'),
    });
    const syncRootsWarning = () => {
      const warning = getBroadRootsWarning(parseLines(rootsBox.value));
      rootsWarnEl.textContent = warning ?? '';
      rootsWarnEl.classList.toggle('hidden', !warning);
    };
    rootsBox.addEventListener('input', syncRootsWarning);
    syncRootsWarning();

    const probeStatusEl = el('div', {
      className: 'probe-status hidden',
      attrs: { role: 'status', 'aria-live': 'polite' },
    });

    const testBtn = makeActionBtn('', ICONS.pulse, 'Test SSH', () => {
      setActionsBusy(true);
      setBtnLabel(testBtn, 'Testing…');
      probeStatusEl.className = 'probe-status intake-probe-running';
      probeStatusEl.textContent = 'Probing SSH connection…';
      void testPendingRegistration(reg.hostname, {
        sessionMode,
        sshUser: userInput.value.trim(),
        sshPort: Number(portInput.value || 22),
        allowedRoots: parseLines(rootsBox.value),
        checkTmux: Boolean(opMap.get('sessions')?.checked),
      })
        .then((res) => {
          if (res.ok) {
            const parts = ['SSH OK'];
            if (res.sftpOk) {
              parts.push(res.resolvedRoot ? `SFTP OK (${res.resolvedRoot})` : 'SFTP OK');
            }
            if (res.tmuxOk !== undefined) {
              parts.push(res.tmuxOk ? 'tmux OK' : 'tmux missing');
            }
            if (res.powershellOk !== undefined) {
              parts.push(res.powershellOk ? 'PowerShell OK' : 'PowerShell unavailable');
            }
            parts.push(`${res.latencyMs}ms`);
            probeStatusEl.className = 'probe-status probe-ok';
            probeStatusEl.textContent = parts.join(' • ');
          } else {
            probeStatusEl.className = 'probe-status probe-fail';
            probeStatusEl.textContent = `SSH probe failed: ${res.error ?? 'Unknown error'}`;
          }
        })
        .catch((err) => {
          probeStatusEl.className = 'probe-status probe-fail';
          probeStatusEl.textContent = `SSH probe error: ${err instanceof Error ? err.message : 'Request failed'}`;
        })
        .finally(() => {
          setActionsBusy(false);
          setBtnLabel(testBtn, 'Test SSH');
        });
    });

    const approveBtn = makeActionBtn('primary', ICONS.check, 'Approve & Add Device', () => {
      const allowedRoots = parseLines(rootsBox.value);
      if (allowedRoots.length === 0) {
        this.onError('At least one Allowed Root path is required before approving.');
        rootsBox.focus();
        return;
      }
      setActionsBusy(true);
      setBtnLabel(approveBtn, 'Approving…');
      void approveRegistration(reg.hostname, {
        sessionMode,
        sshUser: userInput.value.trim(),
        sshPort: Number(portInput.value || 22),
        allowedOps: ALL_DEVICE_OPS.filter((op) => opMap.get(op)?.checked),
        allowedRoots,
      })
        .then(() => this.onInventoryChanged())
        .catch((err) =>
          this.onError(err instanceof Error ? err.message : 'Failed to approve registration'),
        )
        .finally(() => {
          setActionsBusy(false);
          setBtnLabel(approveBtn, 'Approve & Add Device');
        });
    });

    const rejectBtn = makeActionBtn('danger intake-btn-ghost', ICONS.x, 'Reject', () => {
      setActionsBusy(true);
      setBtnLabel(rejectBtn, 'Rejecting…');
      void rejectRegistration(reg.hostname)
        .then(() => this.onInventoryChanged())
        .catch((err) =>
          this.onError(err instanceof Error ? err.message : 'Failed to reject registration'),
        )
        .finally(() => {
          setActionsBusy(false);
          setBtnLabel(rejectBtn, 'Reject');
        });
    });

    const setActionsBusy = (busy: boolean): void => {
      testBtn.disabled = busy;
      approveBtn.disabled = busy;
      rejectBtn.disabled = busy;
    };

    const opsField = makeField('Allowed Operations (requested by node)', opsRow);
    opsField.classList.add('intake-field-wide');
    const rootsField = makeField(
      'Allowed Roots (one absolute path per line)',
      el('div', { className: 'form-field' }, rootsBox, rootsWarnEl),
    );
    rootsField.classList.add('intake-field-wide');

    return el(
      'div',
      { className: 'pending-card intake-pending-card' },
      el(
        'div',
        { className: 'intake-pending-id' },
        el('span', { className: 'intake-dot intake-dot--warn', title: 'Awaiting review' }),
        el('strong', { text: reg.displayName }),
        el('span', { className: 'badge', text: reg.hostname }),
      ),
      el('div', {
        className: 'intake-pending-meta',
        text: `${reg.os ?? 'unknown OS'} • submitted by ${reg.submittedBy} from ${reg.submittedFromIp}`,
      }),
      reg.notes ? el('div', { className: 'muted-text', text: `Notes: ${reg.notes}` }) : null,
      el(
        'div',
        { className: 'pending-fields' },
        makeField('SSH User', userInput),
        makeField('SSH Port', portInput),
        opsField,
        rootsField,
      ),
      el('div', { className: 'toolbar intake-card-actions' }, testBtn, rejectBtn, approveBtn),
      probeStatusEl,
    );
  }
}
