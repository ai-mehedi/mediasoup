#!/usr/bin/env node
/**
 * Signaling + server-object load test: N listeners and S speakers join one room,
 * create transports and consume every speaker, like real phones do. Media is not
 * sent (no WebRTC stack in Node), so this measures join speed, fan-out of
 * presence/seat events and mediasoup object counts at scale. Use media.mjs
 * (real Chrome clients) to measure audio forwarding CPU.
 *
 *   JWT_SECRET=... node loadtest/signaling.mjs --url https://rtc.example.com --listeners 1000 --speakers 9
 *   Without JWT_SECRET, tokens come from the server's /dev/token (server needs DEV_TOKENS=true).
 */
import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';
import { io } from 'socket.io-client';

const args = Object.fromEntries(
  process.argv.slice(2).reduce((acc, a, i, arr) => (a.startsWith('--') ? [...acc, [a.slice(2), arr[i + 1]]] : acc), []),
);
const URL = args.url ?? 'http://localhost:3000';
const ROOM = args.room ?? `load-${Date.now().toString(36)}`;
const LISTENERS = Number(args.listeners ?? 1000);
const SPEAKERS = Number(args.speakers ?? 9);
const RATE = Number(args.rate ?? 100); // joins per second
const HOLD = Number(args.hold ?? 20); // seconds to stay connected
const SECRET = process.env.JWT_SECRET;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pct = (arr, p) => (arr.length ? arr[Math.min(arr.length - 1, Math.floor(arr.length * p))] : NaN);

async function token(i, role) {
  const claims = { sub: `${role}-${i}`, roomId: ROOM, name: `${role} ${i}`, role: role === 'speaker' && i === 0 ? 'host' : 'user' };
  if (SECRET) return jwt.sign(claims, SECRET, { algorithm: 'HS256', expiresIn: '1h' });
  const q = new URLSearchParams({ userId: claims.sub, roomId: ROOM, name: claims.name, role: claims.role });
  const r = await fetch(`${URL}/dev/token?${q}`);
  if (!r.ok) throw Object.assign(new Error(`dev/token HTTP ${r.status}`), { code: 'NO_DEV_TOKENS' });
  return (await r.json()).token;
}

function opusRtp() {
  return {
    mid: '0',
    codecs: [{ mimeType: 'audio/opus', payloadType: 111, clockRate: 48000, channels: 2, parameters: { useinbandfec: 1, usedtx: 1 }, rtcpFeedback: [] }],
    headerExtensions: [],
    encodings: [{ ssrc: crypto.randomInt(1, 2 ** 31) }],
    rtcp: { cname: crypto.randomBytes(6).toString('hex'), reducedSize: true },
  };
}

const stats = { joinMs: [], consumeMs: [], errors: {}, presenceMsgs: 0, seatsMsgs: 0, consumers: 0 };
const err = (code) => (stats.errors[code] = (stats.errors[code] ?? 0) + 1);
const sockets = [];

async function client(i, role) {
  const socket = io(URL, { transports: ['websocket'], auth: { token: await token(i, role) }, reconnection: false, timeout: 20000 });
  sockets.push(socket);
  socket.on('presence', () => stats.presenceMsgs++);
  socket.on('seats', () => stats.seatsMsgs++);
  const ask = async (name, data) => {
    const ack = await socket.timeout(30000).emitWithAck(name, data);
    if (!ack.ok) throw Object.assign(new Error(ack.error), { code: ack.code });
    return ack.data;
  };
  await new Promise((res, rej) => (socket.once('connect', res), socket.once('connect_error', rej)));
  const t0 = performance.now();
  const join = await ask('join', { client: { platform: 'loadtest', model: 'node' } });
  stats.joinMs.push(performance.now() - t0);
  const caps = join.routerRtpCapabilities;
  await ask('createTransport', { direction: 'recv' });

  const consume = async (producerId) => {
    const c0 = performance.now();
    try {
      const c = await ask('consume', { producerId, rtpCapabilities: caps });
      await ask('resumeConsumer', { consumerId: c.id });
      stats.consumeMs.push(performance.now() - c0);
      stats.consumers++;
    } catch (e) {
      err(e.code ?? e.message);
    }
  };
  socket.on('newProducer', (p) => void consume(p.id));
  await Promise.all(join.producers.map((p) => consume(p.id)));

  if (role === 'speaker') {
    await ask('takeSeat', {});
    const send = await ask('createTransport', { direction: 'send' });
    await ask('produce', { transportId: send.id, kind: 'audio', rtpParameters: opusRtp(), source: 'mic' });
  }
}

console.log(`room ${ROOM} · ${SPEAKERS} speakers + ${LISTENERS} listeners · ${RATE} joins/s → ${URL}`);
const started = performance.now();
for (let i = 0; i < SPEAKERS; i++) await client(i, 'speaker').catch((e) => err(`speaker:${e.code ?? e.message}`));
const pending = [];
for (let i = 0; i < LISTENERS; i++) {
  pending.push(client(i, 'listener').catch((e) => err(e.code ?? e.message)));
  if ((i + 1) % RATE === 0) await sleep(1000);
}
await Promise.all(pending);
const joinedIn = (performance.now() - started) / 1000;

stats.joinMs.sort((a, b) => a - b);
stats.consumeMs.sort((a, b) => a - b);
console.log(`\nall joined in ${joinedIn.toFixed(1)} s`);
console.log(`join   p50 ${pct(stats.joinMs, 0.5).toFixed(0)} ms · p95 ${pct(stats.joinMs, 0.95).toFixed(0)} ms · p99 ${pct(stats.joinMs, 0.99).toFixed(0)} ms (n=${stats.joinMs.length})`);
console.log(`consume p50 ${pct(stats.consumeMs, 0.5).toFixed(0)} ms · p95 ${pct(stats.consumeMs, 0.95).toFixed(0)} ms · consumers ${stats.consumers} (expected ${LISTENERS * SPEAKERS + (SPEAKERS * (SPEAKERS - 1)) / 2})`);
console.log(`presence batches received ${stats.presenceMsgs} · seat updates ${stats.seatsMsgs}`);
console.log('errors', JSON.stringify(stats.errors));
const health = await fetch(`${URL}/health`).then((r) => r.json()).catch(() => null);
console.log('server', JSON.stringify(health));
console.log(`holding ${HOLD} s (watch the dashboard)…`);
await sleep(HOLD * 1000);
for (const s of sockets) s.close();
await sleep(1500);
console.log('after disconnect', JSON.stringify(await fetch(`${URL}/health`).then((r) => r.json()).catch(() => null)));
process.exit(0);
