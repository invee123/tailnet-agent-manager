import './styles/intake.css';
import type { DeviceSummary, PendingDeviceRegistration } from '@tailnet-console/shared';
import { getHubSshPublicKey } from './api.js';
import { el } from './dom.js';
import { createEnrollmentSnippetsSection } from './enrollment-snippets.js';
import { IntakeDeviceForm } from './intake-device-form.js';
import { IntakePendingList } from './intake-pending-list.js';

export class DeviceIntakeView {
  private readonly pendingList: IntakePendingList;
  private readonly deviceForm: IntakeDeviceForm;

  constructor(
    container: HTMLElement,
    onError: (message: string) => void,
    onInventoryChanged: () => Promise<void>,
  ) {
    container.classList.add('enroll-panel');

    this.pendingList = new IntakePendingList(onError, onInventoryChanged);
    this.deviceForm = new IntakeDeviceForm(onError, onInventoryChanged);

    const snippetsSection = createEnrollmentSnippetsSection(window.location.origin);
    void getHubSshPublicKey()
      .then((info) => snippetsSection.updateHubKey(info))
      .catch(() => snippetsSection.showHubKeyUnavailable());

    const scriptSection = el(
      'section',
      { className: 'card-section' },
      el('h3', { text: 'Enroll a Remote Device' }),
      el('p', {
        className: 'muted-text',
        text: 'Run one of these on any remote Linux, macOS, or Windows node connected to your tailnet. Tailscale WhoIs automatically verifies its identity.',
      }),
      snippetsSection.element,
    );

    container.append(this.pendingList.element, scriptSection, this.deviceForm.element);
  }

  setState(devices: DeviceSummary[], registrations: PendingDeviceRegistration[]): void {
    this.pendingList.render(registrations);
    this.deviceForm.setState(devices, registrations);
  }

  startNewDevice(): void {
    this.deviceForm.startNewDevice();
  }
}
