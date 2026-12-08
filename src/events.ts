import { store } from './store.js';
import { sendWebhook } from './webhook.js';

export interface RtcEvent {
  id: number;
  ts: number;
  type: string;
  roomId: string | null;
  peerId: string | null;
  detail: Record<string, unknown>;
}

const RING = 500;
const ring: RtcEvent[] = [];
const listeners = new Set<(e: RtcEvent) => void>();
let seq = 0;

/** Webhook-worthy events. Others (moderation, network) only go to the dashboard/log. */
const WEBHOOK_TYPES = new Set(['room.created', 'room.closed', 'peer.joined', 'peer.left', 'seat.taken', 'seat.left']);

/**
 * Records an event everywhere it matters: in-memory ring (dashboard live feed),
 * SQLite (history), dashboard SSE subscribers and the webhook.
 */
export function recordEvent(
  type: string,
  roomId: string | null,
  peerId: string | null = null,
  detail: Record<string, unknown> = {},
): void {
  const event: RtcEvent = { id: ++seq, ts: Date.now(), type, roomId, peerId, detail };
  ring.push(event);
  if (ring.length > RING) ring.shift();
  store.insertEvent(event.ts, type, roomId, peerId, detail);
  for (const fn of listeners) fn(event);
  if (WEBHOOK_TYPES.has(type)) sendWebhook({ type, roomId, peerId, ...detail });
}

export function recentLiveEvents(): RtcEvent[] {
  return [...ring];
}

export function onEvent(fn: (e: RtcEvent) => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
