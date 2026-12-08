import os from 'node:os';
import { config } from './config.js';
import { log } from './logger.js';
import { allRooms } from './rooms.js';
import { store } from './store.js';
import { getWorkers } from './workers.js';

const SAMPLE_MS = 5_000;
const RING_POINTS = (24 * 3600_000) / SAMPLE_MS; // 24 h at 5 s

export interface WorkerSample {
  index: number;
  pid: number;
  /** % of one CPU core. */
  cpu: number;
  /** Resident memory, bytes. */
  rss: number;
  peers: number;
  routers: number;
}

export interface Snapshot {
  ts: number;
  rooms: number;
  peers: number;
  seated: number;
  speakers: number;
  cameras: number;
  bitrateIn: number;
  bitrateOut: number;
  cpuAvg: number;
  cpuMax: number;
  /** Node process (signaling) memory, bytes. */
  rss: number;
  workers: WorkerSample[];
  /** How people are connected, by count. */
  transport: { udp: number; tcp: number; relay: number; unknown: number };
  /** Phone-measured round trip time, ms (avg / p95 over people who reported). */
  avgRttMs: number | null;
  p95RttMs: number | null;
  /** People with RTT > 250 ms, loss > 5 % or a low quality score. */
  poorNetwork: number;
  eventLoopLagMs: number;
}

const ring: Snapshot[] = [];
let latest: Snapshot | null = null;
const lastCpu = new Map<number, { t: number; cpuMs: number }>();
let minuteBuffer: Snapshot[] = [];
let lagMs = 0;

/** Event-loop lag: if signaling itself gets slow, this goes up first. */
function watchEventLoop() {
  let expected = Date.now() + 500;
  setInterval(() => {
    const now = Date.now();
    lagMs = Math.max(0, now - expected);
    expected = now + 500;
  }, 500).unref();
}

async function sampleWorkers(): Promise<WorkerSample[]> {
  const rooms = allRooms();
  const routersPerWorker = new Map<number, number>();
  for (const room of rooms) {
    for (const w of room.workerIndexes()) routersPerWorker.set(w, (routersPerWorker.get(w) ?? 0) + 1);
  }
  return Promise.all(
    getWorkers().map(async (w) => {
      let cpu = 0;
      let rss = 0;
      try {
        const u = await w.worker.getResourceUsage();
        const cpuMs = u.ru_utime + u.ru_stime;
        const now = Date.now();
        const prev = lastCpu.get(w.index);
        if (prev) cpu = Math.max(0, ((cpuMs - prev.cpuMs) / (now - prev.t)) * 100);
        lastCpu.set(w.index, { t: now, cpuMs });
        // ru_maxrss is KB on Linux, bytes on macOS.
        rss = process.platform === 'darwin' ? u.ru_maxrss : u.ru_maxrss * 1024;
      } catch {
        /* worker busy or closing */
      }
      return { index: w.index, pid: w.worker.pid, cpu: Math.round(cpu * 10) / 10, rss, peers: w.load, routers: routersPerWorker.get(w.index) ?? 0 };
    }),
  );
}

/** Polls every transport of every person (in chunks, so a big server stays smooth). */
async function samplePeers() {
  const peers = allRooms().flatMap((r) => [...r.peers.values()]);
  const relayIps = new Set(config.turn.relayIps);
  const now = Date.now();
  for (let i = 0; i < peers.length; i += 100) {
    await Promise.all(
      peers.slice(i, i + 100).map(async (peer) => {
        let bitrateIn = 0;
        let bitrateOut = 0;
        let protocol: 'udp' | 'tcp' | null = null;
        let remoteIp: string | null = null;
        for (const t of peer.transports.values()) {
          try {
            const [s] = await t.getStats();
            if (!s) continue;
            bitrateIn += s.recvBitrate;
            bitrateOut += s.sendBitrate;
            if (s.iceSelectedTuple) {
              protocol = s.iceSelectedTuple.protocol;
              remoteIp = s.iceSelectedTuple.remoteIp ?? null;
            }
          } catch {
            /* transport closed meanwhile */
          }
        }
        let sendScore: number | null = null;
        for (const p of peer.producers.values()) {
          if (p.paused) continue;
          for (const sc of p.score) sendScore = sendScore === null ? sc.score : Math.min(sendScore, sc.score);
        }
        let recvSum = 0;
        let recvN = 0;
        for (const c of peer.consumers.values()) {
          if (c.paused || c.producerPaused) continue;
          recvSum += c.score.score;
          recvN++;
        }
        peer.net = {
          protocol,
          remoteIp,
          relayed: (remoteIp !== null && relayIps.has(remoteIp)) || !!peer.clientStats?.relayed,
          bitrateIn,
          bitrateOut,
          sendScore,
          recvScore: recvN ? Math.round((recvSum / recvN) * 10) / 10 : null,
          updatedAt: now,
        };
      }),
    );
  }
  return peers;
}

