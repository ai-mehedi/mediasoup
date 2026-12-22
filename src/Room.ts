import crypto from 'node:crypto';
import type { Server as IoServer, Socket } from 'socket.io';
import type { types as ms } from 'mediasoup';
import { config } from './config.js';
import { iceServersFor, type Claims } from './auth.js';
import { RtcError } from './errors.js';
import { recordEvent } from './events.js';
import { log } from './logger.js';
import { Peer, type ProducerAppData } from './Peer.js';
import {
  PROTOCOL_VERSION,
  type ClientInfo,
  type ClientStatsReport,
  type ConsumerOptions,
  type JoinResult,
  type MediaKind,
  type MediaSource,
  type PeerInfo,
  type ProducerInfo,
  type RoomMessage,
  type SeatInfo,
  type ServerEvents,
  type TransportOptions,
  type VideoQuality,
} from './protocol.js';
import { store } from './store.js';
import { holdVideo, resetWeakNet } from './weakNet.js';
import { getWorkers, mediaCodecs, pickWorker, type WorkerEntry } from './workers.js';

export interface RouterEntry {
  router: ms.Router;
  worker: WorkerEntry;
  observer: ms.AudioLevelObserver;
  peers: number;
}

interface Seat {
  index: number;
  peerId: string | null;
  locked: boolean;
  hostMuted: boolean;
  reserved: 'host' | null;
}

interface Invite {
  index: number;
  fromPeerId: string;
  expires: number;
}

const QUALITY_LAYER: Record<VideoQuality, number> = { low: 0, medium: 1, high: 2 };

/**
 * One live room. A room starts with one mediasoup router (one CPU core). When it
 * grows past PEERS_PER_ROUTER peers another router on a different worker is added
 * and every producer is piped into it, so a single room can use all cores.
 */
export class Room {
  readonly channel: string;
  readonly peers = new Map<string, Peer>();
  readonly createdAt = Date.now();
  closed = false;
  peak = 0;
  messages = 0;

  private readonly seats: Seat[];
  private readonly routers: RouterEntry[] = [];
  private readonly bans = new Map<string, number>();
  private readonly invites = new Map<string, Invite>();
  private readonly volumes = new Map<RouterEntry, { peerId: string; volume: number }[]>();
  private readonly presenceUpserts = new Map<string, PeerInfo>();
  private readonly presenceRemoved = new Set<string>();
  private presenceTimer: NodeJS.Timeout | null = null;
  private emptyTimer: NodeJS.Timeout | null = null;
  private lock: Promise<unknown> = Promise.resolve();
  private logId = 0;

  private constructor(
    readonly id: string,
    private readonly io: IoServer,
    private readonly onClosed: (room: Room) => void,
  ) {
    this.channel = `room:${id}`;
    this.seats = Array.from({ length: config.room.seats }, (_, index) => ({
      index,
      peerId: null,
      locked: false,
      hostMuted: false,
      reserved: config.room.hostSeat && index === 0 ? 'host' : null,
    }));
  }

  static async create(id: string, io: IoServer, onClosed: (room: Room) => void): Promise<Room> {
    const room = new Room(id, io, onClosed);
    await room.addRouter();
    room.logId = store.roomOpened(id, room.createdAt);
    // Closes the room if the join that created it fails and nobody else comes.
    room.emptyTimer = setTimeout(() => room.peers.size === 0 && room.close('empty'), config.room.emptyRoomTtlMs);
    log.info('room created', { roomId: id });
    recordEvent('room.created', id);
    return room;
  }

  // ───────────────────────────── membership ─────────────────────────────

