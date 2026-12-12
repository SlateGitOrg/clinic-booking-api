import { describe, expect, it } from 'vitest';
import { expandException, expandShift, resolveLocal } from '../src/availability/expand.js';
import { addException, addWeeklyRule } from '../src/availability/rules.js';
import { listSlots, renderSlot } from '../src/availability/slots.js';
import { addClinician } from '../src/catalog.js';
import { addDays, formatInZone, formatUtc, HOUR } from '../src/time.js';
import { NOW, memoryWorld, utc } from './helpers/world.js';

const LON = 'Europe/London';
const NYC = 'America/New_York';

function iso(ms: number): string {
  return formatUtc(ms);
}

describe('resolveLocal DST policy', () => {
  it('moves a nonexistent local time forward by the gap (01:30 becomes 02:30 BST)', () => {
    const ms = resolveLocal(LON, '2026-03-29', 90);
    expect(iso(ms)).toBe('2026-03-29T01:30:00Z');
    expect(formatInZone(ms, LON)).toBe('2026-03-29T02:30:00+01:00');
  });

  it('resolves an ambiguous local time to the earlier offset (01:30 BST, not GMT)', () => {
    const ms = resolveLocal(LON, '2026-10-25', 90);
    expect(iso(ms)).toBe('2026-10-25T00:30:00Z');
    expect(formatInZone(ms, LON)).toBe('2026-10-25T01:30:00+01:00');
  });

  it('handles the New York changes with the same policy', () => {
    expect(formatInZone(resolveLocal(NYC, '2026-03-08', 150), NYC)).toBe(
      '2026-03-08T03:30:00-04:00',
    );
    expect(iso(resolveLocal(NYC, '2026-11-01', 90))).toBe('2026-11-01T05:30:00Z');
  });

  it('is a plain conversion on an ordinary day and rolls 24:00 to the next midnight', () => {
    expect(iso(resolveLocal(LON, '2026-07-01', 9 * 60))).toBe('2026-07-01T08:00:00Z');
    expect(resolveLocal(LON, '2026-07-01', 1440)).toBe(resolveLocal(LON, '2026-07-02', 0));
  });

  it('rejects an unknown zone', () => {
    expect(() => resolveLocal('Mars/Olympus', '2026-03-29', 0)).toThrow(/unknown time zone/);
  });
});

describe('shift lengths keep real elapsed time', () => {
  const night = { startMin: 22 * 60, endMin: 6 * 60 };
  const hours = (zone: string, date: string) => {
    const iv = expandShift(zone, date, night);
    return (iv.end - iv.start) / HOUR;
  };

  it('London: 8 h on an ordinary night, 7 h into spring-forward, 9 h into fall-back', () => {
    expect(hours(LON, '2026-03-14')).toBe(8);
    expect(hours(LON, '2026-03-28')).toBe(7);
    expect(hours(LON, '2026-10-24')).toBe(9);
  });

  it('New York: 7 h on 2026-03-07/08 and 9 h on 2026-10-31/11-01', () => {
    expect(hours(NYC, '2026-03-07')).toBe(7);
    expect(hours(NYC, '2026-10-31')).toBe(9);
  });
});

