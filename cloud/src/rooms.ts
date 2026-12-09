import crypto from 'node:crypto';
import type { App } from './apps.js';
import { appWebhookSecret, getApp } from './apps.js';
import { all, one, run } from './db.js';
import { getSetting, listServers, mustServer, serverSecrets, serverUrl, type Server } from './store.js';

/**
 * The load balancer and the room directory.
 *
 * A room lives on exactly one server (everyone in a live must meet there). The first join picks the
 * server; later joins reuse it. A room only moves when its server has been down for a while.
 */

/** Seconds since the last good health check before a server is not used for new rooms. */
const FRESH_MS = 45_000;
/** A room's server down this long: the next join moves the room. */
const MOVE_AFTER_MS = 90_000;
export const TOKEN_TTL_SEC = 6 * 3600;

export const DEFAULT_REGION_GROUPS: Record<string, string[]> = {
  'South Asia': ['IN', 'BD', 'NP', 'LK', 'PK', 'BT', 'MV'],
  'Middle East': ['AE', 'SA', 'QA', 'KW', 'OM', 'BH', 'JO', 'IQ', 'EG'],
  'Southeast Asia': ['SG', 'MY', 'ID', 'TH', 'PH', 'VN', 'MM', 'KH'],
  Europe: ['GB', 'DE', 'FR', 'IT', 'ES', 'NL', 'SE', 'PL', 'IE', 'PT', 'BE', 'AT', 'CH'],
  'North America': ['US', 'CA', 'MX'],
};

export function regionGroups(): Record<string, string[]> {
  const raw = getSetting('regionGroups');
  if (!raw) return DEFAULT_REGION_GROUPS;
  try {
    return JSON.parse(raw) as Record<string, string[]>;
  } catch {
    return DEFAULT_REGION_GROUPS;
  }
}

export function busy(s: Server): number {
  const peers = s.load?.peers ?? 0;
  const cpu = s.load?.cpuMax ?? 0;
  return Math.max(peers / Math.max(1, s.maxPeers), cpu / 100);
}

function isFresh(s: Server, now: number): boolean {
  return s.health !== 'down' && !!s.lastSeenAt && now - s.lastSeenAt < FRESH_MS;
}

/** Usable for a new room right now. */
export function takesNewRooms(s: Server, now = Date.now()): boolean {
  return s.status === 'ready' && s.enabled && !s.draining && isFresh(s, now) && s.health !== 'degraded' && busy(s) < 0.9;
}

export interface PickReason {
  server: Server;
  why: string;
}

/**
 * Picks a server for a new room.
 * Order: servers for the country → servers for its region group → servers for every country (no list)
 * → any healthy server → (emergency) any ready server. Within a tier: least busy, then most free seats.
 */
export function pickServer(country: string | null, opts: { allowed?: number[]; now?: number } = {}): PickReason | null {
  const now = opts.now ?? Date.now();
  let servers = listServers().filter((s) => s.status === 'ready' && s.enabled && !!s.domain);
  if (opts.allowed?.length) servers = servers.filter((s) => opts.allowed!.includes(s.id));
  const healthy = servers.filter((s) => takesNewRooms(s, now));
  const c = country?.toUpperCase() ?? null;
  const group = c ? Object.values(regionGroups()).find((g) => g.includes(c)) ?? [] : [];

  const tiers: [string, Server[]][] = [
    [`serves ${c}`, c ? healthy.filter((s) => s.countries.includes(c)) : []],
    ['same region', group.length ? healthy.filter((s) => s.countries.some((x) => group.includes(x))) : []],
    ['serves every country', healthy.filter((s) => s.countries.length === 0)],
    ['least busy anywhere', healthy],
    ['emergency: no healthy server', servers.filter((s) => !s.draining && s.health !== 'down').concat(servers.filter((s) => !s.draining))],
  ];
  for (const [why, list] of tiers) {
    if (!list.length) continue;
    const sorted = [...list].sort((a, b) => busy(a) - busy(b) || b.maxPeers - (b.load?.peers ?? 0) - (a.maxPeers - (a.load?.peers ?? 0)) || a.id - b.id);
    // Near-equal servers (within 5 points of busy): share at random so one server doesn't take every new room.
    const best = sorted.filter((s) => busy(s) - busy(sorted[0]!) < 0.05);
    return { server: best[crypto.randomInt(best.length)]!, why };
  }
  return null;
}

