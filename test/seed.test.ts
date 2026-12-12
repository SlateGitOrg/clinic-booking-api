import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import request from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { resolveLocal } from '../src/availability/expand.js';
import { listSlots } from '../src/availability/slots.js';
import { openDb, type Db } from '../src/db.js';
import { addDays, formatInZone } from '../src/time.js';
import {
  BOOKING_FIRST_DATE,
  BOOKING_LAST_DATE,
  SEED,
  SEED_NOW,
  seedDatabase,
  type SeedSummary,
} from '../scripts/seed.js';
import { overlappingPairs } from './helpers/invariants.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
let db: Db;
let summary: SeedSummary;

beforeAll(() => {
  db = openDb(':memory:');
  summary = seedDatabase(db);
});

const one = (sql: string, ...args: unknown[]) =>
  db.prepare(sql).get(...args) as Record<string, number>;

describe('seed data (seed 21, synthetic)', () => {
  it('uses seed 21', () => {
    expect(SEED).toBe(21);
  });

  it('has 4 sites (3 London, 1 New York), 18 clinicians, 10 rooms with 2 pools, 6 services', () => {
    expect(one("SELECT COUNT(*) n FROM sites WHERE zone = 'Europe/London'").n).toBe(3);
    expect(one("SELECT COUNT(*) n FROM sites WHERE zone = 'America/New_York'").n).toBe(1);
    expect(one('SELECT COUNT(*) n FROM clinicians').n).toBe(18);
    expect(one("SELECT COUNT(*) n FROM clinicians WHERE role = 'gp'").n).toBeGreaterThan(5);
    expect(one("SELECT COUNT(*) n FROM clinicians WHERE role = 'physio'").n).toBeGreaterThan(5);
    expect(one('SELECT COUNT(*) n FROM rooms').n).toBe(10);
    expect(one("SELECT COUNT(*) n FROM rooms WHERE kind = 'pool'").n).toBe(2);
    expect(
      db
        .prepare('SELECT duration_min d FROM services ORDER BY d')
        .all()
        .map((r) => (r as { d: number }).d),
    ).toEqual([30, 30, 45, 45, 60, 60]);
  });

  it('routes services to the right rooms', () => {
    const kinds = (service: string) =>
      db
        .prepare(
          `SELECT DISTINCT r.kind k FROM bookings b JOIN allocations a ON a.booking_id = b.id AND a.resource_type = 'room'
           JOIN rooms r ON r.id = a.resource_id WHERE b.service_id = ? ORDER BY k`,
        )
        .all(service)
        .map((r) => (r as { k: string }).k);
    expect(kinds('hydrotherapy')).toEqual(['pool']);
    expect(kinds('physio-assessment')).toEqual(['large']);
    expect(kinds('gp-consult')).toEqual(['large', 'standard']);
    expect(one("SELECT COUNT(*) n FROM bookings WHERE service_id = 'telehealth-gp'").n).toBe(0);
  });

  it('books six weeks at about 75% utilisation with no overlapping allocations', () => {
    expect(summary.bookings).toBe(
      one("SELECT COUNT(*) n FROM bookings WHERE status = 'confirmed'").n,
    );
    expect(summary.utilisation).toBeGreaterThan(0.7);
    expect(summary.utilisation).toBeLessThan(0.8);
    expect(overlappingPairs(db, SEED_NOW)).toEqual([]);
    const first = one('SELECT MIN(start_utc) t FROM bookings').t;
    const last = one('SELECT MAX(start_utc) t FROM bookings').t;
    expect(first).toBeGreaterThanOrEqual(resolveLocal('Europe/London', BOOKING_FIRST_DATE, 0));
    expect(last).toBeLessThan(resolveLocal('America/New_York', addDays(BOOKING_LAST_DATE, 1), 0));
  });

  it('is reproducible: a second run produces identical bookings', () => {
    const other = openDb(':memory:');
    seedDatabase(other);
    const dump = (d: Db) =>
      d
        .prepare(
          'SELECT clinician_id, service_id, start_utc, patient_ref FROM bookings ORDER BY id',
        )
        .all();
    expect(dump(other)).toEqual(dump(db));
  });

  it('keeps bookings off bank holidays, the pool maintenance day and the night lines', () => {
    expect(
      one(
        "SELECT COUNT(*) n FROM bookings WHERE site_id <> 's4' AND start_utc BETWEEN ? AND ?",
        Date.UTC(2026, 3, 3),
        Date.UTC(2026, 3, 4) - 1,
      ).n,
    ).toBe(0);
    expect(
      one(
        "SELECT COUNT(*) n FROM bookings WHERE site_id <> 's4' AND start_utc BETWEEN ? AND ?",
        Date.UTC(2026, 3, 6),
        Date.UTC(2026, 3, 7) - 1,
      ).n,
    ).toBe(0);
    const poolDay = db
      .prepare(
        `SELECT COUNT(*) n FROM allocations WHERE resource_id = 'r04' AND start_utc BETWEEN ? AND ?`,
      )
      .get(Date.UTC(2026, 2, 10), Date.UTC(2026, 2, 11) - 1);
    expect(poolDay).toEqual({ n: 0 });
    expect(one("SELECT COUNT(*) n FROM bookings WHERE clinician_id IN ('c07', 'c18')").n).toBe(0);
    expect(summary.poolMaintenance).toEqual({ roomId: 'r04', date: '2026-03-10' });
  });

  it('plants a half-day exception over an existing booking and the agenda flags it', async () => {
    const { clinicianId, date, bookingId } = summary.halfDay;
    const ex = db
      .prepare(
        "SELECT start_min s, end_min e FROM exceptions WHERE owner_id = ? AND local_date = ? AND reason LIKE 'half day%'",
      )
      .get(clinicianId, date);
    expect(ex).toEqual({ s: 780, e: 1050 });
    const app = createApp({ db, clock: { now: () => SEED_NOW } });
    const res = await request(app)
      .get(`/v1/clinicians/${clinicianId}/agenda`)
      .query({ from: date, to: date });
    const flagged = res.body.bookings.filter((b: { conflict: boolean }) => b.conflict);
    expect(flagged.length).toBeGreaterThan(0);
    expect(flagged.map((b: { id: number }) => b.id)).toContain(bookingId);
    const morning = res.body.bookings.filter((b: { conflict: boolean }) => !b.conflict);
    expect(morning.every((b: { startLocal: string }) => b.startLocal.slice(11, 16) < '13:00')).toBe(
      true,
    );
  });

  it('plants the overnight lines and the Sunday clinic with the documented slot counts', () => {
    const night = (site: string, zone: string, date: string) =>
      listSlots(
        db,
        {
          siteId: site,
          serviceId: 'telehealth-gp',
          fromMs: resolveLocal(zone, date, 22 * 60),
          toMs: resolveLocal(zone, addDays(date, 1), 6 * 60),
        },
        SEED_NOW,
      ).length;
    expect([
      night('s1', 'Europe/London', '2026-03-28'),
      night('s1', 'Europe/London', '2026-10-24'),
    ]).toEqual([14, 18]);
    expect([
      night('s4', 'America/New_York', '2026-03-07'),
      night('s4', 'America/New_York', '2026-10-31'),
    ]).toEqual([14, 18]);
    const sunday = (date: string) =>
      listSlots(
        db,
        {
          siteId: 's2',
          serviceId: 'gp-consult',
          clinicianId: 'c10',
          fromMs: resolveLocal('Europe/London', date, 0),
          toMs: resolveLocal('Europe/London', addDays(date, 1), 0),
        },
        SEED_NOW,
      );
    expect(
      formatInZone((sunday('2026-03-22')[0] as { startMs: number }).startMs, 'Asia/Kolkata'),
    ).toBe('2026-03-22T14:30:00+05:30');
    expect(
      formatInZone((sunday('2026-03-29')[0] as { startMs: number }).startMs, 'Asia/Kolkata'),
    ).toBe('2026-03-29T13:30:00+05:30');
  });
});

