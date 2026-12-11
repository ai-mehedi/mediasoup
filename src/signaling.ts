import type { Server as IoServer, Socket } from 'socket.io';
import { z } from 'zod';
import { verifyToken, type Claims } from './auth.js';
import { config } from './config.js';
import { RtcError, toAckError } from './errors.js';
import { log } from './logger.js';
import type { Peer } from './Peer.js';
import type { ClientRequests, RequestName } from './protocol.js';
import { TokenBucket } from './rateLimit.js';
import type { Room } from './Room.js';
import { getOrCreateRoom } from './rooms.js';

const id = z.string().min(1).max(128);
const seatIndex = z.number().int().min(0).max(99);
const media = z.object({}).passthrough();
const short = z.string().max(64).optional();
const nullableNum = z.number().finite().nullable();

const schemas = {
  join: z.object({
    client: z
      .object({ platform: short, osVersion: short, model: short, appVersion: short, sdkVersion: short })
      .optional(),
  }),
  leave: z.object({}),
  createTransport: z.object({ direction: z.enum(['send', 'recv']) }),
  connectTransport: z.object({ transportId: id, dtlsParameters: media }),
  restartIce: z.object({ transportId: id }),
  produce: z.object({
    transportId: id,
    kind: z.enum(['audio', 'video']),
    rtpParameters: media,
    source: z.enum(['mic', 'camera', 'screen']),
  }),
  closeProducer: z.object({ producerId: id }),
  setMic: z.object({ on: z.boolean() }),
  consume: z.object({ producerId: id, rtpCapabilities: media }),
  resumeConsumer: z.object({ consumerId: id }),
  setVideoQuality: z.object({ consumerId: id, quality: z.enum(['low', 'medium', 'high']) }),
  requestKeyFrame: z.object({ consumerId: id }),
  closeConsumer: z.object({ consumerId: id }),
  reportStats: z.object({
    rttMs: nullableNum,
    protocol: z.enum(['udp', 'tcp']).nullable(),
    relayed: z.boolean(),
    jitterBufferMs: nullableNum,
    packetsLost: z.number().finite().min(0),
    packetsReceived: z.number().finite().min(0),
    sendFps: nullableNum.optional(),
  }),
  takeSeat: z.object({ index: seatIndex.optional() }),
  leaveSeat: z.object({}),
  declineInvite: z.object({}),
  inviteToSeat: z.object({ peerId: id, index: seatIndex.optional() }),
  removeFromSeat: z.object({ peerId: id }),
  hostMute: z.object({ peerId: id, muted: z.boolean() }),
  lockSeat: z.object({ index: seatIndex, locked: z.boolean() }),
  kick: z.object({ peerId: id, ban: z.boolean().optional() }),
  setAdmin: z.object({ peerId: id, admin: z.boolean() }),
  sendMessage: z.object({ type: z.string().min(1).max(32), data: z.unknown() }),
} satisfies Record<RequestName, z.ZodType>;

interface Ctx {
  room: Room;
  peer: Peer;
}

type Handlers = {
  [K in RequestName]: (
    data: z.infer<(typeof schemas)[K]>,
    ctx: Ctx,
  ) => ClientRequests[K][1] | Promise<ClientRequests[K][1]>;
};

