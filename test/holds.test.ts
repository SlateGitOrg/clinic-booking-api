import { beforeEach, describe, expect, it } from 'vitest';
import { addException } from '../src/availability/rules.js';
import { listSlots } from '../src/availability/slots.js';
import { activeConflicts } from '../src/availability/windows.js';
import { BookingError } from '../src/booking/errors.js';
import {
  HOLD_TTL_MS,
  cancelBooking,
  confirmHold,
  getBooking,
  isLateCancel,
  placeHold,
  sweepExpiredHolds,
} from '../src/booking/holds.js';
import type { Db } from '../src/db.js';
import { HOUR, MINUTE } from '../src/time.js';
import { TestClock, memoryWorld, utc } from './helpers/world.js';

// 2026-03-02 is a Monday in GMT, so local time equals UTC.
const at = (hhmm: string, day = '2026-03-02') => utc(`${day}T${hhmm}:00Z`);

function codeOf(fn: () => unknown): string {
  try {
    fn();
  } catch (err) {
    if (err instanceof BookingError) return err.code;
    throw err;
  }
  return 'no-error';
}

describe('placeHold', () => {
  let db: Db;
  let clock: TestClock;
  beforeEach(() => {
    db = memoryWorld();
    clock = new TestClock();
  });

  it('reserves the clinician and the lowest-id suitable room, with the buffer on the room only', () => {
    const b = placeHold(
      db,
      { clinicianId: 'gp1', serviceId: 'consult30', startMs: at('10:00') },
      clock,
    );
    expect(b).toMatchObject({
      status: 'held',
      roomId: 'r1',
      startMs: at('10:00'),
      endMs: at('10:30'),
    });
    expect(b.expiresAtMs).toBe(clock.now() + HOLD_TTL_MS);
    const rows = db
      .prepare('SELECT resource_type t, resource_id id, end_utc e FROM allocations ORDER BY t')
      .all();
    expect(rows).toEqual([
      { t: 'clinician', id: 'gp1', e: at('10:30') },
      { t: 'room', id: 'r1', e: at('10:40') },
    ]);
  });

  it('a telehealth hold takes no room', () => {
    const b = placeHold(
      db,
      { clinicianId: 'gp1', serviceId: 'tele30', startMs: at('10:00') },
      clock,
    );
    expect(b.roomId).toBeNull();
    expect(db.prepare('SELECT COUNT(*) n FROM allocations').get()).toEqual({ n: 1 });
  });

  it('a room booking ending at 10:00 blocks that room until 10:10, but not another room', () => {
    const first = placeHold(
      db,
      { clinicianId: 'gp1', serviceId: 'consult30', startMs: at('09:30') },
      clock,
    );
    expect(first.roomId).toBe('r1');
    expect(activeConflicts(db, 'room', 'r1', at('10:00'), at('10:10'), clock.now())).toEqual([
      first.id,
    ]);
    expect(activeConflicts(db, 'room', 'r1', at('10:09'), at('10:40'), clock.now())).toEqual([
      first.id,
    ]);
    expect(activeConflicts(db, 'room', 'r1', at('10:10'), at('10:40'), clock.now())).toEqual([]);

    const other = placeHold(
      db,
      { clinicianId: 'gp2', serviceId: 'consult30', startMs: at('10:00') },
      clock,
    );
    expect(other.roomId).toBe('r2');
  });

  it('keeps a room clear for the buffer after a slot that ends just before another booking starts', () => {
    const later = placeHold(
      db,
      { clinicianId: 'gp1', serviceId: 'consult30', startMs: at('13:45') },
      clock,
    );
    const earlier = placeHold(
      db,
      { clinicianId: 'gp2', serviceId: 'consult30', startMs: at('13:15') },
      clock,
    );
    expect([later.roomId, earlier.roomId]).toEqual(['r1', 'r2']);
  });

  it('refuses a slot when every suitable room is still in its cleaning buffer', () => {
    placeHold(db, { clinicianId: 'gp1', serviceId: 'consult30', startMs: at('09:30') }, clock);
    placeHold(db, { clinicianId: 'gp2', serviceId: 'consult30', startMs: at('09:30') }, clock);
    const req = { clinicianId: 'physio1', serviceId: 'consult30', startMs: at('10:00') };
    expect(codeOf(() => placeHold(db, req, clock))).toBe('slot-taken');
    const later = placeHold(db, { ...req, startMs: at('10:15') }, clock);
    expect(later.roomId).toBe('r1');
  });

  it('an assessment needs the large room; a busy large room blocks it', () => {
    const solo = placeHold(
      db,
      { clinicianId: 'physio1', serviceId: 'assess60', startMs: at('11:00') },
      clock,
    );
    expect(solo.roomId).toBe('r2');
    expect(
      codeOf(() =>
        placeHold(db, { clinicianId: 'gp1', serviceId: 'assess60', startMs: at('11:00') }, clock),
      ),
    ).toBe('invalid-slot');
    placeHold(db, { clinicianId: 'gp1', serviceId: 'long60', startMs: at('13:00') }, clock);
    placeHold(db, { clinicianId: 'gp2', serviceId: 'long60', startMs: at('13:00') }, clock);
    expect(
      codeOf(() =>
        placeHold(
          db,
          { clinicianId: 'physio1', serviceId: 'assess60', startMs: at('13:00') },
          clock,
        ),
      ),
    ).toBe('slot-taken');
  });

  it('skips a room under maintenance', () => {
    addException(db, {
      ownerType: 'room',
      ownerId: 'r1',
      date: '2026-03-02',
      start: '00:00',
      end: '24:00',
      reason: 'maintenance',
    });
    const b = placeHold(
      db,
      { clinicianId: 'gp1', serviceId: 'consult30', startMs: at('10:00') },
      clock,
    );
    expect(b.roomId).toBe('r2');
  });

  it.each([
    ['a start that is not a quarter hour', 'gp1', 'consult30', '10:10', 'invalid-slot'],
    ['a start before the shift', 'gp1', 'consult30', '07:30', 'invalid-slot'],
    ['a slot running past the end of the shift', 'gp1', 'consult30', '17:45', 'invalid-slot'],
    ['a service the clinician does not offer', 'physio1', 'tele30', '10:00', 'invalid-slot'],
    ['an unknown clinician', 'nobody', 'consult30', '10:00', 'not-found'],
    ['an unknown service', 'gp1', 'nothing', '10:00', 'not-found'],
  ])('rejects %s', (_label, clinicianId, serviceId, hhmm, code) => {
    expect(codeOf(() => placeHold(db, { clinicianId, serviceId, startMs: at(hhmm) }, clock))).toBe(
      code,
    );
  });

  it('rejects a slot that has already started', () => {
    clock.ms = at('10:00');
    expect(
      codeOf(() =>
        placeHold(db, { clinicianId: 'gp1', serviceId: 'consult30', startMs: at('09:45') }, clock),
      ),
    ).toBe('invalid-slot');
  });

  it('writes nothing when a hold is refused', () => {
    placeHold(db, { clinicianId: 'gp1', serviceId: 'consult30', startMs: at('10:00') }, clock);
    codeOf(() =>
      placeHold(db, { clinicianId: 'gp1', serviceId: 'consult30', startMs: at('10:15') }, clock),
    );
    expect(db.prepare('SELECT COUNT(*) n FROM bookings').get()).toEqual({ n: 1 });
    expect(db.prepare('SELECT COUNT(*) n FROM allocations').get()).toEqual({ n: 2 });
  });
});