async function collect() {
  const ts = Date.now();
  const [workers, peers] = await Promise.all([sampleWorkers(), samplePeers()]);
  const rooms = allRooms();

  let seated = 0;
  let speakers = 0;
  let cameras = 0;
  let bitrateIn = 0;
  let bitrateOut = 0;
  let poor = 0;
  const transport = { udp: 0, tcp: 0, relay: 0, unknown: 0 };
  const rtts: number[] = [];
  for (const p of peers) {
    if (p.seat !== null) seated++;
    const mic = p.producerBySource('mic');
    if (mic && !mic.paused) speakers++;
    const cam = p.producerBySource('camera');
    if (cam && !cam.paused) cameras++;
    bitrateIn += p.net?.bitrateIn ?? 0;
    bitrateOut += p.net?.bitrateOut ?? 0;
    if (!p.net?.protocol) transport.unknown++;
    else if (p.net.relayed) transport.relay++;
    else transport[p.net.protocol]++;
    const cs = p.clientStats && ts - p.clientStats.at < 30_000 ? p.clientStats : null;
    if (cs && typeof cs.rttMs === 'number') rtts.push(cs.rttMs);
    const lossPct = cs && cs.packetsReceived > 0 ? (cs.packetsLost / (cs.packetsLost + cs.packetsReceived)) * 100 : 0;
    const lowScore = (p.net?.recvScore ?? 10) < 6 || (p.net?.sendScore ?? 10) < 6;
    if ((cs?.rttMs ?? 0) > 250 || lossPct > 5 || lowScore) poor++;
  }
  rtts.sort((a, b) => a - b);
  const cpuVals = workers.map((w) => w.cpu);

  const snap: Snapshot = {
    ts,
    rooms: rooms.length,
    peers: peers.length,
    seated,
    speakers,
    cameras,
    bitrateIn,
    bitrateOut,
    cpuAvg: cpuVals.length ? Math.round((cpuVals.reduce((a, b) => a + b, 0) / cpuVals.length) * 10) / 10 : 0,
    cpuMax: cpuVals.length ? Math.max(...cpuVals) : 0,
    rss: process.memoryUsage().rss,
    workers,
    transport,
    avgRttMs: rtts.length ? Math.round(rtts.reduce((a, b) => a + b, 0) / rtts.length) : null,
    p95RttMs: rtts.length ? rtts[Math.min(rtts.length - 1, Math.floor(rtts.length * 0.95))]! : null,
    poorNetwork: poor,
    eventLoopLagMs: lagMs,
  };
  latest = snap;
  ring.push(snap);
  if (ring.length > RING_POINTS) ring.shift();

  minuteBuffer.push(snap);
  if (minuteBuffer.length >= 60_000 / SAMPLE_MS) {
    const b = minuteBuffer;
    minuteBuffer = [];
    const avg = (f: (s: Snapshot) => number) => b.reduce((a, s) => a + f(s), 0) / b.length;
    const maxOf = (f: (s: Snapshot) => number) => Math.max(...b.map(f));
    const rttVals = b.map((s) => s.avgRttMs).filter((v): v is number => v !== null);
    store.insertMetric({
      ts: Math.floor(ts / 60_000) * 60_000,
      rooms: maxOf((s) => s.rooms),
      peers: maxOf((s) => s.peers),
      seated: maxOf((s) => s.seated),
      speakers: maxOf((s) => s.speakers),
      bitrateIn: avg((s) => s.bitrateIn),
      bitrateOut: avg((s) => s.bitrateOut),
      cpuAvg: avg((s) => s.cpuAvg),
      cpuMax: maxOf((s) => s.cpuMax),
      rss: maxOf((s) => s.rss),
      avgRttMs: rttVals.length ? rttVals.reduce((a, v) => a + v, 0) / rttVals.length : null,
      udp: snap.transport.udp,
      tcp: snap.transport.tcp,
      relay: snap.transport.relay,
    });
  }
}

