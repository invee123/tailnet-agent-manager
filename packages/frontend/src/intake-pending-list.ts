import { ALL_DEVICE_OPS, type PendingDeviceRegistration } from '@tailnet-console/shared';
import { approveRegistration, rejectRegistration, testPendingRegistration } from './api.js';
import { el, makeField, makeInput, makeOpsCheckboxes, parseLines } from './dom.js';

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

  constructor(
    private readonly onError: (message: string) => void,
    private readonly onInventoryChanged: () => Promise<void>,
  ) {
    this.listWrap = el('div', { className: 'pending-list' });
    this.element = el(
      'section',
      { className: 'card-section' },
      el(
        'div',
        { className: 'section-header' },
        el('h3', { text: 'Pending Remote Approvals' }),
        el('span', {
          className: 'muted-text',
          text: 'Self-registered tailnet nodes await review before access is enabled.',
        }),
      ),
      this.listWrap,
    );
    this.render([]);
  }

  render(registrations: PendingDeviceRegistration[]): void {
    this.listWrap.replaceChildren();
    if (registrations.length === 0) {
      this.listWrap.append(
        el('div', { className: 'muted-text', text: 'No pending remote device registrations.' }),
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

    const probeStatusEl = el('div', { className: 'probe-status hidden' });

    const testBtn = el('button', {
      type: 'button',
      className: 'btn',
      text: 'Test SSH',
      on: {
        click: () => {
          testBtn.disabled = true;
          probeStatusEl.className = 'probe-status';
          probeStatusEl.textContent = 'Testing SSH connection...';
          void testPendingRegistration(reg.hostname, {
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
              testBtn.disabled = false;
            });
        },
      },
    });

    const approveBtn = el('button', {
      type: 'button',
      className: 'btn primary',
      text: 'Approve & Add Device',
      on: {
        click: () => {
          const allowedRoots = parseLines(rootsBox.value);
          if (allowedRoots.length === 0) {
            this.onError('At least one Allowed Root path is required before approving.');
            return;
          }
          void approveRegistration(reg.hostname, {
            sshUser: userInput.value.trim(),
            sshPort: Number(portInput.value || 22),
            allowedOps: ALL_DEVICE_OPS.filter((op) => opMap.get(op)?.checked),
            allowedRoots,
          })
            .then(() => this.onInventoryChanged())
            .catch((err) =>
              this.onError(err instanceof Error ? err.message : 'Failed to approve registration'),
            );
        },
      },
    });

    const rejectBtn = el('button', {
      type: 'button',
      className: 'btn danger',
      text: 'Reject',
      on: {
        click: () => {
          void rejectRegistration(reg.hostname)
            .then(() => this.onInventoryChanged())
            .catch((err) =>
              this.onError(err instanceof Error ? err.message : 'Failed to reject registration'),
            );
        },
      },
    });

    return el(
      'div',
      { className: 'pending-card' },
      el(
        'div',
        { className: 'pending-head' },
        el('strong', { text: `${reg.displayName} (${reg.hostname})` }),
        el('span', {
          className: 'muted-text',
          text: `${reg.os ?? 'unknown OS'} • from ${reg.submittedBy} (${reg.submittedFromIp})`,
        }),
      ),
      reg.notes ? el('div', { className: 'muted-text', text: `Notes: ${reg.notes}` }) : null,
      el(
        'div',
        { className: 'pending-fields' },
        makeField('SSH User', userInput),
        makeField('SSH Port', portInput),
        makeField('Allowed Operations (requested by node)', opsRow),
        makeField('Allowed Roots', el('div', { className: 'form-field' }, rootsBox, rootsWarnEl)),
      ),
      el('div', { className: 'toolbar' }, testBtn, approveBtn, rejectBtn),
      probeStatusEl,
    );
  }
}