describe('expiry, confirm and cancel', () => {
  let db: Db;
  let clock: TestClock;
  const slotQuery = {
    siteId: 'lon',
    serviceId: 'consult30',
    clinicianId: 'gp1',
    fromMs: at('10:00'),
    toMs: at('10:15'),
  };
  beforeEach(() => {
    db = memoryWorld();
    clock = new TestClock();
  });

  it('a hold expires at +5 min +1 s, its slot reappears, and confirming it returns hold-expired', () => {
    const hold = placeHold(
      db,
      { clinicianId: 'gp1', serviceId: 'consult30', startMs: at('10:00') },
      clock,
    );
    expect(listSlots(db, slotQuery, clock.now())).toHaveLength(0);

    clock.advance(5 * MINUTE - 1000);
    expect(listSlots(db, slotQuery, clock.now())).toHaveLength(0);

    clock.advance(2000);
    expect(listSlots(db, slotQuery, clock.now())).toHaveLength(1);
    expect(codeOf(() => confirmHold(db, hold.id, clock))).toBe('hold-expired');
    expect(getBooking(db, hold.id)?.status).toBe('held');
  });

  it('a hold is expired exactly at its expiry instant', () => {
    const hold = placeHold(
      db,
      { clinicianId: 'gp1', serviceId: 'consult30', startMs: at('10:00') },
      clock,
    );
    clock.advance(HOLD_TTL_MS);
    expect(codeOf(() => confirmHold(db, hold.id, clock))).toBe('hold-expired');
  });

  it('the sweep marks expired holds and leaves confirmed bookings alone', () => {
    const a = placeHold(
      db,
      { clinicianId: 'gp1', serviceId: 'consult30', startMs: at('10:00') },
      clock,
    );
    const b = placeHold(
      db,
      { clinicianId: 'gp1', serviceId: 'consult30', startMs: at('11:00') },
      clock,
    );
    confirmHold(db, b.id, clock);
    clock.advance(6 * MINUTE);
    expect(sweepExpiredHolds(db, clock)).toBe(1);
    expect(getBooking(db, a.id)?.status).toBe('expired');
    expect(getBooking(db, b.id)?.status).toBe('confirmed');
    expect(sweepExpiredHolds(db, clock)).toBe(0);
    expect(codeOf(() => confirmHold(db, a.id, clock))).toBe('hold-expired');
  });

  it('confirm keeps the slot reserved forever and cannot be repeated', () => {
    const hold = placeHold(
      db,
      { clinicianId: 'gp1', serviceId: 'consult30', startMs: at('10:00') },
      clock,
    );
    const confirmed = confirmHold(db, hold.id, clock, { patientRef: 'p-1', depositRef: 'dep-1' });
    expect(confirmed).toMatchObject({ status: 'confirmed', expiresAtMs: null, patientRef: 'p-1' });
    clock.advance(10 * HOUR);
    expect(listSlots(db, slotQuery, clock.now())).toHaveLength(0);
    expect(codeOf(() => confirmHold(db, hold.id, clock))).toBe('not-held');
    expect(codeOf(() => confirmHold(db, 9999, clock))).toBe('not-found');
  });

  it('cancelling frees the clinician and the room immediately', () => {
    const hold = placeHold(
      db,
      { clinicianId: 'gp1', serviceId: 'consult30', startMs: at('10:00') },
      clock,
    );
    confirmHold(db, hold.id, clock);
    cancelBooking(db, hold.id, clock);
    expect(listSlots(db, slotQuery, clock.now())).toHaveLength(1);
    expect(activeConflicts(db, 'room', 'r1', at('10:00'), at('10:40'), clock.now())).toEqual([]);
    expect(codeOf(() => cancelBooking(db, hold.id, clock))).toBe('not-cancellable');
  });

  it('flags a cancellation 23 h before the start as late and 25 h before as on time', () => {
    const hold = placeHold(
      db,
      { clinicianId: 'gp1', serviceId: 'consult30', startMs: at('10:00', '2026-03-04') },
      clock,
    );
    confirmHold(db, hold.id, clock);
    clock.ms = at('10:00', '2026-03-04') - 23 * HOUR;
    expect(cancelBooking(db, hold.id, clock).lateCancel).toBe(true);

    const other = placeHold(
      db,
      { clinicianId: 'gp1', serviceId: 'consult30', startMs: at('10:00', '2026-03-05') },
      clock,
    );
    confirmHold(db, other.id, clock);
    clock.ms = at('10:00', '2026-03-05') - 25 * HOUR;
    expect(cancelBooking(db, other.id, clock).lateCancel).toBe(false);
  });

  it('cancelling an unconfirmed hold is never late and an expired hold cannot be cancelled', () => {
    const live = placeHold(
      db,
      { clinicianId: 'gp1', serviceId: 'consult30', startMs: at('10:00') },
      clock,
    );
    clock.ms = at('10:00') - HOUR;
    const hold = placeHold(
      db,
      { clinicianId: 'gp2', serviceId: 'consult30', startMs: at('10:30') },
      clock,
    );
    expect(cancelBooking(db, hold.id, clock)).toMatchObject({
      status: 'cancelled',
      lateCancel: false,
    });
    expect(codeOf(() => cancelBooking(db, live.id, clock))).toBe('not-cancellable');
  });

  it('measures "24 h local" in calendar days across a clock change', () => {
    // Sunday 2026-03-29 09:00 BST is 08:00Z; the same wall time the day before is 09:00Z.
    const start = utc('2026-03-29T08:00:00Z');
    expect(isLateCancel(start, utc('2026-03-28T08:59:00Z'), 'Europe/London')).toBe(false);
    expect(isLateCancel(start, utc('2026-03-28T09:01:00Z'), 'Europe/London')).toBe(true);
  });
});
