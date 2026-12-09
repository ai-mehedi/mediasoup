import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { dashboardEnabled, handleAdmin } from './admin.js';
import { mintToken, RoomIdSchema } from './auth.js';
import { config } from './config.js';
import { RtcError, toAckError } from './errors.js';
import { allRooms, getRoom } from './rooms.js';
import { latestSnapshot, prometheusText } from './metrics.js';
import { PROTOCOL_VERSION } from './protocol.js';
import { workerStats } from './workers.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const webTestDir = path.resolve(here, '../test-client');
const dashboardDir = path.resolve(here, '../dashboard');

const MintSchema = z.object({
  userId: z.string().min(1).max(128),
  roomId: RoomIdSchema,
  name: z.string().min(1).max(64),
  avatar: z.string().max(512).nullish(),
  role: z.enum(['host', 'admin', 'user']).optional(),
  /** Seats managed by your backend (see auth.ts). /dev/token passes it as the text "true"/"false". */
  publish: z.union([z.boolean(), z.enum(['true', 'false']).transform((v) => v === 'true')]).optional(),
  ttlSec: z.number().int().min(60).max(7 * 24 * 3600).optional(),
});

function send(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > 64 * 1024) throw new RtcError('BAD_REQUEST', 'Body too large');
    chunks.push(chunk as Buffer);
  }
  if (chunks.length === 0) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new RtcError('BAD_REQUEST', 'Invalid JSON');
  }
}

function checkApiKey(req: IncomingMessage): void {
  // x-api-key header, or `Authorization: Bearer <API_KEY>` (what Prometheus sends).
  const bearer = /^Bearer (.+)$/i.exec(String(req.headers.authorization ?? ''))?.[1];
  const given = Buffer.from(String(req.headers['x-api-key'] ?? bearer ?? ''));
  const expected = Buffer.from(config.apiKey);
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) {
    throw new RtcError('UNAUTHORIZED', 'Bad API key');
  }
}

const statusFor: Record<string, number> = {
  BAD_REQUEST: 400,
  UNAUTHORIZED: 401,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  RATE_LIMITED: 429,
  INTERNAL: 500,
};

async function serveStatic(res: ServerResponse, dir: string, rel: string): Promise<void> {
  const file = path.resolve(dir, rel || 'index.html');
  if (!file.startsWith(dir + path.sep)) return send(res, 404, { error: 'Not found' });
  const type = file.endsWith('.html')
    ? 'text/html; charset=utf-8'
    : file.endsWith('.js')
      ? 'text/javascript'
      : file.endsWith('.css')
        ? 'text/css; charset=utf-8'
        : file.endsWith('.svg')
        ? 'image/svg+xml'
        : 'text/plain';
  try {
    const body = await fs.readFile(file);
    res.writeHead(200, { 'content-type': type, 'cache-control': 'no-store' });
    res.end(body);
  } catch {
    send(res, 404, { error: 'Not found (did you run the build?)' });
  }
}

/**
 * REST API for your app backend (x-api-key):
 *   POST /v1/token                      mint a join token
 *   GET  /v1/rooms                      list live rooms
 *   GET  /v1/rooms/:id                  room state
 *   POST /v1/rooms/:id/broadcast        {type, data} system message, e.g. a paid gift
 *   POST /v1/rooms/:id/kick             {peerId, ban?}
 *   POST /v1/rooms/:id/close
 */
