import type { DeviceSummary } from '@tailnet-console/shared';
import { el } from './dom.js';

const SVG_NS = 'http://www.w3.org/2000/svg';

function createTrashIcon(): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, 'svg');
  for (const [k, v] of [
    ['viewBox', '0 0 16 16'],
    ['width', '13'],
    ['height', '13'],
    ['fill', 'none'],
    ['stroke', 'currentColor'],
    ['stroke-width', '1.4'],
    ['stroke-linecap', 'round'],
    ['stroke-linejoin', 'round'],
    ['aria-hidden', 'true'],
    ['class', 'device-card-remove-icon'],
  ] as const) {
    svg.setAttribute(k, v);
  }
  const path = document.createElementNS(SVG_NS, 'path');
  path.setAttribute(
    'd',
    'M2.5 4.25h11M6 4.25V2.75a1 1 0 0 1 1-1h2a1 1 0 0 1 1 1v1.5m2 0-.65 8.4a1.25 1.25 0 0 1-1.25 1.15H5.9a1.25 1.25 0 0 1-1.25-1.15L4 4.25m2.5 2.75v4m3-4v4',
  );
  svg.appendChild(path);
  return svg;
}

function createDevicesIcon(): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, 'svg');
  for (const [k, v] of [
    ['viewBox', '0 0 24 24'],
    ['width', '28'],
    ['height', '28'],
    ['fill', 'none'],
    ['stroke', 'currentColor'],
    ['stroke-width', '1.5'],
    ['stroke-linecap', 'round'],
    ['stroke-linejoin', 'round'],
    ['aria-hidden', 'true'],
    ['class', 'list-empty-icon'],
  ] as const) {
    svg.setAttribute(k, v);
  }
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
  const terminalMark = document.createElementNS(SVG_NS, 'path');
  terminalMark.setAttribute('d', 'm7 9.5 3 2.75-3 2.75M13 15h4');
  svg.append(rect, terminalMark);
  return svg;
}

export class DevicePicker {
  private selectedHostname: string | null = null;
  private devices: DeviceSummary[] = [];
  private readonly removingHostnames = new Set<string>();

  constructor(
    private readonly container: HTMLElement,
    private readonly onSelect: (device: DeviceSummary | null) => void,
    private readonly onRemove: (device: DeviceSummary) => void | Promise<void>,
    private readonly onUpdateSelected?: (device: DeviceSummary) => void,
  ) {}

  setSelectedHostname(hostname: string | null): void {
    if (this.selectedHostname === hostname) return;
    this.selectedHostname = hostname;
    this.render();
  }

  setDevices(devices: DeviceSummary[]): void {
    const hadSelection = this.selectedHostname !== null;
    this.devices = devices;
    if (!this.selectedHostname && devices[0]) {
      this.selectedHostname = devices[0].hostname;
      this.render();
      this.onSelect(devices[0]);
      return;
    }
    if (this.selectedHostname) {
      const stillPresent = devices.find((d) => d.hostname === this.selectedHostname);
      if (stillPresent) {
        this.render();
        this.onUpdateSelected?.(stillPresent);
        return;
      }
      if (devices[0]) {
        this.selectedHostname = devices[0].hostname;
        this.render();
        this.onSelect(devices[0]);
        return;
      }
    }
    this.selectedHostname = null;
    this.render();
    if (hadSelection) {
      this.onSelect(null);
    }
  }

  private render(): void {
    this.container.replaceChildren();
    this.container.removeAttribute('aria-busy');
    if (this.devices.length === 0) {
      this.container.append(
        el(
          'div',
          { className: 'list-empty' },
          createDevicesIcon(),
          el('p', { className: 'list-empty-title', text: 'No devices configured' }),
          el('p', {
            className: 'list-empty-hint',
            text: 'Add a device or approve a pending registration from Connections to get started.',
          }),
        ),
      );
      return;
    }

    for (const device of this.devices) {
      const selected = device.hostname === this.selectedHostname ? ' selected' : '';
      const removable = device.transport === 'ssh' ? ' has-remove' : '';

      const meta = [...device.allowedOps, ...device.tags].join(' · ');

      const selectBtn = el(
        'button',
        {
          type: 'button',
          className: 'device-card-select',
          attrs: { 'aria-pressed': String(device.hostname === this.selectedHostname) },
          on: {
            click: () => {
              this.selectedHostname = device.hostname;
              this.render();
              this.onSelect(device);
            },
          },
        },
        el('div', { className: 'device-title', text: device.displayName }),
        el('div', {
          className: 'device-host',
          text:
            device.transport === 'local'
              ? `local (${device.hostname})`
              : `${device.sshUser ?? 'ssh'}@${device.hostname}`,
        }),
        meta ? el('div', { className: 'device-meta', text: meta }) : null,
      );

      let removeBtn: HTMLButtonElement | null = null;
      if (device.transport === 'ssh') {
        removeBtn = el(
          'button',
          {
            type: 'button',
            className: 'btn danger device-card-remove',
            title: `Delete ${device.displayName}`,
            disabled: this.removingHostnames.has(device.hostname),
            attrs: { 'aria-label': `Delete ${device.displayName}` },
            on: {
              click: () => {
                if (this.removingHostnames.has(device.hostname)) return;
                this.removingHostnames.add(device.hostname);
                if (removeBtn) removeBtn.disabled = true;
                void Promise.resolve(this.onRemove(device)).finally(() => {
                  this.removingHostnames.delete(device.hostname);
                  if (removeBtn && removeBtn.isConnected) {
                    removeBtn.disabled = false;
                  }
                });
              },
            },
          },
          createTrashIcon(),
          el('span', { className: 'device-card-remove-label', text: 'Delete' }),
        );
      }

      this.container.append(
        el('div', { className: `device-card${selected}${removable}` }, selectBtn, removeBtn),
      );
    }
  }
}
