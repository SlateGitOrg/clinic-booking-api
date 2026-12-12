import { clinicianOffers, getClinician, getService } from '../../src/catalog.js';
import { activeConflicts } from '../../src/availability/windows.js';
import { BookingError } from '../../src/booking/errors.js';
import {
  HOLD_TTL_MS,
  getBooking,
  type Booking,
  type Clock,
  type HoldRequest,
} from '../../src/booking/holds.js';
import type { Db } from '../../src/db.js';
import { MINUTE } from '../../src/time.js';

/**
 * A deliberately naive hold: check for a conflict, await (the real one would await a payment
 * provider or a second query), then insert, with no transaction around the pair. It exists only
 * to show what the transaction in `placeHold` prevents. It checks the clinician only.
 */
export function createNaiveHold(delayMs: number) {
  return async function naiveHold(db: Db, req: HoldRequest, clock: Clock): Promise<Booking> {
    const clinician = getClinician(db, req.clinicianId);
    const service = getService(db, req.serviceId);
    if (!clinician || !service || !clinicianOffers(db, clinician.id, service.id)) {
      throw new BookingError('not-found', 'unknown clinician or service');
    }
    const endMs = req.startMs + service.durationMin * MINUTE;
    const now = clock.now();
    if (activeConflicts(db, 'clinician', clinician.id, req.startMs, endMs, now).length > 0) {
      throw new BookingError('slot-taken', 'the clinician is already booked for that time');
    }
    await new Promise((resolve) => setTimeout(resolve, delayMs));
    const info = db
      .prepare(
        `INSERT INTO bookings (site_id, clinician_id, service_id, start_utc, end_utc, status,
           expires_at, created_at) VALUES (?,?,?,?,?,'held',?,?)`,
      )
      .run(clinician.siteId, clinician.id, service.id, req.startMs, endMs, now + HOLD_TTL_MS, now);
    const id = Number(info.lastInsertRowid);
    db.prepare(
      `INSERT INTO allocations (booking_id, resource_type, resource_id, start_utc, end_utc)
       VALUES (?, 'clinician', ?, ?, ?)`,
    ).run(id, clinician.id, req.startMs, endMs);
    return getBooking(db, id) as Booking;
  };
}
