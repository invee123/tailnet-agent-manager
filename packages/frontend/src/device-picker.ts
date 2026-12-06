import type { DeviceSummary } from '@tailnet-console/shared';

const SVG_NS = 'http://www.w3.org/2000/svg';

function createTrashIcon(): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('width', '13');
  svg.setAttribute('height', '13');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.4');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('class', 'device-card-remove-icon');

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
      const empty = document.createElement('div');
      empty.className = 'badge muted';
      empty.textContent = 'No devices configured';
      this.container.appendChild(empty);
      return;
    }

    for (const device of this.devices) {
      const card = document.createElement('div');
      const selected = device.hostname === this.selectedHostname ? ' selected' : '';
      const removable = device.transport === 'ssh' ? ' has-remove' : '';
      card.className = `device-card${selected}${removable}`;

      const selectBtn = document.createElement('button');
      selectBtn.type = 'button';
      selectBtn.className = 'device-card-select';

      const title = document.createElement('div');
      title.className = 'device-title';
      title.textContent = device.displayName;

      const host = document.createElement('div');
      host.className = 'device-host';
      host.textContent =
        device.transport === 'local'
          ? `local (${device.hostname})`
          : `${device.sshUser ?? 'ssh'}@${device.hostname}`;

      const chips = document.createElement('div');
      chips.className = 'chip-row';
      const transportChip = document.createElement('span');
      transportChip.className = 'chip';
      transportChip.textContent = device.transport;
      chips.appendChild(transportChip);
      for (const op of device.allowedOps) {
        const chip = document.createElement('span');
        chip.className = 'chip op';
        chip.textContent = op;
        chips.appendChild(chip);
      }
      for (const tag of device.tags) {
        const chip = document.createElement('span');
        chip.className = 'chip';
        chip.textContent = tag;
        chips.appendChild(chip);
      }

      selectBtn.append(title, host, chips);
      selectBtn.addEventListener('click', () => {
        this.selectedHostname = device.hostname;
        this.render();
        this.onSelect(device);
      });
      card.appendChild(selectBtn);

      if (device.transport === 'ssh') {
        const removeBtn = document.createElement('button');
        removeBtn.type = 'button';
        removeBtn.className = 'btn danger device-card-remove';
        removeBtn.setAttribute('aria-label', `Delete ${device.displayName}`);
        removeBtn.title = `Delete ${device.displayName}`;
        const label = document.createElement('span');
        label.className = 'device-card-remove-label';
        label.textContent = 'Delete';
        removeBtn.append(createTrashIcon(), label);
        removeBtn.disabled = this.removingHostnames.has(device.hostname);
        removeBtn.addEventListener('click', () => {
          if (this.removingHostnames.has(device.hostname)) return;
          this.removingHostnames.add(device.hostname);
          removeBtn.disabled = true;
          void Promise.resolve(this.onRemove(device)).finally(() => {
            this.removingHostnames.delete(device.hostname);
            if (removeBtn.isConnected) {
              removeBtn.disabled = false;
            }
          });
        });
        card.appendChild(removeBtn);
      }

      this.container.appendChild(card);
    }
  }
}
