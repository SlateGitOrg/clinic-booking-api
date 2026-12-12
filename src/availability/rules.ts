import type { Database } from 'better-sqlite3';
import { stmt } from '../db.js';
import { z } from 'zod';
import { isIsoDate } from '../time.js';
import type { ClockWindow } from './expand.js';

export type OwnerType = 'clinician' | 'room';

/** A weekly template row: local wall-clock hours on one ISO weekday (1 = Monday) at the owner's site. */
export interface WeeklyRule extends ClockWindow {
  ownerType: OwnerType;
  ownerId: string;
  weekday: number;
}

/** A date exception: a blocked local window on one calendar date. */
export interface ExceptionRule extends ClockWindow {
  id: number;
  ownerType: OwnerType;
  ownerId: string;
  date: string;
  reason: string;
}

export function parseClock(text: string, allowEndOfDay: boolean): number {
  const match = /^(\d{2}):(\d{2})$/.exec(text);
  if (!match) throw new RangeError(`invalid local time: ${text}`);
  const minutes = Number(match[1]) * 60 + Number(match[2]);
  const ok = minutes < 1440 || (allowEndOfDay && minutes === 1440);
  if (!ok || Number(match[2]) > 59) throw new RangeError(`invalid local time: ${text}`);
  return minutes;
}

export function formatClock(minutes: number): string {
  const h = String(Math.floor(minutes / 60)).padStart(2, '0');
  const m = String(minutes % 60).padStart(2, '0');
  return `${h}:${m}`;
}

const clock = z.string().regex(/^\d{2}:\d{2}$/);

const weeklySchema = z.object({
  ownerType: z.enum(['clinician', 'room']),
  ownerId: z.string().min(1),
  weekday: z.number().int().min(1).max(7),
  start: clock,
  end: clock,
});

const exceptionSchema = z.object({
  ownerType: z.enum(['clinician', 'room']),
  ownerId: z.string().min(1),
  date: z.string().refine(isIsoDate, 'expected yyyy-mm-dd'),
  start: clock,
  end: clock,
  reason: z.string().min(1),
});

export type WeeklyRuleInput = z.input<typeof weeklySchema>;
export type ExceptionInput = z.input<typeof exceptionSchema>;

/** Adds a weekly template row. An end at or before the start is an overnight shift. */
export function addWeeklyRule(db: Database, input: WeeklyRuleInput): void {
  const rule = weeklySchema.parse(input);
  const start = parseClock(rule.start, false);
  const end = parseClock(rule.end, true);
  if (start === end) throw new RangeError('a shift cannot start and end at the same time');
  stmt(
    db,
    'INSERT INTO shift_rules (owner_type, owner_id, weekday, start_min, end_min) VALUES (?,?,?,?,?)',
  ).run(rule.ownerType, rule.ownerId, rule.weekday, start, end);
}

/** Adds a blocked window on one local date. The window must end after it starts, on the same day. */
export function addException(db: Database, input: ExceptionInput): number {
  const ex = exceptionSchema.parse(input);
  const start = parseClock(ex.start, false);
  const end = parseClock(ex.end, true);
  if (end <= start) throw new RangeError('an exception must end after it starts');
  const info = stmt(
    db,
    'INSERT INTO exceptions (owner_type, owner_id, local_date, start_min, end_min, reason) VALUES (?,?,?,?,?,?)',
  ).run(ex.ownerType, ex.ownerId, ex.date, start, end, ex.reason);
  return Number(info.lastInsertRowid);
}

interface WeeklyRow {
  weekday: number;
  start_min: number;
  end_min: number;
}

export function loadWeeklyRules(db: Database, ownerType: OwnerType, ownerId: string): WeeklyRule[] {
  const rows = stmt(
    db,
    'SELECT weekday, start_min, end_min FROM shift_rules WHERE owner_type = ? AND owner_id = ? ORDER BY weekday, start_min, id',
  ).all(ownerType, ownerId) as WeeklyRow[];
  return rows.map((r) => ({
    ownerType,
    ownerId,
    weekday: r.weekday,
    startMin: r.start_min,
    endMin: r.end_min,
  }));
}

interface ExceptionRow {
  id: number;
  local_date: string;
  start_min: number;
  end_min: number;
  reason: string;
}

export function loadExceptions(
  db: Database,
  ownerType: OwnerType,
  ownerId: string,
  fromDate: string,
  toDate: string,
): ExceptionRule[] {
  const rows = stmt(
    db,
    `SELECT id, local_date, start_min, end_min, reason FROM exceptions
       WHERE owner_type = ? AND owner_id = ? AND local_date BETWEEN ? AND ?
       ORDER BY local_date, start_min, id`,
  ).all(ownerType, ownerId, fromDate, toDate) as ExceptionRow[];
  return rows.map((r) => ({
    id: r.id,
    ownerType,
    ownerId,
    date: r.local_date,
    startMin: r.start_min,
    endMin: r.end_min,
    reason: r.reason,
  }));
}
