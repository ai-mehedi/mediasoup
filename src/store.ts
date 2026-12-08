import fs from 'node:fs';
import path from 'node:path';
import './quiet.js';
import { config } from './config.js';
import { log } from './logger.js';

/**
 * Usage history in SQLite (built into Node, no extra service): sessions (who
 * was in which room, how long, how long on a mic, which phone), room lifetimes,
 * per-minute server metrics and the event log. Live state stays in memory.
 */
fs.mkdirSync(config.dataDir, { recursive: true });
const dbPath = path.join(config.dataDir, 'partyrtc.db');
// Loaded lazily so quiet.ts can silence node:sqlite's ExperimentalWarning first.
const { DatabaseSync } = await import('node:sqlite');
export const db = new DatabaseSync(dbPath);
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA synchronous = NORMAL;
  PRAGMA busy_timeout = 2000;

  CREATE TABLE IF NOT EXISTS sessions (
    id INTEGER PRIMARY KEY,
    room_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    name TEXT,
    role TEXT,
    platform TEXT,
    model TEXT,
    app_version TEXT,
    ip TEXT,
    joined_at INTEGER NOT NULL,
    left_at INTEGER,
    seat_ms INTEGER NOT NULL DEFAULT 0,
    leave_reason TEXT,
    avg_rtt_ms INTEGER
  );
  CREATE INDEX IF NOT EXISTS sessions_joined ON sessions(joined_at);
  CREATE INDEX IF NOT EXISTS sessions_room ON sessions(room_id, joined_at);
  CREATE INDEX IF NOT EXISTS sessions_user ON sessions(user_id, joined_at);

  CREATE TABLE IF NOT EXISTS rooms_log (
    id INTEGER PRIMARY KEY,
    room_id TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    closed_at INTEGER,
    peak_peers INTEGER NOT NULL DEFAULT 0,
    close_reason TEXT
  );
  CREATE INDEX IF NOT EXISTS rooms_log_created ON rooms_log(created_at);

  CREATE TABLE IF NOT EXISTS metrics (
    ts INTEGER PRIMARY KEY,
    rooms INTEGER, peers INTEGER, seated INTEGER, speakers INTEGER,
    bitrate_in INTEGER, bitrate_out INTEGER,
    cpu_avg REAL, cpu_max REAL, rss INTEGER,
    avg_rtt_ms REAL, udp INTEGER, tcp INTEGER, relay INTEGER
  );

  CREATE TABLE IF NOT EXISTS events (
    id INTEGER PRIMARY KEY,
    ts INTEGER NOT NULL,
    type TEXT NOT NULL,
    room_id TEXT,
    peer_id TEXT,
    detail TEXT
  );
  CREATE INDEX IF NOT EXISTS events_ts ON events(ts);
`);

const q = {
  openSession: db.prepare(`INSERT INTO sessions (room_id, user_id, name, role, platform, model, app_version, ip, joined_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`),
  updateSessionClient: db.prepare(`UPDATE sessions SET name = ?, role = ?, platform = ?, model = ?, app_version = ? WHERE id = ?`),
  closeSession: db.prepare(`UPDATE sessions SET left_at = ?, seat_ms = ?, leave_reason = ?, avg_rtt_ms = ? WHERE id = ?`),
  roomOpened: db.prepare(`INSERT INTO rooms_log (room_id, created_at) VALUES (?, ?)`),
  roomClosed: db.prepare(`UPDATE rooms_log SET closed_at = ?, peak_peers = ?, close_reason = ? WHERE id = ?`),
  metric: db.prepare(`INSERT OR REPLACE INTO metrics
    (ts, rooms, peers, seated, speakers, bitrate_in, bitrate_out, cpu_avg, cpu_max, rss, avg_rtt_ms, udp, tcp, relay)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
  event: db.prepare(`INSERT INTO events (ts, type, room_id, peer_id, detail) VALUES (?, ?, ?, ?, ?)`),
};

export interface SessionOpen {
  roomId: string;
  userId: string;
  name: string;
  role: string;
  platform: string | null;
  model: string | null;
  appVersion: string | null;
  ip: string | null;
  joinedAt: number;
}

