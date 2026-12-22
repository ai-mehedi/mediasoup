import type { Socket } from 'socket.io';
import type { types as ms } from 'mediasoup';
import type { ClientInfo, ClientStatsReport, MediaSource, PeerInfo, Role } from './protocol.js';
import type { RouterEntry } from './Room.js';
import { TokenBucket } from './rateLimit.js';

export interface ProducerAppData extends ms.AppData {
  peerId: string;
  source: MediaSource;
}

export interface TransportAppData extends ms.AppData {
  direction: 'send' | 'recv';
}

/** Measured on the server every few seconds (see metrics.ts). */
export interface PeerNetStats {
  protocol: 'udp' | 'tcp' | null;
  remoteIp: string | null;
  relayed: boolean;
  /** bits/s the phone sends to us (its mic / camera). */
  bitrateIn: number;
  /** bits/s we send to the phone (everyone it listens to). */
  bitrateOut: number;
  /** 0..10 quality of what the phone sends (10 = no loss). */
  sendScore: number | null;
  /** 0..10 average quality of what the phone receives. */
  recvScore: number | null;
  updatedAt: number;
}

export interface WeakNetState {
  audioOnly: boolean;
  /** Bad samples in a row while video is on. */
  badSamples: number;
  /** Video is back on for a test until then (null = not testing). */
  trialUntil: number | null;
  nextTrialAt: number;
  backoffMs: number;
  since: number | null;
}

export const freshWeakNet = (): WeakNetState => ({
  audioOnly: false,
  badSamples: 0,
  trialUntil: null,
  nextTrialAt: 0,
  backoffMs: 0,
  since: null,
});

export class Peer {
  connected = true;
  seat: number | null = null;
  /** The host muted this person's mic (also when your backend manages seats, so there is no partyrtc seat). */
  hostMuted = false;
  /** From the token: true/false when your backend manages seats, undefined = partyrtc seats decide. */
  publish: boolean | undefined = undefined;
  graceTimer: NodeJS.Timeout | null = null;

  readonly joinedAt = Date.now();
  sessionId = 0;
  seatSince: number | null = null;
  seatMs = 0;
  reconnects = 0;
  client: ClientInfo = {};
  clientStats: (ClientStatsReport & { at: number }) | null = null;
  net: PeerNetStats | null = null;
  private rttSum = 0;
  private rttCount = 0;

  readonly transports = new Map<string, ms.WebRtcTransport<TransportAppData>>();
  readonly producers = new Map<string, ms.Producer<ProducerAppData>>();
  readonly consumers = new Map<string, ms.Consumer>();
  /** Weak network mode (see weakNet.ts). */
  weakNet: WeakNetState = freshWeakNet();
  /** Video consumers paused by weak network mode (resumed when video is tried again). */
  readonly netPausedVideo = new Set<string>();
  readonly messageBucket = new TokenBucket(5, 10);
  readonly statsBucket = new TokenBucket(0.5, 3);

  constructor(
    readonly id: string,
    public name: string,
    public avatar: string | null,
    public role: Role,
    public socket: Socket,
    public router: RouterEntry,
    public ip: string | null,
  ) {}

  /** May send mic/camera right now. */
  get canPublish(): boolean {
    return this.publish ?? this.seat !== null;
  }

  get isStaff(): boolean {
    return this.role === 'host' || this.role === 'admin';
  }

  info(): PeerInfo {
    return {
      id: this.id,
      name: this.name,
      avatar: this.avatar,
      role: this.role,
      seat: this.seat,
      connected: this.connected,
      canPublish: this.canPublish,
    };
  }

  producerBySource(source: MediaSource): ms.Producer<ProducerAppData> | undefined {
    for (const p of this.producers.values()) if (p.appData.source === source) return p;
    return undefined;
  }

  transportByDirection(direction: 'send' | 'recv'): ms.WebRtcTransport<TransportAppData> | undefined {
    for (const t of this.transports.values()) if (t.appData.direction === direction) return t;
    return undefined;
  }

  /** Closing transports closes their producers and consumers; observers do the bookkeeping. */
  closeMedia(): void {
    for (const t of [...this.transports.values()]) t.close();
  }

  clearGrace(): void {
    if (this.graceTimer) clearTimeout(this.graceTimer);
    this.graceTimer = null;
  }

  /** Start/stop the on-mic clock used for "speaking minutes". */
  setSeat(seat: number | null): void {
    const now = Date.now();
    if (this.seat !== null && this.seatSince !== null) this.seatMs += now - this.seatSince;
    this.seat = seat;
    this.seatSince = seat === null ? null : now;
  }

  totalSeatMs(now = Date.now()): number {
    return this.seatMs + (this.seatSince !== null ? now - this.seatSince : 0);
  }

  recordClientStats(report: ClientStatsReport): void {
    this.clientStats = { ...report, at: Date.now() };
    if (typeof report.rttMs === 'number') {
      this.rttSum += report.rttMs;
      this.rttCount++;
    }
  }

  avgRttMs(): number | null {
    return this.rttCount ? Math.round(this.rttSum / this.rttCount) : null;
  }

  /** Everything the dashboard shows about one person. */
  adminView(now = Date.now()) {
    const fresh = this.clientStats && now - this.clientStats.at < 30_000 ? this.clientStats : null;
    return {
      ...this.info(),
      ip: this.ip,
      joinedAt: this.joinedAt,
      onMicMs: this.totalSeatMs(now),
      reconnects: this.reconnects,
      client: this.client,
      micOn: (() => {
        const mic = this.producerBySource('mic');
        return !!mic && !mic.paused;
      })(),
      cameraOn: (() => {
        const cam = this.producerBySource('camera');
        return !!cam && !cam.paused;
      })(),
      listening: this.consumers.size,
      audioOnly: this.weakNet.audioOnly && this.weakNet.trialUntil === null,
      net: this.net,
      phone: fresh,
      avgRttMs: this.avgRttMs(),
    };
  }
}
