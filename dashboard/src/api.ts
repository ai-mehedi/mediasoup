export class AuthError extends Error {}

async function call<T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> {
  const res = await fetch(`/admin/api/${path}`, {
    method,
    credentials: 'same-origin',
    headers: method === 'POST' ? { 'content-type': 'application/json', 'x-requested-with': 'partyrtc-dashboard' } : {},
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (res.status === 401) throw new AuthError('Login required');
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error((data as { error?: string }).error ?? `HTTP ${res.status}`);
  return data as T;
}

export const api = {
  get: <T>(path: string) => call<T>('GET', path),
  post: <T>(path: string, body: unknown = {}) => call<T>('POST', path, body),
};

export interface WorkerSample { index: number; pid: number; cpu: number; rss: number; peers: number; routers: number }
export interface Snapshot {
  ts: number; rooms: number; peers: number; seated: number; speakers: number; cameras: number;
  bitrateIn: number; bitrateOut: number; cpuAvg: number; cpuMax: number; rss: number;
  workers: WorkerSample[]; transport: { udp: number; tcp: number; relay: number; unknown: number };
  avgRttMs: number | null; p95RttMs: number | null; poorNetwork: number; audioOnly?: number; eventLoopLagMs: number;
}
export interface RoomSummary {
  id: string; peers: number; peak: number; seated: number; speakers: number; cameras: number;
  host: { id: string; name: string; connected: boolean } | null; createdAt: number; routers: number;
  bitrateIn: number; bitrateOut: number; avgRttMs: number | null; messages: number;
}
export interface Seat { index: number; peerId: string | null; locked: boolean; micOn: boolean; hostMuted: boolean; reserved: 'host' | null }
export interface Person {
  id: string; name: string; role: string; seat: number | null; connected: boolean; ip: string | null;
  joinedAt: number; onMicMs: number; reconnects: number; micOn: boolean; cameraOn: boolean; listening: number; audioOnly: boolean;
  client: { platform?: string; osVersion?: string; model?: string; appVersion?: string; sdkVersion?: string };
  net: { protocol: 'udp' | 'tcp' | null; relayed: boolean; bitrateIn: number; bitrateOut: number; sendScore: number | null; recvScore: number | null } | null;
  phone: { rttMs: number | null; jitterBufferMs: number | null; packetsLost: number; packetsReceived: number; protocol: string | null; relayed: boolean; sendFps?: number | null } | null;
  avgRttMs: number | null;
}
export interface RoomDetail extends RoomSummary { seats: Seat[]; workers: { worker: number; peers: number }[]; people: Person[] }
export interface RtcEvent { id: number; ts: number; type: string; roomId: string | null; peerId: string | null; detail: Record<string, unknown> }
export interface HistoryPoint { ts: number; peers: number; rooms: number; seated: number; speakers: number; bitrateIn: number; bitrateOut: number; cpuAvg: number; cpuMax: number; avgRttMs: number | null }

/** Live feed over Server-Sent Events; reconnects by itself. */
export function openStream(handlers: { live: (d: { snapshot: Snapshot | null; rooms: RoomSummary[] }) => void; event: (e: RtcEvent) => void; status: (on: boolean) => void }): () => void {
  const es = new EventSource('/admin/api/stream');
  es.addEventListener('live', (m) => handlers.live(JSON.parse((m as MessageEvent).data)));
  es.addEventListener('event', (m) => handlers.event(JSON.parse((m as MessageEvent).data)));
  es.onopen = () => handlers.status(true);
  es.onerror = () => handlers.status(false);
  return () => es.close();
}
