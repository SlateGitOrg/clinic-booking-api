# clinic-booking-api

[![CI](https://github.com/SlateGitOrg/clinic-booking-api/actions/workflows/ci.yml/badge.svg)](https://github.com/SlateGitOrg/clinic-booking-api/actions/workflows/ci.yml)

![clinic-booking-api](assets/hero.png)

A booking API for a clinic group (Express 5, TypeScript, better-sqlite3, Luxon) that never double-books a clinician or a room, including when several worker threads write to the same database file, and that generates appointment slots correctly across daylight-saving changes. Opening hours are stored as local wall time and expanded per date under a documented DST policy, so the test suite can assert exact, hand-derived slot counts on the transition nights. All data in the repository is synthetic.

## The problem

A private GP and physiotherapy group runs in-person appointments in London and New York. An in-person visit needs a clinician and a suitable room (a standard room, a large room for an initial physio assessment, or a hydrotherapy pool), and the group also runs an overnight telehealth GP line that patients in other time zones use. Its two biggest complaint categories are double bookings, when two receptionists or the patient app grab the same slot, and appointments shifted by an hour after the clocks change, because recurring hours were stored in UTC.

This project handles both. A hold reserves every resource the visit needs inside one `BEGIN IMMEDIATE` transaction, and availability is kept in local time and converted per date.

## How it works

```mermaid
flowchart TD
    A["Weekly templates and date exceptions<br/>local wall time, per clinician and room"] --> B["expand.ts: expand each date in the site zone<br/>gap moves forward, overlap takes the earlier offset"]
    B --> C["UTC intervals with real elapsed length"]
    C --> D["Intersect clinician shifts with<br/>room opening hours (in-person services)"]
    D --> E["Subtract active holds and bookings<br/>room blocks include a 10 min cleaning buffer"]
    E --> F["Cut service-length slots aligned to<br/>local :00 / :15 / :30 / :45"]
    F --> G["GET /v1/sites/:id/slots<br/>render in the requested zone with explicit offsets"]
    G --> H["POST /v1/holds"]
    H --> I["BEGIN IMMEDIATE<br/>re-check shift, clinician overlap, room overlap<br/>insert one allocation per resource"]
    I -->|overlap| J["409 slot-taken"]
    I -->|free| K["held for 5 minutes"]
    K -->|"POST confirm: deposit authorised"| L["confirmed"]
    K -->|"5 minutes pass"| M["expired: slot is offered again"]
    L -->|"DELETE /v1/bookings/:id"| N["cancelled, lateCancel flag"]
```

DST policy (`src/availability/expand.ts`):

- A local time that does not exist (the spring-forward gap) is read with the offset in force before the change, so it moves forward by the length of the gap: 01:30 on 2026-03-29 in London becomes 02:30 BST.
- The same rule applies to an end time: a shift or exception that ends at 01:30 on the spring-forward night ends at 02:30 BST, so it runs an hour longer than written.
- A local time that occurs twice (the fall-back overlap) resolves to the earlier offset: 01:30 on 2026-10-25 is 01:30 +01:00.
- The start and end of each interval are resolved on their own, so an interval that spans a change keeps its real elapsed length. The 22:00-06:00 line is 8 hours on an ordinary night, 7 on the spring-forward night and 9 on the fall-back night.

## Quick start

Requires Node 22 or newer (Node 20 reached end of life in April 2026).

```bash
npm ci
npm test                      # 101 tests
npm run dst-report            # slot counts for the planted DST nights
npm run seed -- .tmp/clinic.db
npm run dev -- --db .tmp/clinic.db --now 2026-02-27T09:00:00Z --port 3000
```

`--now` pins the server clock, which keeps the seeded March 2026 data in the future. In another terminal:

```bash
curl 'localhost:3000/v1/sites/s2/slots?date=2026-03-29&service=gp-consult&tz=Asia/Kolkata'
curl -X POST localhost:3000/v1/holds -H 'content-type: application/json' \
  -d '{"clinicianId":"c10","serviceId":"gp-consult","start":"2026-03-29T09:00:00+01:00"}'
curl -X POST localhost:3000/v1/holds/1951/confirm -H 'content-type: application/json' -d '{"patientRef":"p-1"}'
curl -X DELETE localhost:3000/v1/bookings/1951
curl 'localhost:3000/v1/clinicians/c01/agenda?from=2026-03-16&to=2026-03-16'
```

| Route                                     | Purpose                                                                                         |
| ----------------------------------------- | ----------------------------------------------------------------------------------------------- |
| `GET /v1/sites/:id/slots?date&service&tz` | Slots that start on a local date, rendered in `tz` (default: the site zone).                    |
| `POST /v1/holds`                          | Hold a slot for 5 minutes: `201`, or `409 slot-taken`, `422 invalid-slot`.                      |
| `POST /v1/holds/:id/confirm`              | Authorise the deposit (a fake adapter) and confirm: `409 hold-expired`, `402 deposit-declined`. |
| `DELETE /v1/bookings/:id`                 | Cancel; `lateCancel` is true inside 24 hours local.                                             |
| `GET /v1/clinicians/:id/agenda?from&to`   | Bookings with `conflict: true` where a later exception overlaps them.                           |

The agenda does not validate the range: `to` earlier than `from` returns an empty list. `conflict` is raised only by exceptions (including half-day ones) on the clinician or the booked room; a booking outside the weekly template is not flagged.

Client errors keep their status (`400` for malformed JSON or a failed schema, `413` for an oversized body, `415` for an unsupported encoding). Anything unexpected answers `500 internal` with a generic message and its stack is written to stderr.

## Example output

`npm run dst-report` seeds an in-memory database (seed 21) and prints the planted nights:

```text
clinic-booking-api DST report (synthetic data, seed 21)

Overnight telehealth GP line, 22:00-06:00 local, 30-minute slots
site night            hours  slots  first slot -> last slot (local, with offset)
s1   2026-03-14/03-15 8      16     2026-03-14T22:00:00+00:00 -> 2026-03-15T05:30:00+00:00
s1   2026-03-28/03-29 7      14     2026-03-28T22:00:00+00:00 -> 2026-03-29T05:30:00+01:00
s1   2026-10-24/10-25 9      18     2026-10-24T22:00:00+01:00 -> 2026-10-25T05:30:00+00:00
s4   2026-03-07/03-08 7      14     2026-03-07T22:00:00-05:00 -> 2026-03-08T05:30:00-04:00
s4   2026-10-31/11-01 9      18     2026-10-31T22:00:00-04:00 -> 2026-11-01T05:30:00-05:00

s1 2026-03-28/03-29, slots starting in the missing hour 01:00-02:00: 0
s1 2026-10-24/10-25, slots starting in the repeated hour 01:00-02:00:
  2026-10-25T01:00:00+01:00, 2026-10-25T01:30:00+01:00, 2026-10-25T01:00:00+00:00, 2026-10-25T01:30:00+00:00

Sunday 09:00-13:00 template at Canary Wharf (s2), GP consultation, clinician c10
date         slots  first slot (UTC)      London                     Asia/Kolkata
2026-03-22   8      2026-03-22T09:00:00Z  2026-03-22T09:00:00+00:00  2026-03-22T14:30:00+05:30
                    last slot             2026-03-22T12:30:00+00:00  2026-03-22T18:00:00+05:30
2026-03-29   8      2026-03-29T08:00:00Z  2026-03-29T09:00:00+01:00  2026-03-29T13:30:00+05:30
                    last slot             2026-03-29T12:30:00+01:00  2026-03-29T17:00:00+05:30
```

The Sunday template reads 09:00-13:00 local. The clocks change that morning, so the same wall-clock hours start at 09:00Z on 03-22 and 08:00Z on 03-29, and a patient in Kolkata sees 14:30 and then 13:30.

The seed (`npm run seed`) creates 4 sites (3 in Europe/London, 1 in America/New_York), 18 clinicians, 10 rooms (2 hydrotherapy pools), 6 services and about 1,950 confirmed bookings between 2026-03-02 and 2026-04-12 at about 74% of in-person clinician time. Bank holidays, a pool maintenance day on 2026-03-10 and a half-day exception over an existing booking are planted.

## Design decisions

1. **Local wall time in the database, UTC on the wire.** Weekly templates and exceptions are stored as `HH:mm` on an ISO weekday and expanded for each date in the site's zone. Storing UTC hours would be simpler to query but moves every recurring shift by an hour at each change. The cost is an expansion step on every read, which is cheap because only a few dates around the query are expanded.
2. **Gap times move forward by the gap, not to the end of the gap.** 01:30 in a nonexistent hour becomes 02:30, which keeps the minutes-into-the-gap and matches how the clock would read if it had been left unchanged. The alternative (snap to 02:00) would make an exception that starts at 01:30 start earlier than the author meant. Ambiguous times take the first occurrence, so a shift that starts in the repeated hour starts as early as possible.
3. **The overlap check and the inserts share one `BEGIN IMMEDIATE` transaction.** SQLite takes the write lock before the first read, so a second connection waits (`busy_timeout`) and then sees the first one's rows. This holds across worker threads and processes that share the file; it does not extend to several database servers. Writes are serialised, which is acceptable for one clinic group and is the reason a check-then-insert version fails (`test/fixtures/naiveHold.ts`).
4. **The cleaning buffer is part of the room's allocation interval.** A room allocation ends 10 minutes after the service, so one overlap rule covers clinicians and rooms and the invariant "no two active allocations overlap" is a single SQL self-join. The buffer is fixed when the row is written, so changing the constant does not move existing bookings. Slots are cut from the clinician's free time and then filtered for a free room, which means a room's buffer removes slots without shifting the clinician's grid.
5. **Expiry is a timestamp comparison, not a job.** A hold is active while `expires_at > now`, with the clock injected, so a slot reappears the moment the hold lapses. The sweep only tidies status. A hold that expires exactly at its expiry instant counts as expired.
6. **"24 hours local" means one calendar day in the clinic zone.** A cancellation is late when it happens after the same wall-clock time on the previous calendar day, which is 23 or 25 elapsed hours across a change; `isLateCancel` is tested on 2026-03-29.

## Testing

`npm test` runs 105 vitest tests in 10 files. They pass with any process `TZ` (checked with Asia/Kolkata, America/Los_Angeles and Pacific/Auckland) and offline.

- `test/dst.test.ts`: exact slot counts for the overnight line (16 on an ordinary night, 14 on 2026-03-28/29, 18 on 2026-10-24/25, 14 and 18 for New York), the repeated hour rendered with `+01:00` and `+00:00`, the Sunday template at 09:00Z and 08:00Z, and the 02:30 BST exception.
- `test/holds.test.ts`, `test/slots.test.ts`: the cleaning buffer (blocked until 10:10, not for a different room), the large-room and pool rules, expiry at +5 min +1 s, late cancellation 23 hours out.
- `test/api.test.ts`: 25 concurrent `POST /v1/holds` give one `201` and 24 `409 slot-taken`; the same race against the naive implementation lets more than one through; agenda conflicts. The 25 requests share one JavaScript thread and `placeHold` is synchronous, so they run one after another: this test checks the API contract, and the transaction itself is proved by the worker-thread test and the naive contrast.
- `test/threads.test.ts`: 4 worker threads, each with its own connection to one WAL-mode database file, race for each of 50 slots and get exactly one hold per slot; a second race has 4 clinicians compete for 2 rooms.
- `test/property.test.ts`: fast-check, 300 runs of random hold, confirm, cancel, expire and sweep sequences. After every step no two active allocations overlap on any resource, and at the end every slot offered for each service at each site (lon, nyc, ops) can be held immediately (each probe is cancelled afterwards).
- `test/server.test.ts`: the command line rejects a `--port` that is not an integer from 0 to 65535.
- `test/seed.test.ts`: the seed is reproducible and has the documented shape, and the half-day exception is flagged by the agenda.

Lint, format, type check and build: `npm run lint`, `npm run format:check`, `npm run typecheck`, `npm run build`.

## Project layout

```text
src/
  availability/
    rules.ts      weekly templates and date exceptions in local time
    expand.ts     DST policy: local time to UTC, shifts and exceptions
    windows.ts    expanded availability, active allocations, room choice
    slots.ts      slot cutting, listing and rendering in a display zone
  booking/
    holds.ts      placeHold, confirmHold, cancelBooking, expiry sweep
    errors.ts     stable error codes and their HTTP status
  app.ts          Express routes
  catalog.ts      sites, clinicians, rooms, services
  db.ts           schema, connection pragmas, BEGIN IMMEDIATE helper
  deposit.ts      deposit gateway interface and a fake
  intervals.ts    interval algebra
  time.ts         zone, alignment and formatting helpers
  server.ts       command line entry point
scripts/
  seed.ts         synthetic data (seed 21)
  dst-report.ts   the report shown above
test/             unit, API, thread and property tests
  workers/racer.ts  worker thread used by the race test
  fixtures/naiveHold.ts  a deliberately naive hold, for the contrast test
```

## License

MIT
