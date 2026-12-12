import type { Server } from 'node:http';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { addException } from '../src/availability/rules.js';
import { FakeDepositGateway, type DepositGateway } from '../src/deposit.js';
import type { Db } from '../src/db.js';
import { HOUR, MINUTE } from '../src/time.js';
import { createNaiveHold } from './fixtures/naiveHold.js';
import { TestClock, memoryWorld } from './helpers/world.js';

let db: Db;
let clock: TestClock;
let deposits: FakeDepositGateway;
let server: Server;
let api: ReturnType<typeof request>;

function start(app = createApp({ db, clock, deposits })): void {
  server = app.listen(0);
  api = request(server);
}

beforeEach(() => {
  db = memoryWorld();
  clock = new TestClock();
  deposits = new FakeDepositGateway();
  start();
});
afterEach(async () => {
  await new Promise((resolve) => server.close(resolve));
});

const hold = (clinicianId: string, serviceId: string, startIso: string, extra = {}) =>
  api.post('/v1/holds').send({ clinicianId, serviceId, start: startIso, ...extra });

describe('GET /v1/sites/:id/slots', () => {
  it('lists slots with UTC times and the display zone offset', async () => {
    const res = await api.get('/v1/sites/lon/slots').query({
      date: '2026-03-02',
      service: 'consult30',
      tz: 'Asia/Kolkata',
    });
    expect(res.status).toBe(200);
    expect(res.body.slots).toHaveLength(56);
    expect(res.body.slots[0]).toEqual({
      clinicianId: 'gp1',
      start: '2026-03-02T08:00:00Z',
      end: '2026-03-02T08:30:00Z',
      startLocal: '2026-03-02T13:30:00+05:30',
      endLocal: '2026-03-02T14:00:00+05:30',
    });
    expect(res.body).toMatchObject({ siteZone: 'Europe/London', displayZone: 'Asia/Kolkata' });
  });

  it('defaults to the site zone and shows summer time offsets', async () => {
    const res = await api
      .get('/v1/sites/lon/slots')
      .query({ date: '2026-03-30', service: 'consult30', clinician: 'gp1' });
    expect(res.body.slots[0]).toMatchObject({
      start: '2026-03-30T07:00:00Z',
      startLocal: '2026-03-30T08:00:00+01:00',
    });
  });

  it('answers 23, 24 and 25 hour days from local midnight', async () => {
    const count = async (date: string) =>
      (await api.get('/v1/sites/ops/slots').query({ date, service: 'tele30' })).body.slots.length;
    expect(await count('2026-03-28')).toBe(48);
    expect(await count('2026-03-29')).toBe(46);
    expect(await count('2026-10-25')).toBe(50);
  });

  it.each([
    ['a malformed date', { date: '2026-3-2', service: 'consult30' }, 400],
    ['an unknown time zone', { date: '2026-03-02', service: 'consult30', tz: 'Mars/Base' }, 400],
    ['a missing service', { date: '2026-03-02' }, 400],
    ['an unknown service', { date: '2026-03-02', service: 'nope' }, 404],
  ])('rejects %s', async (_label, query, status) => {
    const res = await api.get('/v1/sites/lon/slots').query(query);
    expect(res.status).toBe(status);
  });

  it('answers 404 for an unknown site and for an unknown route', async () => {
    expect(
      (await api.get('/v1/sites/zzz/slots').query({ date: '2026-03-02', service: 'consult30' }))
        .status,
    ).toBe(404);
    expect((await api.get('/v1/nothing')).body).toMatchObject({ error: 'not-found' });
  });
});

