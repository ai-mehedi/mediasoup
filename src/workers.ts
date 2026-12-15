import * as mediasoup from 'mediasoup';
import type { types as ms } from 'mediasoup';
import { config } from './config.js';
import { log } from './logger.js';

/**
 * Low-latency codec set. Opus with in-band FEC (recovers lost packets without
 * retransmission delay) and DTX (sends almost nothing while a mic is silent).
 *
 * Video is VP8 only. H.264 was removed because many Android phones (MediaTek, Unisoc and some
 * others) receive H.264 packets but never decode a frame, so viewers saw a black screen while
 * the sound played. Every WebRTC build decodes VP8 in software (libvpx), so it plays on any phone.
 * Apps offered no H.264 by the router fall back to VP8 on their own, old app versions included.
 */
export const mediaCodecs: ms.RouterRtpCodecCapability[] = [
  {
    kind: 'audio',
    mimeType: 'audio/opus',
    clockRate: 48000,
    channels: 2,
    parameters: { useinbandfec: 1, usedtx: 1, minptime: 10 },
  },
  {
    kind: 'video',
    mimeType: 'video/VP8',
    clockRate: 90000,
    parameters: { 'x-google-start-bitrate': 1000 },
  },
];

export interface WorkerEntry {
  index: number;
  worker: ms.Worker;
  webRtcServer: ms.WebRtcServer;
  /** Peers currently assigned to routers on this worker. */
  load: number;
}

const workers: WorkerEntry[] = [];
const diedListeners = new Set<(index: number) => void>();
/** Restarts in the last 10 minutes: a worker that keeps crashing restarts the whole process instead. */
const recentRestarts: number[] = [];

/** Called when a worker died and its replacement is running (rooms on it must be closed). */
export function onWorkerReplaced(fn: (index: number) => void): void {
  diedListeners.add(fn);
}

async function createEntry(index: number): Promise<WorkerEntry> {
  const { numWorkers, listenIp, announcedAddress, rtcPort, logLevel } = config.mediasoup;
  const worker = await mediasoup.createWorker({
    logLevel,
    // Only used by router-to-router pipe transports on 127.0.0.1.
    rtcMinPort: 20000 + index * 1000,
    rtcMaxPort: 20000 + index * 1000 + 999,
  });
  const port = rtcPort + index;
  let webRtcServer: ms.WebRtcServer | undefined;
  // After a crash the dead worker's port can take a moment to be released.
  for (let attempt = 0; !webRtcServer; attempt++) {
    try {
      webRtcServer = await worker.createWebRtcServer({
        listenInfos: [
          { protocol: 'udp', ip: listenIp, announcedAddress, port },
          { protocol: 'tcp', ip: listenIp, announcedAddress, port },
        ],
      });
    } catch (err) {
      const inUse = /address already in use/i.test((err as Error).message);
      if (inUse && attempt < 10 && workers.length > 0) {
        await new Promise((r) => setTimeout(r, 300));
        continue;
      }
      if (inUse) {
        log.error(
          `Media port ${port} is already used by another program. Set RTC_PORT in .env to a free range ` +
            `(${numWorkers} ports, UDP and TCP), open it in the firewall, then restart.`,
        );
      }
      worker.close();
      throw err;
    }
  }
  const entry: WorkerEntry = { index, worker, webRtcServer, load: 0 };
  worker.on('died', (err) => void handleDied(entry, err));
  return entry;
}

/**
 * A dead worker loses the media of the rooms on it, but the other cores are fine: start a new
 * worker on the same port and close only the affected rooms with 'server_restart', which makes
 * the phones rejoin by themselves. A worker that keeps dying restarts the whole process.
 */
async function handleDied(entry: WorkerEntry, err: unknown): Promise<void> {
  const now = Date.now();
  while (recentRestarts.length && recentRestarts[0]! < now - 10 * 60_000) recentRestarts.shift();
  recentRestarts.push(now);
  log.error('mediasoup worker died', { index: entry.index, pid: entry.worker.pid, err: String(err) });
  if (recentRestarts.length > Math.max(3, workers.length)) {
    log.error('mediasoup workers keep dying, restarting the process');
    setTimeout(() => process.exit(1), 1000);
    return;
  }
  try {
    const replacement = await createEntry(entry.index);
    workers[workers.indexOf(entry)] = replacement;
    log.warn('mediasoup worker restarted', { index: entry.index, pid: replacement.worker.pid });
    for (const fn of diedListeners) fn(entry.index);
  } catch (e) {
    log.error('could not restart mediasoup worker, exiting', { index: entry.index, err: String(e) });
    setTimeout(() => process.exit(1), 1000);
  }
}

export async function startWorkers(): Promise<void> {
  const { numWorkers, announcedAddress, rtcPort } = config.mediasoup;
  for (let i = 0; i < numWorkers; i++) workers.push(await createEntry(i));
  log.info('mediasoup workers started', {
    count: workers.length,
    announcedAddress,
    ports: `${rtcPort}-${rtcPort + numWorkers - 1} (udp+tcp)`,
  });
}

/** Least-loaded worker, optionally avoiding some (to spread one big room over cores). */
export function pickWorker(avoid: Set<number> = new Set()): WorkerEntry {
  const candidates = workers.filter((w) => !avoid.has(w.index));
  if (candidates.length === 0 && avoid.size > 0) throw new Error('Room already uses every worker');
  const pool = candidates.length > 0 ? candidates : workers;
  let best = pool[0];
  if (!best) throw new Error('No mediasoup workers started');
  for (const w of pool) if (w.load < best.load) best = w;
  return best;
}

export function workerStats() {
  return workers.map((w) => ({ index: w.index, pid: w.worker.pid, load: w.load }));
}

export function getWorkers(): readonly WorkerEntry[] {
  return workers;
}

export async function closeWorkers(): Promise<void> {
  for (const w of workers) w.worker.close();
}
