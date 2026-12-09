export class AuthError extends Error {}

type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

async function call<T>(method: Method, path: string, body?: unknown): Promise<T> {
  const res = await fetch(`/api/${path}`, {
    method,
    credentials: 'same-origin',
    // The custom header is the panel's CSRF guard: a cross-site form cannot send it.
    headers: method === 'GET' ? {} : { 'content-type': 'application/json', 'x-fleet-csrf': '1' },
    body: method === 'GET' ? undefined : JSON.stringify(body ?? {}),
  });
  if (res.status === 401 && !path.startsWith('auth/')) throw new AuthError('Sign in required');
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    const err = new Error(String(data.error ?? `HTTP ${res.status}`)) as Error & { data?: Record<string, unknown>; status?: number };
    err.data = data;
    err.status = res.status;
    throw err;
  }
  return data as T;
}

export const api = {
  get: <T>(path: string) => call<T>('GET', path),
  post: <T>(path: string, body: unknown = {}) => call<T>('POST', path, body),
  put: <T>(path: string, body: unknown = {}) => call<T>('PUT', path, body),
  patch: <T>(path: string, body: unknown = {}) => call<T>('PATCH', path, body),
  del: <T>(path: string, body: unknown = {}) => call<T>('DELETE', path, body),
};

// ── shapes returned by the panel ─────────────────────────────

export type Role = 'owner' | 'admin' | 'viewer';
export interface User { id: number; email: string; name: string; role: Role; totpEnabled: boolean; disabled: boolean; createdAt: number; lastLoginAt: number | null }

export type Health = 'unknown' | 'up' | 'degraded' | 'down';
export type ServerStatus = 'new' | 'provisioning' | 'ready' | 'error' | 'removing';
export interface Load { rooms?: number; peers?: number; cameras?: number; cpuMax?: number; cpuAvg?: number; bitrateIn?: number; bitrateOut?: number; avgRttMs?: number | null; workers?: number; uptimeSec?: number; responseMs?: number }
export interface Server {
  id: number; name: string; host: string; sshPort: number; sshUser: string; hostKey: string | null; keyInstalled: boolean;
  domain: string | null; region: string | null; countries: string[]; maxPeers: number; status: ServerStatus; health: Health;
  enabled: boolean; draining: boolean; autoHeal: boolean; releaseId: string | null; previousReleaseId: string | null;
  envOverrides: Record<string, string>; facts: { os?: string; arch?: string; cores?: number; ramMb?: number; diskFreeMb?: number; docker?: string; publicIp?: string; rtcPort?: number; workers?: number };
  load: Load | null; failCount: number; lastError: string | null; lastSeenAt: number | null; lastHealAt: number | null; momoinSyncedAt: number | null;
  createdAt: number; updatedAt: number; hasSecrets: boolean; url: string | null;
  busy?: number; takesNewRooms?: boolean; activeJob?: number | null;
}

export type JobStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled';
export interface Job {
  id: number; kind: string; serverId: number | null; serverName: string | null; status: JobStatus; step: string | null; error: string | null;
  createdBy: string | null; createdAt: number; startedAt: number | null; finishedAt: number | null; payload: Record<string, unknown>; result: unknown;
}
export interface LogLine { id?: number; jobId?: number; ts: number; level: 'info' | 'warn' | 'error' | 'cmd' | 'out'; line: string }

export interface Incident { id: number; server_id: number | null; server?: string | null; kind: string; detail: string | null; opened_at: number; closed_at: number | null }

export interface Room {
  room: string; mediaRoomId: string; app: string | null; server: { id: number; name: string; region: string | null } | null; country: string | null;
  peers: number; peak: number; speakers: number; cameras: number; host: string | null; joins: number; createdAt: number; closedAt: number | null;
}

export interface Release {
  id: string; version: string; source: 'folder' | 'git' | 'upload'; ref: string | null; commitSha: string | null; sha256: string; size: number;
  notes: string | null; createdBy: string | null; createdAt: number; servers: string[];
}

export interface AppKey { id: number; appId: number; name: string; prefix: string; createdAt: number; lastUsedAt: number | null; revokedAt: number | null }
export interface App {
  id: number; name: string; roomPrefix: string; webhookUrl: string | null; hasWebhookSecret: boolean; enabled: boolean; createdAt: number;
  limits: { maxRooms?: number; serverIds?: number[]; ratePerSec?: number };
  keys: AppKey[]; rooms: number; webhookFailures: number;
}

export interface Setting { value: string; secret: boolean; set: boolean; label: string }

export interface MetricPoint { ts: number; peers: number; rooms: number; cpuMax: number; bitrateOut: number; rttMs: number | null; responseMs: number | null }

export interface Overview {
  servers: Server[];
  totals: { servers: number; up: number; down: number; people: number; rooms: number; trackedRooms: number; bitrateOut: number; capacity: number };
  jobs: Job[];
  incidents: Incident[];
  setup: { release: boolean; acmeEmail: boolean; apps: boolean; momoin: boolean; cloudflare: boolean; alerts: boolean; publicHttps: boolean };
}

/** Live panel events over Server-Sent Events; the browser reconnects by itself. */
export function openStream(
  handlers: { job?: (j: Job) => void; log?: (l: LogLine) => void; server?: (s: Server) => void; serverRemoved?: (id: number) => void; status?: (on: boolean) => void },
  jobId?: number,
): () => void {
  const es = new EventSource(`/api/events${jobId ? `?job=${jobId}` : ''}`);
  const on = <T>(name: string, fn?: (d: T) => void) => fn && es.addEventListener(name, (m) => fn(JSON.parse((m as MessageEvent).data) as T));
  on('job', handlers.job);
  on('log', handlers.log);
  on('server', handlers.server);
  on<{ id: number }>('serverRemoved', handlers.serverRemoved && ((d) => handlers.serverRemoved!(d.id)));
  es.onopen = () => handlers.status?.(true);
  es.onerror = () => handlers.status?.(false);
  return () => es.close();
}
