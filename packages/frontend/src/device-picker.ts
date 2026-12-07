import type { DeviceSummary } from '@tailnet-console/shared';
import { el, makeChip } from './dom.js';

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
    if (this.devices.length === 0) {
      this.container.append(el('div', { className: 'badge muted', text: 'No devices configured' }));
      return;
    }

    for (const device of this.devices) {
      const selected = device.hostname === this.selectedHostname ? ' selected' : '';
      const removable = device.transport === 'ssh' ? ' has-remove' : '';

      const selectBtn = el(
        'button',
        {
          type: 'button',
          className: 'device-card-select',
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
        el(
          'div',
          { className: 'chip-row' },
          makeChip(device.transport),
          ...device.allowedOps.map((op) => makeChip(op, 'chip op')),
          ...device.tags.map((tag) => makeChip(tag)),
        ),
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
