#!/usr/bin/env node
/**
 * Real media load test: headless Chrome tabs, each running many real WebRTC
 * clients (fake mic tone), against a server started with DEV_TOKENS=true.
 * Reports server CPU per core, bandwidth and what the listeners measured.
 * Run it from another machine (or several) to load a production-like box.
 *
 *   node loadtest/media.mjs --url http://SERVER:3000 --speakers 3 --tabs 4 --per-tab 50 --password admin
 */
import { chromium } from 'playwright-core';

const args = Object.fromEntries(
  process.argv.slice(2).reduce((acc, a, i, arr) => (a.startsWith('--') ? [...acc, [a.slice(2), arr[i + 1]]] : acc), []),
);
const URL = args.url ?? 'http://localhost:3000';
const ROOM = args.room ?? `media-${Date.now().toString(36)}`;
const SPEAKERS = Number(args.speakers ?? 3);
const TABS = Number(args.tabs ?? 4);
const PER_TAB = Number(args['per-tab'] ?? 50);
const SECONDS = Number(args.seconds ?? 30);
const PASSWORD = args.password ?? process.env.ADMIN_PASSWORD ?? 'admin';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const login = await fetch(`${URL}/admin/api/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: PASSWORD }) });
const cookie = login.headers.get('set-cookie')?.split(';')[0];
if (!cookie) throw new Error('Dashboard login failed: pass --password');
const overview = () => fetch(`${URL}/admin/api/overview`, { headers: { cookie } }).then((r) => r.json());

const browser = await chromium.launch({
  channel: args.chromium ? undefined : 'chrome',
  executablePath: args.chromium,
  headless: true,
  args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--disable-renderer-backgrounding', '--disable-background-timer-throttling'],
});
const ctx = await browser.newContext();
const open = async (q) => {
  const page = await ctx.newPage();
  await page.goto(`${URL}/test/load.html?room=${ROOM}&${q}`);
  await page.waitForFunction(() => document.title === 'ready', null, { timeout: 180_000 });
  return page;
};

console.log(`room ${ROOM}: ${SPEAKERS} speakers + ${TABS}×${PER_TAB} listeners`);
const before = (await overview()).snapshot;
const speakerTab = await open(`speakers=${SPEAKERS}&listeners=0`);
const tabs = await Promise.all(Array.from({ length: TABS }, (_, i) => open(`listeners=${PER_TAB}&offset=${i * PER_TAB}`)));
console.log('all clients connected; measuring for', SECONDS, 's');
await sleep(8000);

const samples = [];
for (let t = 0; t < SECONDS; t += 5) {
  samples.push((await overview()).snapshot);
  await sleep(5000);
}
const reports = await Promise.all(tabs.map((p) => p.evaluate(() => window.loadReport())));
const total = reports.reduce((a, r) => ({
  clients: a.clients + r.clients, failed: a.failed + r.failed, tracks: a.tracks + r.tracks,
  recv: a.recv + r.packetsReceived, lost: a.lost + r.packetsLost,
  rtt: [...a.rtt, r.avgRttMs], jb: [...a.jb, r.avgJitterBufferMs],
}), { clients: 0, failed: 0, tracks: 0, recv: 0, lost: 0, rtt: [], jb: [] });

const avg = (f) => samples.reduce((a, s) => a + f(s), 0) / samples.length;
const cores = samples[0].workers.map((w, i) => ({ core: w.index, cpu: +(avg((s) => s.workers[i].cpu)).toFixed(1), peers: w.peers }));
const listenerStreams = total.tracks;
const totalCpu = cores.reduce((a, c) => a + c.cpu, 0) - before.workers.reduce((a, w) => a + w.cpu, 0);
console.log('\n── result ──');
console.log(`clients ${total.clients} (failed ${total.failed}) · audio streams being received ${listenerStreams}`);
console.log(`listener packet loss ${((total.lost / Math.max(1, total.lost + total.recv)) * 100).toFixed(2)}% · avg RTT ${JSON.stringify(total.rtt)} ms · jitter buffer ${JSON.stringify(total.jb)} ms`);
console.log(`server bandwidth out ${(avg((s) => s.bitrateOut) / 1e6).toFixed(2)} Mbps · in ${(avg((s) => s.bitrateIn) / 1e6).toFixed(2)} Mbps`);
console.log('cpu per core (% of one core):', JSON.stringify(cores));
console.log(`≈ ${(totalCpu / Math.max(1, listenerStreams) * 100).toFixed(2)}% of one core per 100 received audio streams (all speakers talking)`);
await browser.close();
