import './styles/devices.css';
import {
  resolveDeviceSessionMode,
  type DeviceSummary,
  type TailscaleIdentity,
} from '@tailnet-console/shared';
import { el } from './dom.js';

const SVG_NS = 'http://www.w3.org/2000/svg';

function createSvgIcon(
  viewBox: string,
  size: number,
  strokeWidth: number,
  className: string,
  ...shapes: SVGElement[]
): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, 'svg');
  const attrs: Record<string, string> = {
    viewBox,
    width: String(size),
    height: String(size),
    fill: 'none',
    stroke: 'currentColor',
    'stroke-width': String(strokeWidth),
    'stroke-linecap': 'round',
    'stroke-linejoin': 'round',
    'aria-hidden': 'true',
  };
  if (className) attrs.class = className;
  for (const [k, v] of Object.entries(attrs)) {
    svg.setAttribute(k, v);
  }
  svg.append(...shapes);
  return svg;
}

function svgPath(d: string): SVGPathElement {
  const path = document.createElementNS(SVG_NS, 'path');
  path.setAttribute('d', d);
  return path;
}

function createFleetIcon(): SVGSVGElement {
  const rect = document.createElementNS(SVG_NS, 'rect');
  for (const [k, v] of [
    ['x', '2.75'],
    ['y', '4.75'],
    ['width', '18.5'],
    ['height', '14.5'],
    ['rx', '2.5'],
  ] as const) {
    rect.setAttribute(k, v);
  }
  return createSvgIcon(
    '0 0 24 24',
    26,
    1.5,
    'devices-empty-icon',
    rect,
    svgPath('M6.5 9.5h11M6.5 14.5h7'),
  );
}

export interface DevicesViewCallbacks {
  onSelectAndOpen: (device: DeviceSummary, view: 'terminal' | 'files' | 'exec') => void;
  onSelectDevice: (device: DeviceSummary) => void;
  onRemoveDevice: (device: DeviceSummary) => void | Promise<void>;
  onOpenApprovals: () => void;
  onAddDevice: () => void;
  onRefresh: () => void;
}

/**
 * Mobile-first device list: pending-approval banner, fleet header, search,
 * and touch-friendly device cards. Renders into its container (typically
 * `#panel-devices`); all styling lives in styles/devices.css under
 * `.devices-*` / `.mobile-device-*`.
 */
export class DevicesView {
  private devices: DeviceSummary[] = [];
  private selectedHostname: string | null = null;
  private pendingCount = 0;
  private identity: TailscaleIdentity | null = null;
  private searchQuery = '';
  private lastStateSignature: string | null = null;
  private readonly listHost: HTMLDivElement;
  private readonly removingHostnames = new Set<string>();

  constructor(
    private readonly container: HTMLElement,
    private readonly callbacks: DevicesViewCallbacks,
  ) {
    this.listHost = el('div', { className: 'devices-list' });
  }

  setState(
    devices: DeviceSummary[],
    selectedHostname: string | null,
    pendingCount: number,
    identity: TailscaleIdentity | null,
  ): void {
    const signature = JSON.stringify({
      devices,
      selectedHostname,
      pendingCount,
      identityLogin: identity?.loginName ?? '',
      identityAuthMode: identity?.authMode ?? '',
    });
    if (signature === this.lastStateSignature) return;
    this.lastStateSignature = signature;
    this.devices = devices;
    this.selectedHostname = selectedHostname;
    this.pendingCount = pendingCount;
    this.identity = identity;
    this.render();
  }

  private render(): void {
    this.container.replaceChildren();
    const parts: HTMLElement[] = [];
    if (this.pendingCount > 0) {
      parts.push(this.renderPendingBanner());
    }
    parts.push(this.renderFleetHeader());
    if (this.devices.length >= 3) {
      parts.push(this.renderSearch());
    }
    parts.push(this.listHost);
    this.container.append(...parts);
    this.renderList();
  }

  private visibleDevices(): DeviceSummary[] {
    const query = this.searchQuery.trim().toLowerCase();
    if (!query) return this.devices;
    return this.devices.filter(
      (device) =>
        device.displayName.toLowerCase().includes(query) ||
        device.hostname.toLowerCase().includes(query) ||
        device.tags.some((tag) => tag.toLowerCase().includes(query)),
    );
  }

  private renderList(): void {
    const visible = this.visibleDevices();
    if (visible.length === 0) {
      this.listHost.replaceChildren(this.renderEmpty());
      return;
    }
    this.listHost.replaceChildren(...visible.map((device) => this.renderCard(device)));
  }

  private renderPendingBanner(): HTMLElement {
    return el(
      'div',
      { className: 'devices-banner', attrs: { role: 'status' } },
      el('span', {
        className: 'devices-banner-text',
        text: `${this.pendingCount} pending approval request(s)`,
      }),
      el('button', {
        type: 'button',
        className: 'btn devices-banner-action',
        text: 'Review',
        on: { click: () => this.callbacks.onOpenApprovals() },
      }),
    );
  }