export function startMetrics(): void {
  watchEventLoop();
  let running = false;
  const tick = async () => {
    if (running) return; // never overlap samples on a loaded box
    running = true;
    try {
      await collect();
    } catch (err) {
      log.warn('metrics sample failed', { err: String(err) });
    } finally {
      running = false;
    }
  };
  void tick();
  setInterval(tick, SAMPLE_MS).unref();
  // Daily retention cleanup.
  setInterval(() => store.prune(Date.now()), 6 * 3600_000).unref();
}

export function latestSnapshot(): Snapshot | null {
  return latest;
}

export type HistoryPoint = Pick<Snapshot, 'ts' | 'peers' | 'rooms' | 'seated' | 'speakers' | 'bitrateIn' | 'bitrateOut' | 'cpuAvg' | 'cpuMax' | 'avgRttMs'>;

/** Chart data: from memory for the last 24 h, from SQLite (per-minute rows) beyond that. */
export function history(rangeMs: number, points = 240): HistoryPoint[] {
  const now = Date.now();
  const from = now - rangeMs;
  const bucket = Math.max(SAMPLE_MS, Math.ceil(rangeMs / points / SAMPLE_MS) * SAMPLE_MS);
  if (rangeMs <= 24 * 3600_000) {
    const out = new Map<number, HistoryPoint>();
    for (const s of ring) {
      if (s.ts < from) continue;
      const key = Math.floor(s.ts / bucket) * bucket;
      const cur = out.get(key);
      if (!cur) {
        out.set(key, { ts: key, peers: s.peers, rooms: s.rooms, seated: s.seated, speakers: s.speakers, bitrateIn: s.bitrateIn, bitrateOut: s.bitrateOut, cpuAvg: s.cpuAvg, cpuMax: s.cpuMax, avgRttMs: s.avgRttMs });
      } else {
        cur.peers = Math.max(cur.peers, s.peers);
        cur.rooms = Math.max(cur.rooms, s.rooms);
        cur.seated = Math.max(cur.seated, s.seated);
        cur.speakers = Math.max(cur.speakers, s.speakers);
        cur.bitrateIn = Math.max(cur.bitrateIn, s.bitrateIn);
        cur.bitrateOut = Math.max(cur.bitrateOut, s.bitrateOut);
        cur.cpuAvg = Math.max(cur.cpuAvg, s.cpuAvg);
        cur.cpuMax = Math.max(cur.cpuMax, s.cpuMax);
        if (s.avgRttMs !== null) cur.avgRttMs = Math.max(cur.avgRttMs ?? 0, s.avgRttMs);
      }
    }
    return [...out.values()];
  }
  const rowBucket = Math.max(60_000, Math.ceil(rangeMs / points / 60_000) * 60_000);
  return store.metricsBetween(from, now, rowBucket) as unknown as HistoryPoint[];
}

export function hostInfo() {
  return {
    hostname: os.hostname(),
    platform: `${os.platform()} ${os.release()}`,
    cpus: os.cpus().length,
    cpuModel: os.cpus()[0]?.model ?? 'unknown',
    totalMem: os.totalmem(),
    freeMem: os.freemem(),
    loadAvg: os.loadavg(),
    uptimeSec: Math.round(process.uptime()),
    node: process.version,
  };
}
