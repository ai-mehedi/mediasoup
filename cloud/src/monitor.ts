import { config } from './config.js';
import { all, one, run } from './db.js';
import { fetchLoad, notify } from './integrations.js';
import { activeJobFor, enqueue } from './jobs.js';
import { gitHead, releaseFromGit } from './releases.js';
import { getSetting, listServers, serverSecrets, SYSTEM, audit, updateServer, type Health, type Server } from './store.js';

/** Fails in a row before a server counts as down. */
const DOWN_AFTER = 3;
/** Down this long before the panel tries to heal it. */
const HEAL_AFTER_MS = 2 * 60_000;
const HEAL_EVERY_MS = 15 * 60_000;

export function classify(load: { cpuMax: number; peers: number; responseMs: number }, maxPeers: number): Health {
  if (load.cpuMax >= 85 || load.peers >= maxPeers * 0.9 || load.responseMs > 3000) return 'degraded';
  return 'up';
}

function openIncident(server: Server, kind: string, detail: string): void {
  const open = one<{ id: number }>('SELECT id FROM incidents WHERE server_id = ? AND kind = ? AND closed_at IS NULL', server.id, kind);
  if (!open) run('INSERT INTO incidents (server_id, kind, detail, opened_at) VALUES (?, ?, ?, ?)', server.id, kind, detail, Date.now());
}

function closeIncidents(server: Server): void {
  run('UPDATE incidents SET closed_at = ? WHERE server_id = ? AND closed_at IS NULL', Date.now(), server.id);
}

async function checkServer(server: Server): Promise<void> {
  const secrets = serverSecrets(server.id);
  if (!secrets || !server.domain) return;
  const before = server.health;
  try {
    const { load, responseMs } = await fetchLoad(server, secrets.apiKey);
    const health = classify({ cpuMax: load.cpuMax, peers: load.peers, responseMs }, server.maxPeers);
    const now = Date.now();
    run(
      'INSERT INTO metrics (server_id, ts, peers, rooms, cameras, cpu_max, cpu_avg, bitrate_in, bitrate_out, rtt_ms, response_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      server.id, now, load.peers, load.rooms, load.cameras, load.cpuMax, load.cpuAvg, load.bitrateIn, load.bitrateOut, load.avgRttMs, responseMs,
    );
    updateServer(server.id, { health, failCount: 0, lastSeenAt: now, load: { ...load, responseMs } }, { quiet: before === health && server.failCount === 0 && !!server.load && Math.abs((server.load.peers ?? 0) - load.peers) < 1 });
    if (before === 'down') {
      closeIncidents(server);
      void notify(`✅ ${server.name} is back up (${load.peers} people, ${load.rooms} lives)`);
      audit(SYSTEM, 'server.up', server.name);
    }
    if (health === 'degraded' && before !== 'degraded') openIncident(server, 'degraded', `CPU ${Math.round(load.cpuMax)}%, ${load.peers}/${server.maxPeers} people`);
  } catch (e) {
    const failCount = server.failCount + 1;
    const health: Health = failCount >= DOWN_AFTER ? 'down' : before === 'unknown' ? 'unknown' : before;
    updateServer(server.id, { failCount, health, lastError: `Health check: ${(e as Error).message}` });
    if (health === 'down' && before !== 'down') {
      openIncident(server, 'down', (e as Error).message);
      void notify(`🔴 ${server.name} (${server.domain}) is DOWN: ${(e as Error).message}. Momoin stops sending new lives there.`);
      audit(SYSTEM, 'server.down', server.name, { error: (e as Error).message });
    }
    maybeHeal(server, failCount);
  }
}

function maybeHeal(server: Server, failCount: number): void {
  if (!server.autoHeal || !server.keyInstalled || server.status !== 'ready') return;
  if (failCount * config.monitorIntervalSec * 1000 < HEAL_AFTER_MS) return;
  if (server.lastHealAt && Date.now() - server.lastHealAt < HEAL_EVERY_MS) return;
  if (activeJobFor(server.id)) return;
  updateServer(server.id, { lastHealAt: Date.now() }, { quiet: true });
  enqueue('heal', { serverId: server.id, createdBy: 'auto-heal' });
  audit(SYSTEM, 'server.autoHeal', server.name);
  void notify(`🛠 ${server.name} has been down for ${Math.round((failCount * config.monitorIntervalSec) / 60)} min: trying to repair it automatically`);
}

