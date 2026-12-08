import * as mediasoup from 'mediasoup';
import type { types as ms } from 'mediasoup';
import { config } from './config.js';
import { log } from './logger.js';

/**
 * Low-latency codec set. Opus with in-band FEC (recovers lost packets without
 * retransmission delay) and DTX (sends almost nothing while a mic is silent).
 * Video codecs are included so the same rooms can carry camera later.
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
  {
    kind: 'video',
    mimeType: 'video/H264',
    clockRate: 90000,
    parameters: {
      'packetization-mode': 1,
      'profile-level-id': '42e01f',
      'level-asymmetry-allowed': 1,
      'x-google-start-bitrate': 1000,
    },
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

export async function startWorkers(): Promise<void> {
  const { numWorkers, listenIp, announcedAddress, rtcPort, logLevel } = config.mediasoup;
  for (let i = 0; i < numWorkers; i++) {
    const worker = await mediasoup.createWorker({
      logLevel,
      // Only used by router-to-router pipe transports on 127.0.0.1.
      rtcMinPort: 20000 + i * 1000,
      rtcMaxPort: 20000 + i * 1000 + 999,
    });
    worker.on('died', (err) => {
      // A dead worker loses all its rooms' media. Exit and let the supervisor
      // (systemd / docker restart policy / pm2) start a clean process.
      log.error('mediasoup worker died, exiting', { pid: worker.pid, err: String(err) });
      setTimeout(() => process.exit(1), 1000);
    });
    const port = rtcPort + i;
    const webRtcServer = await worker
      .createWebRtcServer({
        listenInfos: [
          { protocol: 'udp', ip: listenIp, announcedAddress, port },
          { protocol: 'tcp', ip: listenIp, announcedAddress, port },
        ],
      })
      .catch((err: Error) => {
        if (/address already in use/i.test(err.message)) {
          log.error(
            `Media port ${port} is already used by another program. Set RTC_PORT in .env to a free range ` +
              `(${numWorkers} ports, UDP and TCP), open it in the firewall, then restart.`,
          );
        }
        throw err;
      });
    workers.push({ index: i, worker, webRtcServer, load: 0 });
  }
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
