// Atomic booking creation (master document, sections 12.3 and 12.4).
//
// Exclusion: every booking holds one lock document per 5-minute block of the
// staff member's occupied interval (buffers included). Locks and the
// appointment are written in the same transaction, after reading every lock,
// so two requests for overlapping intervals cannot both commit.
//
// Idempotency: the Idempotency-Key header is stored (hashed) with a hash of
// the request. A retry with the same key and body returns the stored result;
// the same key with another body is rejected.
//
// The transaction callback may run more than once, so it has no external
// side effects: notifications are only queued as outbox documents.

import crypto from 'crypto';
import { FieldValue, Timestamp } from 'firebase-admin/firestore';
import { computeAvailability, DomainError, occupancyOf } from './availability.js';
import { ANY_STAFF, eligibleStaff, pickLeastBusy } from './anyStaff.js';
import { businessSchema, SCHEMA_VERSION, serviceSchema, staffSchema } from './schemas.js';
import { localDateOf, MINUTE } from './time.js';
import { queueNotifications } from '../notifications/jobs.js';
import { managePathFor, newManageKey } from './manageLink.js';
import { consentEvidence, SMS_CONSENT_VERSION } from '../messaging/smsConsent.js';

const BLOCK_MS = 5 * MINUTE;
const IDEMPOTENCY_TTL_MS = 7 * 24 * 60 * MINUTE;

const sha256 = (value) => crypto.createHash('sha256').update(value).digest('hex');

// Stable JSON: keys sorted, so the same intent always hashes the same way.
const canonical = (value) => {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value);
};

export const lockIdsFor = (staffId, occupied) => {
  const ids = [];
  for (let t = occupied.from; t < occupied.until; t += BLOCK_MS) ids.push(`${staffId}_${t}`);
  return ids;
};

const toMs = (value) => (typeof value?.toMillis === 'function' ? value.toMillis() : Date.parse(value));

// Schedule exceptions (closures, blocks) of a local date, for every staff member.
const readAllExceptions = async (tx, base, localDate) => {
  const snap = await tx.get(base.collection('scheduleExceptions').where('localDate', '==', localDate));
  return snap.docs.map((doc) => doc.data());
};

const exceptionsFor = (exceptions, staffId) => exceptions
  .filter((e) => e.staffId == null || e.staffId === staffId)
  .map((e) => ({ from: toMs(e.from), until: toMs(e.until) }));

// Schedule exceptions (closures, blocks) of a local date that apply to a staff member.
export const readExceptions = async (tx, base, localDate, staffId) => (
  exceptionsFor(await readAllExceptions(tx, base, localDate), staffId)
);

const parseSnap = (schema, snap, code, message) => {
  if (!snap.exists) throw new DomainError(code, message);
  return schema.parse(snap.data());
};

// Whether a start time is one the availability rules offer for a staff member,
// ignoring other bookings (the slot locks cover those).
const offers = ({ business, service, staff, localDate, busy, now, startsAtMs }) => computeAvailability({
  business, service, staff, localDate, busy, now,
}).slots.some((s) => Date.parse(s.startsAt) === startsAtMs);

const lockRefsFor = (base, staffId, occupied) => lockIdsFor(staffId, occupied)
  .map((id) => base.collection('slotLocks').doc(id));

// The staff member the client chose, checked against the schedule and the locks.
const chosenStaff = async (tx, base, { business, service, staffId, localDate, startsAtMs, occupied, now }) => {
  const staffSnap = await tx.get(base.collection('staff').doc(staffId));
  const staff = parseSnap(staffSchema, staffSnap, 'STAFF_NOT_FOUND', 'Staff member not found');
  const busy = await readExceptions(tx, base, localDate, staff.id);
  if (!offers({ business, service, staff, localDate, busy, now, startsAtMs })) {
    throw new DomainError('SLOT_NOT_OFFERED', 'This start time is not offered for the service');
  }
  const lockRefs = lockRefsFor(base, staff.id, occupied);
  const lockSnaps = await tx.getAll(...lockRefs);
  if (lockSnaps.some((snap) => snap.exists)) {
    throw new DomainError('SLOT_UNAVAILABLE', 'This time was just taken. Choose another option.');
  }
  return { staff, lockRefs };
};