  async join(
    socket: Socket,
    claims: Claims,
    client: ClientInfo,
    ip: string | null,
  ): Promise<{ peer: Peer; result: JoinResult }> {
    if (this.closed) throw new RtcError('NOT_FOUND', 'Room is closed');
    const banUntil = this.bans.get(claims.sub);
    if (banUntil && banUntil > Date.now()) throw new RtcError('BANNED', 'You are banned from this room');

    let peer = this.peers.get(claims.sub);
    if (peer) {
      // Same user again: a reconnect after a network drop, or a second device.
      const old = peer.socket;
      peer.socket = socket;
      if (old.id !== socket.id && old.connected) {
        old.emit('kicked', { reason: 'replaced' } satisfies ServerEvents['kicked']);
        old.disconnect(true);
      }
      peer.clearGrace();
      peer.closeMedia();
      resetWeakNet(peer);
      peer.name = claims.name;
      peer.avatar = claims.avatar ?? null;
      peer.publish = claims.publish;
      // Keep an admin promotion made in the room unless the token says host.
      if (claims.role !== 'user' || peer.role !== 'admin') peer.role = claims.role;
      peer.connected = true;
      peer.reconnects++;
      peer.ip = ip;
      peer.client = { ...peer.client, ...client };
      store.updateSessionClient(peer.sessionId, peer.name, peer.role, peer.client.platform ?? null,
        peer.client.model ?? null, peer.client.appVersion ?? null);
      recordEvent('peer.reconnected', this.id, peer.id, { name: peer.name });
    } else {
      if (this.peers.size >= config.room.maxPeers) throw new RtcError('ROOM_FULL', 'Room is full');
      const router = await this.assignRouter();
      if (this.closed) throw new RtcError('NOT_FOUND', 'Room is closed');
      peer = new Peer(claims.sub, claims.name, claims.avatar ?? null, claims.role, socket, router, ip);
      peer.client = client;
      peer.publish = claims.publish;
      peer.sessionId = store.openSession({
        roomId: this.id,
        userId: peer.id,
        name: peer.name,
        role: peer.role,
        platform: client.platform ?? null,
        model: client.model ?? null,
        appVersion: client.appVersion ?? null,
        ip,
        joinedAt: peer.joinedAt,
      });
      this.peers.set(peer.id, peer);
      this.peak = Math.max(this.peak, this.peers.size);
      recordEvent('peer.joined', this.id, peer.id, {
        name: peer.name,
        role: peer.role,
        platform: client.platform ?? null,
        model: client.model ?? null,
      });
    }
    this.markPresence(peer);

    if (this.emptyTimer) clearTimeout(this.emptyTimer);
    this.emptyTimer = null;
    await socket.join(this.channel);

    const producers: ProducerInfo[] = [];
    for (const p of this.peers.values()) {
      if (p === peer) continue;
      for (const producer of p.producers.values()) producers.push(producerInfo(producer));
    }

    return {
      peer,
      result: {
        protocolVersion: PROTOCOL_VERSION,
        roomId: this.id,
        me: peer.info(),
        peers: [...this.peers.values()].map((p) => p.info()),
        seats: this.seatInfos(),
        producers,
        routerRtpCapabilities: peer.router.router.rtpCapabilities,
        iceServers: iceServersFor(peer.id),
      },
    };
  }

  /** Socket dropped. Seated peers keep their seat for RECONNECT_GRACE_MS. */
  handleDisconnect(peer: Peer, socket: Socket): void {
    if (peer.socket !== socket || this.peers.get(peer.id) !== peer) return;
    peer.closeMedia();
    if (peer.seat === null) {
      this.removePeer(peer, 'disconnected');
      return;
    }
    peer.connected = false;
    this.markPresence(peer, true);
    peer.clearGrace();
    peer.graceTimer = setTimeout(() => this.removePeer(peer, 'timeout'), config.room.reconnectGraceMs);
  }

  removePeer(peer: Peer, reason: string): void {
    if (this.peers.get(peer.id) !== peer) return;
    peer.clearGrace();
    peer.closeMedia();
    if (peer.seat !== null) this.vacateSeat(peer, false);
    this.invites.delete(peer.id);
    this.peers.delete(peer.id);
    peer.router.peers--;
    peer.router.worker.load--;
    void peer.socket.leave(this.channel);
    this.presenceUpserts.delete(peer.id);
    this.presenceRemoved.add(peer.id);
    this.schedulePresence();

    const now = Date.now();
    store.closeSession(peer.sessionId, now, peer.totalSeatMs(now), reason, peer.avgRttMs());
    recordEvent('peer.left', this.id, peer.id, {
      name: peer.name,
      reason,
      durationMs: now - peer.joinedAt,
      onMicMs: peer.totalSeatMs(now),
    });

    if (this.peers.size === 0 && !this.closed) {
      this.emptyTimer = setTimeout(() => this.close('empty'), config.room.emptyRoomTtlMs);
    }
  }