// ── tokens ───────────────────────────────────────────────────

const b64url = (b: Buffer | string) => Buffer.from(b).toString('base64url');

export interface TokenClaims {
  sub: string;
  roomId: string;
  name: string;
  avatar?: string | null;
  role: 'host' | 'admin' | 'user';
  publish?: boolean;
}

/** HS256 JWT signed with the server's own secret: useless on any other server. */
export function signToken(claims: TokenClaims, secret: string, ttlSec = TOKEN_TTL_SEC): string {
  const now = Math.floor(Date.now() / 1000);
  const header = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const payload = b64url(JSON.stringify({ ...claims, iat: now, exp: now + ttlSec }));
  const sig = crypto.createHmac('sha256', secret).update(`${header}.${payload}`).digest('base64url');
  return `${header}.${payload}.${sig}`;
}

// ── rooms ────────────────────────────────────────────────────

export interface RoomRow {
  id: string;
  app_id: number | null;
  server_id: number | null;
  country: string | null;
  peers: number;
  peak: number;
  speakers: number;
  cameras: number;
  host_name: string | null;
  joins: number;
  created_at: number;
  last_join_at: number;
  seen_at: number | null;
  closed_at: number | null;
  close_reason: string | null;
}

export const ROOM_RE = /^[A-Za-z0-9_-]{1,64}$/;

export class ApiError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
  }
}

export function mediaRoomId(app: App, room: string): string {
  if (!ROOM_RE.test(room)) throw new ApiError(400, 'bad_room', 'Room id: 1-64 characters of A-Z a-z 0-9 _ -');
  const id = `${app.roomPrefix}${room}`;
  if (id.length > 64) throw new ApiError(400, 'bad_room', 'Room id too long');
  return id;
}

export const openRoom = (id: string) => one<RoomRow>('SELECT * FROM rooms WHERE id = ? AND closed_at IS NULL', id);

function roomServerUsable(s: Server | undefined, now: number): boolean {
  if (!s || s.status !== 'ready' || !s.enabled) return false;
  if (s.health !== 'down') return true;
  return !!s.lastSeenAt && now - s.lastSeenAt < MOVE_AFTER_MS;
}

const today = () => new Date().toISOString().slice(0, 10);

export interface JoinInput {
  user: { id: string; name: string; avatar?: string | null };
  role: 'host' | 'admin' | 'user';
  publish?: boolean;
  country?: string | null;
}

export interface JoinResult {
  room: string;
  mediaRoomId: string;
  url: string;
  token: string;
  expiresIn: number;
  server: { name: string; region: string | null };
  created: boolean;
  moved: boolean;
}

export type RoomEventSink = (app: App | null, type: string, data: Record<string, unknown>) => void;
let sink: RoomEventSink = () => undefined;
export function onRoomEvent(fn: RoomEventSink): void {
  sink = fn;
}

/**
 * Join (or create) a room. Synchronous on purpose: lookup + insert can't interleave with another
 * join for the same room, so two people starting at once always get the same server.
 */
