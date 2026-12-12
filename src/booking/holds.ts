import { DateTime } from 'luxon';
import { ROOM_BUFFER_MIN, clinicianOffers, getClinician, getService, getSite } from '../catalog.js';
import {
  loadRoomStates,
  ownerWindows,
  pickRoom,
  activeConflicts,
} from '../availability/windows.js';
import { immediate, stmt, type Db } from '../db.js';
import { covers } from '../intervals.js';
import { MINUTE, isAligned, zoneOf } from '../time.js';
import { BookingError } from './errors.js';

export interface Clock {
  now(): number;
}

export const HOLD_TTL_MS = 5 * MINUTE;

export type BookingStatus = 'held' | 'confirmed' | 'cancelled' | 'expired';

export interface Booking {
  id: number;
  siteId: string;
  clinicianId: string;
  serviceId: string;
  roomId: string | null;
  startMs: number;
  endMs: number;
  status: BookingStatus;
  expiresAtMs: number | null;
  patientRef: string | null;
  depositRef: string | null;
  cancelledAtMs: number | null;
  lateCancel: boolean;
}

export interface HoldRequest {
  clinicianId: string;
  serviceId: string;
  startMs: number;
  patientRef?: string | null;
}

interface BookingRow {
  id: number;
  site_id: string;
  clinician_id: string;
  service_id: string;
  start_utc: number;
  end_utc: number;
  status: BookingStatus;
  expires_at: number | null;
  patient_ref: string | null;
  deposit_ref: string | null;
  cancelled_at: number | null;
  late_cancel: number;
}

export function getBooking(db: Db, id: number): Booking | undefined {
  const r = stmt(db, 'SELECT * FROM bookings WHERE id = ?').get(id) as BookingRow | undefined;
  if (!r) return undefined;
  const room = stmt(
    db,
    "SELECT resource_id AS id FROM allocations WHERE booking_id = ? AND resource_type = 'room'",
  ).get(id) as { id: string } | undefined;
  return {
    id: r.id,
    siteId: r.site_id,
    clinicianId: r.clinician_id,
    serviceId: r.service_id,
    roomId: room?.id ?? null,
    startMs: r.start_utc,
    endMs: r.end_utc,
    status: r.status,
    expiresAtMs: r.expires_at,
    patientRef: r.patient_ref,
    depositRef: r.deposit_ref,
    cancelledAtMs: r.cancelled_at,
    lateCancel: r.late_cancel === 1,
  };
}

function requireBooking(db: Db, id: number): Booking {
  const booking = getBooking(db, id);
  if (!booking) throw new BookingError('not-found', `no booking ${id}`);
  return booking;
}

/**
 * Reserves the clinician, and a room for in-person services, for one slot. The overlap checks and
 * the inserts run in a single BEGIN IMMEDIATE transaction, so concurrent callers on any number of
 * connections are serialised by SQLite's write lock: the second one sees the first one's rows.
 */
