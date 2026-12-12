import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { addClinician } from '../src/catalog.js';
import { addWeeklyRule } from '../src/availability/rules.js';
import { listSlots } from '../src/availability/slots.js';
import { migrate, openDb, type Db } from '../src/db.js';
import { MINUTE } from '../src/time.js';
import { NOW, buildWorld } from './helpers/world.js';
import type { RacerJob, RacerResult } from './workers/racer.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const WORKERS = 4;
let dir: string;
let dbPath: string;
let setup: Db;

beforeAll(() => {
  mkdirSync(join(root, '.tmp'), { recursive: true });
  dir = mkdtempSync(join(root, '.tmp', 'race-'));
  dbPath = join(dir, 'clinic.db');
  setup = openDb(dbPath);
  migrate(setup);
  buildWorld(setup);
  // Four extra GPs who share the one standard room 'r1' and the one large room 'r2'.
  for (let i = 1; i <= WORKERS; i++) {
    addClinician(setup, { id: `racer${i}`, siteId: 'lon', name: `Racer ${i}`, role: 'gp' }, [
      'long60',
    ]);
    for (const weekday of [1, 2, 3, 4, 5]) {
      addWeeklyRule(setup, {
        ownerType: 'clinician',
        ownerId: `racer${i}`,
        weekday,
        start: '08:00',
        end: '18:00',
      });
    }
  }
});

afterAll(() => {
  setup.close();
  rmSync(dir, { recursive: true, force: true });
});

function race(jobs: Omit<RacerJob, 'dbPath' | 'nowMs' | 'gate'>[]): Promise<RacerResult[]> {
  const gate = new SharedArrayBuffer(4);
  const flag = new Int32Array(gate);
  return new Promise((resolve, reject) => {
    const results: RacerResult[] = [];
    let ready = 0;
    const workers = jobs.map((j) => {
      const worker = new Worker(new URL('./workers/racer.ts', import.meta.url), {
        execArgv: ['--import', 'tsx'],
        workerData: { ...j, dbPath, nowMs: NOW, gate } satisfies RacerJob,
      });
      worker.on('message', (msg: { type: string } & Partial<RacerResult>) => {
        if (msg.type === 'ready' && ++ready === jobs.length) {
          Atomics.store(flag, 0, 1);
          Atomics.notify(flag, 0);
        }
        if (msg.type === 'done') {
          results.push({ clinicianId: msg.clinicianId as string, outcomes: msg.outcomes ?? [] });
          if (results.length === jobs.length) resolve(results);
        }
      });
      worker.on('error', reject);
      worker.on('exit', (code) => {
        if (!results.some((r) => r.clinicianId === j.clinicianId)) {
          reject(
            new Error(`worker for ${j.clinicianId} exited with code ${code} before it finished`),
          );
        }
      });
      return worker;
    });
    void workers;
  });
}

describe('worker threads on separate SQLite connections', () => {
  it('4 threads racing for each of 50 slots of one clinician: exactly one hold per slot', async () => {
    const slots = listSlots(
      setup,
      {
        siteId: 'ops',
        serviceId: 'tele30',
        fromMs: Date.UTC(2026, 2, 3, 0, 0),
        toMs: Date.UTC(2026, 2, 5, 0, 0),
      },
      NOW,
    ).slice(0, 50);
    expect(slots).toHaveLength(50);
    const starts = slots.map((s) => s.startMs);

    const results = await race(
      Array.from({ length: WORKERS }, () => ({
        clinicianId: 'all-day',
        serviceId: 'tele30',
        starts,
      })),
    );

    const heldBy = new Map<number, number>();
    for (const r of results) {
      for (const o of r.outcomes) {
        if (o.result === 'held') heldBy.set(o.startMs, (heldBy.get(o.startMs) ?? 0) + 1);
        else expect(o.result).toBe('slot-taken');
      }
    }
    expect([...heldBy.values()].every((n) => n === 1)).toBe(true);
    expect(heldBy.size).toBe(50);
    expect(
      setup.prepare("SELECT COUNT(*) n FROM bookings WHERE clinician_id = 'all-day'").get(),
    ).toEqual({ n: 50 });
  });

  it('4 clinicians racing for the two rooms: exactly two holds per slot, one per room', async () => {
    // 90-minute spacing leaves each room its 10-minute cleaning gap between 60-minute services.
    const base = Date.UTC(2026, 2, 9, 8, 0);
    const starts = Array.from({ length: 6 }, (_, i) => base + i * 90 * MINUTE);
    const results = await race(
      Array.from({ length: WORKERS }, (_, i) => ({
        clinicianId: `racer${i + 1}`,
        serviceId: 'long60',
        starts,
      })),
    );
    for (const startMs of starts) {
      const held = results.filter((r) =>
        r.outcomes.some((o) => o.startMs === startMs && o.result === 'held'),
      );
      expect(held).toHaveLength(2);
    }
    const rooms = setup
      .prepare(
        "SELECT resource_id r, COUNT(*) n FROM allocations a JOIN bookings b ON b.id = a.booking_id WHERE a.resource_type = 'room' AND b.clinician_id LIKE 'racer%' GROUP BY r ORDER BY r",
      )
      .all();
    expect(rooms).toEqual([
      { r: 'r1', n: 6 },
      { r: 'r2', n: 6 },
    ]);
    const overlaps = setup
      .prepare(
        `SELECT COUNT(*) n FROM allocations a JOIN allocations c
           ON a.resource_type = c.resource_type AND a.resource_id = c.resource_id
          AND a.booking_id < c.booking_id AND a.start_utc < c.end_utc AND c.start_utc < a.end_utc`,
      )
      .get();
    expect(overlaps).toEqual({ n: 0 });
  });
});
