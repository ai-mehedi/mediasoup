import './quiet.js';
import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';

const { DatabaseSync } = await import('node:sqlite');
type Database = InstanceType<typeof DatabaseSync>;
type Value = string | number | bigint | null | Uint8Array;

/**
 * One SQLite file (WAL). The panel is a single process; jobs and the monitor share this connection.
 * Each entry in MIGRATIONS runs once, in order.
 */
const MIGRATIONS: string[] = [
  `
  CREATE TABLE users (
    id INTEGER PRIMARY KEY,
    email TEXT NOT NULL UNIQUE COLLATE NOCASE,
    name TEXT NOT NULL,
    password_hash TEXT NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('owner','admin','viewer')),
    totp_secret TEXT,
    totp_enabled INTEGER NOT NULL DEFAULT 0,
    disabled INTEGER NOT NULL DEFAULT 0,
    failed_logins INTEGER NOT NULL DEFAULT 0,
    locked_until INTEGER,
    created_at INTEGER NOT NULL,
    last_login_at INTEGER
  );
  CREATE TABLE sessions (
    id_hash TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    last_seen_at INTEGER NOT NULL,
    ip TEXT,
    user_agent TEXT
  );
  CREATE TABLE api_tokens (
    id INTEGER PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,
    prefix TEXT NOT NULL,
    scope TEXT NOT NULL CHECK (scope IN ('release','admin')),
    created_at INTEGER NOT NULL,
    last_used_at INTEGER
  );
  CREATE TABLE settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    secret INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE servers (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL UNIQUE COLLATE NOCASE,
    host TEXT NOT NULL,
    ssh_port INTEGER NOT NULL DEFAULT 22,
    ssh_user TEXT NOT NULL DEFAULT 'root',
    host_key TEXT,
    key_installed INTEGER NOT NULL DEFAULT 0,
    domain TEXT,
    region TEXT,
    countries TEXT NOT NULL DEFAULT '[]',
    max_peers INTEGER NOT NULL DEFAULT 1000,
    status TEXT NOT NULL DEFAULT 'new',
    health TEXT NOT NULL DEFAULT 'unknown',
    enabled INTEGER NOT NULL DEFAULT 1,
    draining INTEGER NOT NULL DEFAULT 0,
    auto_heal INTEGER NOT NULL DEFAULT 1,
    compose_project TEXT NOT NULL DEFAULT 'partyrtc',
    release_id TEXT,
    previous_release_id TEXT,
    env_overrides TEXT NOT NULL DEFAULT '{}',
    secrets TEXT,
    facts TEXT NOT NULL DEFAULT '{}',
    load TEXT,
    fail_count INTEGER NOT NULL DEFAULT 0,
    last_error TEXT,
    last_seen_at INTEGER,
    last_heal_at INTEGER,
    momoin_synced_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE releases (
    id TEXT PRIMARY KEY,
    version TEXT NOT NULL,
    source TEXT NOT NULL,
    ref TEXT,
    commit_sha TEXT,
    sha256 TEXT NOT NULL,
    size INTEGER NOT NULL,
    notes TEXT,
    created_by TEXT,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE jobs (
    id INTEGER PRIMARY KEY,
    kind TEXT NOT NULL,
    server_id INTEGER REFERENCES servers(id) ON DELETE SET NULL,
    payload TEXT NOT NULL DEFAULT '{}',
    result TEXT,
    status TEXT NOT NULL DEFAULT 'queued',
    step TEXT,
    error TEXT,
    created_by TEXT,
    created_at INTEGER NOT NULL,
    started_at INTEGER,
    finished_at INTEGER
  );
  CREATE INDEX jobs_status ON jobs(status, id);
  CREATE INDEX jobs_server ON jobs(server_id, id);
  CREATE TABLE job_logs (
    id INTEGER PRIMARY KEY,
    job_id INTEGER NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
    ts INTEGER NOT NULL,
    level TEXT NOT NULL,
    line TEXT NOT NULL
  );
  CREATE INDEX job_logs_job ON job_logs(job_id, id);
  CREATE TABLE metrics (
    server_id INTEGER NOT NULL REFERENCES servers(id) ON DELETE CASCADE,
    ts INTEGER NOT NULL,
    peers INTEGER, rooms INTEGER, cameras INTEGER,
    cpu_max REAL, cpu_avg REAL,
    bitrate_in REAL, bitrate_out REAL,
    rtt_ms REAL,
    response_ms REAL
  );
  CREATE INDEX metrics_server_ts ON metrics(server_id, ts);
  CREATE TABLE incidents (
    id INTEGER PRIMARY KEY,
    server_id INTEGER REFERENCES servers(id) ON DELETE CASCADE,
    kind TEXT NOT NULL,
    detail TEXT,
    opened_at INTEGER NOT NULL,
    closed_at INTEGER
  );
  CREATE INDEX incidents_open ON incidents(server_id, closed_at);
  CREATE TABLE audit (
    id INTEGER PRIMARY KEY,
    ts INTEGER NOT NULL,
    user_id INTEGER,
    actor TEXT NOT NULL,
    action TEXT NOT NULL,
    target TEXT,
    detail TEXT,
    ip TEXT
  );
  CREATE INDEX audit_ts ON audit(ts);
  `,
  `
  CREATE TABLE apps (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL UNIQUE COLLATE NOCASE,
    room_prefix TEXT NOT NULL UNIQUE,
    webhook_url TEXT,
    webhook_secret TEXT,
    limits TEXT NOT NULL DEFAULT '{}',
    enabled INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE app_keys (
    id INTEGER PRIMARY KEY,
    app_id INTEGER NOT NULL REFERENCES apps(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    prefix TEXT NOT NULL,
    key_hash TEXT NOT NULL UNIQUE,
    created_at INTEGER NOT NULL,
    last_used_at INTEGER,
    revoked_at INTEGER
  );
  CREATE TABLE rooms (
    id TEXT PRIMARY KEY,
    app_id INTEGER REFERENCES apps(id) ON DELETE SET NULL,
    server_id INTEGER REFERENCES servers(id) ON DELETE SET NULL,
    country TEXT,
    peers INTEGER NOT NULL DEFAULT 0,
    peak INTEGER NOT NULL DEFAULT 0,
    speakers INTEGER NOT NULL DEFAULT 0,
    cameras INTEGER NOT NULL DEFAULT 0,
    host_name TEXT,
    joins INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    last_join_at INTEGER NOT NULL,
    seen_at INTEGER,
    closed_at INTEGER,
    close_reason TEXT
  );
  CREATE INDEX rooms_open ON rooms(closed_at, server_id);
  CREATE TABLE webhook_deliveries (
    id INTEGER PRIMARY KEY,
    app_id INTEGER NOT NULL REFERENCES apps(id) ON DELETE CASCADE,
    event_id TEXT NOT NULL,
    type TEXT NOT NULL,
    body TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    attempts INTEGER NOT NULL DEFAULT 0,
    next_at INTEGER NOT NULL,
    last_error TEXT,
    created_at INTEGER NOT NULL,
    delivered_at INTEGER
  );
  CREATE INDEX webhook_due ON webhook_deliveries(status, next_at);
  CREATE TABLE usage_daily (
    app_id INTEGER NOT NULL,
    day TEXT NOT NULL,
    rooms INTEGER NOT NULL DEFAULT 0,
    joins INTEGER NOT NULL DEFAULT 0,
    peak_peers INTEGER NOT NULL DEFAULT 0,
    room_minutes REAL NOT NULL DEFAULT 0,
    PRIMARY KEY (app_id, day)
  );
  `,
];