// "No preference": among the staff who offer the service and are free at
// that time, the one with the fewest confirmed appointments that day.
const assignedStaff = async (tx, base, { business, service, localDate, startsAtMs, occupied, now }) => {
  if (!business.anyStaffOption) {
    throw new DomainError('ANY_STAFF_DISABLED', 'Choose a staff member for this booking');
  }
  const staffSnap = await tx.get(base.collection('staff').where('serviceIds', 'array-contains', service.id));
  const staffList = eligibleStaff(staffSnap.docs.map((doc) => staffSchema.parse(doc.data())), service.id);
  if (staffList.length === 0) throw new DomainError('NO_STAFF_FOR_SERVICE', 'No staff member offers this service');

  const exceptions = await readAllExceptions(tx, base, localDate);
  const offered = staffList.filter((staff) => offers({
    business, service, staff, localDate, busy: exceptionsFor(exceptions, staff.id), now, startsAtMs,
  }));
  if (offered.length === 0) throw new DomainError('SLOT_NOT_OFFERED', 'This start time is not offered for the service');

  const refsByStaff = offered.map((staff) => lockRefsFor(base, staff.id, occupied));
  const lockSnaps = await tx.getAll(...refsByStaff.flat());
  let index = 0;
  const free = [];
  offered.forEach((staff, i) => {
    const snaps = lockSnaps.slice(index, index + refsByStaff[i].length);
    index += refsByStaff[i].length;
    if (!snaps.some((snap) => snap.exists)) free.push({ staff, lockRefs: refsByStaff[i] });
  });
  if (free.length === 0) throw new DomainError('SLOT_UNAVAILABLE', 'This time was just taken. Choose another option.');

  const daySnap = await tx.get(base.collection('appointments').where('localDate', '==', localDate));
  const load = new Map();
  daySnap.docs.map((doc) => doc.data()).filter((a) => a.status === 'confirmed')
    .forEach((a) => load.set(a.staffId, (load.get(a.staffId) ?? 0) + 1));
  const staff = pickLeastBusy(free.map((f) => f.staff), load);
  return free.find((f) => f.staff.id === staff.id);
};

/**
 * @param {FirebaseFirestore.Firestore} db
 * @param {object} p
 * @param {string} p.businessId
 * @param {object} p.command        parsed publicBookingRequestSchema
 * @param {string} p.idempotencyKey value of the Idempotency-Key header
 * @param {'public'|'admin'} [p.source]
 * @param {() => number} [p.clock]  server clock, injectable for tests
 * @returns {Promise<{ created: boolean, result: object }>}
 */
