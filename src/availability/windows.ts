import { suitableRooms, type Room, type Service } from '../catalog.js';
import { stmt, type Db } from '../db.js';
import {
  anyOverlap,
  covers,
  mergeIntervals,
  subtractIntervals,
  type Interval,
} from '../intervals.js';
import { addDays, localDateOf, MINUTE, weekdayOf } from '../time.js';
import { ROOM_BUFFER_MIN } from '../catalog.js';
import { expandException, expandShift } from './expand.js';
import { loadExceptions, loadWeeklyRules, type ExceptionRule, type OwnerType } from './rules.js';

function dateRange(zone: string, fromMs: number, toMs: number): string[] {
  const first = addDays(localDateOf(fromMs, zone), -1);
  const last = addDays(localDateOf(toMs, zone), 1);
  const out: string[] = [];
  for (let d = first; d <= last; d = addDays(d, 1)) out.push(d);
  return out;
}

export interface Block {
  interval: Interval;
  exception: ExceptionRule;
}

/** Exception windows of an owner, as UTC intervals, for the local dates around [fromMs, toMs]. */
export function ownerBlocks(
  db: Db,
  ownerType: OwnerType,
  ownerId: string,
  zone: string,
  fromMs: number,
  toMs: number,
): Block[] {
  const dates = dateRange(zone, fromMs, toMs);
  const first = dates[0] as string;
  const last = dates[dates.length - 1] as string;
  return loadExceptions(db, ownerType, ownerId, first, last).map((exception) => ({
    exception,
    interval: expandException(zone, exception.date, exception),
  }));
}

/** Weekly template expanded to UTC for the dates around [fromMs, toMs], minus exceptions; merged. */
export function ownerWindows(
  db: Db,
  ownerType: OwnerType,
  ownerId: string,
  zone: string,
  fromMs: number,
  toMs: number,
): Interval[] {
  const rules = loadWeeklyRules(db, ownerType, ownerId);
  const shifts: Interval[] = [];
  for (const date of dateRange(zone, fromMs, toMs)) {
    const weekday = weekdayOf(date);
    for (const rule of rules) {
      if (rule.weekday === weekday) shifts.push(expandShift(zone, date, rule));
    }
  }
  const blocks = mergeIntervals(
    ownerBlocks(db, ownerType, ownerId, zone, fromMs, toMs).map((b) => b.interval),
  );
  return subtractIntervals(mergeIntervals(shifts), blocks);
}

/**
 * Intervals during which the resource is taken by a confirmed booking or an unexpired hold.
 * Room allocations already include the cleaning buffer.
 */
export function loadBusy(
  db: Db,
  type: OwnerType,
  id: string,
  fromMs: number,
  toMs: number,
  nowMs: number,
): Interval[] {
  const rows = stmt(
    db,
    `SELECT a.start_utc AS start, a.end_utc AS end FROM allocations a
       JOIN bookings b ON b.id = a.booking_id
       WHERE a.resource_type = ? AND a.resource_id = ? AND a.start_utc < ? AND a.end_utc > ?
         AND (b.status = 'confirmed' OR (b.status = 'held' AND b.expires_at > ?))`,
  ).all(type, id, toMs, fromMs, nowMs) as Interval[];
  return mergeIntervals(rows);
}

/** Ids of active bookings holding the resource anywhere in [startMs, endMs). */
export function activeConflicts(
  db: Db,
  type: OwnerType,
  id: string,
  startMs: number,
  endMs: number,
  nowMs: number,
): number[] {
  const rows = stmt(
    db,
    `SELECT a.booking_id AS id FROM allocations a
       JOIN bookings b ON b.id = a.booking_id
       WHERE a.resource_type = ? AND a.resource_id = ? AND a.start_utc < ? AND a.end_utc > ?
         AND (b.status = 'confirmed' OR (b.status = 'held' AND b.expires_at > ?))
       ORDER BY a.booking_id`,
  ).all(type, id, endMs, startMs, nowMs) as { id: number }[];
  return rows.map((r) => r.id);
}

export interface RoomState {
  room: Room;
  open: Interval[];
  busy: Interval[];
}

export function loadRoomStates(
  db: Db,
  siteId: string,
  zone: string,
  service: Service,
  fromMs: number,
  toMs: number,
  nowMs: number,
): RoomState[] {
  return suitableRooms(db, siteId, service).map((room) => ({
    room,
    open: ownerWindows(db, 'room', room.id, zone, fromMs, toMs),
    busy: loadBusy(db, 'room', room.id, fromMs, toMs, nowMs),
  }));
}

export type RoomPick = { room: Room } | { room: undefined; anyOpen: boolean };

/** Lowest-id room that is open over the slot and free over the slot plus the cleaning buffer. */
export function pickRoom(states: readonly RoomState[], startMs: number, endMs: number): RoomPick {
  let anyOpen = false;
  for (const s of states) {
    if (!covers(s.open, startMs, endMs)) continue;
    anyOpen = true;
    if (!anyOverlap(s.busy, startMs, endMs + ROOM_BUFFER_MIN * MINUTE)) return { room: s.room };
  }
  return { room: undefined, anyOpen };
}