let monitorTimer: NodeJS.Timeout | null = null;
let cleanupTimer: NodeJS.Timeout | null = null;
let gitTimer: NodeJS.Timeout | null = null;
let checking = false;

export async function checkAll(): Promise<void> {
  if (checking) return;
  checking = true;
  try {
    const servers = listServers().filter((s) => s.status === 'ready' || s.status === 'error');
    await Promise.allSettled(servers.map(checkServer));
  } finally {
    checking = false;
  }
}

export function cleanup(): void {
  const now = Date.now();
  run('DELETE FROM metrics WHERE ts < ?', now - config.metricsRetentionDays * 86_400_000);
  const old = all<{ id: number }>("SELECT id FROM jobs WHERE finished_at < ? AND status != 'running'", now - config.jobLogRetentionDays * 86_400_000);
  for (const j of old) run('DELETE FROM job_logs WHERE job_id = ?', j.id);
  run('DELETE FROM sessions WHERE expires_at < ?', now);
  run('DELETE FROM audit WHERE ts < ?', now - 365 * 86_400_000);
}

/** New commit on the branch + auto deploy on: make a release and roll it out. */
export async function checkGit(): Promise<void> {
  if (getSetting('autoDeploy') !== 'true' || !getSetting('gitUrl')) return;
  if (one('SELECT id FROM jobs WHERE kind = ? AND status IN (?, ?)', 'rollout', 'queued', 'running')) return;
  const head = await gitHead();
  const known = one<{ id: string }>('SELECT id FROM releases WHERE commit_sha = ?', head.sha);
  if (known) return;
  const release = await releaseFromGit('auto-deploy');
  audit(SYSTEM, 'release.auto', release.id, { commit: head.sha, subject: head.subject });
  enqueue('rollout', { payload: { releaseId: release.id }, createdBy: 'auto-deploy' });
  void notify(`📦 New commit on ${head.branch}: "${head.subject}". Rolling out ${release.id}`);
}

export function startMonitor(log: (msg: string) => void): void {
  monitorTimer = setInterval(() => void checkAll(), config.monitorIntervalSec * 1000);
  cleanupTimer = setInterval(cleanup, 3600_000);
  gitTimer = setInterval(() => void checkGit().catch((e: Error) => log(`auto-deploy: ${e.message}`)), 3 * 60_000);
  void checkAll();
  cleanup();
}

export function stopMonitor(): void {
  for (const t of [monitorTimer, cleanupTimer, gitTimer]) if (t) clearInterval(t);
}

/** Metrics for charts, averaged into at most ~300 points. */
export function metricsSeries(serverId: number | null, rangeMs: number): { ts: number; peers: number; rooms: number; cpuMax: number; bitrateOut: number; rttMs: number | null; responseMs: number | null }[] {
  const since = Date.now() - rangeMs;
  const bucket = Math.max(config.monitorIntervalSec * 1000, Math.ceil(rangeMs / 300));
  if (serverId === null) {
    // Fleet total: sum of servers per bucket (each server's average in the bucket).
    return all(
      `SELECT b * ? AS ts, SUM(peers) peers, SUM(rooms) rooms, MAX(cpu_max) cpuMax, SUM(bitrate_out) bitrateOut, AVG(rtt_ms) rttMs, AVG(response_ms) responseMs FROM (
         SELECT server_id, ts / ? AS b, AVG(peers) peers, AVG(rooms) rooms, MAX(cpu_max) cpu_max, AVG(bitrate_out) bitrate_out, AVG(rtt_ms) rtt_ms, AVG(response_ms) response_ms
         FROM metrics WHERE ts >= ? GROUP BY server_id, b
       ) GROUP BY b ORDER BY b`,
      bucket, bucket, since,
    );
  }
  return all(
    `SELECT (ts / ?) * ? AS ts, AVG(peers) peers, AVG(rooms) rooms, MAX(cpu_max) cpuMax, AVG(bitrate_out) bitrateOut, AVG(rtt_ms) rttMs, AVG(response_ms) responseMs
     FROM metrics WHERE server_id = ? AND ts >= ? GROUP BY ts / ? ORDER BY 1`,
    bucket, bucket, serverId, since, bucket,
  );
}