export interface MetricRow {
  ts: number;
  rooms: number;
  peers: number;
  seated: number;
  speakers: number;
  bitrateIn: number;
  bitrateOut: number;
  cpuAvg: number;
  cpuMax: number;
  rss: number;
  avgRttMs: number | null;
  udp: number;
  tcp: number;
  relay: number;
}

function safe<T>(what: string, fn: () => T): T | undefined {
  try {
    return fn();
  } catch (err) {
    log.error('db write failed', { what, err: String(err) });
    return undefined;
  }
}

export const store = {
  openSession(s: SessionOpen): number {
    const r = safe('openSession', () =>
      q.openSession.run(s.roomId, s.userId, s.name, s.role, s.platform, s.model, s.appVersion, s.ip, s.joinedAt),
    );
    return Number(r?.lastInsertRowid ?? 0);
  },
  updateSessionClient(id: number, name: string, role: string, platform: string | null, model: string | null, appVersion: string | null) {
    safe('updateSessionClient', () => q.updateSessionClient.run(name, role, platform, model, appVersion, id));
  },
  closeSession(id: number, leftAt: number, seatMs: number, reason: string, avgRttMs: number | null) {
    safe('closeSession', () => q.closeSession.run(leftAt, Math.round(seatMs), reason, avgRttMs, id));
  },
  roomOpened(roomId: string, ts: number): number {
    return Number(safe('roomOpened', () => q.roomOpened.run(roomId, ts))?.lastInsertRowid ?? 0);
  },
  roomClosed(id: number, ts: number, peak: number, reason: string) {
    safe('roomClosed', () => q.roomClosed.run(ts, peak, reason, id));
  },
  insertMetric(m: MetricRow) {
    safe('metric', () =>
      q.metric.run(m.ts, m.rooms, m.peers, m.seated, m.speakers, Math.round(m.bitrateIn), Math.round(m.bitrateOut),
        m.cpuAvg, m.cpuMax, m.rss, m.avgRttMs, m.udp, m.tcp, m.relay),
    );
  },
  insertEvent(ts: number, type: string, roomId: string | null, peerId: string | null, detail: unknown) {
    safe('event', () => q.event.run(ts, type, roomId, peerId, JSON.stringify(detail ?? {})));
  },

  /** After a crash, sessions that never got a left_at are closed at the last known metric time. */
  closeDangling(now: number) {
    const last = db.prepare(`SELECT MAX(ts) AS ts FROM metrics`).get() as { ts: number | null };
    const at = last?.ts ?? now;
    db.prepare(`UPDATE sessions SET left_at = MAX(joined_at, ?), leave_reason = 'server_restart' WHERE left_at IS NULL`).run(at);
    db.prepare(`UPDATE rooms_log SET closed_at = MAX(created_at, ?), close_reason = 'server_restart' WHERE closed_at IS NULL`).run(at);
  },

  prune(now: number) {
    const day = 86_400_000;
    db.prepare(`DELETE FROM metrics WHERE ts < ?`).run(now - config.retention.metricsDays * day);
    db.prepare(`DELETE FROM events WHERE ts < ?`).run(now - config.retention.eventsDays * day);
    db.prepare(`DELETE FROM sessions WHERE joined_at < ?`).run(now - config.retention.sessionsDays * day);
    db.prepare(`DELETE FROM rooms_log WHERE created_at < ?`).run(now - config.retention.sessionsDays * day);
  },

  metricsBetween(from: number, to: number, bucketMs: number) {
    return db
      .prepare(
        `SELECT CAST(ts / ? AS INTEGER) * ? AS ts, MAX(peers) AS peers, MAX(rooms) AS rooms, MAX(seated) AS seated,
                MAX(speakers) AS speakers, AVG(bitrate_in) AS bitrateIn, AVG(bitrate_out) AS bitrateOut,
                AVG(cpu_avg) AS cpuAvg, MAX(cpu_max) AS cpuMax, AVG(avg_rtt_ms) AS avgRttMs
         FROM metrics WHERE ts >= ? AND ts < ? GROUP BY CAST(ts / ? AS INTEGER) ORDER BY ts`,
      )
      .all(bucketMs, bucketMs, from, to, bucketMs);
  },

  recentEvents(limit: number, before?: number, type?: string, roomId?: string) {
    const where = ['ts < ?'];
    const args: (number | string)[] = [before ?? Number.MAX_SAFE_INTEGER];
    if (type) (where.push('type LIKE ?'), args.push(`${type}%`));
    if (roomId) (where.push('room_id = ?'), args.push(roomId));
    return (
      db
        .prepare(`SELECT id, ts, type, room_id AS roomId, peer_id AS peerId, detail FROM events
                  WHERE ${where.join(' AND ')} ORDER BY ts DESC, id DESC LIMIT ?`)
        .all(...args, limit) as { id: number; ts: number; type: string; roomId: string | null; peerId: string | null; detail: string }[]
    ).map((e) => ({ ...e, detail: JSON.parse(e.detail || '{}') }));
  },

  /** Usage report for the dashboard. tzOffsetMin = browser's -getTimezoneOffset(). */
  usage(from: number, to: number, tzOffsetMin: number) {
    const now = Date.now();
    const off = tzOffsetMin * 60_000;
    const clip = `MAX(0, MIN(COALESCE(left_at, :now), :to) - MAX(joined_at, :from))`;
    const range = `joined_at < :to AND COALESCE(left_at, :now) > :from`;
    // node:sqlite rejects unused named parameters, so each query gets exactly its own.
    const p = { now, from, to };
    const pDay = { now, from, to, off };
    const days = db
      .prepare(
        `SELECT CAST((joined_at + :off) / 86400000 AS INTEGER) AS day, COUNT(*) AS sessions, COUNT(DISTINCT user_id) AS users,
                SUM(${clip}) AS ms, SUM(seat_ms) AS seatMs
         FROM sessions WHERE ${range} GROUP BY day ORDER BY day`,
      )
      .all(pDay) as { day: number; sessions: number; users: number; ms: number; seatMs: number }[];
    const peaks = db
      .prepare(`SELECT CAST((ts + :off) / 86400000 AS INTEGER) AS day, MAX(peers) AS peak FROM metrics WHERE ts >= :from AND ts < :to GROUP BY day`)
      .all({ off, from, to }) as { day: number; peak: number }[];
    const peakByDay = new Map(peaks.map((r) => [r.day, r.peak]));
    const totals = db
      .prepare(
        `SELECT COUNT(*) AS sessions, COUNT(DISTINCT user_id) AS users, COUNT(DISTINCT room_id) AS rooms,
                COALESCE(SUM(${clip}), 0) AS ms, COALESCE(SUM(seat_ms), 0) AS seatMs
         FROM sessions WHERE ${range}`,
      )
      .get(p);
    const topRooms = db
      .prepare(
        `SELECT room_id AS roomId, COUNT(DISTINCT user_id) AS users, SUM(${clip}) AS ms, SUM(seat_ms) AS seatMs
         FROM sessions WHERE ${range} GROUP BY room_id ORDER BY ms DESC LIMIT 10`,
      )
      .all(p);
    const topUsers = db
      .prepare(
        `SELECT user_id AS userId, MAX(name) AS name, COUNT(*) AS sessions, SUM(${clip}) AS ms, SUM(seat_ms) AS seatMs
         FROM sessions WHERE ${range} GROUP BY user_id ORDER BY ms DESC LIMIT 10`,
      )
      .all(p);
    const platforms = db
      .prepare(
        `SELECT COALESCE(platform, 'unknown') AS platform, COUNT(DISTINCT user_id) AS users
         FROM sessions WHERE ${range} GROUP BY platform ORDER BY users DESC`,
      )
      .all(p);
    const models = db
      .prepare(
        `SELECT COALESCE(model, 'unknown') AS model, COUNT(DISTINCT user_id) AS users, AVG(avg_rtt_ms) AS avgRttMs
         FROM sessions WHERE ${range} GROUP BY model ORDER BY users DESC LIMIT 15`,
      )
      .all(p);
    return {
      from,
      to,
      totals,
      days: days.map((d) => ({
        date: d.day * 86_400_000 - off,
        sessions: d.sessions,
        users: d.users,
        minutes: Math.round(d.ms / 60_000),
        micMinutes: Math.round((d.seatMs ?? 0) / 60_000),
        peak: peakByDay.get(d.day) ?? null,
      })),
      topRooms,
      topUsers,
      platforms,
      models,
    };
  },
};

log.info('usage database ready', { path: dbPath });
