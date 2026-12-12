import { existsSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { addException, addWeeklyRule } from '../src/availability/rules.js';
import { resolveLocal } from '../src/availability/expand.js';
import { ownerWindows } from '../src/availability/windows.js';
import {
  addClinician,
  addRoom,
  addService,
  addSite,
  getService,
  type Clinician,
  type Room,
  type RoomKind,
  type Service,
} from '../src/catalog.js';
import { BookingError } from '../src/booking/errors.js';
import { confirmHold, placeHold, type Clock } from '../src/booking/holds.js';
import { migrate, openDb, type Db } from '../src/db.js';
import { addDays, alignUp, localDateOf, MINUTE, weekdayOf } from '../src/time.js';

/** All of this data is synthetic: invented sites, staff and bookings generated from a fixed seed. */
export const SEED = 21;
/** The clock the seed runs on: before every date it books or plants. */
export const SEED_NOW = Date.UTC(2026, 1, 27, 9, 0);
export const BOOKING_FIRST_DATE = '2026-03-02';
export const BOOKING_LAST_DATE = '2026-04-12';

/** mulberry32: a small deterministic generator. */
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const SITES = [
  { id: 's1', name: 'Marylebone', zone: 'Europe/London' },
  { id: 's2', name: 'Canary Wharf', zone: 'Europe/London' },
  { id: 's3', name: 'Richmond', zone: 'Europe/London' },
  { id: 's4', name: 'Midtown Manhattan', zone: 'America/New_York' },
] as const;

const SERVICES: Service[] = [
  {
    id: 'gp-consult',
    name: 'GP consultation',
    durationMin: 30,
    mode: 'in_person',
    roomKinds: ['standard', 'large'],
    depositMinor: 2000,
  },
  {
    id: 'gp-extended',
    name: 'Extended GP consultation',
    durationMin: 45,
    mode: 'in_person',
    roomKinds: ['standard', 'large'],
    depositMinor: 3000,
  },
  {
    id: 'physio-follow-up',
    name: 'Physiotherapy follow-up',
    durationMin: 45,
    mode: 'in_person',
    roomKinds: ['standard', 'large'],
    depositMinor: 1500,
  },
  {
    id: 'physio-assessment',
    name: 'Initial physiotherapy assessment',
    durationMin: 60,
    mode: 'in_person',
    roomKinds: ['large'],
    depositMinor: 3500,
  },
  {
    id: 'hydrotherapy',
    name: 'Hydrotherapy session',
    durationMin: 60,
    mode: 'in_person',
    roomKinds: ['pool'],
    depositMinor: 2500,
  },
  {
    id: 'telehealth-gp',
    name: 'Telehealth GP consultation',
    durationMin: 30,
    mode: 'telehealth',
    roomKinds: [],
    depositMinor: 1500,
  },
];

const ROOMS: { id: string; siteId: string; kind: RoomKind }[] = [
  { id: 'r01', siteId: 's1', kind: 'standard' },
  { id: 'r02', siteId: 's1', kind: 'standard' },
  { id: 'r03', siteId: 's1', kind: 'large' },
  { id: 'r04', siteId: 's1', kind: 'pool' },
  { id: 'r05', siteId: 's2', kind: 'standard' },
  { id: 'r06', siteId: 's2', kind: 'large' },
  { id: 'r07', siteId: 's3', kind: 'standard' },
  { id: 'r08', siteId: 's3', kind: 'pool' },
  { id: 'r09', siteId: 's4', kind: 'standard' },
  { id: 'r10', siteId: 's4', kind: 'standard' },
];

type Hours = { weekdays: number[]; blocks: [string, string][] };
const FULL: Hours = {
  weekdays: [1, 2, 3, 4, 5],
  blocks: [
    ['08:30', '12:30'],
    ['13:30', '17:30'],
  ],
};
const part = (weekdays: number[]): Hours => ({ weekdays, blocks: [['09:00', '16:00']] });

const GP = ['gp-consult', 'gp-extended'];
const PHYSIO = ['physio-follow-up', 'physio-assessment'];
const NIGHT = ['telehealth-gp'];

interface ClinicianSpec {
  id: string;
  siteId: string;
  name: string;
  role: 'gp' | 'physio';
  services: string[];
  hours: Hours;
  /** In-person clinicians get bookings and bank-holiday exceptions; night-line clinicians do not. */
  night?: boolean;
}

const CLINICIANS: ClinicianSpec[] = [
  { id: 'c01', siteId: 's1', name: 'Marylebone GP 1', role: 'gp', services: GP, hours: FULL },
  {
    id: 'c02',
    siteId: 's1',
    name: 'Marylebone GP 2',
    role: 'gp',
    services: GP,
    hours: part([4, 5]),
  },
  {
    id: 'c03',
    siteId: 's1',
    name: 'Marylebone Physio 1',
    role: 'physio',
    services: PHYSIO,
    hours: part([1, 2, 3]),
  },
  {
    id: 'c04',
    siteId: 's1',
    name: 'Marylebone Physio 2',
    role: 'physio',
    services: PHYSIO,
    hours: part([5]),
  },
  {
    id: 'c05',
    siteId: 's1',
    name: 'Marylebone Physio 3',
    role: 'physio',
    services: ['hydrotherapy'],
    hours: FULL,
  },
  { id: 'c06', siteId: 's1', name: 'Marylebone GP 3', role: 'gp', services: GP, hours: part([1]) },
  {
    id: 'c07',
    siteId: 's1',
    name: 'Marylebone night line GP',
    role: 'gp',
    services: NIGHT,
    hours: { weekdays: [1, 2, 3, 4, 5, 6, 7], blocks: [['22:00', '06:00']] },
    night: true,
  },
  { id: 'c08', siteId: 's2', name: 'Canary Wharf GP 1', role: 'gp', services: GP, hours: FULL },
  {
    id: 'c09',
    siteId: 's2',
    name: 'Canary Wharf Physio 1',
    role: 'physio',
    services: PHYSIO,
    hours: part([2, 3]),
  },
  {
    id: 'c10',
    siteId: 's2',
    name: 'Canary Wharf GP 2',
    role: 'gp',
    services: GP,
    hours: { weekdays: [1], blocks: [['09:00', '16:00']] },
  },
  {
    id: 'c11',
    siteId: 's2',
    name: 'Canary Wharf Physio 2',
    role: 'physio',
    services: PHYSIO,
    hours: part([4, 5]),
  },
  {
    id: 'c12',
    siteId: 's3',
    name: 'Richmond GP 1',
    role: 'gp',
    services: GP,
    hours: { weekdays: [1, 2, 3], blocks: FULL.blocks },
  },
  {
    id: 'c13',
    siteId: 's3',
    name: 'Richmond Physio 1',
    role: 'physio',
    services: ['hydrotherapy'],
    hours: FULL,
  },
  {
    id: 'c14',
    siteId: 's3',
    name: 'Richmond Physio 2',
    role: 'physio',
    services: ['physio-follow-up'],
    hours: part([4]),
  },
  { id: 'c15', siteId: 's3', name: 'Richmond GP 2', role: 'gp', services: GP, hours: part([5]) },
  { id: 'c16', siteId: 's4', name: 'Midtown GP 1', role: 'gp', services: GP, hours: FULL },
  {
    id: 'c17',
    siteId: 's4',
    name: 'Midtown Physio 1',
    role: 'physio',
    services: ['physio-follow-up'],
    hours: part([2, 4]),
  },
  {
    id: 'c18',
    siteId: 's4',
    name: 'Midtown night line GP',
    role: 'gp',
    services: NIGHT,
    hours: { weekdays: [1, 2, 3, 4, 5, 6, 7], blocks: [['22:00', '06:00']] },
    night: true,
  },
];

const BANK_HOLIDAYS: Record<string, string[]> = {
  'Europe/London': [
    '2026-01-01',
    '2026-04-03',
    '2026-04-06',
    '2026-05-04',
    '2026-05-25',
    '2026-08-31',
    '2026-12-25',
    '2026-12-28',
  ],
  'America/New_York': [
    '2026-01-01',
    '2026-01-19',
    '2026-02-16',
    '2026-05-25',
    '2026-06-19',
    '2026-07-03',
    '2026-09-07',
    '2026-10-12',
    '2026-11-11',
    '2026-11-26',
    '2026-12-25',
  ],
};

export interface SeedSummary {
  sites: number;
  clinicians: number;
  rooms: number;
  services: number;
  bookings: number;
  /** Booked minutes divided by working minutes of in-person clinicians, 0..1. */
  utilisation: number;
  halfDay: { clinicianId: string; date: string; bookingId: number };
  poolMaintenance: { roomId: string; date: string };
}

function seedCatalog(db: Db): void {
  for (const s of SITES) addSite(db, s);
  for (const s of SERVICES) addService(db, s);
  for (const r of ROOMS) addRoom(db, { ...r, name: `Room ${r.id.slice(1)}` });
  for (const c of CLINICIANS) {
    addClinician(db, { id: c.id, siteId: c.siteId, name: c.name, role: c.role }, c.services);
    for (const weekday of c.hours.weekdays) {
      for (const [start, end] of c.hours.blocks) {
        addWeeklyRule(db, { ownerType: 'clinician', ownerId: c.id, weekday, start, end });
      }
    }
  }
  // Canary Wharf runs a Sunday morning clinic: one GP and the rooms, 09:00-13:00.
  addWeeklyRule(db, {
    ownerType: 'clinician',
    ownerId: 'c10',
    weekday: 7,
    start: '09:00',
    end: '13:00',
  });
  for (const room of ROOMS) {
    const days = room.kind === 'pool' ? [1, 2, 3, 4, 5, 6] : [1, 2, 3, 4, 5];
    const [start, end] = room.kind === 'pool' ? ['07:00', '20:00'] : ['08:00', '19:00'];
    for (const weekday of days) {
      addWeeklyRule(db, {
        ownerType: 'room',
        ownerId: room.id,
        weekday,
        start: start as string,
        end: end as string,
      });
    }
    if (room.siteId === 's2') {
      addWeeklyRule(db, {
        ownerType: 'room',
        ownerId: room.id,
        weekday: 7,
        start: '09:00',
        end: '13:00',
      });
    }
  }
}

function seedExceptions(db: Db): void {
  const zoneOfSite = new Map<string, string>(SITES.map((s) => [s.id, s.zone]));
  const staff = CLINICIANS.filter((c) => !c.night).map((c) => ({
    type: 'clinician' as const,
    id: c.id,
    site: c.siteId,
  }));
  const rooms = ROOMS.map((r) => ({ type: 'room' as const, id: r.id, site: r.siteId }));
  for (const owner of [...staff, ...rooms]) {
    for (const date of BANK_HOLIDAYS[zoneOfSite.get(owner.site) as string] ?? []) {
      addException(db, {
        ownerType: owner.type,
        ownerId: owner.id,
        date,
        start: '00:00',
        end: '24:00',
        reason: 'bank holiday',
      });
    }
  }
  addException(db, {
    ownerType: 'room',
    ownerId: 'r04',
    date: '2026-03-10',
    start: '00:00',
    end: '24:00',
    reason: 'hydrotherapy pool maintenance',
  });
}

function seedBookings(db: Db, clock: Clock): { count: number; bookedMin: number; workMin: number } {
  const random = rng(SEED);
  const shuffle = <T>(list: T[]): T[] => {
    const out = [...list];
    for (let i = out.length - 1; i > 0; i--) {
      const j = Math.floor(random() * (i + 1));
      [out[i], out[j]] = [out[j] as T, out[i] as T];
    }
    return out;
  };
  const zoneOfSite = new Map<string, string>(SITES.map((s) => [s.id, s.zone]));
  const staff = CLINICIANS.filter((c) => !c.night);
  let patient = 0;
  let count = 0;
  let bookedMin = 0;
  let workMin = 0;

  // Day by day, in a shuffled clinician order, so no clinician always gets first pick of the rooms.
  for (let date = BOOKING_FIRST_DATE; date <= BOOKING_LAST_DATE; date = addDays(date, 1)) {
    // The Sunday clinic starts with an empty book; the planted DST Sundays rely on it.
    if (weekdayOf(date) === 7) continue;
    for (const spec of shuffle(staff)) {
      const zone = zoneOfSite.get(spec.siteId) as string;
      const services = spec.services.map((id) => getService(db, id) as Service);
      const dayStart = resolveLocal(zone, date, 0);
      const dayEnd = resolveLocal(zone, addDays(date, 1), 0);
      const windows = ownerWindows(db, 'clinician', spec.id, zone, dayStart, dayEnd).filter(
        (w) => w.start >= dayStart && w.start < dayEnd,
      );
      for (const win of windows) {
        workMin += (win.end - win.start) / MINUTE;
        let t = alignUp(win.start, zone);
        for (;;) {
          const fits = services.filter((s) => t + s.durationMin * MINUTE <= win.end);
          if (fits.length === 0) break;
          // Fill greedily: try the services that fit in a random order (a room-bound one may find
          // no room), otherwise move on a quarter hour.
          const booked = shuffle(fits).find((service) => {
            try {
              const hold = placeHold(
                db,
                {
                  clinicianId: spec.id,
                  serviceId: service.id,
                  startMs: t,
                  patientRef: `patient-${patient + 1}`,
                },
                clock,
              );
              confirmHold(db, hold.id, clock, { depositRef: 'seed' });
              patient++;
              count++;
              bookedMin += service.durationMin;
              t += service.durationMin * MINUTE;
              return true;
            } catch (err) {
              // Only a refused slot is expected; anything else is a bug and must not read as under-booking.
              if (err instanceof BookingError) return false;
              throw err;
            }
          });
          if (booked) continue;
          t += 15 * MINUTE;
        }
      }
    }
  }
  return { count, bookedMin, workMin };
}

/** Plants a half-day exception over an existing afternoon booking of clinician c01. */
function seedHalfDay(db: Db): SeedSummary['halfDay'] {
  const rows = db
    .prepare(
      `SELECT id, start_utc FROM bookings WHERE clinician_id = 'c01' AND status = 'confirmed'
       ORDER BY start_utc, id`,
    )
    .all() as { id: number; start_utc: number }[];
  for (const row of rows) {
    const date = localDateOf(row.start_utc, 'Europe/London');
    const afternoon = row.start_utc >= resolveLocal('Europe/London', date, 13 * 60 + 30);
    if (date >= '2026-03-16' && date <= '2026-03-20' && afternoon) {
      addException(db, {
        ownerType: 'clinician',
        ownerId: 'c01',
        date,
        start: '13:00',
        end: '17:30',
        reason: 'half day: study leave',
      });
      return { clinicianId: 'c01', date, bookingId: row.id };
    }
  }
  throw new Error('no afternoon booking found to plant the half-day exception over');
}

export function seedDatabase(db: Db, clock: Clock = { now: () => SEED_NOW }): SeedSummary {
  migrate(db);
  seedCatalog(db);
  seedExceptions(db);
  const bookings = seedBookings(db, clock);
  const halfDay = seedHalfDay(db);
  return {
    sites: SITES.length,
    clinicians: CLINICIANS.length,
    rooms: ROOMS.length,
    services: SERVICES.length,
    bookings: bookings.count,
    utilisation: bookings.bookedMin / bookings.workMin,
    halfDay,
    poolMaintenance: { roomId: 'r04', date: '2026-03-10' },
  };
}

export type { Clinician, Room };

const invokedDirectly =
  process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  const target = resolve(process.argv[2] ?? '.tmp/clinic.db');
  if (existsSync(target)) {
    console.error(`${target} already exists; remove it first`);
    process.exit(1);
  }
  mkdirSync(dirname(target), { recursive: true });
  const db = openDb(target);
  const summary = seedDatabase(db);
  db.close();
  console.log(`seeded ${process.argv[2] ?? '.tmp/clinic.db'}`);
  console.log(
    JSON.stringify({ ...summary, utilisation: Number(summary.utilisation.toFixed(3)) }, null, 2),
  );
}
