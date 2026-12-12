import { describe, expect, it } from 'vitest';
import {
  addException,
  addWeeklyRule,
  formatClock,
  loadExceptions,
  loadWeeklyRules,
  parseClock,
} from '../src/availability/rules.js';
import { FakeDepositGateway } from '../src/deposit.js';
import { addDays, alignUp, isAligned, isIsoDate, localDateOf, weekdayOf } from '../src/time.js';
import { memoryWorld, utc } from './helpers/world.js';

describe('rules', () => {
  it('parses local clock text and accepts 24:00 only as an end', () => {
    expect(parseClock('08:30', false)).toBe(510);
    expect(parseClock('24:00', true)).toBe(1440);
    expect(() => parseClock('24:00', false)).toThrow(/invalid local time/);
    expect(() => parseClock('9:00', false)).toThrow(/invalid local time/);
    expect(() => parseClock('10:75', false)).toThrow(/invalid local time/);
    expect(formatClock(510)).toBe('08:30');
  });

  it('stores weekly rules in local wall time, ordered by weekday and start', () => {
    const db = memoryWorld();
    expect(loadWeeklyRules(db, 'clinician', 'night-lon')).toHaveLength(7);
    expect(loadWeeklyRules(db, 'clinician', 'gp1')[0]).toEqual({
      ownerType: 'clinician',
      ownerId: 'gp1',
      weekday: 1,
      startMin: 480,
      endMin: 1080,
    });
  });

  it('rejects a zero-length shift, a bad weekday and an exception that ends before it starts', () => {
    const db = memoryWorld();
    expect(() =>
      addWeeklyRule(db, {
        ownerType: 'clinician',
        ownerId: 'gp1',
        weekday: 1,
        start: '09:00',
        end: '09:00',
      }),
    ).toThrow();
    expect(() =>
      addWeeklyRule(db, {
        ownerType: 'clinician',
        ownerId: 'gp1',
        weekday: 8,
        start: '09:00',
        end: '10:00',
      }),
    ).toThrow();
    expect(() =>
      addException(db, {
        ownerType: 'room',
        ownerId: 'r1',
        date: '2026-03-02',
        start: '10:00',
        end: '09:00',
        reason: 'x',
      }),
    ).toThrow(/end after it starts/);
    expect(() =>
      addException(db, {
        ownerType: 'room',
        ownerId: 'r1',
        date: '2026-02-30',
        start: '09:00',
        end: '10:00',
        reason: 'x',
      }),
    ).toThrow();
  });

  it('loads exceptions for a date range only', () => {
    const db = memoryWorld();
    for (const date of ['2026-03-01', '2026-03-02', '2026-03-05']) {
      addException(db, {
        ownerType: 'room',
        ownerId: 'r1',
        date,
        start: '00:00',
        end: '24:00',
        reason: 'closed',
      });
    }
    expect(loadExceptions(db, 'room', 'r1', '2026-03-02', '2026-03-04').map((e) => e.date)).toEqual(
      ['2026-03-02'],
    );
  });
});

describe('time helpers', () => {
  it('does calendar arithmetic without a zone', () => {
    expect(addDays('2026-02-28', 1)).toBe('2026-03-01');
    expect(addDays('2026-03-01', -1)).toBe('2026-02-28');
    expect(weekdayOf('2026-03-22')).toBe(7);
    expect(weekdayOf('2026-03-02')).toBe(1);
    expect(isIsoDate('2026-02-30')).toBe(false);
    expect(isIsoDate('2026-2-3')).toBe(false);
  });

  it('finds the local date and alignment in a zone', () => {
    expect(localDateOf(utc('2026-03-28T23:30:00Z'), 'Asia/Kolkata')).toBe('2026-03-29');
    expect(localDateOf(utc('2026-07-01T23:30:00Z'), 'Europe/London')).toBe('2026-07-02');
    expect(alignUp(utc('2026-03-02T08:01:00Z'), 'Europe/London')).toBe(utc('2026-03-02T08:15:00Z'));
    expect(isAligned(utc('2026-03-02T08:45:00Z'), 'Asia/Kolkata')).toBe(true);
    expect(isAligned(utc('2026-03-02T08:50:00Z'), 'Europe/London')).toBe(false);
  });
});

describe('FakeDepositGateway', () => {
  it('authorises with a stable reference, declines marked cards and records releases', async () => {
    const gateway = new FakeDepositGateway();
    expect(await gateway.authorise({ bookingId: 4, amountMinor: 2500, patientRef: 'p' })).toEqual({
      ok: true,
      reference: 'fake-auth-4-2500',
    });
    expect(
      await gateway.authorise({ bookingId: 5, amountMinor: 100, patientRef: 'declined-1' }),
    ).toEqual({
      ok: false,
      reason: 'card declined',
    });
    await gateway.release('fake-auth-4-2500');
    expect(gateway.released).toEqual(['fake-auth-4-2500']);
  });
});
