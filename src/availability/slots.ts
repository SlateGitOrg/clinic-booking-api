import { cliniciansOffering, getService, getSite } from '../catalog.js';
import type { Db } from '../db.js';
import {
  intersectIntervals,
  mergeIntervals,
  subtractIntervals,
  type Interval,
} from '../intervals.js';
import { alignUp, DAY, formatInZone, formatUtc, MINUTE } from '../time.js';
import { loadBusy, loadRoomStates, ownerWindows, pickRoom } from './windows.js';

export interface SlotQuery {
  siteId: string;
  serviceId: string;
  /** Slots starting in [fromMs, toMs) are listed. */
  fromMs: number;
  toMs: number;
  clinicianId?: string;
}

export interface Slot {
  siteId: string;
  clinicianId: string;
  serviceId: string;
  startMs: number;
  endMs: number;
}

export interface RenderedSlot {
  clinicianId: string;
  start: string;
  end: string;
  startLocal: string;
  endLocal: string;
}

/** Slots are cut from the free time padded by this much so overnight shifts are never clipped. */
export const SLOT_PAD_MS = 2 * DAY;

/** Cuts free intervals into back-to-back slots that start on local quarter hours. */
export function cutSlots(free: readonly Interval[], durationMs: number, zone: string): Interval[] {
  const out: Interval[] = [];
  for (const iv of free) {
    let start = alignUp(iv.start, zone);
    while (start + durationMs <= iv.end) {
      out.push({ start, end: start + durationMs });
      start = alignUp(start + durationMs, zone);
    }
  }
  return out;
}

/**
 * Slots a service can be booked into: clinician shifts, intersected with the opening hours of the
 * suitable rooms for in-person services, minus active holds and bookings, cut into service-length
 * slots; then only the slots for which a room is free (cleaning buffer included) are kept.
 */
export function listSlots(db: Db, q: SlotQuery, nowMs: number): Slot[] {
  const site = getSite(db, q.siteId);
  if (!site) throw new RangeError(`unknown site: ${q.siteId}`);
  const service = getService(db, q.serviceId);
  if (!service) throw new RangeError(`unknown service: ${q.serviceId}`);
  const from = q.fromMs - SLOT_PAD_MS;
  const to = q.toMs + SLOT_PAD_MS;
  const durationMs = service.durationMin * MINUTE;
  const rooms =
    service.mode === 'in_person'
      ? loadRoomStates(db, site.id, site.zone, service, from, to, nowMs)
      : [];
  const roomHours = mergeIntervals(rooms.flatMap((r) => r.open));

  const out: Slot[] = [];
  for (const clinician of cliniciansOffering(db, site.id, service.id)) {
    if (q.clinicianId && clinician.id !== q.clinicianId) continue;
    let windows = ownerWindows(db, 'clinician', clinician.id, site.zone, from, to);
    if (service.mode === 'in_person') windows = intersectIntervals(windows, roomHours);
    const busy = loadBusy(db, 'clinician', clinician.id, from, to, nowMs);
    for (const cut of cutSlots(subtractIntervals(windows, busy), durationMs, site.zone)) {
      if (cut.start < q.fromMs || cut.start >= q.toMs || cut.start < nowMs) continue;
      if (service.mode === 'in_person' && !pickRoom(rooms, cut.start, cut.end).room) continue;
      out.push({
        siteId: site.id,
        clinicianId: clinician.id,
        serviceId: service.id,
        startMs: cut.start,
        endMs: cut.end,
      });
    }
  }
  return out.sort(
    (a, b) =>
      a.startMs - b.startMs ||
      (a.clinicianId < b.clinicianId ? -1 : a.clinicianId > b.clinicianId ? 1 : 0),
  );
}

/** Renders a slot with UTC times and times in the display zone carrying explicit offsets. */
export function renderSlot(slot: Slot, displayZone: string): RenderedSlot {
  return {
    clinicianId: slot.clinicianId,
    start: formatUtc(slot.startMs),
    end: formatUtc(slot.endMs),
    startLocal: formatInZone(slot.startMs, displayZone),
    endLocal: formatInZone(slot.endMs, displayZone),
  };
}
