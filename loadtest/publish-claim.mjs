#!/usr/bin/env node
/**
 * Checks the `publish` token claim (seats managed by your own backend):
 *   publish:true  -> may send without a partyrtc seat
 *   publish:false -> may never send, even on a seat
 *   no claim      -> partyrtc seats decide (old behaviour)
 *
 *   node loadtest/publish-claim.mjs --url http://localhost:3999      (server with DEV_TOKENS=true)
 */
import crypto from 'node:crypto';
import { io } from 'socket.io-client';

const args = Object.fromEntries(
  process.argv.slice(2).reduce((acc, a, i, arr) => (a.startsWith('--') ? [...acc, [a.slice(2), arr[i + 1]]] : acc), []),
);
const URL = args.url ?? 'http://localhost:3000';
const ROOM = `claim-${Date.now().toString(36)}`;
let failed = 0;
const check = (ok, label) => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}`);
  if (!ok) failed++;
};

const opus = () => ({
  mid: '0',
  codecs: [{ mimeType: 'audio/opus', payloadType: 111, clockRate: 48000, channels: 2, parameters: {}, rtcpFeedback: [] }],
  headerExtensions: [],
  encodings: [{ ssrc: crypto.randomInt(1, 2 ** 31) }],
  rtcp: { cname: 'x', reducedSize: true },
});

async function connect(userId, extra = {}) {
  const q = new URLSearchParams({ userId, roomId: ROOM, name: userId, ...extra });
  const { token } = await (await fetch(`${URL}/dev/token?${q}`)).json();
  const socket = io(URL, { transports: ['websocket'], auth: { token }, reconnection: false });
  await new Promise((res, rej) => (socket.once('connect', res), socket.once('connect_error', rej)));
  const ask = (name, data) => socket.timeout(10000).emitWithAck(name, data);
  const join = await ask('join', {});
  return { socket, ask, join };
}

async function tryProduce(c) {
  const t = await c.ask('createTransport', { direction: 'send' });
  if (!t.ok) return t;
  return c.ask('produce', { transportId: t.data.id, kind: 'audio', rtpParameters: opus(), source: 'mic' });
}

const listener = await connect('listener');
const heard = [];
listener.socket.on('newProducer', (p) => heard.push(p.peerId));

const speaker = await connect('speaker', { publish: 'true' });
check(speaker.join.ok && speaker.join.data.me.canPublish === true && speaker.join.data.me.seat === null, 'publish:true joins with canPublish and no seat');
const r1 = await tryProduce(speaker);
check(r1.ok, `publish:true can send without a seat ${r1.ok ? '' : r1.code}`);
await new Promise((r) => setTimeout(r, 500));
check(heard.includes('speaker'), 'listener is told about the new speaker');

const blocked = await connect('blocked', { publish: 'false', role: 'host' });
const seat = await blocked.ask('takeSeat', {});
const r2 = await tryProduce(blocked);
check(seat.ok && !r2.ok && r2.code === 'NOT_SEATED', `publish:false is refused even on a seat (${r2.code ?? 'sent!'})`);

const classic = await connect('classic');
const r3 = await tryProduce(classic);
check(!r3.ok && r3.code === 'NOT_SEATED', 'no claim, no seat: refused (old behaviour)');
await classic.ask('takeSeat', {});
const r4 = await tryProduce(classic);
check(r4.ok, 'no claim, on a seat: may send (old behaviour)');

for (const c of [listener, speaker, blocked, classic]) c.socket.close();
console.log(failed ? `\n${failed} failed` : '\nall passed');
process.exit(failed ? 1 : 0);
