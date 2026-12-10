import { describe, expect, it } from 'vitest';
import { combinedAvailability, eligibleStaff, pickLeastBusy } from '../src/domain/anyStaff.js';
import { localDateOf, shiftLocalDate, zonedToUtc } from '../src/domain/time.js';

const TZ = 'America/Costa_Rica';
const now = Date.now();
const date = shiftLocalDate(localDateOf(now, TZ), 7);
const at = (hhmm) => {
  const [h, m] = hhmm.split(':').map(Number);
  return zonedToUtc(date, h * 60 + m, TZ);
};
const iso = (hhmm) => new Date(at(hhmm)).toISOString();

const business = {
  timezone: TZ,
  bookingPolicy: { slotStepMinutes: 30, minNoticeMinutes: 60, maxAdvanceDays: 60 },
  weeklySchedule: Object.fromEntries(
    ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'].map((d) => [d, [{ start: '09:00', end: '11:00' }]])
  ),
};
const service = { id: 'svc', active: true, durationMinutes: 30, bufferBeforeMinutes: 0, bufferAfterMinutes: 0 };
const staff = (id, displayName, serviceIds = ['svc'], active = true) => ({ id, displayName, serviceIds, active });

describe('eligibleStaff', () => {
  it('keeps active staff who offer the service, sorted by name', () => {
    const list = [staff('z', 'Zoe'), staff('a', 'Ana'), staff('off', 'Off', ['svc'], false), staff('x', 'Xavi', ['other'])];
    expect(eligibleStaff(list, 'svc').map((s) => s.id)).toEqual(['a', 'z']);
  });
});

describe('combinedAvailability', () => {
  it('offers a time when at least one staff member is free', () => {
    const busyByStaff = new Map([
      ['ana', [{ from: at('09:00'), until: at('10:00') }]],
      ['luis', [{ from: at('09:30'), until: at('10:30') }]],
    ]);
    const { status, slots } = combinedAvailability({
      business, service, staffList: [staff('ana', 'Ana'), staff('luis', 'Luis')], localDate: date, busyByStaff, now,
    });
    expect(status).toBe('open');
    expect(slots.map((s) => s.startsAt)).toEqual(['09:00', '10:00', '10:30'].map(iso));
  });

  it('fails when nobody offers the service', () => {
    expect(() => combinedAvailability({ business, service, staffList: [], localDate: date, busyByStaff: new Map(), now }))
      .toThrow(expect.objectContaining({ code: 'NO_STAFF_FOR_SERVICE' }));
  });
});

describe('pickLeastBusy', () => {
  const ana = staff('ana', 'Ana');
  const luis = staff('luis', 'Luis');
  it('picks whoever has the fewest appointments that day', () => {
    expect(pickLeastBusy([ana, luis], new Map([['ana', 3], ['luis', 1]]))).toBe(luis);
  });
  it('breaks ties by the given order', () => {
    expect(pickLeastBusy([ana, luis], new Map())).toBe(ana);
  });
  it('returns null without candidates', () => {
    expect(pickLeastBusy([], new Map())).toBeNull();
  });
});