  /** by = null means the dashboard / REST API (acts as a super-host). */
  kick(by: Peer | null, targetId: string, ban: boolean): void {
    const target = this.requirePeer(targetId);
    if (by) this.assertCanModerate(by, target);
    if (ban) this.bans.set(target.id, Date.now() + config.room.banMs);
    const socket = target.socket;
    socket.emit('kicked', { reason: ban ? 'banned' : 'kicked' } satisfies ServerEvents['kicked']);
    recordEvent('moderation.kick', this.id, target.id, { by: by?.id ?? 'dashboard', ban, name: target.name });
    this.removePeer(target, ban ? 'banned' : 'kicked');
    // Give the kicked event a moment to flush before closing the socket.
    setTimeout(() => socket.disconnect(true), 200);
  }

  close(reason: string): void {
    if (this.closed) return;
    this.closed = true;
    if (this.emptyTimer) clearTimeout(this.emptyTimer);
    if (this.presenceTimer) clearTimeout(this.presenceTimer);
    this.emitAll('roomClosed', { reason });
    const now = Date.now();
    for (const peer of this.peers.values()) {
      peer.clearGrace();
      store.closeSession(peer.sessionId, now, peer.totalSeatMs(now), `room_${reason}`, peer.avgRttMs());
      const socket = peer.socket;
      setTimeout(() => socket.disconnect(true), 200);
    }
    this.peers.clear();
    for (const entry of this.routers) {
      entry.worker.load -= entry.peers;
      entry.router.close();
    }
    this.onClosed(this);
    store.roomClosed(this.logId, now, this.peak, reason);
    log.info('room closed', { roomId: this.id, reason });
    recordEvent('room.closed', this.id, null, { reason, peak: this.peak, durationMs: now - this.createdAt });
  }

  // ───────────────────────────── transports ─────────────────────────────

  async createTransport(peer: Peer, direction: 'send' | 'recv'): Promise<TransportOptions> {
    if (direction === 'send' && !peer.canPublish) throw new RtcError('NOT_SEATED', 'Take a seat first');
    peer.transportByDirection(direction)?.close();

    const { router, worker } = peer.router;
    const transport = await router.createWebRtcTransport({
      webRtcServer: worker.webRtcServer,
      enableUdp: true,
      enableTcp: true,
      preferUdp: true,
      initialAvailableOutgoingBitrate: config.mediasoup.initialOutgoingBitrate,
      appData: { direction },
    });
    if (direction === 'send') await transport.setMaxIncomingBitrate(config.room.maxIncomingBitrate);
    transport.observer.once('close', () => peer.transports.delete(transport.id));
    peer.transports.set(transport.id, transport);

    return {
      id: transport.id,
      iceParameters: transport.iceParameters,
      iceCandidates: transport.iceCandidates,
      dtlsParameters: transport.dtlsParameters,
    };
  }

  async connectTransport(peer: Peer, transportId: string, dtlsParameters: unknown): Promise<void> {
    await this.requireTransport(peer, transportId).connect({
      dtlsParameters: dtlsParameters as ms.DtlsParameters,
    });
  }

  async restartIce(peer: Peer, transportId: string): Promise<{ iceParameters: unknown }> {
    return { iceParameters: await this.requireTransport(peer, transportId).restartIce() };
  }

  // ───────────────────────────── producing ─────────────────────────────