  private renderFleetHeader(): HTMLElement {
    const count = this.devices.length;
    return el(
      'div',
      { className: 'devices-header' },
      el(
        'div',
        { className: 'devices-header-info' },
        el('div', {
          className: 'devices-title',
          text: `${count} ${count === 1 ? 'device' : 'devices'}`,
        }),
        this.identity
          ? el('div', {
              className: 'devices-identity',
              text: `${this.identity.loginName} · ${this.identity.authMode}`,
            })
          : null,
      ),
      el(
        'div',
        { className: 'devices-header-actions' },
        el('button', {
          type: 'button',
          className: 'btn primary',
          text: '+ Add',
          title: 'Add a device',
          on: { click: () => this.callbacks.onAddDevice() },
        }),
        el('button', {
          type: 'button',
          className: 'btn',
          text: 'Refresh',
          title: 'Refresh device list',
          on: { click: () => this.callbacks.onRefresh() },
        }),
      ),
    );
  }

  private renderSearch(): HTMLElement {
    return el('input', {
      className: 'input devices-search',
      type: 'search',
      placeholder: 'Filter by name, host, or tag',
      value: this.searchQuery,
      attrs: { 'aria-label': 'Filter devices by name, host, or tag' },
      on: {
        input: (event) => {
          const target = event.target as HTMLInputElement | null;
          this.searchQuery = target?.value ?? '';
          this.renderList();
        },
      },
    });
  }

  private renderEmpty(): HTMLElement {
    const filtered = this.devices.length > 0;
    return el(
      'div',
      { className: 'devices-empty' },
      createFleetIcon(),
      el('p', {
        className: 'devices-empty-title',
        text: filtered ? 'No devices match the filter' : 'No devices configured',
      }),
      el('p', {
        className: 'devices-empty-hint',
        text: filtered
          ? 'Try a different name, host, or tag.'
          : 'Add a device or approve a pending registration to get started.',
      }),
      el('button', {
        type: 'button',
        className: 'btn primary',
        text: '+ Add Device',
        on: { click: () => this.callbacks.onAddDevice() },
      }),
    );
  }

  private renderCard(device: DeviceSummary): HTMLElement {
    const selected = device.hostname === this.selectedHostname;
    const transportLabel =
      device.transport === 'local' ? 'local hub' : `ssh · ${resolveDeviceSessionMode(device)}`;

    const headerBtn = el(
      'button',
      {
        type: 'button',
        className: 'mobile-device-header',
        attrs: { 'aria-pressed': String(selected) },
        on: { click: () => this.callbacks.onSelectDevice(device) },
      },
      selected
        ? el('span', { className: 'mobile-device-dot', attrs: { 'aria-hidden': 'true' } })
        : null,
      el('span', { className: 'mobile-device-name', text: device.displayName }),
      el('span', { className: 'mobile-device-transport', text: transportLabel }),
    );

    const hostLine =
      device.transport === 'local'
        ? `local (${device.hostname})`
        : `${device.sshUser ?? 'ssh'}@${device.hostname}`;
    const metaLine = [...device.allowedOps, ...device.tags].join(' · ');
    const firstRoot = device.allowedRoots[0] ?? null;

    const actions = el('div', { className: 'mobile-device-actions' });
    actions.append(
      this.renderOpenAction(device, 'Terminal', 'terminal', device.allowedOps.includes('sessions')),
      this.renderOpenAction(device, 'Files', 'files', device.allowedOps.includes('files-read')),
      this.renderOpenAction(device, 'Quick Run', 'exec', device.allowedOps.includes('exec')),
    );
    if (device.transport === 'ssh') {
      actions.append(this.renderDeleteAction(device));
    }

    return el(
      'div',
      { className: `mobile-device-card${selected ? ' selected' : ''}` },
      headerBtn,
      el('div', { className: 'mobile-device-host', text: hostLine }),
      metaLine ? el('div', { className: 'mobile-device-meta', text: metaLine }) : null,
      firstRoot ? el('div', { className: 'mobile-device-root', text: firstRoot }) : null,
      actions,
    );
  }

  private renderOpenAction(
    device: DeviceSummary,
    label: string,
    view: 'terminal' | 'files' | 'exec',
    allowed: boolean,
  ): HTMLButtonElement {
    return el('button', {
      type: 'button',
      className: 'btn small',
      text: label,
      disabled: !allowed,
      title: allowed
        ? `Open ${label.toLowerCase()} for ${device.displayName}`
        : `${label} is not allowed for ${device.displayName}`,
      on: { click: () => this.callbacks.onSelectAndOpen(device, view) },
    });
  }

  private renderDeleteAction(device: DeviceSummary): HTMLButtonElement {
    const button = el('button', {
      type: 'button',
      className: 'btn danger mobile-device-delete',
      disabled: this.removingHostnames.has(device.hostname),
      title: `Delete ${device.displayName}`,
      attrs: { 'aria-label': `Delete ${device.displayName}` },
    });
    button.addEventListener('click', () => {
      if (this.removingHostnames.has(device.hostname)) return;
      this.removingHostnames.add(device.hostname);
      button.disabled = true;
      void Promise.resolve(this.callbacks.onRemoveDevice(device)).finally(() => {
        this.removingHostnames.delete(device.hostname);
        if (button.isConnected) button.disabled = false;
      });
    });
    button.append(
      createSvgIcon(
        '0 0 16 16',
        14,
        1.4,
        '',
        svgPath(
          'M2.5 4.25h11M6 4.25V2.75a1 1 0 0 1 1-1h2a1 1 0 0 1 1 1v1.5m2 0-.65 8.4a1.25 1.25 0 0 1-1.25 1.15H5.9a1.25 1.25 0 0 1-1.25-1.15L4 4.25m2.5 2.75v4m3-4v4',
        ),
      ),
    );
    return button;
  }
}
