import { addClinician, addRoom, addService, addSite } from '../../src/catalog.js';
import { addWeeklyRule } from '../../src/availability/rules.js';
import { migrate, openDb, type Db } from '../../src/db.js';
import type { Clock } from '../../src/booking/holds.js';

/** 2026-02-27T09:00:00Z: before every date the tests book. */
export const NOW = Date.UTC(2026, 1, 27, 9, 0);

export function utc(iso: string): number {
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) throw new Error(`bad date ${iso}`);
  return ms;
}

export class TestClock implements Clock {
  constructor(public ms: number = NOW) {}
  now(): number {
    return this.ms;
  }
  advance(ms: number): void {
    this.ms += ms;
  }
}

export function weekdays(): number[] {
  return [1, 2, 3, 4, 5];
}

/**
 * A small clinic group used across the tests.
 *
 * London (lon): gp1, gp2 (Mon-Fri 08:00-18:00), physio1 (Mon-Fri 09:00-17:00), night-lon (22:00-06:00
 * every night); rooms r1 standard and r2 large, open Mon-Fri 08:00-18:00. New York (nyc): night-nyc
 * (22:00-06:00 every night). Always-on line (ops, London zone): all-day (every day 00:00-24:00).
 */
export function buildWorld(db: Db): void {
  addSite(db, { id: 'lon', name: 'London clinic', zone: 'Europe/London' });
  addSite(db, { id: 'nyc', name: 'New York clinic', zone: 'America/New_York' });
  addSite(db, { id: 'ops', name: 'Always-on line', zone: 'Europe/London' });

  addService(db, {
    id: 'consult30',
    name: 'GP consultation',
    durationMin: 30,
    mode: 'in_person',
    roomKinds: ['standard', 'large'],
    depositMinor: 2500,
  });
  addService(db, {
    id: 'long60',
    name: 'Extended consultation',
    durationMin: 60,
    mode: 'in_person',
    roomKinds: ['standard', 'large'],
    depositMinor: 0,
  });
  addService(db, {
    id: 'assess60',
    name: 'Initial physio assessment',
    durationMin: 60,
    mode: 'in_person',
    roomKinds: ['large'],
    depositMinor: 0,
  });
  addService(db, {
    id: 'tele30',
    name: 'Telehealth GP',
    durationMin: 30,
    mode: 'telehealth',
    roomKinds: [],
    depositMinor: 1500,
  });
  addService(db, {
    id: 'tele60',
    name: 'Long telehealth GP',
    durationMin: 60,
    mode: 'telehealth',
    roomKinds: [],
    depositMinor: 0,
  });

  addRoom(db, { id: 'r1', siteId: 'lon', name: 'Room 1', kind: 'standard' });
  addRoom(db, { id: 'r2', siteId: 'lon', name: 'Room 2', kind: 'large' });
  for (const room of ['r1', 'r2']) {
    for (const weekday of weekdays()) {
      addWeeklyRule(db, {
        ownerType: 'room',
        ownerId: room,
        weekday,
        start: '08:00',
        end: '18:00',
      });
    }
  }

  const gpServices = ['consult30', 'long60', 'tele30', 'tele60'];
  addClinician(db, { id: 'gp1', siteId: 'lon', name: 'GP One', role: 'gp' }, gpServices);
  addClinician(db, { id: 'gp2', siteId: 'lon', name: 'GP Two', role: 'gp' }, gpServices);
  addClinician(db, { id: 'physio1', siteId: 'lon', name: 'Physio One', role: 'physio' }, [
    'assess60',
    'consult30',
  ]);
  for (const weekday of weekdays()) {
    for (const id of ['gp1', 'gp2']) {
      addWeeklyRule(db, {
        ownerType: 'clinician',
        ownerId: id,
        weekday,
        start: '08:00',
        end: '18:00',
      });
    }
    addWeeklyRule(db, {
      ownerType: 'clinician',
      ownerId: 'physio1',
      weekday,
      start: '09:00',
      end: '17:00',
    });
  }

  addClinician(db, { id: 'night-lon', siteId: 'lon', name: 'Night GP London', role: 'gp' }, [
    'tele30',
  ]);
  addClinician(db, { id: 'night-nyc', siteId: 'nyc', name: 'Night GP New York', role: 'gp' }, [
    'tele30',
  ]);
  addClinician(db, { id: 'all-day', siteId: 'ops', name: 'Always-on GP', role: 'gp' }, ['tele30']);
  for (let weekday = 1; weekday <= 7; weekday++) {
    for (const id of ['night-lon', 'night-nyc']) {
      addWeeklyRule(db, {
        ownerType: 'clinician',
        ownerId: id,
        weekday,
        start: '22:00',
        end: '06:00',
      });
    }
    addWeeklyRule(db, {
      ownerType: 'clinician',
      ownerId: 'all-day',
      weekday,
      start: '00:00',
      end: '24:00',
    });
  }
}

export function memoryWorld(): Db {
  const db = openDb(':memory:');
  migrate(db);
  buildWorld(db);
  return db;
}