describe('overnight telehealth line slot counts (30-minute slots)', () => {
  const db = memoryWorld();

  function night(siteId: string, zone: string, date: string) {
    const fromMs = resolveLocal(zone, date, 22 * 60);
    const toMs = resolveLocal(zone, addDays(date, 1), 6 * 60);
    return listSlots(db, { siteId, serviceId: 'tele30', fromMs, toMs }, NOW);
  }

  it.each([
    ['lon', LON, '2026-03-14', 16],
    ['lon', LON, '2026-03-28', 14],
    ['lon', LON, '2026-10-24', 18],
    ['nyc', NYC, '2026-03-07', 14],
    ['nyc', NYC, '2026-10-31', 18],
    ['nyc', NYC, '2026-03-14', 16],
  ])('%s %s night starting %s has %i slots', (siteId, zone, date, expected) => {
    expect(night(siteId, zone, date)).toHaveLength(expected);
  });

  it('skips the nonexistent hour: the slot after 00:30 GMT is 02:00 BST', () => {
    const slots = night('lon', LON, '2026-03-28').map((s) => formatInZone(s.startMs, LON));
    expect(slots.slice(4, 7)).toEqual([
      '2026-03-29T00:00:00+00:00',
      '2026-03-29T00:30:00+00:00',
      '2026-03-29T02:00:00+01:00',
    ]);
    expect(slots[0]).toBe('2026-03-28T22:00:00+00:00');
    expect(slots[slots.length - 1]).toBe('2026-03-29T05:30:00+01:00');
  });

  it('offers the repeated hour twice, rendered with +01:00 and +00:00 offsets', () => {
    const rendered = night('lon', LON, '2026-10-24').map((s) => renderSlot(s, LON).startLocal);
    expect(rendered.slice(6, 12)).toEqual([
      '2026-10-25T01:00:00+01:00',
      '2026-10-25T01:30:00+01:00',
      '2026-10-25T01:00:00+00:00',
      '2026-10-25T01:30:00+00:00',
      '2026-10-25T02:00:00+00:00',
      '2026-10-25T02:30:00+00:00',
    ]);
  });

  it('a full local day on the 25-hour day lists 18 slots (4 + 2 + 8 from the night before, 4 from the night after)', () => {
    const day = listSlots(
      db,
      {
        siteId: 'lon',
        serviceId: 'tele30',
        fromMs: resolveLocal(LON, '2026-10-25', 0),
        toMs: resolveLocal(LON, '2026-10-26', 0),
      },
      NOW,
    );
    expect(day).toHaveLength(18);
  });
});

describe('Sunday template across the clock change', () => {
  const db = memoryWorld();
  addClinician(db, { id: 'sun', siteId: 'lon', name: 'Sunday GP', role: 'gp' }, ['tele30']);
  addWeeklyRule(db, {
    ownerType: 'clinician',
    ownerId: 'sun',
    weekday: 7,
    start: '09:00',
    end: '13:00',
  });

  function sunday(date: string) {
    return listSlots(
      db,
      {
        siteId: 'lon',
        serviceId: 'tele30',
        clinicianId: 'sun',
        fromMs: resolveLocal(LON, date, 0),
        toMs: resolveLocal(LON, addDays(date, 1), 0),
      },
      NOW,
    );
  }

  it('starts at 09:00Z on 2026-03-22 and 08:00Z on 2026-03-29', () => {
    expect(iso((sunday('2026-03-22')[0] as { startMs: number }).startMs)).toBe(
      '2026-03-22T09:00:00Z',
    );
    expect(iso((sunday('2026-03-29')[0] as { startMs: number }).startMs)).toBe(
      '2026-03-29T08:00:00Z',
    );
    expect(sunday('2026-03-22')).toHaveLength(8);
    expect(sunday('2026-03-29')).toHaveLength(8);
  });

  it('renders in Asia/Kolkata as 14:30 and 13:30 with the +05:30 offset', () => {
    const first = (date: string) => renderSlot(sunday(date)[0] as never, 'Asia/Kolkata').startLocal;
    expect(first('2026-03-22')).toBe('2026-03-22T14:30:00+05:30');
    expect(first('2026-03-29')).toBe('2026-03-29T13:30:00+05:30');
  });
});

describe('exceptions use the same policy', () => {
  it('an exception starting at a nonexistent 01:30 on 2026-03-29 (London) starts at 02:30 BST', () => {
    const iv = expandException(LON, '2026-03-29', { startMin: 90, endMin: 180 });
    expect(formatInZone(iv.start, LON)).toBe('2026-03-29T02:30:00+01:00');
  });

  it('removes the right slots from a night line', () => {
    const db = memoryWorld();
    addException(db, {
      ownerType: 'clinician',
      ownerId: 'night-lon',
      date: '2026-03-29',
      start: '01:30',
      end: '04:00',
      reason: 'handover',
    });
    const slots = listSlots(
      db,
      {
        siteId: 'lon',
        serviceId: 'tele30',
        fromMs: resolveLocal(LON, '2026-03-28', 22 * 60),
        toMs: resolveLocal(LON, '2026-03-29', 6 * 60),
      },
      NOW,
    );
    const local = slots.map((s) => formatInZone(s.startMs, LON).slice(11, 16));
    expect(local).toEqual([
      '22:00',
      '22:30',
      '23:00',
      '23:30',
      '00:00',
      '00:30',
      '02:00', // ends at 02:30 BST, exactly when the exception starts
      '04:00',
      '04:30',
      '05:00',
      '05:30',
    ]);
    expect(utc('2026-03-29T01:30:00Z')).toBe(resolveLocal(LON, '2026-03-29', 90));
  });
});
