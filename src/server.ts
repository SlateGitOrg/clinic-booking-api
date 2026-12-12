#!/usr/bin/env node
import { createApp } from './app.js';
import { migrate, openDb } from './db.js';
import { sweepExpiredHolds } from './booking/holds.js';

const args = process.argv.slice(2);
function option(name: string, fallback: string): string {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] !== undefined ? (args[i + 1] as string) : fallback;
}

if (args.includes('--help')) {
  console.log('usage: clinic-booking-api [--db <file>] [--port <n>] [--now <iso instant>]');
  console.log('  --now pins the clock, for demos against seeded data');
  process.exit(0);
}

const portText = option('--port', '3000');
const port = Number(portText);
if (!Number.isInteger(port) || port < 0 || port > 65535) {
  console.error(`invalid --port value: ${portText}`);
  process.exit(1);
}

const db = openDb(option('--db', 'clinic.db'));
migrate(db);
const pinned = option('--now', '');
const fixed = pinned === '' ? undefined : Date.parse(pinned);
if (fixed !== undefined && Number.isNaN(fixed)) {
  console.error(`invalid --now value: ${pinned}`);
  process.exit(1);
}
const clock = { now: () => fixed ?? Date.now() };
const app = createApp({ db, clock });
const server = app.listen(port, () => {
  const address = server.address();
  const bound = typeof address === 'object' && address ? address.port : port;
  console.log(`clinic-booking-api listening on port ${bound}`);
});
setInterval(() => sweepExpiredHolds(db, clock), 30_000).unref();