export async function handleHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = new URL(req.url ?? '/', 'http://localhost');
  const parts = url.pathname.split('/').filter(Boolean);
  res.setHeader('access-control-allow-origin', config.corsOrigin);
  res.setHeader('access-control-allow-headers', 'content-type, x-api-key');

  try {
    if (req.method === 'OPTIONS') return void res.writeHead(204).end();

    if (url.pathname === '/health') {
      const rooms = allRooms();
      return send(res, 200, {
        ok: true,
        rooms: rooms.length,
        peers: rooms.reduce((n, r) => n + r.peers.size, 0),
        workers: workerStats(),
      });
    }

    if (url.pathname === '/metrics' && req.method === 'GET') {
      checkApiKey(req);
      res.writeHead(200, { 'content-type': 'text/plain; version=0.0.4', 'cache-control': 'no-store' });
      return void res.end(prometheusText());
    }

    if (config.devTokens && url.pathname === '/dev/token' && req.method === 'GET') {
      const q = Object.fromEntries(url.searchParams);
      return send(res, 200, { token: mintToken(MintSchema.parse(q)) });
    }

    if (config.devTokens && parts[0] === 'test' && req.method === 'GET') {
      if (url.pathname === '/test') return void res.writeHead(302, { location: '/test/' }).end();
      return serveStatic(res, webTestDir, parts.slice(1).join('/'));
    }

    if (await handleAdmin(req, res, url)) return;
    if (parts[0] === 'dashboard' && req.method === 'GET' && dashboardEnabled()) {
      if (url.pathname === '/dashboard') return void res.writeHead(302, { location: '/dashboard/' }).end();
      res.setHeader('x-frame-options', 'DENY');
      res.setHeader('content-security-policy', "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:");
      return serveStatic(res, dashboardDir, parts.slice(1).join('/'));
    }
    if (url.pathname === '/' && dashboardEnabled()) return void res.writeHead(302, { location: '/dashboard/' }).end();

    if (parts[0] !== 'v1') return send(res, 404, { error: 'Not found' });
    checkApiKey(req);

    // Load for your backend's server picker (several servers: send each live to the least busy one).
    if (parts[1] === 'load' && req.method === 'GET') {
      const rooms = allRooms();
      const s = latestSnapshot();
      return send(res, 200, {
        rooms: rooms.length,
        peers: rooms.reduce((n, r) => n + r.peers.size, 0),
        cameras: s?.cameras ?? 0,
        cpuMax: s?.cpuMax ?? 0,
        cpuAvg: s?.cpuAvg ?? 0,
        bitrateOut: s?.bitrateOut ?? 0,
        bitrateIn: s?.bitrateIn ?? 0,
        avgRttMs: s?.avgRttMs ?? null,
        workers: workerStats().length,
        maxPeersPerRoom: config.room.maxPeers,
        protocolVersion: PROTOCOL_VERSION,
        uptimeSec: Math.round(process.uptime()),
      });
    }

    if (parts[1] === 'token' && req.method === 'POST') {
      return send(res, 200, { token: mintToken(MintSchema.parse(await readJson(req))) });
    }

    if (parts[1] === 'rooms') {
      if (parts.length === 2 && req.method === 'GET') {
        return send(res, 200, { rooms: allRooms().map((r) => r.summary()) });
      }
      const room = getRoom(parts[2] ?? '');
      if (!room) throw new RtcError('NOT_FOUND', 'Room not found');
      const action = parts[3];

      if (!action && req.method === 'GET') {
        return send(res, 200, { ...room.summary(), peers: [...room.peers.values()].map((p) => p.info()) });
      }
      if (req.method === 'POST' && action === 'broadcast') {
        const body = z.object({ type: z.string().min(1).max(32), data: z.unknown() }).parse(await readJson(req));
        return send(res, 200, room.sendMessage(null, body.type, body.data));
      }
      if (req.method === 'POST' && action === 'kick') {
        const body = z.object({ peerId: z.string(), ban: z.boolean().optional() }).parse(await readJson(req));
        room.kick(null, body.peerId, body.ban ?? false);
        return send(res, 200, {});
      }
      if (req.method === 'POST' && action === 'mute') {
        const body = z.object({ peerId: z.string(), muted: z.boolean().default(true) }).parse(await readJson(req));
        await room.hostMute(null, body.peerId, body.muted);
        return send(res, 200, {});
      }
      if (req.method === 'POST' && action === 'close') {
        room.close('closed_by_api');
        return send(res, 200, {});
      }
    }
    send(res, 404, { error: 'Not found' });
  } catch (err) {
    const ack = toAckError(err);
    if (ack.ok) return;
    send(res, statusFor[ack.code] ?? 400, { code: ack.code, error: ack.error });
  }
}
