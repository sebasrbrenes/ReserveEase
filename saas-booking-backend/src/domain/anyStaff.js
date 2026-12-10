// "No preference" bookings: the client picks a service and a time, and the
// server assigns a staff member who is free then.
// Pure functions: no Firestore, no clock. Callers pass the data.

import { computeAvailability, DomainError } from './availability.js';

// staffId the booking form sends when the client has no preference.
export const ANY_STAFF = 'any';

// Active staff members who offer a service, in a stable order.
export const eligibleStaff = (staffList, serviceId) => staffList
  .filter((s) => s.active && s.serviceIds.includes(serviceId))
  .sort((a, b) => a.displayName.localeCompare(b.displayName) || a.id.localeCompare(b.id));

/**
 * Start times at which at least one eligible staff member is free: the union
 * of each one's availability.
 *
 * @param {object} p
 * @param {Array<object>} p.staffList        eligible staff (staffSchema)
 * @param {Map<string, Array>} p.busyByStaff busy intervals of each staff id
 * @returns {{ status: 'open'|'closed'|'outside_window', slots: Array<{startsAt:string, endsAt:string}> }}
 */
export const combinedAvailability = ({ business, service, staffList, localDate, busyByStaff, now }) => {
  if (staffList.length === 0) {
    throw new DomainError('NO_STAFF_FOR_SERVICE', 'No staff member offers this service');
  }
  const byStart = new Map();
  let status = null;
  for (const staff of staffList) {
    const result = computeAvailability({
      business, service, staff, localDate, busy: busyByStaff.get(staff.id) ?? [], now,
    });
    // Closed days and the booking window are business-wide, so every staff
    // member reports the same status.
    status = result.status;
    result.slots.forEach((slot) => byStart.set(slot.startsAt, slot));
  }
  const slots = [...byStart.values()].sort((a, b) => a.startsAt.localeCompare(b.startsAt));
  return { status, slots };
};

/**
 * Picks who takes a "no preference" booking among the staff free at that
 * time: whoever has the fewest confirmed appointments that day, so work is
 * spread out. Ties go to the first in the given order.
 *
 * @param {Array<object>} candidates          free staff, in a stable order
 * @param {Map<string, number>} loadByStaff   confirmed appointments that day
 * @returns {object|null}
 */
export const pickLeastBusy = (candidates, loadByStaff) => candidates.reduce(
  (best, staff) => (best === null || (loadByStaff.get(staff.id) ?? 0) < (loadByStaff.get(best.id) ?? 0) ? staff : best),
  null,
);
