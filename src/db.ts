import Database from 'better-sqlite3';

export type Db = Database.Database;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS sites (
  id   TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  zone TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS clinicians (
  id      TEXT PRIMARY KEY,
  site_id TEXT NOT NULL REFERENCES sites(id),
  name    TEXT NOT NULL,
  role    TEXT NOT NULL CHECK (role IN ('gp', 'physio'))
);
CREATE TABLE IF NOT EXISTS rooms (
  id      TEXT PRIMARY KEY,
  site_id TEXT NOT NULL REFERENCES sites(id),
  name    TEXT NOT NULL,
  kind    TEXT NOT NULL CHECK (kind IN ('standard', 'large', 'pool'))
);
CREATE TABLE IF NOT EXISTS services (
  id            TEXT PRIMARY KEY,
  name          TEXT NOT NULL,
  duration_min  INTEGER NOT NULL CHECK (duration_min > 0),
  mode          TEXT NOT NULL CHECK (mode IN ('in_person', 'telehealth')),
  room_kinds    TEXT NOT NULL DEFAULT '',
  deposit_minor INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS clinician_services (
  clinician_id TEXT NOT NULL REFERENCES clinicians(id),
  service_id   TEXT NOT NULL REFERENCES services(id),
  PRIMARY KEY (clinician_id, service_id)
);
CREATE TABLE IF NOT EXISTS shift_rules (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_type TEXT NOT NULL CHECK (owner_type IN ('clinician', 'room')),
  owner_id   TEXT NOT NULL,
  weekday    INTEGER NOT NULL CHECK (weekday BETWEEN 1 AND 7),
  start_min  INTEGER NOT NULL,
  end_min    INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS shift_rules_owner ON shift_rules (owner_type, owner_id);
CREATE TABLE IF NOT EXISTS exceptions (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_type TEXT NOT NULL CHECK (owner_type IN ('clinician', 'room')),
  owner_id   TEXT NOT NULL,
  local_date TEXT NOT NULL,
  start_min  INTEGER NOT NULL,
  end_min    INTEGER NOT NULL,
  reason     TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS exceptions_owner ON exceptions (owner_type, owner_id, local_date);
CREATE TABLE IF NOT EXISTS bookings (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  site_id      TEXT NOT NULL REFERENCES sites(id),
  clinician_id TEXT NOT NULL REFERENCES clinicians(id),
  service_id   TEXT NOT NULL REFERENCES services(id),
  start_utc    INTEGER NOT NULL,
  end_utc      INTEGER NOT NULL,
  status       TEXT NOT NULL CHECK (status IN ('held', 'confirmed', 'cancelled', 'expired')),
  expires_at   INTEGER,
  patient_ref  TEXT,
  deposit_ref  TEXT,
  created_at   INTEGER NOT NULL,
  cancelled_at INTEGER,
  late_cancel  INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS bookings_clinician ON bookings (clinician_id, start_utc);
CREATE TABLE IF NOT EXISTS allocations (
  booking_id    INTEGER NOT NULL REFERENCES bookings(id),
  resource_type TEXT NOT NULL CHECK (resource_type IN ('clinician', 'room')),
  resource_id   TEXT NOT NULL,
  start_utc     INTEGER NOT NULL,
  end_utc       INTEGER NOT NULL,
  PRIMARY KEY (booking_id, resource_type, resource_id)
);
CREATE INDEX IF NOT EXISTS allocations_resource ON allocations (resource_type, resource_id, start_utc);
`;

export interface OpenOptions {
  /** Milliseconds a writer waits for another connection's lock before failing. */
  busyTimeoutMs?: number;
}

/** Opens a database (a file path or ':memory:') with the pragmas every connection needs. */
export function openDb(path: string, options: OpenOptions = {}): Db {
  const db = new Database(path);
  db.pragma(`busy_timeout = ${options.busyTimeoutMs ?? 10_000}`);
  if (path !== ':memory:') db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  return db;
}

export function migrate(db: Db): void {
  db.exec(SCHEMA);
}

const statements = new WeakMap<Db, Map<string, Database.Statement>>();

/** Prepared statements are costly to build; this reuses one per connection and SQL text. */
export function stmt(db: Db, sql: string): Database.Statement {
  let cache = statements.get(db);
  if (!cache) {
    cache = new Map();
    statements.set(db, cache);
  }
  let statement = cache.get(sql);
  if (!statement) {
    statement = db.prepare(sql);
    cache.set(sql, statement);
  }
  return statement;
}

/**
 * Runs `fn` inside BEGIN IMMEDIATE ... COMMIT. The write lock is taken before the first read, so
 * two connections cannot both pass a check and then both write.
 */
export function immediate<T>(db: Db, fn: () => T): T {
  stmt(db, 'BEGIN IMMEDIATE').run();
  try {
    const result = fn();
    stmt(db, 'COMMIT').run();
    return result;
  } catch (err) {
    if (db.inTransaction) stmt(db, 'ROLLBACK').run();
    throw err;
  }
}
