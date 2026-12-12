import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { listSlots } from '../src/availability/slots.js';
import { BookingError } from '../src/booking/errors.js';
import { cancelBooking, confirmHold, placeHold, sweepExpiredHolds } from '../src/booking/holds.js';
import { MINUTE } from '../src/time.js';
import { overlappingPairs } from './helpers/invariants.js';
import { TestClock, memoryWorld } from './helpers/world.js';

type Op =
  | { kind: 'hold'; clinician: number; service: number; day: number; quarter: number }
  | { kind: 'confirm'; pick: number }
  | { kind: 'cancel'; pick: number }
  | { kind: 'advance'; minutes: number }
  | { kind: 'sweep' };

const CLINICIANS = ['gp1', 'gp2', 'physio1'];
const SITES = ['lon', 'nyc', 'ops'];
const SERVICES = ['consult30', 'long60', 'assess60', 'tele30'];

const opArb: fc.Arbitrary<Op> = fc.oneof(
  {
    weight: 6,
    arbitrary: fc.record({
      kind: fc.constant('hold' as const),
      clinician: fc.nat(2),
      service: fc.nat(3),
      day: fc.nat(2),
      quarter: fc.nat(39),
    }),
  },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant('confirm' as const), pick: fc.nat(50) }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant('cancel' as const), pick: fc.nat(50) }) },
  {
    weight: 2,
    arbitrary: fc.record({ kind: fc.constant('advance' as const), minutes: fc.nat(12) }),
  },
  { weight: 1, arbitrary: fc.constant({ kind: 'sweep' as const }) },
);

function attempt<T>(fn: () => T): T | undefined {
  try {
    return fn();
  } catch (err) {
    if (err instanceof BookingError) return undefined;
    throw err;
  }
}

describe('booking invariants over random operation sequences', () => {
  it('no two active allocations overlap on any resource, and every offered slot can be held (300 runs)', () => {
    fc.assert(
      fc.property(fc.array(opArb, { minLength: 1, maxLength: 40 }), (ops) => {
        const db = memoryWorld();
        const clock = new TestClock();
        const created: number[] = [];
        for (const op of ops) {
          if (op.kind === 'hold') {
            const startMs = Date.UTC(
              2026,
              2,
              2 + op.day,
              8 + Math.floor(op.quarter / 4),
              (op.quarter % 4) * 15,
            );
            const booking = attempt(() =>
              placeHold(
                db,
                {
                  clinicianId: CLINICIANS[op.clinician] as string,
                  serviceId: SERVICES[op.service] as string,
                  startMs,
                },
                clock,
              ),
            );
            if (booking) created.push(booking.id);
          } else if (op.kind === 'confirm' && created.length > 0) {
            attempt(() => confirmHold(db, created[op.pick % created.length] as number, clock));
          } else if (op.kind === 'cancel' && created.length > 0) {
            attempt(() => cancelBooking(db, created[op.pick % created.length] as number, clock));
          } else if (op.kind === 'advance') {
            clock.advance(op.minutes * MINUTE);
          } else if (op.kind === 'sweep') {
            sweepExpiredHolds(db, clock);
          }
          expect(overlappingPairs(db, clock.now())).toEqual([]);
        }

        // Every offered slot, at every site, can be held immediately; each probe is released again.
        for (const siteId of SITES) {
          for (const serviceId of SERVICES) {
            const offered = listSlots(
              db,
              { siteId, serviceId, fromMs: Date.UTC(2026, 2, 2), toMs: Date.UTC(2026, 2, 5) },
              clock.now(),
            );
            for (const slot of offered) {
              const held = placeHold(
                db,
                { clinicianId: slot.clinicianId, serviceId, startMs: slot.startMs },
                clock,
              );
              expect(held.startMs).toBe(slot.startMs);
              cancelBooking(db, held.id, clock);
            }
          }
        }
        expect(overlappingPairs(db, clock.now())).toEqual([]);
      }),
      { numRuns: 300, seed: 21 },
    );
  });

  it('the invariant checker itself detects an overlap', () => {
    const db = memoryWorld();
    const clock = new TestClock();
    const b = placeHold(
      db,
      { clinicianId: 'gp1', serviceId: 'consult30', startMs: Date.UTC(2026, 2, 2, 10, 0) },
      clock,
    );
    db.prepare(
      "INSERT INTO bookings (site_id, clinician_id, service_id, start_utc, end_utc, status, expires_at, created_at) VALUES ('lon','gp1','consult30',?,?,'confirmed',NULL,0)",
    ).run(Date.UTC(2026, 2, 2, 10, 15), Date.UTC(2026, 2, 2, 10, 45));
    db.prepare("INSERT INTO allocations VALUES (2, 'clinician', 'gp1', ?, ?)").run(
      Date.UTC(2026, 2, 2, 10, 15),
      Date.UTC(2026, 2, 2, 10, 45),
    );
    expect(overlappingPairs(db, clock.now())).toEqual([
      { t: 'clinician', r: 'gp1', x: b.id, y: 2 },
    ]);
  });
});
