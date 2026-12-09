import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { appForKey, type App } from '../apps.js';
import { one, all } from '../db.js';
import {
  ApiError, closeRoomRow, handleServerEvent, joinRoom, listOpenRooms, publicRoom, queueAppEvent, regionGroups,
  roomServer, serverCall, takesNewRooms, verifyServerWebhook, busy,
} from '../rooms.js';
import { listServers, serverUrl } from '../store.js';

/**
 * The API apps use with their one key: /v1/...
 * And the endpoint media servers send room events to: /hooks/partyrtc/:serverId
 */

const buckets = new Map<number, { tokens: number; at: number }>();

function rateLimit(app: App): void {
  const rate = app.limits.ratePerSec ?? 50;
  const burst = rate * 4;
  const now = Date.now();
  const b = buckets.get(app.id) ?? { tokens: burst, at: now };
  b.tokens = Math.min(burst, b.tokens + ((now - b.at) / 1000) * rate);
  b.at = now;
  if (b.tokens < 1) {
    buckets.set(app.id, b);
    throw new ApiError(429, 'rate_limited', 'Too many requests');
  }
  b.tokens -= 1;
  buckets.set(app.id, b);
}

function appOf(req: FastifyRequest): App {
  const h = req.headers.authorization;
  const key = h?.startsWith('Bearer ') ? h.slice(7).trim() : String(req.headers['x-api-key'] ?? '');
  const app = key ? appForKey(key) : null;
  if (!app) throw new ApiError(401, 'unauthorized', 'Missing or wrong API key');
  return app;
}

const JoinBody = z.object({
  user: z.object({ id: z.coerce.string().min(1).max(128), name: z.string().min(1).max(64), avatar: z.string().max(512).nullish() }),
  role: z.enum(['host', 'admin', 'user', 'speaker', 'listener']).default('user'),
  publish: z.boolean().optional(),
  client: z.object({ ip: z.string().max(64).optional(), country: z.string().length(2).optional() }).optional(),
  hint: z.object({ country: z.string().length(2).optional() }).optional(),
});

function joinInput(body: z.infer<typeof JoinBody>) {
  // Friendly role names: speaker = may send, listener = may not.
  const role = body.role === 'speaker' || body.role === 'listener' ? 'user' : body.role;
  const publish = body.publish ?? (body.role === 'speaker' ? true : body.role === 'listener' ? false : undefined);
  return { user: body.user, role, publish, country: body.hint?.country ?? body.client?.country ?? null } as const;
}