export const createBooking = async (db, {
  businessId, command, idempotencyKey, source = 'public', clock = Date.now, requestContext = {},
}) => {
  const base = db.doc(`businesses/${businessId}`);
  const keyRef = base.collection('idempotency').doc(sha256(`createBooking:${idempotencyKey}`));
  const intentHash = sha256(canonical(command));
  // Generated once, outside the callback, so retries reuse the same id.
  const appointmentRef = base.collection('appointments').doc();
  const manageKey = newManageKey();

  return db.runTransaction(async (tx) => {
    // Reads first: Firestore transactions require all reads before writes.
    const keySnap = await tx.get(keyRef);
    if (keySnap.exists) {
      const stored = keySnap.data();
      if (stored.intentHash !== intentHash) {
        throw new DomainError('IDEMPOTENCY_KEY_REUSED', 'This Idempotency-Key was used for a different request');
      }
      return { created: false, result: stored.result };
    }

    const [businessSnap, serviceSnap] = await tx.getAll(
      base,
      base.collection('services').doc(command.serviceId),
    );
    const business = parseSnap(businessSchema, businessSnap, 'BUSINESS_NOT_FOUND', 'Business not found');
    const service = parseSnap(serviceSchema, serviceSnap, 'SERVICE_NOT_FOUND', 'Service not found');
    if (business.status !== 'published') throw new DomainError('BUSINESS_NOT_FOUND', 'Business not found');

    // SMS consent counts only with a number and the consent text currently shown.
    const smsConsent = Boolean(command.smsConsent && command.client.phoneE164);
    if (smsConsent && command.smsConsentVersion !== SMS_CONSENT_VERSION) {
      throw new DomainError('CONSENT_TEXT_OUTDATED', 'The SMS consent text changed. Reload the page and try again.');
    }

    const startsAtMs = Date.parse(command.startsAt);
    const localDate = localDateOf(startsAtMs, business.timezone);
    const occupied = occupancyOf(service, startsAtMs);

    // Schedule, grid, closing time, notice and horizon: the start must be one
    // the availability rules would offer, and its slot locks must be free.
    const context = { business, service, localDate, startsAtMs, occupied, now: clock() };
    const { staff, lockRefs } = command.staffId === ANY_STAFF
      ? await assignedStaff(tx, base, context)
      : await chosenStaff(tx, base, { ...context, staffId: command.staffId });

    // Writes
    const endsAtMs = startsAtMs + service.durationMinutes * MINUTE;
    const now = FieldValue.serverTimestamp();
    tx.create(appointmentRef, {
      id: appointmentRef.id,
      businessId,
      staffId: staff.id,
      serviceId: service.id,
      startsAt: Timestamp.fromMillis(startsAtMs),
      endsAt: Timestamp.fromMillis(endsAtMs),
      occupiedFrom: Timestamp.fromMillis(occupied.from),
      occupiedUntil: Timestamp.fromMillis(occupied.until),
      businessTimezone: business.timezone,
      localDate,
      status: 'confirmed',
      source,
      // Whether the server picked the staff member (the client had no preference).
      staffAssigned: command.staffId === ANY_STAFF,
      client: command.client,
      serviceSnapshot: {
        name: service.name,
        durationMinutes: service.durationMinutes,
        bufferBeforeMinutes: service.bufferBeforeMinutes,
        bufferAfterMinutes: service.bufferAfterMinutes,
        priceMinor: service.priceMinor,
        currency: service.currency,
      },
      staffSnapshot: { displayName: staff.displayName },
      notes: command.notes,
      privacyNoticeVersion: command.privacyNoticeVersion,
      smsConsent,
      smsConsentEvidence: smsConsent
        ? consentEvidence({
          businessName: business.name, language: business.language, phoneE164: command.client.phoneE164,
          ip: requestContext.ip, userAgent: requestContext.userAgent, version: command.smsConsentVersion,
          nowIso: new Date(clock()).toISOString(),
        })
        : null,
      manageKey,
      version: 1,
      // Version whose notifications are current; contact or note edits keep it.
      notificationVersion: 1,
      notification: { template: 'confirmation_email', status: 'queued', lastErrorCode: null, updatedAt: now },
      schemaVersion: SCHEMA_VERSION,
      createdAt: now,
      updatedAt: now,
    });
    lockRefs.forEach((ref) => tx.create(ref, { appointmentId: appointmentRef.id, staffId: staff.id, createdAt: now }));
    queueNotifications(tx, db, {
      businessId,
      appointmentId: appointmentRef.id,
      version: 1,
      template: 'confirmation_email',
      startsAtMs,
      nowMs: clock(),
      smsReminder: smsConsent ? { timeZone: business.timezone } : null,
    });
    tx.create(base.collection('auditEvents').doc(), {
      type: 'appointment.created',
      appointmentId: appointmentRef.id,
      source,
      at: now,
    });

    const result = {
      bookingReference: appointmentRef.id,
      status: 'confirmed',
      startsAt: new Date(startsAtMs).toISOString(),
      endsAt: new Date(endsAtMs).toISOString(),
      timezone: business.timezone,
      notificationStatus: 'queued',
      staffId: staff.id,
      staffName: staff.displayName,
      managePath: managePathFor({ businessId, id: appointmentRef.id, manageKey }),
    };
    tx.create(keyRef, {
      intentHash,
      result,
      createdAt: now,
      expiresAt: Timestamp.fromMillis(clock() + IDEMPOTENCY_TTL_MS),
    });
    return { created: true, result };
  }, { maxAttempts: 10 });
};
