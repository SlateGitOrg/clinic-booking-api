import type { Db } from '../../src/db.js';

function active(alias: string, now: number): string {
  return `(${alias}.status = 'confirmed' OR (${alias}.status = 'held' AND ${alias}.expires_at > ${now}))`;
}

/** Pairs of active allocations that overlap on one resource; the booking invariant says there are none. */
export function overlappingPairs(db: Db, now: number): unknown[] {
  return db
    .prepare(
      `SELECT a.resource_type t, a.resource_id r, a.booking_id x, c.booking_id y
       FROM allocations a
       JOIN bookings ba ON ba.id = a.booking_id
       JOIN allocations c ON c.resource_type = a.resource_type AND c.resource_id = a.resource_id
         AND c.booking_id > a.booking_id AND c.start_utc < a.end_utc AND a.start_utc < c.end_utc
       JOIN bookings bc ON bc.id = c.booking_id
       WHERE ${active('ba', now)} AND ${active('bc', now)}`,
    )
    .all();
}