  async produce(
    peer: Peer,
    transportId: string,
    kind: MediaKind,
    rtpParameters: unknown,
    source: MediaSource,
  ): Promise<{ id: string }> {
    if (!peer.canPublish) throw new RtcError('NOT_SEATED', 'Take a seat first');
    if ((source === 'mic') !== (kind === 'audio')) throw new RtcError('BAD_REQUEST', 'mic must be audio');
    if (kind === 'video' && !config.room.allowVideo) throw new RtcError('FORBIDDEN', 'Video is disabled');
    const transport = this.requireTransport(peer, transportId);
    if (transport.appData.direction !== 'send') throw new RtcError('BAD_REQUEST', 'Not a send transport');

    peer.producerBySource(source)?.close();
    const producer = await transport.produce<ProducerAppData>({
      kind,
      rtpParameters: rtpParameters as ms.RtpParameters,
      // Every viewer who joins, resumes or changes quality asks for a keyframe. Without a limit a busy
      // room floods the host's phone with them, its upload clogs and the video freezes for everyone.
      // Send the host at most one keyframe request per second; all viewers share that keyframe.
      ...(kind === 'video' ? { keyFrameRequestDelay: 1000 } : {}),
      appData: { peerId: peer.id, source },
    });
    peer.producers.set(producer.id, producer);
    producer.observer.once('close', () => this.onProducerClosed(peer, producer));

    const seat = peer.seat === null ? undefined : this.seats[peer.seat];
    if (kind === 'audio' && (seat?.hostMuted || peer.hostMuted)) await producer.pause();
    if (kind === 'audio') await peer.router.observer.addProducer({ producerId: producer.id });

    // Pipe to the room's other routers before announcing, so everyone can consume it at once.
    await this.withLock(async () => {
      for (const entry of this.routers) {
        if (entry === peer.router || producer.closed) continue;
        await peer.router.router.pipeToRouter({ producerId: producer.id, router: entry.router });
      }
    });
    if (producer.closed) throw new RtcError('NOT_SEATED', 'Seat was left while producing');

    this.emitToOthers(peer, 'newProducer', producerInfo(producer));
    this.emitSeats();
    return { id: producer.id };
  }

  closeProducer(peer: Peer, producerId: string): void {
    const producer = peer.producers.get(producerId);
    if (!producer) throw new RtcError('NOT_FOUND', 'Producer not found');
    producer.close();
  }

  async setMic(peer: Peer, on: boolean): Promise<void> {
    const producer = peer.producerBySource('mic');
    if (!producer) throw new RtcError('NOT_FOUND', 'Microphone is not published');
    const seat = peer.seat === null ? undefined : this.seats[peer.seat];
    if (on && (seat?.hostMuted || peer.hostMuted)) throw new RtcError('HOST_MUTED', 'The host muted your seat');
    if (on) await producer.resume();
    else await producer.pause();
    this.emitSeats();
  }

  private onProducerClosed(peer: Peer, producer: ms.Producer<ProducerAppData>): void {
    peer.producers.delete(producer.id);
    if (this.closed) return;
    this.emitToOthers(peer, 'producerClosed', { producerId: producer.id });
    this.emitSeats();
  }

  // ───────────────────────────── consuming ─────────────────────────────

  async consume(peer: Peer, producerId: string, rtpCapabilities: unknown): Promise<ConsumerOptions> {
    const transport = peer.transportByDirection('recv');
    if (!transport) throw new RtcError('NOT_FOUND', 'Create a recv transport first');
    const owner = this.producerOwner(producerId);
    if (!owner) throw new RtcError('NOT_FOUND', 'Producer not found');
    if (owner.peer === peer) throw new RtcError('BAD_REQUEST', 'Cannot consume your own producer');
    const caps = rtpCapabilities as ms.RtpCapabilities;
    if (!peer.router.router.canConsume({ producerId, rtpCapabilities: caps })) {
      throw new RtcError('BAD_REQUEST', 'Device cannot consume this producer');
    }

    const consumer = await transport.consume({
      producerId,
      rtpCapabilities: caps,
      // Start paused; the client resumes once its track is wired up (avoids losing the first keyframe).
      paused: true,
      // Simulcast video: start on the middle layer (360p/540p). The app then asks for what its view
      // needs with setVideoQuality (low for small seat tiles, high for full screen), so a room of
      // many tiles doesn't make a cheap phone decode several 720p streams. mediasoup still steps
      // down by itself when the phone's bandwidth drops.
      preferredLayers: { spatialLayer: 1, temporalLayer: 2 },
      appData: { peerId: owner.peer.id, source: owner.producer.appData.source },
    });
    peer.consumers.set(consumer.id, consumer);
    consumer.observer.once('close', () => {
      peer.consumers.delete(consumer.id);
      peer.netPausedVideo.delete(consumer.id);
    });
    consumer.on('producerclose', () => {
      peer.socket.emit('consumerClosed', { consumerId: consumer.id } satisfies ServerEvents['consumerClosed']);
    });
    consumer.on('producerpause', () => {
      peer.socket.emit('consumerPaused', { consumerId: consumer.id } satisfies ServerEvents['consumerPaused']);
    });
    consumer.on('producerresume', () => {
      peer.socket.emit('consumerResumed', { consumerId: consumer.id } satisfies ServerEvents['consumerResumed']);
    });

    return {
      id: consumer.id,
      producerId,
      peerId: owner.peer.id,
      kind: consumer.kind,
      source: owner.producer.appData.source,
      rtpParameters: consumer.rtpParameters,
      producerPaused: consumer.producerPaused,
    };
  }

