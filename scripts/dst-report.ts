import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveLocal } from '../src/availability/expand.js';
import { listSlots, type Slot } from '../src/availability/slots.js';
import { openDb } from '../src/db.js';
import { addDays, formatInZone, HOUR } from '../src/time.js';
import { SEED, SEED_NOW, seedDatabase } from './seed.js';

const LONDON = 'Europe/London';
const KOLKATA = 'Asia/Kolkata';

const NIGHTS = [
  { site: 's1', zone: LONDON, date: '2026-03-14' },
  { site: 's1', zone: LONDON, date: '2026-03-28' },
  { site: 's1', zone: LONDON, date: '2026-10-24' },
  { site: 's4', zone: 'America/New_York', date: '2026-03-07' },
  { site: 's4', zone: 'America/New_York', date: '2026-10-31' },
];

const SUNDAYS = ['2026-03-22', '2026-03-29'];

function pad(text: string, width: number): string {
  return text.padEnd(width);
}

export function renderReport(): string {
  const db = openDb(':memory:');
  seedDatabase(db);
  const out: string[] = [];
  out.push(`clinic-booking-api DST report (synthetic data, seed ${SEED})`);
  out.push('');
  out.push('Overnight telehealth GP line, 22:00-06:00 local, 30-minute slots');
  out.push(
    `${pad('site', 5)}${pad('night', 17)}${pad('hours', 7)}${pad('slots', 7)}first slot -> last slot (local, with offset)`,
  );

  const lines: string[] = [];
  for (const n of NIGHTS) {
    const fromMs = resolveLocal(n.zone, n.date, 22 * 60);
    const toMs = resolveLocal(n.zone, addDays(n.date, 1), 6 * 60);
    const slots = listSlots(
      db,
      { siteId: n.site, serviceId: 'telehealth-gp', fromMs, toMs },
      SEED_NOW,
    );
    const first = slots[0] as Slot;
    const last = slots[slots.length - 1] as Slot;
    const night = `${n.date}/${addDays(n.date, 1).slice(5)}`;
    out.push(
      `${pad(n.site, 5)}${pad(night, 17)}${pad(String((toMs - fromMs) / HOUR), 7)}${pad(String(slots.length), 7)}` +
        `${formatInZone(first.startMs, n.zone)} -> ${formatInZone(last.startMs, n.zone)}`,
    );
    if (n.date === '2026-10-24') {
      const repeated = slots
        .map((s) => formatInZone(s.startMs, n.zone))
        .filter((t) => t.slice(11, 13) === '01');
      lines.push(`${n.site} ${night}, slots starting in the repeated hour 01:00-02:00:`);
      lines.push(`  ${repeated.join(', ')}`);
    }
    if (n.date === '2026-03-28') {
      const gap = slots
        .map((s) => formatInZone(s.startMs, n.zone))
        .filter((t) => t.slice(11, 13) === '01');
      lines.push(
        `${n.site} ${night}, slots starting in the missing hour 01:00-02:00: ${gap.length}`,
      );
    }
  }
  out.push('');
  out.push(...lines);

  out.push('');
  out.push('Sunday 09:00-13:00 template at Canary Wharf (s2), GP consultation, clinician c10');
  out.push(
    `${pad('date', 13)}${pad('slots', 7)}${pad('first slot (UTC)', 22)}${pad('London', 27)}Asia/Kolkata`,
  );
  for (const date of SUNDAYS) {
    const slots = listSlots(
      db,
      {
        siteId: 's2',
        serviceId: 'gp-consult',
        clinicianId: 'c10',
        fromMs: resolveLocal(LONDON, date, 0),
        toMs: resolveLocal(LONDON, addDays(date, 1), 0),
      },
      SEED_NOW,
    );
    const first = slots[0] as Slot;
    const last = slots[slots.length - 1] as Slot;
    out.push(
      `${pad(date, 13)}${pad(String(slots.length), 7)}${pad(new Date(first.startMs).toISOString().slice(0, 19) + 'Z', 22)}` +
        `${pad(formatInZone(first.startMs, LONDON), 27)}${formatInZone(first.startMs, KOLKATA)}`,
    );
    out.push(
      `${pad('', 13)}${pad('', 7)}${pad('last slot', 22)}${pad(formatInZone(last.startMs, LONDON), 27)}${formatInZone(last.startMs, KOLKATA)}`,
    );
  }
  return out.join('\n');
}

const invokedDirectly =
  process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) console.log(renderReport());
