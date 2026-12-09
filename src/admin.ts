import crypto from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { z } from 'zod';
import { config } from './config.js';
import { RtcError } from './errors.js';
import { onEvent, recentLiveEvents } from './events.js';
import { history, hostInfo, latestSnapshot } from './metrics.js';
import { TokenBucket } from './rateLimit.js';
import { allRooms, getRoom } from './rooms.js';
import { store } from './store.js';

/**
 * Dashboard backend: cookie login with ADMIN_PASSWORD, JSON API under
 * /admin/api/*, and a Server-Sent Events stream for the live view.
 */

const COOKIE = 'prtc_admin';
const SESSION_MS = 12 * 3600_000;
const sessionKey = crypto
  .createHash('sha256')
  .update(`partyrtc-admin:${config.jwtSecret}:${config.adminPassword}`)
  .digest();
const loginBuckets = new Map<string, TokenBucket>();

const RANGES: Record<string, number> = {
  '15m': 15 * 60_000,
  '1h': 3600_000,
  '6h': 6 * 3600_000,
  '24h': 24 * 3600_000,
  '7d': 7 * 86_400_000,
  '30d': 30 * 86_400_000,
};

export const dashboardEnabled = (): boolean => config.adminPassword.length > 0;

function sign(exp: number): string {
  const mac = crypto.createHmac('sha256', sessionKey).update(String(exp)).digest('base64url');
  return `${exp}.${mac}`;
}

function isLoggedIn(req: IncomingMessage): boolean {
  const cookie = req.headers.cookie ?? '';
  const value = cookie
    .split(';')
    .map((c) => c.trim())
    .find((c) => c.startsWith(`${COOKIE}=`))
    ?.slice(COOKIE.length + 1);
  if (!value) return false;
  const [expStr] = value.split('.');
  const exp = Number(expStr);
  if (!Number.isFinite(exp) || exp < Date.now()) return false;
  const expected = Buffer.from(sign(exp));
  const given = Buffer.from(value);
  return given.length === expected.length && crypto.timingSafeEqual(given, expected);
}

function isHttps(req: IncomingMessage): boolean {
  return config.trustProxy && req.headers['x-forwarded-proto'] === 'https';
}

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

async function body(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > 32 * 1024) throw new RtcError('BAD_REQUEST', 'Body too large');
    chunks.push(c as Buffer);
  }
  try {
    return chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
  } catch {
    throw new RtcError('BAD_REQUEST', 'Invalid JSON');
  }
}

function isPrivateIp(ip: string): boolean {
  return /^(10\.|127\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.|::1$|fc|fd)/.test(ip);
}

type Level = 'good' | 'warning' | 'serious' | 'critical';

/** Plain-language setup and load checks shown at the top of the dashboard. */
function healthChecks() {
  const s = latestSnapshot();
  const checks: { level: Level; title: string; detail: string }[] = [];
  const add = (level: Level, title: string, detail: string) => checks.push({ level, title, detail });

  if (config.devTokens) add('critical', 'DEV_TOKENS is on', 'Anyone can create host tokens. Turn it off in production.');
  if (config.adminPassword === 'admin') add('serious', 'Default dashboard password', 'Set ADMIN_PASSWORD to a long random value.');
  if (isPrivateIp(config.mediasoup.announcedAddress)) {
    add('warning', 'Private media address', `ANNOUNCED_ADDRESS is ${config.mediasoup.announcedAddress}: only devices on this network can connect. Set your public IP.`);
  }
  if (config.turn.urls.length === 0) {
    add('warning', 'No TURN server', 'Users on networks that block UDP (some offices, hotels, carriers) fall back to TCP or fail. Configure coturn.');
  } else if (!config.turn.secret) {
    add('warning', 'TURN without credentials', 'Set TURN_SECRET (coturn use-auth-secret) so the relay is not open to everyone.');
  }
  if (s) {
    const connected = s.transport.udp + s.transport.tcp + s.transport.relay;
    if (connected >= 5 && s.transport.tcp / connected > 0.2) {
      add('warning', `${Math.round((s.transport.tcp / connected) * 100)}% of users on TCP`, 'TCP adds delay when packets are lost. Check that UDP ports are open in the firewall/cloud security group.');
    }
    if (s.cpuMax > 85) add('serious', `A CPU core is at ${Math.round(s.cpuMax)}%`, 'Rooms on that core may start to stutter. Add CPU cores (NUM_WORKERS) or lower PEERS_PER_ROUTER.');
    else if (s.cpuMax > 65) add('warning', `A CPU core is at ${Math.round(s.cpuMax)}%`, 'Getting busy. Plan more capacity before it reaches 85%.');
    if (s.eventLoopLagMs > 100) add('warning', `Signaling is slow (${s.eventLoopLagMs} ms lag)`, 'Joins and seat changes feel slow. The Node process is overloaded.');
    if (s.p95RttMs !== null && s.p95RttMs > 200) add('warning', `Slowest 5% of users: ${s.p95RttMs} ms round trip`, 'Usually distance: put a server closer to those users.');
    if (s.peers >= 10 && s.poorNetwork / s.peers > 0.1) add('warning', `${s.poorNetwork} users on poor networks`, 'High ping, packet loss or low quality score. See the Rooms page for who.');
  }
  if (checks.length === 0) add('good', 'All checks passed', 'Setup looks right and the server has headroom.');
  return checks;
}

