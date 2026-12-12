import express, { type ErrorRequestHandler, type Express } from 'express';
import { DateTime } from 'luxon';
import { z } from 'zod';
import { resolveLocal } from './availability/expand.js';
import { listSlots, renderSlot } from './availability/slots.js';
import { ownerBlocks } from './availability/windows.js';
import { getClinician, getService, getSite } from './catalog.js';
import { stmt, type Db } from './db.js';
import { FakeDepositGateway, type DepositGateway } from './deposit.js';
import { BookingError } from './booking/errors.js';
import {
  assertConfirmable,
  cancelBooking,
  confirmHold,
  getBooking,
  placeHold,
  type Booking,
  type Clock,
  type HoldRequest,
} from './booking/holds.js';
import { addDays, formatInZone, formatUtc, isIsoDate, isValidZone } from './time.js';
import { overlaps } from './intervals.js';

export type HoldFn = (db: Db, req: HoldRequest, clock: Clock) => Booking | Promise<Booking>;

export interface AppDeps {
  db: Db;
  clock: Clock;
  deposits?: DepositGateway;
  /** Replaceable so tests can show what a non-transactional implementation does. */
  holdFn?: HoldFn;
  /** Receives every unexpected (5xx) error; defaults to writing the stack to stderr. */
  logError?: (err: unknown) => void;
}

const isoDate = z.string().refine(isIsoDate, 'expected yyyy-mm-dd');
const zoneName = z.string().refine(isValidZone, 'unknown IANA time zone');
const id = z.coerce.number().int().positive();

const holdBody = z.object({
  clinicianId: z.string().min(1),
  serviceId: z.string().min(1),
  start: z.iso.datetime({ offset: true }),
  patientRef: z.string().min(1).max(100).optional(),
});

const confirmBody = z.object({ patientRef: z.string().min(1).max(100).optional() }).default({});

function renderBooking(b: Booking, zone: string) {
  return {
    id: b.id,
    status: b.status,
    siteId: b.siteId,
    clinicianId: b.clinicianId,
    serviceId: b.serviceId,
    roomId: b.roomId,
    start: formatUtc(b.startMs),
    end: formatUtc(b.endMs),
    startLocal: formatInZone(b.startMs, zone),
    endLocal: formatInZone(b.endMs, zone),
    expiresAt: b.expiresAtMs === null ? null : formatUtc(b.expiresAtMs),
    lateCancel: b.lateCancel,
  };
}

function zoneForBooking(db: Db, b: Booking): string {
  return getSite(db, b.siteId)?.zone ?? 'UTC';
}

