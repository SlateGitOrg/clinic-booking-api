import { parentPort, workerData } from 'node:worker_threads';
import { BookingError } from '../../src/booking/errors.js';
import { placeHold } from '../../src/booking/holds.js';
import { openDb } from '../../src/db.js';

export interface RacerJob {
  dbPath: string;
  nowMs: number;
  clinicianId: string;
  serviceId: string;
  /** Slot start instants to try, in order. */
  starts: number[];
  gate: SharedArrayBuffer;
}

export interface RacerResult {
  clinicianId: string;
  outcomes: { startMs: number; result: 'held' | string }[];
}

const job = workerData as RacerJob;
const db = openDb(job.dbPath, { busyTimeoutMs: 30_000 });
const gate = new Int32Array(job.gate);

parentPort?.postMessage({ type: 'ready' });
// Every worker parks here until the main thread opens the gate, so the attempts really overlap.
Atomics.wait(gate, 0, 0, 30_000);

const outcomes: RacerResult['outcomes'] = [];
for (const startMs of job.starts) {
  try {
    placeHold(
      db,
      { clinicianId: job.clinicianId, serviceId: job.serviceId, startMs },
      { now: () => job.nowMs },
    );
    outcomes.push({ startMs, result: 'held' });
  } catch (err) {
    if (!(err instanceof BookingError)) throw err;
    outcomes.push({ startMs, result: err.code });
  }
}
db.close();
parentPort?.postMessage({ type: 'done', clinicianId: job.clinicianId, outcomes });