const handlers: Omit<Handlers, 'join'> = {
  leave: (_, { room, peer }) => (room.removePeer(peer, 'left'), {}),
  createTransport: (d, { room, peer }) => room.createTransport(peer, d.direction),
  connectTransport: async (d, { room, peer }) => (await room.connectTransport(peer, d.transportId, d.dtlsParameters), {}),
  restartIce: (d, { room, peer }) => room.restartIce(peer, d.transportId),
  produce: (d, { room, peer }) => room.produce(peer, d.transportId, d.kind, d.rtpParameters, d.source),
  closeProducer: (d, { room, peer }) => (room.closeProducer(peer, d.producerId), {}),
  setMic: async (d, { room, peer }) => (await room.setMic(peer, d.on), {}),
  consume: (d, { room, peer }) => room.consume(peer, d.producerId, d.rtpCapabilities),
  resumeConsumer: async (d, { room, peer }) => (await room.resumeConsumer(peer, d.consumerId), {}),
  setVideoQuality: async (d, { room, peer }) => (await room.setVideoQuality(peer, d.consumerId, d.quality), {}),
  requestKeyFrame: async (d, { room, peer }) => (await room.requestKeyFrame(peer, d.consumerId), {}),
  closeConsumer: (d, { room, peer }) => (room.closeConsumer(peer, d.consumerId), {}),
  reportStats: (d, { room, peer }) => (room.reportStats(peer, d), {}),
  takeSeat: (d, { room, peer }) => room.takeSeat(peer, d.index),
  leaveSeat: (_, { room, peer }) => (room.leaveSeat(peer), {}),
  declineInvite: (_, { room, peer }) => (room.declineInvite(peer), {}),
  inviteToSeat: (d, { room, peer }) => (room.inviteToSeat(peer, d.peerId, d.index), {}),
  removeFromSeat: (d, { room, peer }) => (room.removeFromSeat(peer, d.peerId), {}),
  hostMute: async (d, { room, peer }) => (await room.hostMute(peer, d.peerId, d.muted), {}),
  lockSeat: (d, { room, peer }) => (room.lockSeat(peer, d.index, d.locked), {}),
  kick: (d, { room, peer }) => (room.kick(peer, d.peerId, d.ban ?? false), {}),
  setAdmin: (d, { room, peer }) => (room.setAdmin(peer, d.peerId, d.admin), {}),
  sendMessage: (d, { room, peer }) => room.sendMessage(peer, d.type, d.data),
};

/** Client IP, honouring X-Forwarded-For only when TRUST_PROXY is set. */
export function clientIp(socket: Socket): string | null {
  if (config.trustProxy) {
    const fwd = socket.handshake.headers['x-forwarded-for'];
    const first = (Array.isArray(fwd) ? fwd[0] : fwd)?.split(',')[0]?.trim();
    if (first) return first;
  }
  return socket.handshake.address || null;
}

const ipBuckets = new Map<string, TokenBucket>();
setInterval(() => ipBuckets.clear(), 60_000).unref();

export function attachSignaling(io: IoServer): void {
  io.use((socket, next) => {
    const ip = clientIp(socket) ?? 'unknown';
    let bucket = ipBuckets.get(ip);
    if (!bucket) ipBuckets.set(ip, (bucket = new TokenBucket(config.connectRatePerIp, config.connectRatePerIp * 5)));
    if (!bucket.take()) return next(new Error('RATE_LIMITED'));
    try {
      socket.data.claims = verifyToken(String(socket.handshake.auth?.token ?? ''));
      next();
    } catch {
      next(new Error('UNAUTHORIZED'));
    }
  });

  io.on('connection', (socket: Socket) => {
    const claims = socket.data.claims as Claims;
    const bucket = new TokenBucket(30, 60);
    let ctx: Ctx | null = null;

    const respond = async (name: RequestName, raw: unknown, ack: unknown, run: (data: never) => unknown) => {
      if (typeof ack !== 'function') return;
      try {
        if (!bucket.take()) throw new RtcError('RATE_LIMITED', 'Too many requests');
        const data = schemas[name].parse(raw ?? {});
        ack({ ok: true, data: await run(data as never) });
      } catch (err) {
        ack(toAckError(err));
      }
    };

    socket.on('join', (raw: unknown, ack: unknown) =>
      respond('join', raw, ack, async (data: z.infer<typeof schemas.join>) => {
        if (ctx) throw new RtcError('BAD_REQUEST', 'Already joined');
        const room = await getOrCreateRoom(claims.roomId, io);
        const { peer, result } = await room.join(socket, claims, data.client ?? {}, clientIp(socket));
        ctx = { room, peer };
        log.debug('peer joined', { roomId: room.id, peerId: peer.id, role: peer.role });
        return result;
      }),
    );

    for (const name of Object.keys(handlers) as (keyof typeof handlers)[]) {
      socket.on(name, (raw: unknown, ack: unknown) =>
        respond(name, raw, ack, (data) => {
          if (!ctx || ctx.room.closed || ctx.room.peers.get(ctx.peer.id) !== ctx.peer) {
            throw new RtcError('NOT_JOINED', 'Join the room first');
          }
          if (ctx.peer.socket !== socket) throw new RtcError('NOT_JOINED', 'Session replaced');
          return (handlers[name] as (d: unknown, c: Ctx) => unknown)(data, ctx);
        }),
      );
    }

    socket.on('disconnect', () => {
      if (ctx) ctx.room.handleDisconnect(ctx.peer, socket);
    });
  });
}