describe('holds, confirmation and cancellation', () => {
  it('places a hold, hides the slot, confirms with a deposit and returns the booking', async () => {
    const res = await hold('gp1', 'consult30', '2026-03-02T10:00:00Z', { patientRef: 'p-7' });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      status: 'held',
      roomId: 'r1',
      expiresAt: '2026-02-27T09:05:00Z',
    });

    const listed = await api
      .get('/v1/sites/lon/slots')
      .query({ date: '2026-03-02', service: 'consult30', clinician: 'gp1' });
    expect(listed.body.slots.map((s: { start: string }) => s.start)).not.toContain(
      '2026-03-02T10:00:00Z',
    );

    const confirmed = await api.post(`/v1/holds/${res.body.id}/confirm`).send({});
    expect(confirmed.status).toBe(200);
    expect(confirmed.body).toMatchObject({ status: 'confirmed', expiresAt: null });
    const row = db
      .prepare('SELECT deposit_ref d, patient_ref p FROM bookings WHERE id = ?')
      .get(res.body.id);
    expect(row).toEqual({ d: `fake-auth-${res.body.id}-2500`, p: 'p-7' });
  });

  it('accepts an offset start time and stores the instant', async () => {
    const res = await hold('gp1', 'consult30', '2026-03-02T15:30:00+05:30');
    expect(res.status).toBe(201);
    expect(res.body.start).toBe('2026-03-02T10:00:00Z');
  });

  it('answers a declined deposit with 402 and leaves the hold to retry', async () => {
    const res = await hold('gp1', 'consult30', '2026-03-02T10:00:00Z');
    const declined = await api
      .post(`/v1/holds/${res.body.id}/confirm`)
      .send({ patientRef: 'declined-card' });
    expect(declined.status).toBe(402);
    expect(declined.body.error).toBe('deposit-declined');
    const retry = await api.post(`/v1/holds/${res.body.id}/confirm`).send({ patientRef: 'p-1' });
    expect(retry.status).toBe(200);
  });

  it('answers 409 hold-expired when confirming after the 5 minute window', async () => {
    const res = await hold('gp1', 'consult30', '2026-03-02T10:00:00Z');
    clock.advance(5 * MINUTE + 1000);
    const late = await api.post(`/v1/holds/${res.body.id}/confirm`).send({});
    expect(late.status).toBe(409);
    expect(late.body.error).toBe('hold-expired');
    expect(deposits.released).toEqual([]);
  });

  it('voids the deposit when the hold expires while the card is being authorised', async () => {
    const slow: DepositGateway = {
      async authorise(req) {
        clock.advance(6 * MINUTE);
        return { ok: true, reference: `slow-${req.bookingId}` };
      },
      async release(reference) {
        released.push(reference);
      },
    };
    const released: string[] = [];
    await new Promise((resolve) => server.close(resolve));
    start(createApp({ db, clock, deposits: slow }));
    const res = await hold('gp1', 'consult30', '2026-03-02T10:00:00Z');
    const late = await api.post(`/v1/holds/${res.body.id}/confirm`).send({});
    expect(late.body.error).toBe('hold-expired');
    expect(released).toEqual([`slow-${res.body.id}`]);
  });

  it('answers 409 slot-taken and 422 invalid-slot with stable codes', async () => {
    await hold('gp1', 'consult30', '2026-03-02T10:00:00Z');
    expect((await hold('gp1', 'consult30', '2026-03-02T10:00:00Z')).body.error).toBe('slot-taken');
    const out = await hold('gp1', 'consult30', '2026-03-02T22:00:00Z');
    expect(out.status).toBe(422);
    expect(out.body.error).toBe('invalid-slot');
  });

  it('validates the body', async () => {
    expect((await api.post('/v1/holds').send({ clinicianId: 'gp1' })).status).toBe(400);
    expect((await hold('gp1', 'consult30', 'tomorrow morning')).status).toBe(400);
    const bad = await api.post('/v1/holds').set('Content-Type', 'application/json').send('{oops');
    expect(bad.status).toBe(400);
    expect((await api.post('/v1/holds/abc/confirm').send({})).status).toBe(400);
    expect((await api.post('/v1/holds/999/confirm').send({})).status).toBe(404);
  });

  it('flags a cancellation 23 hours before the start as late', async () => {
    const res = await hold('gp1', 'consult30', '2026-03-04T10:00:00Z');
    await api.post(`/v1/holds/${res.body.id}/confirm`).send({});
    clock.ms = Date.UTC(2026, 2, 4, 10, 0) - 23 * HOUR;
    const cancelled = await api.delete(`/v1/bookings/${res.body.id}`);
    expect(cancelled.status).toBe(200);
    expect(cancelled.body).toMatchObject({ status: 'cancelled', lateCancel: true });
    expect((await api.delete(`/v1/bookings/${res.body.id}`)).status).toBe(409);
  });
});

describe('concurrent requests', () => {
  // Starts 10:00, 10:15, 10:30 and 10:45 with a 60-minute service all overlap each other.
  const starts = ['10:00', '10:15', '10:30', '10:45'];
  const race = () =>
    Promise.all(
      Array.from({ length: 25 }, (_, i) =>
        hold('gp1', 'tele60', `2026-03-02T${starts[i % starts.length]}:00Z`, {
          patientRef: `p-${i}`,
        }),
      ),
    );

  it('25 requests for overlapping slots of one clinician: one 201 and 24 409 slot-taken', async () => {
    const results = await race();
    expect(results.filter((r) => r.status === 201)).toHaveLength(1);
    const rejected = results.filter((r) => r.status === 409);
    expect(rejected).toHaveLength(24);
    expect(new Set(rejected.map((r) => r.body.error))).toEqual(new Set(['slot-taken']));
    expect(db.prepare('SELECT COUNT(*) n FROM allocations').get()).toEqual({ n: 1 });
  });

  it('the same race against a check-then-insert implementation lets more than one through', async () => {
    await new Promise((resolve) => server.close(resolve));
    start(createApp({ db, clock, deposits, holdFn: createNaiveHold(150) }));
    const results = await race();
    const created = results.filter((r) => r.status === 201).length;
    expect(created).toBeGreaterThan(1);
    expect(db.prepare('SELECT COUNT(*) n FROM allocations').get()).toEqual({ n: created });
  });
});