export function joinRoom(app: App, room: string, input: JoinInput, now = Date.now()): JoinResult {
  const id = mediaRoomId(app, room);
  let row = openRoom(id);
  let created = false;
  let moved = false;
  let server = row?.server_id ? listServers().find((s) => s.id === row!.server_id) : undefined;

  if (row && !roomServerUsable(server, now)) {
    const pick = pickServer(row.country, { allowed: app.limits.serverIds, now });
    if (!pick) throw new ApiError(503, 'no_server', 'No media server is available right now');
    const from = server?.name ?? 'unknown';
    server = pick.server;
    run('UPDATE rooms SET server_id = ? WHERE id = ?', server.id, id);
    moved = true;
    sink(app, 'room.moved', { room, from, to: server.name });
  }

  if (!row) {
    if (app.limits.maxRooms) {
      const n = one<{ n: number }>('SELECT COUNT(*) n FROM rooms WHERE app_id = ? AND closed_at IS NULL', app.id)!.n;
      if (n >= app.limits.maxRooms) throw new ApiError(429, 'room_limit', `This app may have ${app.limits.maxRooms} live rooms at once`);
    }
    const country = input.country?.toUpperCase().slice(0, 2) ?? null;
    const pick = pickServer(country, { allowed: app.limits.serverIds, now });
    if (!pick) throw new ApiError(503, 'no_server', 'No media server is available right now');
    server = pick.server;
    // A room that closed earlier with the same id gets a fresh row.
    run('DELETE FROM rooms WHERE id = ? AND closed_at IS NOT NULL', id);
    run('INSERT INTO rooms (id, app_id, server_id, country, host_name, created_at, last_join_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      id, app.id, server.id, country, input.role === 'host' ? input.user.name : null, now, now);
    run('INSERT INTO usage_daily (app_id, day, rooms) VALUES (?, ?, 1) ON CONFLICT(app_id, day) DO UPDATE SET rooms = rooms + 1', app.id, today());
    created = true;
  }
  row = openRoom(id)!;
  run('UPDATE rooms SET joins = joins + 1, last_join_at = ?, host_name = COALESCE(?, host_name) WHERE id = ?', now, input.role === 'host' ? input.user.name : null, id);
  run('INSERT INTO usage_daily (app_id, day, joins) VALUES (?, ?, 1) ON CONFLICT(app_id, day) DO UPDATE SET joins = joins + 1', app.id, today());

  const s = server!;
  const secrets = serverSecrets(s.id);
  if (!secrets) throw new ApiError(503, 'no_server', 'Server has no secrets yet');
  const claims: TokenClaims = {
    sub: input.user.id,
    roomId: id,
    name: input.user.name,
    avatar: input.user.avatar ?? null,
    role: input.role,
    ...(input.publish === undefined ? {} : { publish: input.publish }),
  };
  return {
    room,
    mediaRoomId: id,
    url: serverUrl(s)!,
    token: signToken(claims, secrets.jwtSecret),
    expiresIn: TOKEN_TTL_SEC,
    server: { name: s.name, region: s.region },
    created,
    moved,
  };
}

/** The open room and its server, for actions (kick, close, ...). */
export function roomServer(app: App, room: string): { row: RoomRow; server: Server } {
  const row = openRoom(mediaRoomId(app, room));
  if (!row || row.app_id !== app.id || !row.server_id) throw new ApiError(404, 'room_not_found', 'No live room with this id');
  return { row, server: mustServer(row.server_id) };
}

/** Calls the media server's REST API for a room. */
export async function serverCall<T>(server: Server, method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> {
  const secrets = serverSecrets(server.id);
  if (!secrets || !server.domain) throw new ApiError(503, 'no_server', 'Server not set up');
  const res = await fetch(`${serverUrl(server)}${path}`, {
    method,
    headers: { 'x-api-key': secrets.apiKey, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(8000),
  }).catch((e: Error) => {
    throw new ApiError(502, 'server_unreachable', `${server.name} did not answer: ${e.message}`);
  });
  const data = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (res.status === 404) throw new ApiError(404, 'not_found', data.error ?? 'Not found on the media server');
  if (!res.ok) throw new ApiError(502, 'server_error', `${server.name}: ${data.error ?? `HTTP ${res.status}`}`);
  return data;
}

export function closeRoomRow(id: string, reason: string): void {
  const row = openRoom(id);
  if (!row) return;
  const now = Date.now();
  run('UPDATE rooms SET closed_at = ?, close_reason = ?, peers = 0 WHERE id = ?', now, reason, id);
  if (row.app_id) {
    const minutes = (now - row.created_at) / 60_000;
    run('INSERT INTO usage_daily (app_id, day, room_minutes) VALUES (?, ?, ?) ON CONFLICT(app_id, day) DO UPDATE SET room_minutes = room_minutes + excluded.room_minutes', row.app_id, today(), minutes);
  }
}

/** Public view of a room for an app (its own prefix removed). */
export function publicRoom(row: RoomRow, app: App | null) {
  const server = row.server_id ? listServers().find((s) => s.id === row.server_id) : undefined;
  return {
    room: app && row.id.startsWith(app.roomPrefix) ? row.id.slice(app.roomPrefix.length) : row.id,
    mediaRoomId: row.id,
    app: app?.name ?? null,
    server: server ? { id: server.id, name: server.name, region: server.region } : null,
    country: row.country,
    peers: row.peers,
    peak: row.peak,
    speakers: row.speakers,
    cameras: row.cameras,
    host: row.host_name,
    joins: row.joins,
    createdAt: row.created_at,
    closedAt: row.closed_at,
  };
}

export function listOpenRooms(filter: { appId?: number; serverId?: number; limit?: number } = {}): RoomRow[] {
  const where = ['closed_at IS NULL'];
  const params: number[] = [];
  if (filter.appId) {
    where.push('app_id = ?');
    params.push(filter.appId);
  }
  if (filter.serverId) {
    where.push('server_id = ?');
    params.push(filter.serverId);
  }
  return all<RoomRow>(`SELECT * FROM rooms WHERE ${where.join(' AND ')} ORDER BY peers DESC, created_at DESC LIMIT ?`, ...params, Math.min(filter.limit ?? 500, 2000));
}

// ── sync with media servers ──────────────────────────────────

interface ServerRoomSummary {
  id: string;
  peers: number;
  peak?: number;
  seated?: number;
  speakers?: number;
  cameras?: number;
  host?: { name: string } | null;
  createdAt?: number;
}

/**
 * Every minute: read each server's room list. Updates people counts, adds rooms the panel did not
 * create (older apps calling servers directly), and closes rooms that are gone (missed webhook).
 */
export async function syncRooms(): Promise<void> {
  const now = Date.now();
  for (const server of listServers().filter((s) => s.status === 'ready' && s.health !== 'down')) {
    let list: ServerRoomSummary[];
    try {
      list = (await serverCall<{ rooms: ServerRoomSummary[] }>(server, 'GET', '/v1/rooms')).rooms;
    } catch {
      continue;
    }
    const seen = new Set<string>();
    for (const r of list) {
      seen.add(r.id);
      const row = openRoom(r.id);
      if (!row) {
        const app = all<{ id: number; room_prefix: string }>('SELECT id, room_prefix FROM apps ORDER BY LENGTH(room_prefix) DESC').find((a) => r.id.startsWith(a.room_prefix));
        run('DELETE FROM rooms WHERE id = ? AND closed_at IS NOT NULL', r.id);
        run('INSERT INTO rooms (id, app_id, server_id, created_at, last_join_at) VALUES (?, ?, ?, ?, ?)', r.id, app?.id ?? null, server.id, r.createdAt ?? now, now);
      } else if (row.server_id !== server.id) {
        // Same id open on two servers (old clients after a move): the busier copy wins.
        if (r.peers <= row.peers) continue;
        run('UPDATE rooms SET server_id = ? WHERE id = ?', server.id, r.id);
      }
      run('UPDATE rooms SET peers = ?, peak = MAX(peak, ?), speakers = ?, cameras = ?, host_name = COALESCE(?, host_name), seen_at = ? WHERE id = ?',
        r.peers, r.peak ?? r.peers, r.speakers ?? r.seated ?? 0, r.cameras ?? 0, r.host?.name ?? null, now, r.id);
    }
    for (const row of listOpenRooms({ serverId: server.id, limit: 2000 })) {
      // Grace for rooms just handed out: the first person may still be connecting.
      if (!seen.has(row.id) && now - row.last_join_at > 120_000) {
        closeRoomRow(row.id, 'gone');
        sink(row.app_id ? getApp(row.app_id) ?? null : null, 'room.closed', { room: row.id, reason: 'gone' });
      }
    }
  }
  for (const a of all<{ app_id: number; n: number }>('SELECT app_id, SUM(peers) n FROM rooms WHERE closed_at IS NULL AND app_id IS NOT NULL GROUP BY app_id')) {
    run('INSERT INTO usage_daily (app_id, day, peak_peers) VALUES (?, ?, ?) ON CONFLICT(app_id, day) DO UPDATE SET peak_peers = MAX(peak_peers, excluded.peak_peers)', a.app_id, today(), a.n);
  }
}

// ── webhooks: media servers → panel → apps ───────────────────

export function verifyServerWebhook(serverId: number, raw: string, signature: string | undefined): boolean {
  const secret = serverSecrets(serverId)?.webhookSecret;
  if (!secret || !signature) return false;
  const expected = crypto.createHmac('sha256', secret).update(raw).digest('hex');
  return expected.length === signature.length && crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(signature));
}

/** A room event from a media server: update the directory and queue it for the room's app. */
export function handleServerEvent(serverId: number, ev: { type: string; roomId?: string; peerId?: string } & Record<string, unknown>): void {
  if (!ev.roomId) return;
  const row = one<RoomRow>('SELECT * FROM rooms WHERE id = ? ORDER BY closed_at IS NOT NULL LIMIT 1', ev.roomId);
  if (ev.type === 'room.closed') closeRoomRow(ev.roomId, String(ev.reason ?? 'closed'));
  if (ev.type === 'room.created' && !openRoom(ev.roomId)) {
    const app = all<{ id: number; room_prefix: string }>('SELECT id, room_prefix FROM apps ORDER BY LENGTH(room_prefix) DESC').find((a) => ev.roomId!.startsWith(a.room_prefix));
    const now = Date.now();
    run('DELETE FROM rooms WHERE id = ? AND closed_at IS NOT NULL', ev.roomId);
    run('INSERT INTO rooms (id, app_id, server_id, created_at, last_join_at) VALUES (?, ?, ?, ?, ?)', ev.roomId, app?.id ?? null, serverId, now, now);
  }
  if (ev.type === 'peer.joined') run('UPDATE rooms SET peers = peers + 1, peak = MAX(peak, peers + 1) WHERE id = ? AND closed_at IS NULL', ev.roomId);
  if (ev.type === 'peer.left') run('UPDATE rooms SET peers = MAX(0, peers - 1) WHERE id = ? AND closed_at IS NULL', ev.roomId);
  const appId = row?.app_id ?? openRoom(ev.roomId)?.app_id ?? null;
  const app = appId ? getApp(appId) ?? null : null;
  const { type, roomId, ...rest } = ev;
  sink(app, type, { ...rest, room: app && roomId.startsWith(app.roomPrefix) ? roomId.slice(app.roomPrefix.length) : roomId, server: mustServer(serverId).name });
}

/** Queues an event for an app's webhook (when it has one). */
export function queueAppEvent(app: App | null, type: string, data: Record<string, unknown>): void {
  if (!app?.webhookUrl) return;
  const id = crypto.randomUUID();
  const body = JSON.stringify({ id, type, ts: Date.now(), ...data });
  run('INSERT INTO webhook_deliveries (app_id, event_id, type, body, next_at, created_at) VALUES (?, ?, ?, ?, ?, ?)', app.id, id, type, body, Date.now(), Date.now());
}

let delivering = false;

/** Sends due webhook deliveries. Retries with backoff (10 s, 20 s, 40 s ... up to 1 h) for 24 h. */
export async function deliverWebhooks(): Promise<void> {
  if (delivering) return;
  delivering = true;
  try {
    const due = all<{ id: number; app_id: number; body: string; attempts: number; created_at: number }>(
      "SELECT id, app_id, body, attempts, created_at FROM webhook_deliveries WHERE status = 'pending' AND next_at <= ? ORDER BY id LIMIT 100", Date.now(),
    );
    await Promise.allSettled(due.map(async (d) => {
      const app = getApp(d.app_id);
      const secret = appWebhookSecret(d.app_id);
      if (!app?.webhookUrl || !secret) {
        run("UPDATE webhook_deliveries SET status = 'dropped', last_error = 'No webhook URL' WHERE id = ?", d.id);
        return;
      }
      const sig = crypto.createHmac('sha256', secret).update(d.body).digest('hex');
      try {
        const res = await fetch(app.webhookUrl, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-prtc-signature': `sha256=${sig}`, 'x-partyrtc-signature': sig, 'user-agent': 'PartyRTC-Cloud/1' },
          body: d.body,
          signal: AbortSignal.timeout(8000),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        run("UPDATE webhook_deliveries SET status = 'delivered', attempts = attempts + 1, delivered_at = ?, last_error = NULL WHERE id = ?", Date.now(), d.id);
      } catch (e) {
        const attempts = d.attempts + 1;
        const giveUp = Date.now() - d.created_at > 24 * 3600_000;
        run('UPDATE webhook_deliveries SET status = ?, attempts = ?, next_at = ?, last_error = ? WHERE id = ?',
          giveUp ? 'failed' : 'pending', attempts, Date.now() + Math.min(3600_000, 10_000 * 2 ** (attempts - 1)), (e as Error).message, d.id);
      }
    }));
    run("DELETE FROM webhook_deliveries WHERE status IN ('delivered','dropped') AND created_at < ?", Date.now() - 7 * 86_400_000);
  } finally {
    delivering = false;
  }
}
