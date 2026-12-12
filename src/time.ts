import { DateTime, IANAZone } from 'luxon';

export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;

const zones = new Map<string, IANAZone>();

/** Returns the named IANA zone; throws a RangeError for an unknown name. */
export function zoneOf(name: string): IANAZone {
  let zone = zones.get(name);
  if (!zone) {
    if (!IANAZone.isValidZone(name)) throw new RangeError(`unknown time zone: ${name}`);
    zone = IANAZone.create(name);
    zones.set(name, zone);
  }
  return zone;
}

export function isValidZone(name: string): boolean {
  return IANAZone.isValidZone(name);
}

/** Calendar arithmetic on an ISO date (yyyy-mm-dd); no zone is involved. */
export function addDays(isoDate: string, days: number): string {
  const [y, m, d] = isoDate.split('-').map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

/** ISO weekday of a calendar date, 1 = Monday ... 7 = Sunday. */
export function weekdayOf(isoDate: string): number {
  const [y, m, d] = isoDate.split('-').map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay() || 7;
}

export function isIsoDate(value: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(value) && addDays(value, 0) === value;
}

/** The calendar date at the instant in the named zone. */
export function localDateOf(ms: number, zone: string): string {
  return new Date(ms + offsetMinutesAt(ms, zone) * MINUTE).toISOString().slice(0, 10);
}

const offsetCache = new Map<string, Map<number, number>>();
const BUCKET = 15 * MINUTE;

/**
 * Local wall-clock offset from UTC in minutes at the instant. Offset changes happen on quarter-hour
 * boundaries, so results are cached per 15-minute bucket (the Intl lookup underneath is slow).
 */
export function offsetMinutesAt(ms: number, zone: string): number {
  let perZone = offsetCache.get(zone);
  if (!perZone) {
    perZone = new Map();
    offsetCache.set(zone, perZone);
  }
  const bucket = Math.floor(ms / BUCKET);
  let offset = perZone.get(bucket);
  if (offset === undefined) {
    offset = zoneOf(zone).offset(bucket * BUCKET);
    perZone.set(bucket, offset);
  }
  return offset;
}

/** ISO 8601 rendering in the zone with an explicit offset, for example 2026-10-25T01:30:00+00:00. */
export function formatInZone(ms: number, zone: string): string {
  const out = DateTime.fromMillis(ms, { zone: zoneOf(zone) }).toISO({ suppressMilliseconds: true });
  if (!out) throw new RangeError(`invalid instant: ${ms}`);
  return out;
}

/** ISO 8601 UTC rendering, for example 2026-03-29T09:00:00Z. */
export function formatUtc(ms: number): string {
  return new Date(ms).toISOString().replace('.000Z', 'Z');
}

/** Rounds the instant up to the next local :00/:15/:30/:45 in the zone. */
export function alignUp(ms: number, zone: string, stepMinutes = 15): number {
  const minute = Math.ceil(ms / MINUTE);
  const wall = minute + offsetMinutesAt(minute * MINUTE, zone);
  const remainder = ((wall % stepMinutes) + stepMinutes) % stepMinutes;
  return (minute + ((stepMinutes - remainder) % stepMinutes)) * MINUTE;
}

export function isAligned(ms: number, zone: string, stepMinutes = 15): boolean {
  return alignUp(ms, zone, stepMinutes) === ms;
}
