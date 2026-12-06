import type { DeviceSummary } from '@tailnet-console/shared';

export class DevicePicker {
  private selectedHostname: string | null = null;
  private devices: DeviceSummary[] = [];

  constructor(
    private readonly container: HTMLElement,
    private readonly onSelect: (device: DeviceSummary) => void,
    private readonly onRemove: (device: DeviceSummary) => void,
  ) {}

  setDevices(devices: DeviceSummary[]): void {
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
        removeBtn.className = 'btn small danger device-card-remove';
        removeBtn.textContent = 'Remove';
        removeBtn.setAttribute('aria-label', `Remove ${device.displayName}`);
        removeBtn.addEventListener('click', () => this.onRemove(device));
        card.appendChild(removeBtn);
      }

      this.container.appendChild(card);
    }
  }
}
