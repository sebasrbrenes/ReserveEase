// "No preference" bookings against the Firestore emulator (npm run test:backend at the repo root).
import crypto from 'crypto';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { localDateOf, shiftLocalDate, zonedToUtc } from '../src/domain/time.js';

process.env.BOOKING_RATE_MAX = '1000';

const hasEmulator = Boolean(process.env.FIRESTORE_EMULATOR_HOST);
const TZ = 'America/Costa_Rica';
const DAYS = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'];

describe.skipIf(!hasEmulator)('"No preference" staff (staffId=any)', () => {
  let app;
  let db;
  const date = shiftLocalDate(localDateOf(Date.now(), TZ), 7);
  const local = (hhmm) => {
    const [h, m] = hhmm.split(':').map(Number);
    return new Date(zonedToUtc(date, h * 60 + m, TZ)).toISOString();
  };
  const NAMES = ['avail', 'load', 'full', 'race', 'off'];

  const makeBusiness = async (n, { anyStaffOption } = {}) => {
    const id = `biz-any-${n}`;
    const base = db.doc(`businesses/${id}`);
    await base.set({
      id, ownerUid: `owner-${id}`, name: id, slug: `any-${n}`, timezone: TZ, currency: 'CRC', status: 'published',
      bookingPolicy: { confirmationMode: 'automatic', slotStepMinutes: 30, minNoticeMinutes: 60, maxAdvanceDays: 60, cancellationNoticeMinutes: 120 },
      weeklySchedule: Object.fromEntries(DAYS.map((d) => [d, [{ start: '09:00', end: '11:00' }]])),
      ...(anyStaffOption === undefined ? {} : { anyStaffOption }),
      schemaVersion: 2,
    });
    await base.collection('services').doc('svc-30').set({ id: 'svc-30', name: 'Corte', durationMinutes: 30, priceMinor: 600000, currency: 'CRC', active: true });
    await base.collection('staff').doc('ana').set({ id: 'ana', displayName: 'Ana', active: true, serviceIds: ['svc-30'] });
    await base.collection('staff').doc('luis').set({ id: 'luis', displayName: 'Luis', active: true, serviceIds: ['svc-30'] });
    await base.collection('staff').doc('old').set({ id: 'old', displayName: 'Aaron', active: false, serviceIds: ['svc-30'] });
    await db.doc(`publicBusinesses/any-${n}`).set({
      businessId: id, slug: `any-${n}`, name: id, timezone: TZ, currency: 'CRC', status: 'published', services: [], staff: [],
    });
    return base;
  };

  const body = (startsAt, i = 0) => ({
    serviceId: 'svc-30',
    staffId: 'any',
    startsAt,
    client: { name: `Cliente ${i}`, email: `c${i}@example.com`, phoneE164: null },
    privacyNoticeVersion: 'demo-v1',
  });
  const post = (n, payload) => request(app)
    .post(`/api/v1/public/businesses/any-${n}/bookings`)
    .set('Idempotency-Key', crypto.randomUUID())
    .send(payload);
  const slotsOf = async (n) => (await request(app)
    .get(`/api/v1/public/businesses/any-${n}/availability?${new URLSearchParams({ serviceId: 'svc-30', staffId: 'any', date })}`)).body;

  beforeAll(async () => {
    ({ default: app } = await import('../app.js'));
    ({ db } = await import('../config/firebase.js'));
    await Promise.all(NAMES.map((n) => makeBusiness(n, n === 'off' ? { anyStaffOption: false } : {})));
  });

  afterAll(async () => {
    for (const n of NAMES) {
      await db.recursiveDelete(db.doc(`businesses/biz-any-${n}`));
      await db.doc(`publicBusinesses/any-${n}`).delete();
    }
    const jobs = await db.collection('notificationJobs').where('businessId', '>=', 'biz-any-').where('businessId', '<', 'biz-any.').get();
    await Promise.all(jobs.docs.map((d) => d.ref.delete()));
  });

  it('offers a time while at least one staff member is free', async () => {
    const base = db.doc('businesses/biz-any-avail');
    await base.collection('appointments').doc('a1').set({
      staffId: 'ana', localDate: date, status: 'confirmed', occupiedFrom: new Date(local('09:00')), occupiedUntil: new Date(local('09:30')),
    });
    await base.collection('appointments').doc('l1').set({
      staffId: 'luis', localDate: date, status: 'confirmed', occupiedFrom: new Date(local('09:00')), occupiedUntil: new Date(local('10:00')),
    });
    const res = await slotsOf('avail');
    expect(res.data).toMatchObject({ staffId: 'any', status: 'open' });
    expect(res.data.slots.map((s) => s.startsAt)).toEqual(['09:30', '10:00', '10:30'].map(local));
  });

  it('assigns the free staff member with the fewest appointments that day', async () => {
    const first = await post('load', body(local('09:00'), 1));
    expect(first.status).toBe(201);
    expect(first.body.data).toMatchObject({ staffId: 'ana', staffName: 'Ana' }); // tie: first by name
    const second = await post('load', body(local('10:00'), 2));
    expect(second.body.data).toMatchObject({ staffId: 'luis', staffName: 'Luis' });
    const apt = (await db.doc(`businesses/biz-any-load/appointments/${second.body.data.bookingReference}`).get()).data();
    expect(apt).toMatchObject({ staffId: 'luis', staffSnapshot: { displayName: 'Luis' }, staffAssigned: true });
  });

  it('gives the slot to whoever is still free, and refuses once everyone is taken', async () => {
    const a = await post('full', body(local('09:30'), 1));
    const b = await post('full', body(local('09:30'), 2));
    const c = await post('full', body(local('09:30'), 3));
    expect([a.status, b.status, c.status]).toEqual([201, 201, 409]);
    expect(new Set([a.body.data.staffId, b.body.data.staffId])).toEqual(new Set(['ana', 'luis']));
    expect(c.body.error.code).toBe('SLOT_UNAVAILABLE');
  });

  it('never double-books when requests for the same time race', async () => {
    const responses = await Promise.all(Array.from({ length: 6 }, (_, i) => post('race', body(local('10:30'), i))));
    const created = responses.filter((r) => r.status === 201);
    expect(created).toHaveLength(2);
    expect(new Set(created.map((r) => r.body.data.staffId))).toEqual(new Set(['ana', 'luis']));
    expect(responses.filter((r) => r.status === 409)).toHaveLength(4);
  });

  it('is refused when the business turned the option off', async () => {
    const res = await post('off', body(local('09:00')));
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('ANY_STAFF_DISABLED');
    const slots = await slotsOf('off');
    expect(slots.error.code).toBe('ANY_STAFF_DISABLED');
  });
});