describe('GET /v1/clinicians/:id/agenda', () => {
  async function book(clinician: string, iso: string) {
    const res = await hold(clinician, 'consult30', iso);
    await api.post(`/v1/holds/${res.body.id}/confirm`).send({});
    return res.body.id as number;
  }

  it('flags the booking that overlaps a new half-day exception and not the others', async () => {
    const morning = await book('gp1', '2026-03-03T10:00:00Z');
    const afternoon = await book('gp1', '2026-03-03T14:00:00Z');
    addException(db, {
      ownerType: 'clinician',
      ownerId: 'gp1',
      date: '2026-03-03',
      start: '13:00',
      end: '18:00',
      reason: 'half day: training',
    });
    const res = await api
      .get('/v1/clinicians/gp1/agenda')
      .query({ from: '2026-03-03', to: '2026-03-03' });
    expect(res.status).toBe(200);
    const byId = new Map(res.body.bookings.map((b: { id: number }) => [b.id, b]));
    expect(byId.get(morning)).toMatchObject({ conflict: false, conflictReasons: [] });
    expect(byId.get(afternoon)).toMatchObject({
      conflict: true,
      conflictReasons: [
        {
          ownerType: 'clinician',
          ownerId: 'gp1',
          date: '2026-03-03',
          reason: 'half day: training',
        },
      ],
    });
  });

  it('flags a booking whose room is later closed', async () => {
    const id = await book('gp1', '2026-03-03T10:00:00Z');
    addException(db, {
      ownerType: 'room',
      ownerId: 'r1',
      date: '2026-03-03',
      start: '00:00',
      end: '24:00',
      reason: 'burst pipe',
    });
    const res = await api
      .get('/v1/clinicians/gp1/agenda')
      .query({ from: '2026-03-03', to: '2026-03-03' });
    expect(res.body.bookings[0]).toMatchObject({
      id,
      conflict: true,
      conflictReasons: [{ ownerType: 'room', ownerId: 'r1', reason: 'burst pipe' }],
    });
  });

  it('lists a late cancellation with lateCancel true, in the requested zone, and not expired holds', async () => {
    const id = await book('gp1', '2026-03-03T10:00:00Z');
    clock.ms = Date.UTC(2026, 2, 3, 10, 0) - 23 * HOUR;
    await api.delete(`/v1/bookings/${id}`);
    await hold('gp1', 'consult30', '2026-03-03T12:00:00Z');
    clock.advance(10 * MINUTE);
    const res = await api
      .get('/v1/clinicians/gp1/agenda')
      .query({ from: '2026-03-03', to: '2026-03-03', tz: 'Asia/Kolkata' });
    expect(res.body.bookings).toHaveLength(1);
    expect(res.body.bookings[0]).toMatchObject({
      status: 'cancelled',
      lateCancel: true,
      conflict: false,
      startLocal: '2026-03-03T15:30:00+05:30',
    });
  });

  it('answers 404 for an unknown clinician and 400 for a missing range', async () => {
    expect(
      (await api.get('/v1/clinicians/zzz/agenda').query({ from: '2026-03-03', to: '2026-03-03' }))
        .status,
    ).toBe(404);
    expect((await api.get('/v1/clinicians/gp1/agenda')).status).toBe(400);
  });
});

describe('error mapping', () => {
  it('keeps the status of body-parser client errors instead of answering 500', async () => {
    const big = await api.post('/v1/holds').send({ pad: 'x'.repeat(200_000) });
    expect(big.status).toBe(413);
    expect(big.body.error).toBe('invalid-request');
    const encoded = await api
      .post('/v1/holds')
      .set('Content-Type', 'application/json')
      .set('Content-Encoding', 'rot13')
      .send('{}');
    expect(encoded.status).toBe(415);
    expect(encoded.body.error).toBe('invalid-request');
  });

  it('logs an unexpected error and answers 500 without leaking its message', async () => {
    const logged: unknown[] = [];
    await new Promise((resolve) => server.close(resolve));
    start(
      createApp({
        db,
        clock,
        deposits,
        logError: (err) => logged.push(err),
        holdFn: () => {
          throw new Error('SQLITE_BUSY: database is locked');
        },
      }),
    );
    const res = await hold('gp1', 'consult30', '2026-03-03T10:00:00Z');
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ error: 'internal', message: 'unexpected error' });
    expect(logged).toHaveLength(1);
    expect(String(logged[0])).toContain('SQLITE_BUSY');
  });
});