let database: Database | null = null;

export function openDb(file = config.dbFile): Database {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const d = new DatabaseSync(file);
  d.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000; PRAGMA synchronous = NORMAL;');
  d.exec('CREATE TABLE IF NOT EXISTS schema_version (version INTEGER NOT NULL)');
  const row = d.prepare('SELECT version FROM schema_version').get() as { version: number } | undefined;
  let version = row?.version ?? 0;
  if (!row) d.prepare('INSERT INTO schema_version (version) VALUES (0)').run();
  while (version < MIGRATIONS.length) {
    d.exec('BEGIN');
    try {
      d.exec(MIGRATIONS[version]!);
      version++;
      d.prepare('UPDATE schema_version SET version = ?').run(version);
      d.exec('COMMIT');
    } catch (e) {
      d.exec('ROLLBACK');
      throw e;
    }
  }
  if (file !== ':memory:') fs.chmodSync(file, 0o600);
  database = d;
  return d;
}

function db(): Database {
  if (!database) throw new Error('Database not open');
  return database;
}

export function one<T>(sql: string, ...params: Value[]): T | undefined {
  return db().prepare(sql).get(...params) as T | undefined;
}

export function all<T>(sql: string, ...params: Value[]): T[] {
  return db().prepare(sql).all(...params) as T[];
}

export function run(sql: string, ...params: Value[]): { changes: number; lastId: number } {
  const r = db().prepare(sql).run(...params);
  return { changes: Number(r.changes), lastId: Number(r.lastInsertRowid) };
}

export function tx<T>(fn: () => T): T {
  db().exec('BEGIN IMMEDIATE');
  try {
    const out = fn();
    db().exec('COMMIT');
    return out;
  } catch (e) {
    db().exec('ROLLBACK');
    throw e;
  }
}

export function closeDb(): void {
  database?.close();
  database = null;
}