function overview() {
  const s = latestSnapshot();
  const now = new Date();
  const startOfDay = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const today = store.usage(startOfDay, Date.now(), -now.getTimezoneOffset());
  return {
    snapshot: s,
    host: hostInfo(),
    checks: healthChecks(),
    today: today.totals,
    config: {
      announcedAddress: config.mediasoup.announcedAddress,
      rtcPorts: `${config.mediasoup.rtcPort}-${config.mediasoup.rtcPort + config.mediasoup.numWorkers - 1}`,
      workers: config.mediasoup.numWorkers,
      seats: config.room.seats,
      peersPerRouter: config.room.peersPerRouter,
      maxPeersPerRoom: config.room.maxPeers,
      allowVideo: config.room.allowVideo,
      turn: config.turn.urls,
      webhook: config.webhook.url ? 'on' : 'off',
      devTokens: config.devTokens,
    },
  };
}

const ActionSchema = z.object({ peerId: z.string().min(1).max(128) });

async function roomAction(req: IncomingMessage, roomId: string, action: string) {
  const room = getRoom(roomId);
  if (!room) throw new RtcError('NOT_FOUND', 'Room not found');
  const b = await body(req);
  switch (action) {
    case 'kick': {
      const d = ActionSchema.extend({ ban: z.boolean().optional() }).parse(b);
      return room.kick(null, d.peerId, d.ban ?? false);
    }
    case 'mute': {
      const d = ActionSchema.extend({ muted: z.boolean() }).parse(b);
      return room.hostMute(null, d.peerId, d.muted);
    }
    case 'unseat':
      return room.removeFromSeat(null, ActionSchema.parse(b).peerId);
    case 'lock': {
      const d = z.object({ index: z.number().int().min(0), locked: z.boolean() }).parse(b);
      return room.lockSeat(null, d.index, d.locked);
    }
    case 'broadcast': {
      const d = z.object({ type: z.string().min(1).max(32), data: z.unknown() }).parse(b);
      return room.sendMessage(null, d.type, d.data);
    }
    case 'close':
      return room.close('closed_by_admin');
  }
  throw new RtcError('NOT_FOUND', 'Unknown action');
}

function stream(req: IncomingMessage, res: ServerResponse): void {
  res.writeHead(200, {
    'content-type': 'text/event-stream',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  });
  const send = (event: string, data: unknown) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  const tick = () =>
    send('live', {
      snapshot: latestSnapshot(),
      rooms: allRooms()
        .map((r) => r.summary())
        .sort((a, b) => b.peers - a.peers)
        .slice(0, 100)
        .map(({ seats: _seats, ...rest }) => rest),
    });
  tick();
  const timer = setInterval(tick, 2000);
  const off = onEvent((e) => send('event', e));
  req.on('close', () => {
    clearInterval(timer);
    off();
  });
}

/** Client IP: behind Caddy every request comes from 127.0.0.1, so honour X-Forwarded-For when TRUST_PROXY is set. */
export function requestIp(req: IncomingMessage): string {
  if (config.trustProxy) {
    const fwd = req.headers['x-forwarded-for'];
    const first = (Array.isArray(fwd) ? fwd[0] : fwd)?.split(',')[0]?.trim();
    if (first) return first;
  }
  return req.socket.remoteAddress ?? 'unknown';
}