  async resumeConsumer(peer: Peer, consumerId: string): Promise<void> {
    const consumer = this.requireConsumer(peer, consumerId);
    // Weak network mode: this person gets audio only for now; video comes back with the others.
    if (consumer.kind === 'video' && holdVideo(peer, consumer.id)) return;
    await consumer.resume();
    // First video frame right away instead of waiting for the next periodic keyframe.
    if (consumer.kind === 'video') await consumer.requestKeyFrame();
  }

  async setVideoQuality(peer: Peer, consumerId: string, quality: VideoQuality): Promise<void> {
    const consumer = this.requireConsumer(peer, consumerId);
    if (consumer.kind !== 'video') throw new RtcError('BAD_REQUEST', 'Not a video consumer');
    if (consumer.type !== 'simulcast' && consumer.type !== 'svc') return;
    const layer = QUALITY_LAYER[quality];
    await consumer.setPreferredLayers({ spatialLayer: layer, temporalLayer: 2 });
  }

  async requestKeyFrame(peer: Peer, consumerId: string): Promise<void> {
    const consumer = this.requireConsumer(peer, consumerId);
    if (consumer.kind === 'video') await consumer.requestKeyFrame();
  }

  /** The client stops receiving this stream (it may consume the producer again, e.g. with a software decoder). */
  closeConsumer(peer: Peer, consumerId: string): void {
    const consumer = peer.consumers.get(consumerId);
    if (!consumer) return;
    consumer.close();
    peer.consumers.delete(consumerId);
  }

  reportStats(peer: Peer, report: ClientStatsReport): void {
    if (!peer.statsBucket.take()) return;
    peer.recordClientStats(report);
  }

  // ───────────────────────────── seats ─────────────────────────────

  takeSeat(peer: Peer, index?: number): { index: number } {
    const invite = this.validInvite(peer.id);
    let seat: Seat | undefined;
    if (index === undefined) {
      if (invite) seat = this.seats[invite.index];
      else if (peer.role === 'host') seat = this.seats.find((s) => s.reserved === 'host' && !s.peerId);
      seat ??= this.seats.find((s) => !s.peerId && !s.locked && s.reserved === null);
      if (!seat) throw new RtcError('NO_FREE_SEAT', 'No free seat');
    } else {
      seat = this.seats[index];
      if (!seat) throw new RtcError('BAD_REQUEST', 'No such seat');
    }

    if (seat.peerId === peer.id) return { index: seat.index };
    if (seat.reserved === 'host' && peer.role !== 'host') throw new RtcError('FORBIDDEN', 'Host seat');
    if (seat.peerId) throw new RtcError('SEAT_TAKEN', 'Seat is taken');
    const invited = invite?.index === seat.index;
    if (seat.locked && !invited && !peer.isStaff) throw new RtcError('SEAT_LOCKED', 'Seat is locked');

    // Moving seats keeps the microphone running and carries a host mute along.
    let hostMuted = false;
    if (peer.seat !== null) {
      const old = this.seats[peer.seat];
      if (old) {
        hostMuted = old.hostMuted;
        old.peerId = null;
        old.hostMuted = false;
      }
    }
    seat.peerId = peer.id;
    seat.hostMuted = hostMuted;
    peer.setSeat(seat.index);
    this.invites.delete(peer.id);

    this.markPresence(peer, true);
    this.emitSeats();
    recordEvent('seat.taken', this.id, peer.id, { index: seat.index, name: peer.name });
    return { index: seat.index };
  }

