import { z } from 'zod';
import { stmt, type Db } from './db.js';

export interface Site {
  id: string;
  name: string;
  zone: string;
}
export interface Clinician {
  id: string;
  siteId: string;
  name: string;
  role: 'gp' | 'physio';
}
export type RoomKind = 'standard' | 'large' | 'pool';
export interface Room {
  id: string;
  siteId: string;
  name: string;
  kind: RoomKind;
}
export interface Service {
  id: string;
  name: string;
  durationMin: number;
  mode: 'in_person' | 'telehealth';
  /** Room kinds that can host the service; empty for telehealth. */
  roomKinds: RoomKind[];
  depositMinor: number;
}

export const ROOM_BUFFER_MIN = 10;

export function addSite(db: Db, site: Site): void {
  stmt(db, 'INSERT INTO sites (id, name, zone) VALUES (?,?,?)').run(site.id, site.name, site.zone);
}

export function addClinician(db: Db, c: Clinician, serviceIds: readonly string[]): void {
  stmt(db, 'INSERT INTO clinicians (id, site_id, name, role) VALUES (?,?,?,?)').run(
    c.id,
    c.siteId,
    c.name,
    c.role,
  );
  const link = stmt(db, 'INSERT INTO clinician_services (clinician_id, service_id) VALUES (?,?)');
  for (const id of serviceIds) link.run(c.id, id);
}

export function addRoom(db: Db, r: Room): void {
  stmt(db, 'INSERT INTO rooms (id, site_id, name, kind) VALUES (?,?,?,?)').run(
    r.id,
    r.siteId,
    r.name,
    r.kind,
  );
}

export function addService(db: Db, s: Service): void {
  const parsed = z
    .object({ durationMin: z.number().int().positive() })
    .parse({ durationMin: s.durationMin });
  if (s.mode === 'in_person' && s.roomKinds.length === 0) {
    throw new RangeError('an in-person service needs at least one room kind');
  }
  stmt(
    db,
    'INSERT INTO services (id, name, duration_min, mode, room_kinds, deposit_minor) VALUES (?,?,?,?,?,?)',
  ).run(s.id, s.name, parsed.durationMin, s.mode, s.roomKinds.join(','), s.depositMinor);
}

interface SiteRow {
  id: string;
  name: string;
  zone: string;
}
export function getSite(db: Db, id: string): Site | undefined {
  return stmt(db, 'SELECT id, name, zone FROM sites WHERE id = ?').get(id) as SiteRow | undefined;
}

interface ClinicianRow {
  id: string;
  site_id: string;
  name: string;
  role: 'gp' | 'physio';
}
function toClinician(r: ClinicianRow): Clinician {
  return { id: r.id, siteId: r.site_id, name: r.name, role: r.role };
}
export function getClinician(db: Db, id: string): Clinician | undefined {
  const r = stmt(db, 'SELECT id, site_id, name, role FROM clinicians WHERE id = ?').get(id) as
    ClinicianRow | undefined;
  return r && toClinician(r);
}

/** Clinicians at the site who offer the service, ordered by id. */
export function cliniciansOffering(db: Db, siteId: string, serviceId: string): Clinician[] {
  const rows = stmt(
    db,
    `SELECT c.id, c.site_id, c.name, c.role FROM clinicians c
       JOIN clinician_services cs ON cs.clinician_id = c.id
       WHERE c.site_id = ? AND cs.service_id = ? ORDER BY c.id`,
  ).all(siteId, serviceId) as ClinicianRow[];
  return rows.map(toClinician);
}

export function clinicianOffers(db: Db, clinicianId: string, serviceId: string): boolean {
  return (
    stmt(db, 'SELECT 1 FROM clinician_services WHERE clinician_id = ? AND service_id = ?').get(
      clinicianId,
      serviceId,
    ) !== undefined
  );
}

interface ServiceRow {
  id: string;
  name: string;
  duration_min: number;
  mode: 'in_person' | 'telehealth';
  room_kinds: string;
  deposit_minor: number;
}
export function getService(db: Db, id: string): Service | undefined {
  const r = stmt(
    db,
    'SELECT id, name, duration_min, mode, room_kinds, deposit_minor FROM services WHERE id = ?',
  ).get(id) as ServiceRow | undefined;
  if (!r) return undefined;
  return {
    id: r.id,
    name: r.name,
    durationMin: r.duration_min,
    mode: r.mode,
    roomKinds: r.room_kinds === '' ? [] : (r.room_kinds.split(',') as RoomKind[]),
    depositMinor: r.deposit_minor,
  };
}

interface RoomRow {
  id: string;
  site_id: string;
  name: string;
  kind: RoomKind;
}
function toRoom(r: RoomRow): Room {
  return { id: r.id, siteId: r.site_id, name: r.name, kind: r.kind };
}
export function getRoom(db: Db, id: string): Room | undefined {
  const r = stmt(db, 'SELECT id, site_id, name, kind FROM rooms WHERE id = ?').get(id) as
    RoomRow | undefined;
  return r && toRoom(r);
}

/** Rooms at the site that can host the service, ordered by id. */
export function suitableRooms(db: Db, siteId: string, service: Service): Room[] {
  if (service.mode === 'telehealth') return [];
  const rows = stmt(
    db,
    'SELECT id, site_id, name, kind FROM rooms WHERE site_id = ? ORDER BY id',
  ).all(siteId) as RoomRow[];
  return rows.map(toRoom).filter((r) => service.roomKinds.includes(r.kind));
}
