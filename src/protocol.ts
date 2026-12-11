/**
 * Wire protocol shared by partyrtc-server and partyrtc-react-native.
 *
 * The server's copy (server/src/protocol.ts) is the source of truth.
 * After changing it run `npm run sync:protocol` from the repo root.
 *
 * Transport: Socket.IO. Every client request is `socket.emit(name, payload, ack)`
 * and the ack receives an `Ack<Result>`. Server pushes use the `ServerEvents` names.
 */
export const PROTOCOL_VERSION = 2;

export type Role = 'host' | 'admin' | 'user';
export type MediaKind = 'audio' | 'video';
export type MediaSource = 'mic' | 'camera' | 'screen';

export interface PeerInfo {
  id: string;
  name: string;
  avatar: string | null;
  role: Role;
  /** Seat index, or null when the peer is in the audience. */
  seat: number | null;
  /** False while the peer is inside the reconnect grace period. */
  connected: boolean;
  /**
   * May send mic/camera now. Normally "is on a seat"; a token with `publish` (seats managed by
   * your own backend) decides it instead.
   */
  canPublish?: boolean;
}

export interface SeatInfo {
  index: number;
  peerId: string | null;
  locked: boolean;
  /** The seated peer is currently sending microphone audio. */
  micOn: boolean;
  /** A host or admin muted this seat; the occupant cannot unmute. */
  hostMuted: boolean;
  /** 'host' marks the seat only a host may take. */
  reserved: 'host' | null;
}

export interface ProducerInfo {
  id: string;
  peerId: string;
  kind: MediaKind;
  source: MediaSource;
  paused: boolean;
}

export interface IceServer {
  urls: string | string[];
  username?: string;
  credential?: string;
}

/** What the app tells the server about the device, shown on the dashboard. */
export interface ClientInfo {
  /** 'ios' | 'android' | 'web' | ... */
  platform?: string;
  osVersion?: string;
  /** e.g. 'iPhone 13', 'Samsung SM-A515F' (expo-device modelName). */
  model?: string;
  appVersion?: string;
  sdkVersion?: string;
}

/** Network numbers measured on the phone (SDK sends these every 10 s). */
export interface ClientStatsReport {
  rttMs: number | null;
  protocol: 'udp' | 'tcp' | null;
  relayed: boolean;
  jitterBufferMs: number | null;
  packetsLost: number;
  packetsReceived: number;
  /** Outgoing camera frame rate, when the camera is on. */
  sendFps?: number | null;
}

export type VideoQuality = 'low' | 'medium' | 'high';

export interface JoinResult {
  protocolVersion: number;
  roomId: string;
  me: PeerInfo;
  peers: PeerInfo[];
  seats: SeatInfo[];
  producers: ProducerInfo[];
  /** mediasoup RtpCapabilities of the router (opaque to the protocol). */
  routerRtpCapabilities: unknown;
  iceServers: IceServer[];
}

export interface TransportOptions {
  id: string;
  iceParameters: unknown;
  iceCandidates: unknown[];
  dtlsParameters: unknown;
}

export interface ConsumerOptions {
  id: string;
  producerId: string;
  peerId: string;
  kind: MediaKind;
  source: MediaSource;
  rtpParameters: unknown;
  producerPaused: boolean;
}

export interface RoomMessage {
  id: string;
  /** null for system messages sent by your backend through the REST API. */
  from: PeerInfo | null;
  type: string;
  data: unknown;
  ts: number;
}

export type Empty = Record<string, never>;

/** name → [payload, result] */
export interface ClientRequests {
  join: [{ client?: ClientInfo }, JoinResult];
  leave: [Empty, Empty];

  createTransport: [{ direction: 'send' | 'recv' }, TransportOptions];
  connectTransport: [{ transportId: string; dtlsParameters: unknown }, Empty];
  restartIce: [{ transportId: string }, { iceParameters: unknown }];

  produce: [
    { transportId: string; kind: MediaKind; rtpParameters: unknown; source: MediaSource },
    { id: string },
  ];
  closeProducer: [{ producerId: string }, Empty];
  /** Pause or resume your microphone producer for everyone. */
  setMic: [{ on: boolean }, Empty];

  consume: [{ producerId: string; rtpCapabilities: unknown }, ConsumerOptions];
  resumeConsumer: [{ consumerId: string }, Empty];
  /** Ask for a lower/higher simulcast layer, e.g. 'low' for small grid tiles. Video only. */
  setVideoQuality: [{ consumerId: string; quality: VideoQuality }, Empty];
  requestKeyFrame: [{ consumerId: string }, Empty];
  /** Stop receiving one stream, e.g. to consume it again with another decoder. */
  closeConsumer: [{ consumerId: string }, Empty];
  reportStats: [ClientStatsReport, Empty];

  /** Omit index to take the first free seat. Moving between seats is allowed. */
  takeSeat: [{ index?: number }, { index: number }];
  leaveSeat: [Empty, Empty];
  declineInvite: [Empty, Empty];

  // host / admin
  inviteToSeat: [{ peerId: string; index?: number }, Empty];
  removeFromSeat: [{ peerId: string }, Empty];
  hostMute: [{ peerId: string; muted: boolean }, Empty];
  lockSeat: [{ index: number; locked: boolean }, Empty];
  kick: [{ peerId: string; ban?: boolean }, Empty];
  /** host only */
  setAdmin: [{ peerId: string; admin: boolean }, Empty];

  sendMessage: [{ type: string; data: unknown }, { id: string }];
}

export type RequestName = keyof ClientRequests;

export type ErrorCode =
  | 'BAD_REQUEST'
  | 'UNAUTHORIZED'
  | 'FORBIDDEN'
  | 'NOT_JOINED'
  | 'NOT_FOUND'
  | 'SEAT_TAKEN'
  | 'SEAT_LOCKED'
  | 'NOT_SEATED'
  | 'NO_FREE_SEAT'
  | 'HOST_MUTED'
  | 'RATE_LIMITED'
  | 'BANNED'
  | 'ROOM_FULL'
  | 'INTERNAL';

export type Ack<T> = { ok: true; data: T } | { ok: false; code: ErrorCode; error: string };

export interface ServerEvents {
  /**
   * People joining / changing / leaving, batched every ~250 ms so a room with
   * 1000 listeners does not flood every phone. `count` is the room total.
   */
  presence: { upserts: PeerInfo[]; removed: string[]; count: number };
  /** Full seat list; sent whenever any seat changes. */
  seats: SeatInfo[];
  newProducer: ProducerInfo;
  producerClosed: { producerId: string };
  consumerClosed: { consumerId: string };
  consumerPaused: { consumerId: string };
  consumerResumed: { consumerId: string };
  /** Who is speaking, roughly every 300 ms. volume is dBov: -127 (silent) .. 0 (loudest). */
  volumes: { peerId: string; volume: number }[];
  seatInvite: { fromPeerId: string; index: number };
  inviteDeclined: { peerId: string };
  message: RoomMessage;
  kicked: { reason: 'kicked' | 'banned' | 'replaced' | 'room_closed' };
  roomClosed: { reason: string };
  /**
   * Weak network mode: true = your network is too weak for video right now, so video is paused
   * (audio keeps playing) and tried again later; false = video is back. Show a small notice.
   */
  weakNetwork: { audioOnly: boolean };
}