  leaveSeat(peer: Peer): void {
    if (peer.seat === null) throw new RtcError('NOT_SEATED', 'You are not on a seat');
    this.vacateSeat(peer, true);
  }

  inviteToSeat(by: Peer, targetId: string, index?: number): void {
    this.assertStaff(by);
    const target = this.requirePeer(targetId);
    if (!target.connected) throw new RtcError('NOT_FOUND', 'User is offline');
    if (target.seat !== null) throw new RtcError('BAD_REQUEST', 'User is already seated');
    let seat: Seat | undefined;
    if (index === undefined) seat = this.seats.find((s) => !s.peerId && s.reserved === null);
    else seat = this.seats[index];
    if (!seat) throw new RtcError(index === undefined ? 'NO_FREE_SEAT' : 'BAD_REQUEST', 'No seat available');
    if (seat.peerId) throw new RtcError('SEAT_TAKEN', 'Seat is taken');
    if (seat.reserved === 'host' && target.role !== 'host') throw new RtcError('FORBIDDEN', 'Host seat');

    this.invites.set(target.id, {
      index: seat.index,
      fromPeerId: by.id,
      expires: Date.now() + config.room.inviteTtlMs,
    });
    target.socket.emit('seatInvite', { fromPeerId: by.id, index: seat.index } satisfies ServerEvents['seatInvite']);
  }

  declineInvite(peer: Peer): void {
    const invite = this.invites.get(peer.id);
    this.invites.delete(peer.id);
    if (!invite) return;
    this.peers.get(invite.fromPeerId)?.socket.emit('inviteDeclined', {
      peerId: peer.id,
    } satisfies ServerEvents['inviteDeclined']);
  }

  removeFromSeat(by: Peer | null, targetId: string): void {
    const target = this.requirePeer(targetId);
    if (by) this.assertCanModerate(by, target);
    if (target.seat === null) throw new RtcError('NOT_SEATED', 'User is not seated');
    recordEvent('moderation.removeFromSeat', this.id, target.id, { by: by?.id ?? 'dashboard', name: target.name });
    this.vacateSeat(target, true);
  }

  async hostMute(by: Peer | null, targetId: string, muted: boolean): Promise<void> {
    const target = this.requirePeer(targetId);
    if (by) this.assertCanModerate(by, target);
    // A partyrtc seat when the room uses them; otherwise (your backend manages seats) the mute is kept on the person.
    const seat = target.seat === null ? undefined : this.seats[target.seat];
    if (seat) seat.hostMuted = muted;
    target.hostMuted = muted;
    // Unmuting only allows the user to turn the mic back on; it never turns it on for them.
    if (muted) {
      const mic = target.producerBySource('mic');
      if (mic && !mic.paused) await mic.pause();
    }
    recordEvent('moderation.mute', this.id, target.id, { by: by?.id ?? 'dashboard', muted, name: target.name });
    this.emitSeats();
  }

  lockSeat(by: Peer | null, index: number, locked: boolean): void {
    if (by) this.assertStaff(by);
    const seat = this.seats[index];
    if (!seat) throw new RtcError('BAD_REQUEST', 'No such seat');
    seat.locked = locked;
    this.emitSeats();
  }

  setAdmin(by: Peer, targetId: string, admin: boolean): void {
    if (by.role !== 'host') throw new RtcError('FORBIDDEN', 'Only the host can do that');
    const target = this.requirePeer(targetId);
    if (target.role === 'host') throw new RtcError('BAD_REQUEST', 'Target is a host');
    target.role = admin ? 'admin' : 'user';
    this.markPresence(target, true);
  }

  private vacateSeat(peer: Peer, notify: boolean): void {
    const seat = peer.seat === null ? undefined : this.seats[peer.seat];
    if (!seat) return;
    for (const producer of [...peer.producers.values()]) producer.close();
    peer.transportByDirection('send')?.close();
    seat.peerId = null;
    seat.hostMuted = false;
    peer.hostMuted = false;
    peer.setSeat(null);
    recordEvent('seat.left', this.id, peer.id, { index: seat.index, name: peer.name });
    if (notify) this.markPresence(peer, true);
    this.emitSeats();
  }