export function placeHold(db: Db, req: HoldRequest, clock: Clock): Booking {
  const clinician = getClinician(db, req.clinicianId);
  if (!clinician) throw new BookingError('not-found', `no clinician ${req.clinicianId}`);
  const service = getService(db, req.serviceId);
  if (!service) throw new BookingError('not-found', `no service ${req.serviceId}`);
  if (!clinicianOffers(db, clinician.id, service.id)) {
    throw new BookingError('invalid-slot', `${clinician.id} does not offer ${service.id}`);
  }
  const site = getSite(db, clinician.siteId);
  if (!site) throw new BookingError('not-found', `no site ${clinician.siteId}`);

  const startMs = req.startMs;
  const endMs = startMs + service.durationMin * MINUTE;
  if (!isAligned(startMs, site.zone)) {
    throw new BookingError('invalid-slot', 'a slot starts on a local :00, :15, :30 or :45');
  }

  return immediate(db, (): Booking => {
    const now = clock.now();
    if (startMs < now) throw new BookingError('invalid-slot', 'the slot has already started');
    // ownerWindows already looks one local day either side, which covers overnight shifts. The
    // upper bound includes the cleaning buffer so a room booking that starts right after is seen.
    const from = startMs;
    const to = endMs + ROOM_BUFFER_MIN * MINUTE;
    const windows = ownerWindows(db, 'clinician', clinician.id, site.zone, from, to);
    if (!covers(windows, startMs, endMs)) {
      throw new BookingError('invalid-slot', 'the clinician is not working for the whole slot');
    }
    if (activeConflicts(db, 'clinician', clinician.id, startMs, endMs, now).length > 0) {
      throw new BookingError('slot-taken', 'the clinician is already booked for that time');
    }

    let roomId: string | null = null;
    let roomBlockedUntil = endMs;
    if (service.mode === 'in_person') {
      const states = loadRoomStates(db, site.id, site.zone, service, from, to, now);
      const pick = pickRoom(states, startMs, endMs);
      if (!pick.room) {
        if (!pick.anyOpen) throw new BookingError('invalid-slot', 'no suitable room is open');
        throw new BookingError('slot-taken', 'no suitable room is free for that time');
      }
      roomId = pick.room.id;
      roomBlockedUntil = endMs + ROOM_BUFFER_MIN * MINUTE;
    }

    const info = stmt(
      db,
      `INSERT INTO bookings (site_id, clinician_id, service_id, start_utc, end_utc, status,
           expires_at, patient_ref, created_at) VALUES (?,?,?,?,?,'held',?,?,?)`,
    ).run(
      site.id,
      clinician.id,
      service.id,
      startMs,
      endMs,
      now + HOLD_TTL_MS,
      req.patientRef ?? null,
      now,
    );
    const id = Number(info.lastInsertRowid);
    const alloc = stmt(
      db,
      'INSERT INTO allocations (booking_id, resource_type, resource_id, start_utc, end_utc) VALUES (?,?,?,?,?)',
    );
    alloc.run(id, 'clinician', clinician.id, startMs, endMs);
    if (roomId) alloc.run(id, 'room', roomId, startMs, roomBlockedUntil);
    return requireBooking(db, id);
  });
}

/** Throws unless the booking is a hold that has not expired at `nowMs`. */
export function assertConfirmable(booking: Booking, nowMs: number): void {
  if (booking.status === 'expired') throw new BookingError('hold-expired', 'the hold has expired');
  if (booking.status !== 'held') {
    throw new BookingError('not-held', `the booking is already ${booking.status}`);
  }
  if (booking.expiresAtMs !== null && booking.expiresAtMs <= nowMs) {
    throw new BookingError('hold-expired', 'the hold has expired');
  }
}

export interface ConfirmOptions {
  patientRef?: string | null;
  depositRef?: string | null;
}

export function confirmHold(
  db: Db,
  id: number,
  clock: Clock,
  options: ConfirmOptions = {},
): Booking {
  return immediate(db, (): Booking => {
    const booking = requireBooking(db, id);
    assertConfirmable(booking, clock.now());
    stmt(
      db,
      `UPDATE bookings SET status = 'confirmed', expires_at = NULL,
         patient_ref = COALESCE(?, patient_ref), deposit_ref = ? WHERE id = ?`,
    ).run(options.patientRef ?? null, options.depositRef ?? null, id);
    return requireBooking(db, id);
  });
}

/**
 * A cancellation is late when it happens after the same wall-clock time on the previous calendar
 * day in the clinic's zone (24 hours local, which is 23 or 25 elapsed hours across a change).
 */
export function isLateCancel(startMs: number, nowMs: number, zone: string): boolean {
  const cutoff = DateTime.fromMillis(startMs, { zone: zoneOf(zone) })
    .minus({ days: 1 })
    .toMillis();
  return nowMs > cutoff;
}

export function cancelBooking(db: Db, id: number, clock: Clock): Booking {
  return immediate(db, (): Booking => {
    const booking = requireBooking(db, id);
    const now = clock.now();
    const liveHold =
      booking.status === 'held' && booking.expiresAtMs !== null && booking.expiresAtMs > now;
    if (booking.status !== 'confirmed' && !liveHold) {
      throw new BookingError('not-cancellable', `the booking is ${booking.status}`);
    }
    const site = getSite(db, booking.siteId);
    const late =
      booking.status === 'confirmed' && site
        ? isLateCancel(booking.startMs, now, site.zone)
        : false;
    stmt(
      db,
      "UPDATE bookings SET status = 'cancelled', cancelled_at = ?, late_cancel = ? WHERE id = ?",
    ).run(now, late ? 1 : 0, id);
    return requireBooking(db, id);
  });
}

/** Marks holds past their expiry as expired; returns how many were swept. */
export function sweepExpiredHolds(db: Db, clock: Clock): number {
  const info = stmt(
    db,
    "UPDATE bookings SET status = 'expired' WHERE status = 'held' AND expires_at <= ?",
  ).run(clock.now());
  return info.changes;
}