/** Returns true when it handled the request. */
export async function handleAdmin(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
  if (!url.pathname.startsWith('/admin/api/')) return false;
  if (!dashboardEnabled()) {
    json(res, 404, { error: 'Dashboard disabled: set ADMIN_PASSWORD' });
    return true;
  }
  const route = url.pathname.slice('/admin/api/'.length);
  const ip = requestIp(req);

  if (route === 'login' && req.method === 'POST') {
    let bucket = loginBuckets.get(ip);
    if (!bucket) loginBuckets.set(ip, (bucket = new TokenBucket(0.1, 5)));
    if (!bucket.take()) return json(res, 429, { error: 'Too many attempts, wait a minute' }), true;
    const { password } = z.object({ password: z.string().max(256) }).parse(await body(req));
    const a = crypto.createHash('sha256').update(password).digest();
    const b = crypto.createHash('sha256').update(config.adminPassword).digest();
    if (!crypto.timingSafeEqual(a, b)) return json(res, 401, { error: 'Wrong password' }), true;
    const exp = Date.now() + SESSION_MS;
    res.setHeader(
      'set-cookie',
      `${COOKIE}=${sign(exp)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${SESSION_MS / 1000}${isHttps(req) ? '; Secure' : ''}`,
    );
    return json(res, 200, { ok: true }), true;
  }
  if (route === 'logout' && req.method === 'POST') {
    res.setHeader('set-cookie', `${COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0`);
    return json(res, 200, { ok: true }), true;
  }
  if (!isLoggedIn(req)) return json(res, 401, { error: 'Login required' }), true;
  // Cookie auth + state-changing POSTs: require a same-origin request (CSRF guard on top of SameSite).
  if (req.method === 'POST' && req.headers['x-requested-with'] !== 'partyrtc-dashboard') {
    return json(res, 403, { error: 'Bad request origin' }), true;
  }

  const parts = route.split('/');
  if (req.method === 'GET') {
    if (route === 'me') return json(res, 200, { ok: true }), true;
    if (route === 'overview') return json(res, 200, overview()), true;
    if (route === 'stream') return stream(req, res), true;
    if (route === 'history') {
      const range = RANGES[url.searchParams.get('range') ?? '1h'] ?? RANGES['1h']!;
      return json(res, 200, { range, points: history(range) }), true;
    }
    if (route === 'rooms') {
      return json(res, 200, { rooms: allRooms().map((r) => r.summary()).sort((a, b) => b.peers - a.peers) }), true;
    }
    if (parts[0] === 'rooms' && parts[1] && parts.length === 2) {
      const room = getRoom(decodeURIComponent(parts[1]));
      if (!room) return json(res, 404, { error: 'Room not found (it may have ended)' }), true;
      return json(res, 200, room.adminView()), true;
    }
    if (route === 'usage') {
      const days = Math.min(365, Math.max(1, Number(url.searchParams.get('days') ?? 7)));
      const tz = Number(url.searchParams.get('tz') ?? 0);
      const now = Date.now();
      const tzMs = tz * 60_000;
      // Start at local midnight `days - 1` days ago.
      const startLocalDay = Math.floor((now + tzMs) / 86_400_000) - (days - 1);
      return json(res, 200, store.usage(startLocalDay * 86_400_000 - tzMs, now, tz)), true;
    }
    if (route === 'events') {
      const limit = Math.min(500, Number(url.searchParams.get('limit') ?? 100));
      const before = url.searchParams.get('before');
      return json(res, 200, {
        events: store.recentEvents(limit, before ? Number(before) : undefined, url.searchParams.get('type') || undefined, url.searchParams.get('room') || undefined),
        live: recentLiveEvents().length,
      }), true;
    }
  }
  if (req.method === 'POST' && parts[0] === 'rooms' && parts[1] && parts[2]) {
    await roomAction(req, decodeURIComponent(parts[1]), parts[2]);
    return json(res, 200, { ok: true }), true;
  }
  json(res, 404, { error: 'Not found' });
  return true;
}