  // ───────────────────────────── messages ─────────────────────────────

  sendMessage(peer: Peer | null, type: string, data: unknown): { id: string } {
    if (peer && !peer.messageBucket.take()) throw new RtcError('RATE_LIMITED', 'Too many messages');
    const size = Buffer.byteLength(JSON.stringify(data ?? null));
    if (size > config.room.maxMessageBytes) throw new RtcError('BAD_REQUEST', 'Message too large');
    const message: RoomMessage = {
      id: crypto.randomUUID(),
      from: peer ? peer.info() : null,
      type,
      data,
      ts: Date.now(),
    };
    this.messages++;
    this.emitAll('message', message);
    if (!peer) recordEvent('room.broadcast', this.id, null, { type });
    return { id: message.id };
  }

  // ───────────────────────────── state ─────────────────────────────

  seatInfos(): SeatInfo[] {
    return this.seats.map((s) => {
      const mic = s.peerId ? this.peers.get(s.peerId)?.producerBySource('mic') : undefined;
      return {
        index: s.index,
        peerId: s.peerId,
        locked: s.locked,
        micOn: !!mic && !mic.paused,
        hostMuted: s.hostMuted,
        reserved: s.reserved,
      };
    });
  }

  /** Light summary for room lists. */
  summary() {
    let seated = 0;
    let speakers = 0;
    let cameras = 0;
    let bitrateIn = 0;
    let bitrateOut = 0;
    let rttSum = 0;
    let rttN = 0;
    for (const p of this.peers.values()) {
      if (p.seat !== null) seated++;
      const mic = p.producerBySource('mic');
      if (mic && !mic.paused) speakers++;
      const cam = p.producerBySource('camera');
      if (cam && !cam.paused) cameras++;
      bitrateIn += p.net?.bitrateIn ?? 0;
      bitrateOut += p.net?.bitrateOut ?? 0;
      if (typeof p.clientStats?.rttMs === 'number') {
        rttSum += p.clientStats.rttMs;
        rttN++;
      }
    }
    const host = [...this.peers.values()].find((p) => p.role === 'host');
    return {
      id: this.id,
      peers: this.peers.size,
      peak: this.peak,
      seated,
      speakers,
      cameras,
      host: host ? { id: host.id, name: host.name, connected: host.connected } : null,
      createdAt: this.createdAt,
      routers: this.routers.length,
      bitrateIn,
      bitrateOut,
      avgRttMs: rttN ? Math.round(rttSum / rttN) : null,
      messages: this.messages,
      seats: this.seatInfos(),
    };
  }

  /** Which mediasoup workers (CPU cores) this room's routers run on. */
  workerIndexes(): number[] {
    return this.routers.map((r) => r.worker.index);
  }

  /** Full detail for the dashboard room page. */
  adminView() {
    const now = Date.now();
    return {
      ...this.summary(),
      workers: this.routers.map((r) => ({ worker: r.worker.index, peers: r.peers })),
      people: [...this.peers.values()].map((p) => p.adminView(now)),
    };
  }

  // ───────────────────────────── internals ─────────────────────────────

  private markPresence(peer: Peer, urgent = false): void {
    this.presenceRemoved.delete(peer.id);
    this.presenceUpserts.set(peer.id, peer.info());
    if (urgent) this.flushPresence();
    else this.schedulePresence();
  }

  private schedulePresence(): void {
    if (this.presenceTimer || this.closed) return;
    this.presenceTimer = setTimeout(() => this.flushPresence(), config.room.presenceFlushMs);
  }

  private flushPresence(): void {
    if (this.presenceTimer) clearTimeout(this.presenceTimer);
    this.presenceTimer = null;
    if (this.closed || (this.presenceUpserts.size === 0 && this.presenceRemoved.size === 0)) return;
    const payload: ServerEvents['presence'] = {
      upserts: [...this.presenceUpserts.values()],
      removed: [...this.presenceRemoved],
      count: this.peers.size,
    };
    this.presenceUpserts.clear();
    this.presenceRemoved.clear();
    this.emitAll('presence', payload);
  }