describe('npm run dst-report', () => {
  it('prints the slot counts of the planted nights', () => {
    const raw = execFileSync(process.execPath, ['--import', 'tsx', 'scripts/dst-report.ts'], {
      cwd: root,
      encoding: 'utf8',
      env: { ...process.env, CI: 'true', GITHUB_ACTIONS: 'true', COLUMNS: '80' },
    });
    // eslint-disable-next-line no-control-regex
    const text = raw.replace(/\u001b\[[0-9;]*m/g, '').replace(/[ \t]+/g, ' ');
    expect(text).toContain('s1 2026-03-14/03-15 8 16 ');
    expect(text).toContain('s1 2026-03-28/03-29 7 14 ');
    expect(text).toContain('s1 2026-10-24/10-25 9 18 ');
    expect(text).toContain('s4 2026-03-07/03-08 7 14 ');
    expect(text).toContain('s4 2026-10-31/11-01 9 18 ');
    expect(text).toContain(
      '2026-03-22 8 2026-03-22T09:00:00Z 2026-03-22T09:00:00+00:00 2026-03-22T14:30:00+05:30',
    );
    expect(text).toContain(
      '2026-03-29 8 2026-03-29T08:00:00Z 2026-03-29T09:00:00+01:00 2026-03-29T13:30:00+05:30',
    );
  });
});
