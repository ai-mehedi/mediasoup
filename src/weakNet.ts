import { config } from './config.js';
import { recordEvent } from './events.js';
import { log } from './logger.js';
import { freshWeakNet, type Peer } from './Peer.js';
import type { ServerEvents } from './protocol.js';

const MAX_BACKOFF_MS = 120_000;
/** How long video must play without trouble before weak network mode ends. */
const TRIAL_MS = 12_000;

/**
 * Weak network mode, run on every metrics sample (5 s) for each person watching video.
 *
 * mediasoup already steps simulcast down (720p → 360p → 180p) when a phone's bandwidth drops. When
 * even the lowest layer doesn't fit, video keeps arriving broken and audio suffers with it. Then we
 * pause that person's video consumers: the picture stays on its last frame and audio plays smoothly.
 * After WEAK_NET_RETRY_SEC video is resumed for a test; if it is still bad it is paused again and
 * the next test waits twice as long (up to 2 min). The phone gets `weakNetwork` events for its UI.
 *
 * `availableOut` (bit/s, the bandwidth estimate towards the phone) is only trusted while video is
 * flowing: during audio-only it is stale, so tests look at the video quality score alone.
 */
export async function evaluateWeakNet(
  roomId: string,
  peer: Peer,
  availableOut: number | null,
  videoScore: number | null,
  now = Date.now(),
): Promise<void> {
  const cfg = config.weakNet;
  if (!cfg.enabled || !peer.connected) return;
  const st = peer.weakNet;
  const lowScore = videoScore !== null && videoScore <= cfg.minScore;

  if (!st.audioOnly) {
    // The bandwidth estimate alone is not enough: it is often low while video plays perfectly
    // (score 10). Only count it when the video quality is also slipping.
    const lowBandwidth =
      videoScore !== null && videoScore < 7 && availableOut !== null && availableOut < cfg.minKbps * 1000;
    st.badSamples = lowScore || lowBandwidth ? st.badSamples + 1 : 0;
    if (st.badSamples < cfg.badSamples) return;
    st.audioOnly = true;
    st.since = now;
    st.backoffMs = cfg.retrySec * 1000;
    await pauseVideo(peer);
    st.nextTrialAt = now + st.backoffMs;
    notify(roomId, peer, true, { videoScore, availableKbps: kbps(availableOut) });
    return;
  }

  if (st.trialUntil !== null) {
    if (lowScore) {
      // Still too weak: back to audio only, try again later.
      st.trialUntil = null;
      st.backoffMs = Math.min(st.backoffMs * 2, MAX_BACKOFF_MS);
      st.nextTrialAt = now + st.backoffMs;
      await pauseVideo(peer);
      peer.socket.emit('weakNetwork', { audioOnly: true } satisfies ServerEvents['weakNetwork']);
      return;
    }
    if (now >= st.trialUntil) {
      const since = st.since;
      peer.weakNet = freshWeakNet();
      notify(roomId, peer, false, { audioOnlyMs: since === null ? null : now - since });
    }
    return;
  }

  if (now >= st.nextTrialAt) {
    st.trialUntil = now + TRIAL_MS;
    await resumeVideo(peer);
  }
}

/** Should a video consumer the phone asks to resume stay paused (person is in audio-only mode)? */
export function holdVideo(peer: Peer, consumerId: string): boolean {
  if (!peer.weakNet.audioOnly || peer.weakNet.trialUntil !== null) return false;
  peer.netPausedVideo.add(consumerId);
  return true;
}

/** New network after a reconnect: give video a fresh chance. */
export function resetWeakNet(peer: Peer): void {
  peer.weakNet = freshWeakNet();
  peer.netPausedVideo.clear();
}

async function pauseVideo(peer: Peer): Promise<void> {
  for (const c of peer.consumers.values()) {
    if (c.kind !== 'video' || c.closed || c.paused) continue;
    peer.netPausedVideo.add(c.id);
    await c.pause().catch(() => undefined);
  }
}

async function resumeVideo(peer: Peer): Promise<void> {
  const ids = [...peer.netPausedVideo];
  peer.netPausedVideo.clear();
  for (const id of ids) {
    const c = peer.consumers.get(id);
    if (!c || c.closed) continue;
    try {
      await c.resume();
      // Start from a fresh frame instead of waiting for the next periodic keyframe.
      await c.requestKeyFrame();
    } catch {
      /* consumer closed meanwhile */
    }
  }
}

function notify(roomId: string, peer: Peer, audioOnly: boolean, detail: Record<string, unknown>): void {
  peer.socket.emit('weakNetwork', { audioOnly } satisfies ServerEvents['weakNetwork']);
  recordEvent(audioOnly ? 'network.audioOnly' : 'network.videoBack', roomId, peer.id, { name: peer.name, ...detail });
  log.debug(audioOnly ? 'weak network: audio only' : 'weak network: video back', { roomId, peerId: peer.id, ...detail });
}

const kbps = (bps: number | null) => (bps === null ? null : Math.round(bps / 1000));