  private async addRouter(): Promise<RouterEntry> {
    const worker = pickWorker(new Set(this.routers.map((r) => r.worker.index)));
    const router = await worker.worker.createRouter({ mediaCodecs });
    const observer = await router.createAudioLevelObserver({ maxEntries: 16, threshold: -70, interval: 300 });
    const entry: RouterEntry = { router, worker, observer, peers: 0 };
    observer.on('volumes', (vols) => {
      this.volumes.set(
        entry,
        vols.map((v) => ({ peerId: (v.producer.appData as ProducerAppData).peerId, volume: v.volume })),
      );
      this.emitVolumes();
    });
    observer.on('silence', () => {
      this.volumes.set(entry, []);
      this.emitVolumes();
    });

    for (const peer of this.peers.values()) {
      for (const producer of peer.producers.values()) {
        await peer.router.router.pipeToRouter({ producerId: producer.id, router });
      }
    }
    this.routers.push(entry);
    if (this.routers.length > 1) {
      log.info('room scaled out', { roomId: this.id, routers: this.routers.length });
      recordEvent('room.scaled', this.id, null, { routers: this.routers.length, worker: worker.index });
    }
    return entry;
  }

  private assignRouter(): Promise<RouterEntry> {
    return this.withLock(async () => {
      let best = this.routers[0];
      for (const r of this.routers) if (best && r.peers < best.peers) best = r;
      // At most one router per worker (CPU core) per room: piped producers keep their id,
      // which must be unique within a worker. Once every core is used, fill the least loaded.
      const canGrow = this.routers.length < getWorkers().length;
      if (!best || (best.peers >= config.room.peersPerRouter && canGrow)) best = await this.addRouter();
      best.peers++;
      best.worker.load++;
      return best;
    });
  }

  private withLock<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.lock.then(fn, fn);
    this.lock = run.catch(() => undefined);
    return run;
  }

  private emitVolumes(): void {
    const all = [...this.volumes.values()].flat();
    this.io.to(this.channel).volatile.emit('volumes', all satisfies ServerEvents['volumes']);
  }

  private emitSeats(): void {
    this.emitAll('seats', this.seatInfos());
  }

  private emitAll<E extends keyof ServerEvents>(event: E, data: ServerEvents[E]): void {
    this.io.to(this.channel).emit(event, data);
  }

  private emitToOthers<E extends keyof ServerEvents>(peer: Peer, event: E, data: ServerEvents[E]): void {
    peer.socket.to(this.channel).emit(event, data);
  }

  private producerOwner(producerId: string) {
    for (const peer of this.peers.values()) {
      const producer = peer.producers.get(producerId);
      if (producer) return { peer, producer };
    }
    return undefined;
  }

  private validInvite(peerId: string): Invite | undefined {
    const invite = this.invites.get(peerId);
    if (invite && invite.expires < Date.now()) {
      this.invites.delete(peerId);
      return undefined;
    }
    return invite;
  }

  private requirePeer(id: string): Peer {
    const peer = this.peers.get(id);
    if (!peer) throw new RtcError('NOT_FOUND', 'User not in room');
    return peer;
  }

  private requireTransport(peer: Peer, id: string) {
    const transport = peer.transports.get(id);
    if (!transport) throw new RtcError('NOT_FOUND', 'Transport not found');
    return transport;
  }

  private requireConsumer(peer: Peer, id: string) {
    const consumer = peer.consumers.get(id);
    if (!consumer) throw new RtcError('NOT_FOUND', 'Consumer not found');
    return consumer;
  }

  private assertStaff(peer: Peer): void {
    if (!peer.isStaff) throw new RtcError('FORBIDDEN', 'Host or admin only');
  }

  /** Hosts can moderate anyone but themselves; admins can moderate regular users only. */
  private assertCanModerate(by: Peer, target: Peer): void {
    this.assertStaff(by);
    if (target === by) throw new RtcError('BAD_REQUEST', 'Cannot target yourself');
    if (by.role === 'admin' && target.role !== 'user') throw new RtcError('FORBIDDEN', 'Not allowed');
  }
}

function producerInfo(producer: ms.Producer<ProducerAppData>): ProducerInfo {
  return {
    id: producer.id,
    peerId: producer.appData.peerId,
    kind: producer.kind,
    source: producer.appData.source,
    paused: producer.paused,
  };
}
