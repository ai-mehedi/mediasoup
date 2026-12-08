import crypto from 'node:crypto';
import { config } from './config.js';
import { log } from './logger.js';

/**
 * Fire-and-forget POST to WEBHOOK_URL. Body is JSON, header `x-partyrtc-signature`
 * is hex HMAC-SHA256 of the raw body with WEBHOOK_SECRET.
 * Types: room.created, room.closed, peer.joined, peer.left, seat.taken, seat.left.
 */
export function sendWebhook(event: { type: string } & Record<string, unknown>): void {
  if (!config.webhook.url) return;
  const body = JSON.stringify({ ...event, ts: Date.now() });
  const signature = crypto.createHmac('sha256', config.webhook.secret).update(body).digest('hex');
  fetch(config.webhook.url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-partyrtc-signature': signature },
    body,
    signal: AbortSignal.timeout(3000),
  }).catch((err) => log.warn('webhook failed', { type: event.type, err: String(err) }));
}