export function createApp(deps: AppDeps): Express {
  const { db, clock } = deps;
  const deposits = deps.deposits ?? new FakeDepositGateway();
  const hold: HoldFn = deps.holdFn ?? placeHold;
  const logError =
    deps.logError ??
    ((err: unknown) => {
      process.stderr.write(
        `unhandled error: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`,
      );
    });
  const app = express();
  app.use(express.json());

  app.get('/v1/sites/:id/slots', (req, res) => {
    const q = z
      .object({
        date: isoDate,
        service: z.string().min(1),
        tz: zoneName.optional(),
        clinician: z.string().min(1).optional(),
      })
      .parse(req.query);
    const site = getSite(db, req.params.id);
    if (!site) throw new BookingError('not-found', `no site ${req.params.id}`);
    if (!getService(db, q.service)) throw new BookingError('not-found', `no service ${q.service}`);
    const tz = q.tz ?? site.zone;
    const fromMs = resolveLocal(site.zone, q.date, 0);
    const toMs = resolveLocal(site.zone, addDays(q.date, 1), 0);
    const slots = listSlots(
      db,
      { siteId: site.id, serviceId: q.service, fromMs, toMs, clinicianId: q.clinician },
      clock.now(),
    );
    res.json({
      siteId: site.id,
      serviceId: q.service,
      date: q.date,
      siteZone: site.zone,
      displayZone: tz,
      slots: slots.map((s) => renderSlot(s, tz)),
    });
  });

  app.post('/v1/holds', async (req, res) => {
    const body = holdBody.parse(req.body);
    const startMs = DateTime.fromISO(body.start, { setZone: true }).toMillis();
    const booking = await hold(
      db,
      {
        clinicianId: body.clinicianId,
        serviceId: body.serviceId,
        startMs,
        patientRef: body.patientRef,
      },
      clock,
    );
    res.status(201).json(renderBooking(booking, zoneForBooking(db, booking)));
  });

  app.post('/v1/holds/:id/confirm', async (req, res) => {
    const bookingId = id.parse(req.params.id);
    const body = confirmBody.parse(req.body ?? {});
    const booking = getBooking(db, bookingId);
    if (!booking) throw new BookingError('not-found', `no booking ${bookingId}`);
    assertConfirmable(booking, clock.now());
    const service = getService(db, booking.serviceId);
    const patientRef = body.patientRef ?? booking.patientRef;
    const auth = await deposits.authorise({
      bookingId,
      amountMinor: service?.depositMinor ?? 0,
      patientRef,
    });
    if (!auth.ok) throw new BookingError('deposit-declined', auth.reason);
    try {
      const confirmed = confirmHold(db, bookingId, clock, {
        patientRef,
        depositRef: auth.reference,
      });
      res.json(renderBooking(confirmed, zoneForBooking(db, confirmed)));
    } catch (err) {
      await deposits.release(auth.reference);
      throw err;
    }
  });

  app.delete('/v1/bookings/:id', (req, res) => {
    const cancelled = cancelBooking(db, id.parse(req.params.id), clock);
    res.json(renderBooking(cancelled, zoneForBooking(db, cancelled)));
  });

  app.get('/v1/clinicians/:id/agenda', (req, res) => {
    const q = z.object({ from: isoDate, to: isoDate, tz: zoneName.optional() }).parse(req.query);
    const clinician = getClinician(db, req.params.id);
    if (!clinician) throw new BookingError('not-found', `no clinician ${req.params.id}`);
    const site = getSite(db, clinician.siteId);
    if (!site) throw new BookingError('not-found', `no site ${clinician.siteId}`);
    const tz = q.tz ?? site.zone;
    const fromMs = resolveLocal(site.zone, q.from, 0);
    const toMs = resolveLocal(site.zone, addDays(q.to, 1), 0);
    const rows = stmt(
      db,
      `SELECT id FROM bookings WHERE clinician_id = ? AND start_utc >= ? AND start_utc < ?
           AND (status = 'confirmed' OR status = 'cancelled' OR (status = 'held' AND expires_at > ?))
         ORDER BY start_utc, id`,
    ).all(clinician.id, fromMs, toMs, clock.now()) as { id: number }[];

    const blocks = ownerBlocks(db, 'clinician', clinician.id, site.zone, fromMs, toMs);
    const bookings = rows.map((r) => getBooking(db, r.id) as Booking);
    const roomBlocks = new Map<string, ReturnType<typeof ownerBlocks>>();
    for (const b of bookings) {
      if (b.roomId && !roomBlocks.has(b.roomId)) {
        roomBlocks.set(b.roomId, ownerBlocks(db, 'room', b.roomId, site.zone, fromMs, toMs));
      }
    }
    res.json({
      clinicianId: clinician.id,
      from: q.from,
      to: q.to,
      displayZone: tz,
      bookings: bookings.map((b) => {
        const span = { start: b.startMs, end: b.endMs };
        const hits = [
          ...blocks.map((x) => ({ ownerType: 'clinician', ownerId: clinician.id, ...x })),
          ...(b.roomId
            ? (roomBlocks.get(b.roomId) ?? []).map((x) => ({
                ownerType: 'room',
                ownerId: b.roomId as string,
                ...x,
              }))
            : []),
        ].filter((x) => overlaps(span, x.interval));
        const live = b.status === 'confirmed' || b.status === 'held';
        return {
          ...renderBooking(b, tz),
          conflict: live && hits.length > 0,
          conflictReasons: live
            ? hits.map((h) => ({
                ownerType: h.ownerType,
                ownerId: h.ownerId,
                date: h.exception.date,
                reason: h.exception.reason,
              }))
            : [],
        };
      }),
    });
  });

  app.use((_req, _res, next) => {
    next(new BookingError('not-found', 'no such route'));
  });

  const httpStatusOf = (err: unknown): number | undefined => {
    const status = (err as { status?: unknown } | null)?.status;
    return typeof status === 'number' && Number.isInteger(status) ? status : undefined;
  };
  const clientMessage = (err: unknown, status: number): string => {
    if (status === 413) return 'request body too large';
    if (status === 415) return 'unsupported content type';
    const msg = (err as { message?: unknown } | null)?.message;
    return typeof msg === 'string' && msg !== '' ? msg : 'bad request';
  };

  const onError: ErrorRequestHandler = (err, _req, res, _next) => {
    if (err instanceof BookingError) {
      res.status(err.status).json({ error: err.code, message: err.message });
    } else if (err instanceof z.ZodError) {
      res.status(400).json({
        error: 'invalid-request',
        message: err.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; '),
      });
    } else if (err instanceof SyntaxError) {
      res.status(400).json({ error: 'invalid-request', message: 'malformed JSON body' });
    } else {
      const status = httpStatusOf(err);
      if (status !== undefined && status >= 400 && status < 500) {
        res.status(status).json({ error: 'invalid-request', message: clientMessage(err, status) });
      } else {
        logError(err);
        res.status(500).json({ error: 'internal', message: 'unexpected error' });
      }
    }
  };
  app.use(onError);
  return app;
}
