import { addDays, DAY, MINUTE, offsetMinutesAt } from '../time.js';
import type { Interval } from '../intervals.js';

/**
 * DST policy for availability stored as local wall time.
 *
 * - A local time that does not exist (spring-forward gap) is read with the offset in force before
 *   the change, so it moves forward by the length of the gap: 01:30 on the night London goes to
 *   BST is 01:30Z, which is 02:30 BST.
 * - The same rule applies to an end: a shift or exception that ends at 01:30 on the spring-forward
 *   night ends at 02:30 BST, so it covers the gap as well and is an hour longer than written.
 * - A local time that occurs twice (fall-back overlap) resolves to the first occurrence, the one
 *   with the earlier (larger) offset.
 * - Start and end of an interval are resolved independently, so an interval that spans a change
 *   keeps its real elapsed length: 22:00-06:00 is 7 hours on the spring-forward night and 9 hours
 *   on the fall-back night.
 */
export const DST_POLICY =
  'nonexistent local times move forward by the gap; ambiguous local times take the earlier offset';

export interface ClockWindow {
  /** Minutes after local midnight of the start date. */
  startMin: number;
  /** Minutes after local midnight; 1440 means the end of the day. */
  endMin: number;
}

/**
 * Resolves a local wall-clock time to an instant. `minuteOfDay` may reach 1440 or beyond, in which
 * case the date rolls forward.
 */
export function resolveLocal(zoneName: string, isoDate: string, minuteOfDay: number): number {
  const extraDays = Math.floor(minuteOfDay / 1440);
  const date = addDays(isoDate, extraDays);
  const minutes = minuteOfDay - extraDays * 1440;
  const [y, m, d] = date.split('-').map(Number) as [number, number, number];
  const wall = Date.UTC(y, m - 1, d, 0, minutes);
  const before = offsetMinutesAt(wall - DAY, zoneName);
  const after = offsetMinutesAt(wall + DAY, zoneName);
  const valid: number[] = [];
  for (const offset of new Set([before, after])) {
    const ts = wall - offset * MINUTE;
    if (offsetMinutesAt(ts, zoneName) === offset) valid.push(ts);
  }
  if (valid.length > 0) return Math.min(...valid);
  return wall - before * MINUTE;
}

/** One shift starting on `startDate`; an end at or before the start runs past midnight. */
export function expandShift(zoneName: string, startDate: string, window: ClockWindow): Interval {
  const endMin = window.endMin <= window.startMin ? window.endMin + 1440 : window.endMin;
  return {
    start: resolveLocal(zoneName, startDate, window.startMin),
    end: resolveLocal(zoneName, startDate, endMin),
  };
}

/** A same-day blocked window, for example 13:00-17:30 or the whole day as 00:00-24:00. */
export function expandException(zoneName: string, date: string, window: ClockWindow): Interval {
  return {
    start: resolveLocal(zoneName, date, window.startMin),
    end: resolveLocal(zoneName, date, window.endMin),
  };
}
