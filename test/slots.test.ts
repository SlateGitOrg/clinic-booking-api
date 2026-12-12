import { describe, expect, it } from 'vitest';
import { addException } from '../src/availability/rules.js';
import { cutSlots, listSlots } from '../src/availability/slots.js';
import { confirmHold, placeHold } from '../src/booking/holds.js';
import { formatUtc, MINUTE } from '../src/time.js';
import { TestClock, memoryWorld, utc } from './helpers/world.js';

const day = (hhmmFrom: string, hhmmTo: string, date = '2026-03-02') => ({
  fromMs: utc(`${date}T${hhmmFrom}:00Z`),
  toMs: utc(`${date}T${hhmmTo}:00Z`),
});
const starts = (slots: { startMs: number }[]) =>
  slots.map((s) => formatUtc(s.startMs).slice(11, 16));

describe('cutSlots', () => {
  it('cuts back-to-back slots from the first quarter hour', () => {
    const free = [{ start: utc('2026-03-02T08:10:00Z'), end: utc('2026-03-02T09:50:00Z') }];
    const cut = cutSlots(free, 30 * MINUTE, 'Europe/London');
    expect(starts(cut.map((c) => ({ startMs: c.start })))).toEqual(['08:15', '08:45', '09:15']);
  });

  it('realigns after a duration that is not a multiple of the grid', () => {
    const free = [{ start: utc('2026-03-02T08:00:00Z'), end: utc('2026-03-02T10:00:00Z') }];
    const cut = cutSlots(free, 20 * MINUTE, 'Europe/London');
    expect(starts(cut.map((c) => ({ startMs: c.start })))).toEqual([
      '08:00',
      '08:30',
      '09:00',
      '09:30',
    ]);
  });

  it('aligns to local quarter hours in a zone with a half-hour offset', () => {
    const free = [{ start: utc('2026-03-02T03:00:00Z'), end: utc('2026-03-02T04:00:00Z') }];
    const cut = cutSlots(free, 30 * MINUTE, 'Asia/Kolkata');
    expect(cut.map((c) => formatUtc(c.start))).toEqual([
      '2026-03-02T03:00:00Z',
      '2026-03-02T03:30:00Z',
    ]);
  });
});

describe('listSlots', () => {
  const clock = new TestClock();

  it('lists 30-minute slots per clinician within the shift, in order', () => {
    const db = memoryWorld();
    const slots = listSlots(
      db,
      { siteId: 'lon', serviceId: 'consult30', clinicianId: 'gp1', ...day('00:00', '23:59') },
      clock.now(),
    );
    expect(slots).toHaveLength(20);
    expect(starts(slots)[0]).toBe('08:00');
    expect(starts(slots)[19]).toBe('17:30');
  });

  it('is limited by the room opening hours as well as the clinician shift', () => {
    const db = memoryWorld();
    for (const room of ['r1', 'r2']) {
      addException(db, {
        ownerType: 'room',
        ownerId: room,
        date: '2026-03-02',
        start: '12:00',
        end: '24:00',
        reason: 'closed',
      });
    }
    const gp = listSlots(
      db,
      { siteId: 'lon', serviceId: 'consult30', clinicianId: 'gp1', ...day('00:00', '23:59') },
      clock.now(),
    );
    expect(starts(gp).at(-1)).toBe('11:30');
    const tele = listSlots(
      db,
      { siteId: 'lon', serviceId: 'tele30', clinicianId: 'gp1', ...day('00:00', '23:59') },
      clock.now(),
    );
    expect(starts(tele).at(-1)).toBe('17:30');
  });

  it('does not offer a large-room service when the only large room is closed', () => {
    const db = memoryWorld();
    addException(db, {
      ownerType: 'room',
      ownerId: 'r2',
      date: '2026-03-02',
      start: '00:00',
      end: '24:00',
      reason: 'maintenance',
    });
    expect(
      listSlots(
        db,
        { siteId: 'lon', serviceId: 'assess60', ...day('00:00', '23:59') },
        clock.now(),
      ),
    ).toHaveLength(0);
  });

  it('removes holds and bookings and re-anchors the grid after them', () => {
    const db = memoryWorld();
    addException(db, {
      ownerType: 'clinician',
      ownerId: 'gp2',
      date: '2026-03-02',
      start: '08:00',
      end: '08:10',
      reason: 'late start',
    });
    const slots = listSlots(
      db,
      { siteId: 'lon', serviceId: 'consult30', clinicianId: 'gp2', ...day('08:00', '10:00') },
      clock.now(),
    );
    expect(starts(slots)).toEqual(['08:15', '08:45', '09:15', '09:45']);

    const b = placeHold(
      db,
      { clinicianId: 'gp1', serviceId: 'long60', startMs: utc('2026-03-02T08:00:00Z') },
      clock,
    );
    confirmHold(db, b.id, clock);
    const gp1 = listSlots(
      db,
      { siteId: 'lon', serviceId: 'consult30', clinicianId: 'gp1', ...day('08:00', '10:00') },
      clock.now(),
    );
    expect(starts(gp1)).toEqual(['09:00', '09:30']);
  });

  it('keeps slots whose room is busy out of the list, using the other room when one is free', () => {
    const db = memoryWorld();
    const at = (t: string) => utc(`2026-03-02T${t}:00Z`);
    const a = placeHold(
      db,
      { clinicianId: 'gp1', serviceId: 'consult30', startMs: at('09:30') },
      clock,
    );
    const b = placeHold(
      db,
      { clinicianId: 'gp2', serviceId: 'consult30', startMs: at('09:30') },
      clock,
    );
    expect([a.roomId, b.roomId]).toEqual(['r1', 'r2']);
    const physio = listSlots(
      db,
      { siteId: 'lon', serviceId: 'consult30', clinicianId: 'physio1', ...day('09:30', '11:00') },
      clock.now(),
    );
    expect(starts(physio)).toEqual(['10:30']);
  });

  it('never lists slots that have already started', () => {
    const db = memoryWorld();
    const late = new TestClock(utc('2026-03-02T12:10:00Z'));
    const slots = listSlots(
      db,
      { siteId: 'lon', serviceId: 'consult30', clinicianId: 'gp1', ...day('08:00', '14:00') },
      late.now(),
    );
    expect(starts(slots)[0]).toBe('12:30');
  });

  it('rejects unknown sites and services', () => {
    const db = memoryWorld();
    expect(() =>
      listSlots(db, { siteId: 'x', serviceId: 'consult30', ...day('08:00', '09:00') }, 0),
    ).toThrow(/unknown site/);
    expect(() =>
      listSlots(db, { siteId: 'lon', serviceId: 'x', ...day('08:00', '09:00') }, 0),
    ).toThrow(/unknown service/);
  });
});
