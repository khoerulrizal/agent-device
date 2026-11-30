import { runtimeSlot } from '@agent-device/host-kit/runtime-slots';
import { AppError, type ReasonTable } from '@agent-device/kernel/errors';

const UPLOAD_CAPACITY_REASONS = {
  exceeded: { reason: 'UPLOAD_CAPACITY_EXCEEDED' },
} as const satisfies ReasonTable<'uploads'>;

const MAX_UPLOADS_PER_TENANT = 32;
const MAX_UPLOADS_TOTAL = 256;
const MAX_BYTES_PER_TENANT = 4 * 1024 * 1024 * 1024;
const MAX_BYTES_TOTAL = 16 * 1024 * 1024 * 1024;

type Reservation = { tenantId?: string; bytes: number };
export type UploadCapacityReservation = {
  release: () => void;
  addBytes: (bytes: number) => void;
  setBytes: (bytes: number) => void;
};
const UPLOAD_CAPACITY_SLOT = Symbol('uploadCapacity');
const reservations = () => runtimeSlot(UPLOAD_CAPACITY_SLOT, () => new Set<Reservation>());

/** Reserve staged bytes before creating a staging directory; release after consumption or expiry. */
export function reserveUploadCapacity(
  tenantId: string | undefined,
  bytes: number,
): UploadCapacityReservation {
  const active = reservations();
  let tenantCount = 0;
  let tenantBytes = 0;
  let totalBytes = 0;
  for (const reservation of active) {
    totalBytes += reservation.bytes;
    if (reservation.tenantId === tenantId) {
      tenantCount += 1;
      tenantBytes += reservation.bytes;
    }
  }
  if (
    tenantCount >= MAX_UPLOADS_PER_TENANT ||
    active.size >= MAX_UPLOADS_TOTAL ||
    tenantBytes + bytes > MAX_BYTES_PER_TENANT ||
    totalBytes + bytes > MAX_BYTES_TOTAL
  ) {
    throw new AppError('COMMAND_FAILED', 'Upload capacity exceeded', {
      reason: UPLOAD_CAPACITY_REASONS.exceeded.reason,
      retriable: true,
    });
  }
  const reservation = { tenantId, bytes };
  active.add(reservation);
  const setBytes = (nextBytes: number) => {
    if (!Number.isSafeInteger(nextBytes) || nextBytes < 0) {
      throw new AppError('INVALID_ARGS', 'Invalid staged upload size');
    }
    let occupiedTenantBytes = 0;
    let occupiedTotalBytes = 0;
    for (const current of active) {
      occupiedTotalBytes += current.bytes;
      if (current.tenantId === tenantId) occupiedTenantBytes += current.bytes;
    }
    if (
      occupiedTenantBytes - reservation.bytes + nextBytes > MAX_BYTES_PER_TENANT ||
      occupiedTotalBytes - reservation.bytes + nextBytes > MAX_BYTES_TOTAL
    ) {
      throw new AppError('COMMAND_FAILED', 'Upload capacity exceeded', {
        reason: UPLOAD_CAPACITY_REASONS.exceeded.reason,
        retriable: true,
      });
    }
    reservation.bytes = nextBytes;
  };
  return {
    release: () => {
      active.delete(reservation);
    },
    addBytes: (additionalBytes) => setBytes(reservation.bytes + additionalBytes),
    setBytes,
  };
}