export function publicRoutes(app: FastifyInstance): void {
  app.post<{ Params: { room: string } }>('/v1/rooms/:room/join', async (req) => {
    const a = appOf(req);
    rateLimit(a);
    const body = JoinBody.parse(req.body ?? {});
    const r = joinRoom(a, req.params.room, joinInput(body));
    if (r.created) queueAppEvent(a, 'room.assigned', { room: r.room, server: r.server.name });
    return r;
  });

  // Same as join: a fresh token (the url changes if the room moved to another server).
  app.post<{ Params: { room: string } }>('/v1/rooms/:room/token', async (req) => {
    const a = appOf(req);
    rateLimit(a);
    const body = JoinBody.parse(req.body ?? {});
    const r = joinRoom(a, req.params.room, joinInput(body));
    return { url: r.url, token: r.token, expiresIn: r.expiresIn, server: r.server, moved: r.moved };
  });

  app.get<{ Querystring: { server?: string; limit?: string } }>('/v1/rooms', async (req) => {
    const a = appOf(req);
    const server = req.query.server ? listServers().find((s) => s.name === req.query.server) : undefined;
    return { rooms: listOpenRooms({ appId: a.id, serverId: server?.id, limit: Number(req.query.limit) || 500 }).map((r) => publicRoom(r, a)) };
  });

  app.get<{ Params: { room: string } }>('/v1/rooms/:room', async (req) => {
    const a = appOf(req);
    const { row, server } = roomServer(a, req.params.room);
    const live = await serverCall<Record<string, unknown>>(server, 'GET', `/v1/rooms/${encodeURIComponent(row.id)}`);
    return { ...publicRoom(row, a), live };
  });

  const Kick = z.object({ userId: z.coerce.string().min(1), ban: z.boolean().optional() });
  app.post<{ Params: { room: string } }>('/v1/rooms/:room/kick', async (req) => {
    const a = appOf(req);
    const body = Kick.parse(req.body ?? {});
    const { row, server } = roomServer(a, req.params.room);
    await serverCall(server, 'POST', `/v1/rooms/${encodeURIComponent(row.id)}/kick`, { peerId: body.userId, ban: body.ban ?? false });
    return { ok: true };
  });

  const Mute = z.object({ userId: z.coerce.string().min(1), muted: z.boolean().default(true) });
  app.post<{ Params: { room: string } }>('/v1/rooms/:room/mute', async (req) => {
    const a = appOf(req);
    const body = Mute.parse(req.body ?? {});
    const { row, server } = roomServer(a, req.params.room);
    await serverCall(server, 'POST', `/v1/rooms/${encodeURIComponent(row.id)}/mute`, { peerId: body.userId, muted: body.muted });
    return { ok: true };
  });

  const Broadcast = z.object({ type: z.string().min(1).max(32), data: z.unknown() });
  app.post<{ Params: { room: string } }>('/v1/rooms/:room/broadcast', async (req) => {
    const a = appOf(req);
    const body = Broadcast.parse(req.body ?? {});
    const { row, server } = roomServer(a, req.params.room);
    await serverCall(server, 'POST', `/v1/rooms/${encodeURIComponent(row.id)}/broadcast`, body);
    return { ok: true };
  });

  app.post<{ Params: { room: string } }>('/v1/rooms/:room/close', async (req) => {
    const a = appOf(req);
    const { row, server } = roomServer(a, req.params.room);
    try {
      await serverCall(server, 'POST', `/v1/rooms/${encodeURIComponent(row.id)}/close`);
    } catch (e) {
      if (!(e instanceof ApiError && e.status === 404)) throw e;
    }
    closeRoomRow(row.id, 'closed_by_api');
    return { ok: true };
  });

  app.get('/v1/status', async (req) => {
    const a = appOf(req);
    const servers = listServers().filter((s) => s.status === 'ready' && (!a.limits.serverIds?.length || a.limits.serverIds.includes(s.id)));
    const rooms = one<{ n: number; p: number }>('SELECT COUNT(*) n, COALESCE(SUM(peers),0) p FROM rooms WHERE closed_at IS NULL AND app_id = ?', a.id)!;
    return {
      servers: servers.map((s) => ({ name: s.name, region: s.region, countries: s.countries, health: s.health, takesNewRooms: takesNewRooms(s), busy: Math.round(busy(s) * 100) })),
      up: servers.filter((s) => s.health === 'up').length,
      total: servers.length,
      rooms: rooms.n,
      people: rooms.p,
    };
  });

  // Test URLs per region for latency probing in the app (phase 2).
  app.get('/v1/probe', async (req) => {
    appOf(req);
    const byRegion = new Map<string, string>();
    for (const s of listServers()) if (takesNewRooms(s) && s.region && !byRegion.has(s.region)) byRegion.set(s.region, `${serverUrl(s)}/health`);
    return { regions: [...byRegion].map(([region, url]) => ({ region, url })), groups: regionGroups() };
  });

  app.get<{ Querystring: { from?: string; to?: string } }>('/v1/usage', async (req) => {
    const a = appOf(req);
    const from = req.query.from ?? new Date(Date.now() - 30 * 86_400_000).toISOString().slice(0, 10);
    const to = req.query.to ?? new Date().toISOString().slice(0, 10);
    return { days: all('SELECT day, rooms, joins, peak_peers AS peakPeers, ROUND(room_minutes) AS roomMinutes FROM usage_daily WHERE app_id = ? AND day BETWEEN ? AND ? ORDER BY day', a.id, from, to) };
  });

  // Media servers → panel (signed with that server's webhook secret).
  app.post<{ Params: { serverId: string } }>('/hooks/partyrtc/:serverId', async (req, reply) => {
    const id = Number(req.params.serverId);
    const raw = (req as FastifyRequest & { rawBody?: string }).rawBody ?? '';
    if (!Number.isInteger(id) || !verifyServerWebhook(id, raw, req.headers['x-partyrtc-signature'] as string | undefined)) {
      return reply.code(401).send({ error: 'bad_signature' });
    }
    handleServerEvent(id, req.body as { type: string; roomId?: string });
    return { ok: true };
  });

}
