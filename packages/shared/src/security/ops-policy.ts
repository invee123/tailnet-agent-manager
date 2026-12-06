import { SecurityError } from '../errors.js';
import type { DeviceOp, DeviceSummary } from '../types.js';

export function assertDeviceOpAllowed(
  device: Pick<DeviceSummary, 'hostname' | 'allowedOps'>,
  op: DeviceOp,
): void {
  if (!device.allowedOps.includes(op)) {
    throw new SecurityError(
      'OP_FORBIDDEN',
      `Operation "${op}" is not permitted for device "${device.hostname}"`,
      403,
    );
  }
}
