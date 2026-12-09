import os from 'node:os';

function str(name: string, def?: string): string {
  const v = process.env[name];
  if (v !== undefined && v !== '') return v;
  if (def !== undefined) return def;
  throw new Error(`Missing required env var ${name}`);
}

function num(name: string, def: number): number {
  const v = process.env[name];
  if (v === undefined || v === '') return def;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new Error(`Env var ${name} must be a number, got "${v}"`);
  return n;
}

function bool(name: string, def: boolean): boolean {
  const v = process.env[name];
  if (v === undefined || v === '') return def;
  return v === 'true' || v === '1';
}

function list(name: string): string[] {
  return (process.env[name] ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

/** First non-internal IPv4 address: good enough for LAN testing, set ANNOUNCED_ADDRESS in production. */
function detectLanIp(): string {
  for (const addrs of Object.values(os.networkInterfaces())) {
    for (const a of addrs ?? []) {
      if (a.family === 'IPv4' && !a.internal) return a.address;
    }
  }
  return '127.0.0.1';
}

const devTokens = bool('DEV_TOKENS', false);

export const config = {
  port: num('PORT', 3000),
  /** Bind address for HTTP/Socket.IO. 127.0.0.1 when a reverse proxy (Caddy/nginx) is in front. */
  host: str('HOST', '0.0.0.0'),
  corsOrigin: str('CORS_ORIGIN', '*'),
  logLevel: str('LOG_LEVEL', 'info') as 'debug' | 'info' | 'warn' | 'error',

  /** Shared with your app backend: it signs join tokens with this secret (HS256). */
  jwtSecret: str('JWT_SECRET', devTokens ? 'dev-secret-change-me' : undefined),
  /** Protects the REST admin API (x-api-key header). */
  apiKey: str('API_KEY', devTokens ? 'dev-api-key' : undefined),
  /** Enables GET /dev/token and the /test web client. Never enable in production. */
  devTokens,

  /** Password for the /dashboard. The dashboard is disabled when empty (outside dev). */
  adminPassword: str('ADMIN_PASSWORD', devTokens ? 'admin' : ''),
  /** Set when behind nginx/a load balancer so client IPs come from X-Forwarded-For. */
  trustProxy: bool('TRUST_PROXY', false),
  /** SQLite usage database lives here. */
  dataDir: str('DATA_DIR', './data'),
  retention: {
    metricsDays: num('RETAIN_METRICS_DAYS', 90),
    eventsDays: num('RETAIN_EVENTS_DAYS', 30),
    sessionsDays: num('RETAIN_SESSIONS_DAYS', 365),
  },
  /** New socket connections allowed per IP per second (mobile carriers put many users behind one IP). */
  connectRatePerIp: num('CONNECT_RATE_PER_IP', 20),

  mediasoup: {
    numWorkers: num('NUM_WORKERS', os.availableParallelism()),
    listenIp: str('LISTEN_IP', '0.0.0.0'),
    /** Public IP or hostname clients connect to for media. */
    announcedAddress: str('ANNOUNCED_ADDRESS', detectLanIp()),
    /** Worker i listens for WebRTC on UDP+TCP port RTC_PORT + i. Open that range in your firewall. */
    rtcPort: num('RTC_PORT', 40000),
    logLevel: str('MEDIASOUP_LOG_LEVEL', 'warn') as 'debug' | 'warn' | 'error' | 'none',
    initialOutgoingBitrate: num('INITIAL_OUTGOING_BITRATE', 600_000),
  },

  room: {
    seats: num('SEATS', 9),
    /** Seat 0 is reserved for the host. */
    hostSeat: bool('HOST_SEAT', true),
    maxPeers: num('MAX_PEERS_PER_ROOM', 5000),
    /** When a router has this many peers a new router on another CPU core is added to the room. */
    peersPerRouter: num('PEERS_PER_ROUTER', 100),
    /** How long a dropped peer keeps its seat while the app reconnects. */
    reconnectGraceMs: num('RECONNECT_GRACE_MS', 20_000),
    emptyRoomTtlMs: num('EMPTY_ROOM_TTL_MS', 30_000),
    inviteTtlMs: num('INVITE_TTL_MS', 60_000),
    banMs: num('BAN_MS', 24 * 3600_000),
    maxMessageBytes: num('MAX_MESSAGE_BYTES', 2048),
    /** Allow seated users to publish a camera. */
    allowVideo: bool('ALLOW_VIDEO', true),
    /** Max bitrate a single phone may send (all its simulcast layers together). */
    maxIncomingBitrate: num('MAX_INCOMING_BITRATE', 2_500_000),
    /** Presence updates (join/leave) are batched this often. */
    presenceFlushMs: num('PRESENCE_FLUSH_MS', 250),
  },

  /**
   * Weak network mode: a viewer whose network can't carry even the lowest video layer gets the
   * video paused (picture stays on the last frame) while audio keeps playing smoothly. Video is
   * tried again after WEAK_NET_RETRY_SEC, then after twice as long each time it fails (max 2 min).
   */
  weakNet: {
    enabled: bool('WEAK_NET_MODE', true),
    /** Bad when the bandwidth estimate to the phone stays under this (kbit/s)... */
    minKbps: num('WEAK_NET_MIN_KBPS', 100),
    /** ...or mediasoup's 0-10 quality score of the video it receives is this or lower. */
    minScore: num('WEAK_NET_MIN_SCORE', 4),
    /** Bad samples in a row (one every 5 s) before switching to audio only. */
    badSamples: num('WEAK_NET_BAD_SAMPLES', 2),
    retrySec: num('WEAK_NET_RETRY_SEC', 20),
  },

  turn: {
    urls: list('TURN_URLS'),
    /** coturn `static-auth-secret` (use-auth-secret mode). */
    secret: process.env.TURN_SECRET ?? '',
    ttlSec: num('TURN_TTL_SEC', 24 * 3600),
    /** Public IPs of your TURN servers: lets the dashboard count relayed users. */
    relayIps: list('TURN_RELAY_IPS'),
  },

  webhook: {
    url: process.env.WEBHOOK_URL ?? '',
    secret: process.env.WEBHOOK_SECRET ?? '',
  },
};

export type Config = typeof config;
