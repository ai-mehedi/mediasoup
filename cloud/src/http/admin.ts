import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Readable } from 'node:stream';
import { z } from 'zod';
import { appWebhookSecret, createApp, createKey, deleteApp, getApp, listApps, listKeys, revokeKey, rotateWebhookSecret, updateApp } from '../apps.js';
import { config } from '../config.js';
import { hashPassword, newTotpSecret, open, passwordProblem, randomToken, seal, sha256, verifyPassword, verifyTotp } from '../crypto.js';
import { all, one, run } from '../db.js';
import { cloudflare, momoin, notify } from '../integrations.js';
import { activeJobFor, cancelJob, enqueue, jobLogs } from '../jobs.js';
import { metricsSeries } from '../monitor.js';
import { readLogs, setDraining } from '../ops.js';
import { deleteRelease, getRelease, gitHead, listReleases, releaseFromFolder, releaseFromGit, releaseFromUpload } from '../releases.js';
import { validateEnvOverrides } from '../remote.js';
import { ApiError, busy, closeRoomRow, listOpenRooms, openRoom, pickServer, publicRoom, serverCall, takesNewRooms } from '../rooms.js';
import { fleetKey } from '../ssh.js';
import {
  audit, bus, createServer, getJob, getServer, listServers, mustServer, publicServer, publicSettings, serverSecrets, setSetting, SETTINGS,
  updateServer, type BusEvent, type JobRow, type Server, type SettingKey,
} from '../store.js';
import { actorOf, checkLogin, clearSession, createSession, HttpError, publicUser, requireRole, type UserRow } from './auth.js';

/** One-time code to create the first owner account (printed in the log at start). */
let setupCode: string | null = null;
export function ensureSetupCode(log: (msg: string) => void): void {
  const has = one<{ n: number }>('SELECT COUNT(*) n FROM users')!.n > 0;
  if (has) return;
  setupCode = randomToken(9);
  log(`No account yet. Open ${config.publicUrl} and use this setup code to create the owner: ${setupCode}`);
}

const id = (v: string) => {
  const n = Number(v);
  if (!Number.isInteger(n) || n <= 0) throw new HttpError(400, 'Bad id');
  return n;
};

const COUNTRY = z.string().regex(/^[A-Za-z]{2}$/).transform((s) => s.toUpperCase());
const NAME = z.string().trim().min(1).max(40).regex(/^[\w .-]+$/, 'Use letters, numbers, space, dot, dash');
const DOMAIN = z.string().trim().toLowerCase().max(253).regex(/^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/, 'Not a valid domain');
const HOST = z.string().trim().min(1).max(253).regex(/^[A-Za-z0-9.:-]+$/, 'IP address or host name');

const jobView = (j: JobRow) => ({
  id: j.id, kind: j.kind, serverId: j.server_id, serverName: j.server_id ? getServer(j.server_id)?.name ?? null : null, status: j.status, step: j.step, error: j.error,
  createdBy: j.created_by, createdAt: j.created_at, startedAt: j.started_at, finishedAt: j.finished_at,
  payload: JSON.parse(j.payload) as Record<string, unknown>, result: j.result ? (JSON.parse(j.result) as unknown) : null,
});

/** A server from a URL id, or a 404 (not a 500) when it does not exist. */
function serverOr404(raw: string): Server {
  const s = getServer(id(raw));
  if (!s) throw new HttpError(404, 'Server not found');
  return s;
}

function busyGuard(serverId: number): void {
  const j = activeJobFor(serverId);
  if (j) throw new HttpError(409, `This server is busy with "${j.kind}" (job #${j.id}). Wait or cancel it.`);
}

const RANGES: Record<string, number> = { '1h': 3600_000, '6h': 6 * 3600_000, '24h': 86_400_000, '7d': 7 * 86_400_000, '14d': 14 * 86_400_000 };

export function adminRoutes(app: FastifyInstance): void {
  // ── auth ─────────────────────────────────────────────────
  app.get('/api/auth/state', async (req) => ({
    setupNeeded: setupCode !== null,
    user: req.principal ? publicUser(req.principal.user) : null,
  }));

  app.post('/api/auth/setup', async (req, reply) => {
    const b = z.object({ code: z.string(), email: z.string().email(), name: z.string().trim().min(1).max(60), password: z.string() }).parse(req.body);
    if (!setupCode || one<{ n: number }>('SELECT COUNT(*) n FROM users')!.n > 0) throw new HttpError(409, 'Setup is already done');
    if (sha256(b.code.trim()) !== sha256(setupCode)) throw new HttpError(403, 'Wrong setup code (see the panel log)');
    const problem = passwordProblem(b.password);
    if (problem) throw new HttpError(400, problem);
    const { lastId } = run("INSERT INTO users (email, name, password_hash, role, created_at) VALUES (?, ?, ?, 'owner', ?)", b.email, b.name, hashPassword(b.password), Date.now());
    setupCode = null;
    createSession(reply, req, lastId);
    audit({ userId: lastId, name: b.email, ip: req.ip }, 'user.setup', b.email);
    return { ok: true };
  });

  app.post('/api/auth/login', async (req, reply) => {
    const b = z.object({ email: z.string().max(200), password: z.string().max(200), code: z.string().max(10).optional() }).parse(req.body);
    const r = checkLogin(req.ip, b.email, b.password, b.code);
    if (!r.ok) {
      if (r.status === 401 && !r.needTotp) audit({ userId: null, name: b.email.slice(0, 100), ip: req.ip }, 'login.failed');
      return reply.code(r.status).send({ error: r.error, needTotp: r.needTotp ?? false });
    }
    createSession(reply, req, r.user.id);
    audit({ userId: r.user.id, name: r.user.email, ip: req.ip }, 'login');
    return { user: publicUser(r.user) };
  });

  app.post('/api/auth/logout', async (req, reply) => {
    clearSession(reply, req);
    return { ok: true };
  });

  app.post('/api/auth/password', async (req) => {
    const p = requireRole(req, 'viewer');
    const b = z.object({ current: z.string(), next: z.string() }).parse(req.body);
    if (!verifyPassword(b.current, p.user.password_hash)) throw new HttpError(403, 'Current password is wrong');
    const problem = passwordProblem(b.next);
    if (problem) throw new HttpError(400, problem);
    run('UPDATE users SET password_hash = ? WHERE id = ?', hashPassword(b.next), p.user.id);
    run('DELETE FROM sessions WHERE user_id = ? AND id_hash != ?', p.user.id, p.sessionHash ?? '');
    audit(actorOf(req), 'user.password');
    return { ok: true };
  });

  app.post('/api/auth/totp/setup', async (req) => {
    const p = requireRole(req, 'viewer');
    if (p.user.totp_enabled) throw new HttpError(409, '2-step login is already on');
    const secret = newTotpSecret();
    run('UPDATE users SET totp_secret = ? WHERE id = ?', seal(secret), p.user.id);
    const label = encodeURIComponent(`PartyRTC Cloud:${p.user.email}`);
    return { secret, uri: `otpauth://totp/${label}?secret=${secret}&issuer=PartyRTC%20Cloud&digits=6&period=30` };
  });

  app.post('/api/auth/totp/enable', async (req) => {
    const p = requireRole(req, 'viewer');
    const b = z.object({ code: z.string() }).parse(req.body);
    if (!p.user.totp_secret || !verifyTotp(open(p.user.totp_secret), b.code)) throw new HttpError(400, 'Wrong code. Check the time on your phone.');
    run('UPDATE users SET totp_enabled = 1 WHERE id = ?', p.user.id);
    audit(actorOf(req), 'user.totp.on');
    return { ok: true };
  });

  app.post('/api/auth/totp/disable', async (req) => {
    const p = requireRole(req, 'viewer');
    const b = z.object({ password: z.string() }).parse(req.body);
    if (!verifyPassword(b.password, p.user.password_hash)) throw new HttpError(403, 'Password is wrong');
    run('UPDATE users SET totp_enabled = 0, totp_secret = NULL WHERE id = ?', p.user.id);
    audit(actorOf(req), 'user.totp.off');
    return { ok: true };
  });

  // ── overview ─────────────────────────────────────────────
  app.get('/api/overview', async (req) => {
    requireRole(req, 'viewer');
    const servers = listServers();
    const rooms = one<{ n: number; p: number }>('SELECT COUNT(*) n, COALESCE(SUM(peers),0) p FROM rooms WHERE closed_at IS NULL')!;
    return {
      servers: servers.map((s) => ({ ...publicServer(s), busy: busy(s), takesNewRooms: takesNewRooms(s) })),
      totals: {
        servers: servers.length,
        up: servers.filter((s) => s.health === 'up' || s.health === 'degraded').length,
        down: servers.filter((s) => s.health === 'down').length,
        people: servers.reduce((n, s) => n + (s.load?.peers ?? 0), 0),
        rooms: servers.reduce((n, s) => n + (s.load?.rooms ?? 0), 0),
        trackedRooms: rooms.n,
        bitrateOut: servers.reduce((n, s) => n + (s.load?.bitrateOut ?? 0), 0),
        capacity: servers.filter((s) => s.status === 'ready').reduce((n, s) => n + s.maxPeers, 0),
      },
      jobs: all<JobRow>('SELECT * FROM jobs ORDER BY id DESC LIMIT 8').map(jobView),
      incidents: all('SELECT i.*, s.name server FROM incidents i LEFT JOIN servers s ON s.id = i.server_id WHERE closed_at IS NULL ORDER BY opened_at DESC LIMIT 20'),
      setup: {
        release: !!listReleases()[0],
        acmeEmail: !!publicSettings().acmeEmail?.set,
        apps: listApps().length > 0,
        momoin: momoin.configured(),
        cloudflare: cloudflare.configured(),
        alerts: !!(publicSettings().alertWebhook?.set || publicSettings().telegramBotToken?.set),
        publicHttps: config.publicUrl.startsWith('https://'),
      },
    };
  });

  app.get<{ Querystring: { range?: string } }>('/api/metrics', async (req) => {
    requireRole(req, 'viewer');
    return { points: metricsSeries(null, RANGES[req.query.range ?? '24h'] ?? RANGES['24h']!) };
  });

  // ── servers ──────────────────────────────────────────────
  app.get('/api/servers', async (req) => {
    requireRole(req, 'viewer');
    return { servers: listServers().map((s) => ({ ...publicServer(s), busy: busy(s), takesNewRooms: takesNewRooms(s), activeJob: activeJobFor(s.id)?.id ?? null })) };
  });

  const NewServer = z.object({
    name: NAME,
    host: HOST,
    sshPort: z.coerce.number().int().min(1).max(65535).default(22),
    sshUser: z.string().trim().min(1).max(32).regex(/^[a-z_][a-z0-9_-]*$/).default('root'),
    password: z.string().min(1).max(500),
    domain: z.union([DOMAIN, z.literal('')]).optional(),
    region: z.string().trim().max(40).optional(),
    countries: z.array(COUNTRY).max(60).default([]),
    maxPeers: z.coerce.number().int().min(10).max(1_000_000).optional(),
    autoHeal: z.boolean().default(true),
    disablePasswordLogin: z.boolean().default(false),
    releaseId: z.string().optional(),
  });

  app.post('/api/servers', async (req) => {
    requireRole(req, 'admin');
    const b = NewServer.parse(req.body);
    if (listServers().some((s) => s.name.toLowerCase() === b.name.toLowerCase())) throw new HttpError(409, 'A server with this name exists');
    if (listServers().some((s) => s.host === b.host)) throw new HttpError(409, 'This IP / host is already in the fleet');
    if (b.domain && listServers().some((s) => s.domain === b.domain)) throw new HttpError(409, 'This domain is already used by another server');
    const s = createServer({ name: b.name, host: b.host, sshPort: b.sshPort, sshUser: b.sshUser, domain: b.domain || null, region: b.region || null, countries: b.countries, maxPeers: b.maxPeers ?? 1000, autoHeal: b.autoHeal });
    const job = enqueue('provision', { serverId: s.id, payload: { releaseId: b.releaseId, disablePasswordLogin: b.disablePasswordLogin }, ephemeral: { password: b.password }, createdBy: actorOf(req).name });
    audit(actorOf(req), 'server.add', s.name, { host: b.host, user: b.sshUser });
    return { server: publicServer(s), jobId: job.id };
  });

  app.get<{ Params: { id: string } }>('/api/servers/:id', async (req) => {
    requireRole(req, 'viewer');
    const s = serverOr404(req.params.id);
    return {
      server: { ...publicServer(s), busy: busy(s), takesNewRooms: takesNewRooms(s), activeJob: activeJobFor(s.id)?.id ?? null },
      jobs: all<JobRow>('SELECT * FROM jobs WHERE server_id = ? ORDER BY id DESC LIMIT 30', s.id).map(jobView),
      incidents: all('SELECT * FROM incidents WHERE server_id = ? ORDER BY opened_at DESC LIMIT 30', s.id),
      rooms: listOpenRooms({ serverId: s.id, limit: 200 }).map((r) => publicRoom(r, r.app_id ? getApp(r.app_id) ?? null : null)),
    };
  });

  const ServerPatch = z.object({
    name: NAME.optional(),
    region: z.string().trim().max(40).nullable().optional(),
    countries: z.array(COUNTRY).max(60).optional(),
    maxPeers: z.coerce.number().int().min(10).max(1_000_000).optional(),
    enabled: z.boolean().optional(),
    autoHeal: z.boolean().optional(),
    domain: z.union([DOMAIN, z.literal('')]).optional(),
  });

  app.patch<{ Params: { id: string } }>('/api/servers/:id', async (req) => {
    requireRole(req, 'admin');
    const s = serverOr404(req.params.id);
    const b = ServerPatch.parse(req.body);
    if (b.domain !== undefined && b.domain !== (s.domain ?? '') && s.status === 'ready') throw new HttpError(409, 'Change the domain with Setup (it needs DNS and a new certificate)');
    const updated = updateServer(s.id, { ...b, domain: b.domain === undefined ? undefined : b.domain || null });
    audit(actorOf(req), 'server.edit', s.name, b);
    let momoinError: string | null = null;
    if (updated.status === 'ready' && momoin.configured()) {
      try {
        await momoin.upsert(updated, serverSecrets(s.id)!);
        updateServer(s.id, { momoinSyncedAt: Date.now() }, { quiet: true });
      } catch (e) {
        momoinError = (e as Error).message;
      }
    }
    return { server: publicServer(updated), momoinError };
  });

  app.put<{ Params: { id: string } }>('/api/servers/:id/env', async (req) => {
    requireRole(req, 'admin');
    const s = serverOr404(req.params.id);
    const b = z.object({ overrides: z.record(z.string(), z.string()), apply: z.boolean().default(true), drainTimeoutSec: z.number().int().min(0).optional() }).parse(req.body);
    const problem = validateEnvOverrides(b.overrides);
    if (problem) throw new HttpError(400, problem);
    updateServer(s.id, { envOverrides: b.overrides });
    audit(actorOf(req), 'server.env', s.name, { keys: Object.keys(b.overrides) });
    if (!b.apply || s.status !== 'ready') return { ok: true, jobId: null };
    busyGuard(s.id);
    return { ok: true, jobId: enqueue('configure', { serverId: s.id, payload: { drainTimeoutSec: b.drainTimeoutSec }, createdBy: actorOf(req).name }).id };
  });

  app.post<{ Params: { id: string } }>('/api/servers/:id/setup', async (req) => {
    requireRole(req, 'admin');
    const s = serverOr404(req.params.id);
    const b = z.object({ password: z.string().max(500).optional(), releaseId: z.string().optional(), disablePasswordLogin: z.boolean().default(false) }).parse(req.body ?? {});
    busyGuard(s.id);
    if (!s.keyInstalled && !b.password) throw new HttpError(400, 'The SSH password is needed for the first setup');
    const job = enqueue('provision', { serverId: s.id, payload: { releaseId: b.releaseId, disablePasswordLogin: b.disablePasswordLogin }, ephemeral: b.password ? { password: b.password } : {}, createdBy: actorOf(req).name });
    audit(actorOf(req), 'server.setup', s.name);
    return { jobId: job.id };
  });

  app.post<{ Params: { id: string } }>('/api/servers/:id/drain', async (req) => {
    requireRole(req, 'admin');
    const s = serverOr404(req.params.id);
    const b = z.object({ draining: z.boolean() }).parse(req.body);
    const updated = await setDraining(s, b.draining);
    audit(actorOf(req), b.draining ? 'server.drain' : 'server.undrain', s.name);
    return { server: publicServer(updated) };
  });

  const simpleJob = (path: string, kind: string, schema: z.ZodType<Record<string, unknown>>) =>
    app.post<{ Params: { id: string } }>(`/api/servers/:id/${path}`, async (req) => {
      requireRole(req, 'admin');
      const s = serverOr404(req.params.id);
      if (s.status !== 'ready' && s.status !== 'error') throw new HttpError(409, 'Set the server up first');
      busyGuard(s.id);
      const payload = schema.parse(req.body ?? {});
      audit(actorOf(req), `server.${path}`, s.name, payload);
      return { jobId: enqueue(kind, { serverId: s.id, payload, createdBy: actorOf(req).name }).id };
    });
  simpleJob('restart', 'restart', z.object({ service: z.enum(['partyrtc', 'all']).default('partyrtc'), drain: z.boolean().default(false), drainTimeoutSec: z.number().int().min(0).optional() }));
  simpleJob('heal', 'heal', z.object({}));
  simpleJob('rotate-secrets', 'rotateSecrets', z.object({ drainTimeoutSec: z.number().int().min(0).optional() }));

  app.post<{ Params: { id: string } }>('/api/servers/:id/rollback', async (req) => {
    requireRole(req, 'admin');
    const s = serverOr404(req.params.id);
    if (!s.previousReleaseId || !getRelease(s.previousReleaseId)) throw new HttpError(409, 'No previous release to go back to');
    busyGuard(s.id);
    const b = z.object({ drainTimeoutSec: z.number().int().min(0).optional() }).parse(req.body ?? {});
    audit(actorOf(req), 'server.rollback', s.name, { to: s.previousReleaseId });
    return { jobId: enqueue('rollout', { payload: { releaseId: s.previousReleaseId, serverIds: [s.id], drainTimeoutSec: b.drainTimeoutSec }, createdBy: actorOf(req).name }).id };
  });

  app.post<{ Params: { id: string } }>('/api/servers/:id/trust-host-key', async (req) => {
    requireRole(req, 'owner');
    const s = serverOr404(req.params.id);
    updateServer(s.id, { hostKey: null });
    audit(actorOf(req), 'server.trustHostKey', s.name, { old: s.hostKey });
    return { ok: true };
  });

  app.get<{ Params: { id: string }; Querystring: { service?: string; lines?: string } }>('/api/servers/:id/logs', async (req) => {
    requireRole(req, 'admin');
    const s = serverOr404(req.params.id);
    if (!s.keyInstalled) throw new HttpError(409, 'Set the server up first');
    return { text: await readLogs(s, req.query.service ?? 'partyrtc', Number(req.query.lines) || 300) };
  });

  app.post<{ Params: { id: string } }>('/api/servers/:id/reveal', async (req) => {
    const p = requireRole(req, 'admin');
    const s = serverOr404(req.params.id);
    const secrets = serverSecrets(s.id);
    if (!secrets) throw new HttpError(404, 'No secrets yet');
    audit(actorOf(req), 'server.reveal', s.name);
    return p.user.role === 'owner' ? secrets : { adminPassword: secrets.adminPassword };
  });

  app.post<{ Params: { id: string } }>('/api/servers/:id/sync-momoin', async (req) => {
    requireRole(req, 'admin');
    const s = serverOr404(req.params.id);
    if (!momoin.configured()) throw new HttpError(409, 'Set the Momoin link in Settings first');
    const secrets = serverSecrets(s.id);
    if (!secrets || s.status !== 'ready') throw new HttpError(409, 'Set the server up first');
    await momoin.upsert(s, secrets);
    updateServer(s.id, { momoinSyncedAt: Date.now() });
    return { ok: true };
  });

  app.delete<{ Params: { id: string } }>('/api/servers/:id', async (req) => {
    requireRole(req, 'admin');
    const s = serverOr404(req.params.id);
    const b = z.object({ stopStack: z.boolean().default(false), force: z.boolean().default(false) }).parse(req.body ?? {});
    const running = activeJobFor(s.id);
    if (running && !b.force) throw new HttpError(409, `Busy with job #${running.id}`);
    if (running) cancelJob(running.id);
    audit(actorOf(req), 'server.remove', s.name, b);
    return { jobId: enqueue('remove', { serverId: s.id, payload: b, createdBy: actorOf(req).name }).id };
  });

  app.get<{ Params: { id: string }; Querystring: { range?: string } }>('/api/servers/:id/metrics', async (req) => {
    requireRole(req, 'viewer');
    return { points: metricsSeries(id(req.params.id), RANGES[req.query.range ?? '24h'] ?? RANGES['24h']!) };
  });

  app.get<{ Querystring: { country?: string; app?: string } }>('/api/placement/simulate', async (req) => {
    requireRole(req, 'viewer');
    const a = req.query.app ? getApp(Number(req.query.app)) : undefined;
    const r = pickServer(req.query.country ?? null, { allowed: a?.limits.serverIds });
    return r ? { server: publicServer(r.server), why: r.why } : { server: null, why: 'No server can take a live right now' };
  });

  // ── rooms ────────────────────────────────────────────────
  app.get<{ Querystring: { server?: string; app?: string } }>('/api/rooms', async (req) => {
    requireRole(req, 'viewer');
    const rows = listOpenRooms({ serverId: req.query.server ? Number(req.query.server) : undefined, appId: req.query.app ? Number(req.query.app) : undefined, limit: 2000 });
    return { rooms: rows.map((r) => publicRoom(r, r.app_id ? getApp(r.app_id) ?? null : null)) };
  });

  function roomFor(rid: string) {
    const row = openRoom(rid);
    if (!row?.server_id) throw new HttpError(404, 'This live has ended');
    return { row, server: mustServer(row.server_id) };
  }

  app.get<{ Params: { rid: string } }>('/api/rooms/:rid', async (req) => {
    requireRole(req, 'viewer');
    const { row, server } = roomFor(req.params.rid);
    const live = await serverCall<Record<string, unknown>>(server, 'GET', `/v1/rooms/${encodeURIComponent(row.id)}`).catch((e: Error) => ({ error: e.message }));
    return { room: publicRoom(row, row.app_id ? getApp(row.app_id) ?? null : null), live, dashboardUrl: `https://${server.domain}/dashboard/#/rooms/${encodeURIComponent(row.id)}` };
  });

  app.post<{ Params: { rid: string; action: string } }>('/api/rooms/:rid/:action', async (req) => {
    requireRole(req, 'admin');
    const { row, server } = roomFor(req.params.rid);
    const path = `/v1/rooms/${encodeURIComponent(row.id)}`;
    if (req.params.action === 'kick') {
      const b = z.object({ peerId: z.string().min(1), ban: z.boolean().default(false) }).parse(req.body);
      await serverCall(server, 'POST', `${path}/kick`, b);
    } else if (req.params.action === 'mute') {
      const b = z.object({ peerId: z.string().min(1), muted: z.boolean().default(true) }).parse(req.body);
      await serverCall(server, 'POST', `${path}/mute`, b);
    } else if (req.params.action === 'broadcast') {
      const b = z.object({ type: z.string().min(1).max(32), data: z.unknown() }).parse(req.body);
      await serverCall(server, 'POST', `${path}/broadcast`, b);
    } else if (req.params.action === 'close') {
      await serverCall(server, 'POST', `${path}/close`).catch((e: unknown) => {
        if (!(e instanceof ApiError && e.status === 404)) throw e;
      });
      closeRoomRow(row.id, 'closed_by_admin');
    } else throw new HttpError(404, 'Unknown action');
    audit(actorOf(req), `room.${req.params.action}`, row.id, req.body as Record<string, unknown>);
    return { ok: true };
  });

  // ── releases ─────────────────────────────────────────────
  app.get('/api/releases', async (req) => {
    requireRole(req, 'viewer', { tokenScope: 'release' });
    const servers = listServers();
    return {
      releases: listReleases().map((r) => ({ ...r, servers: servers.filter((s) => s.releaseId === r.id).map((s) => s.name) })),
      sourceDir: config.sourceDir || null,
      git: { url: publicSettings().gitUrl?.value || null, branch: publicSettings().gitBranch?.value || 'main', autoDeploy: publicSettings().autoDeploy?.value === 'true' },
    };
  });

  app.post('/api/releases/folder', async (req) => {
    requireRole(req, 'admin');
    const b = z.object({ notes: z.string().max(500).optional() }).parse(req.body ?? {});
    const r = await releaseFromFolder(config.sourceDir, actorOf(req).name, b.notes);
    audit(actorOf(req), 'release.create', r.id, { source: 'folder' });
    return { release: r };
  });

  app.post('/api/releases/git', async (req) => {
    requireRole(req, 'admin');
    const r = await releaseFromGit(actorOf(req).name);
    audit(actorOf(req), 'release.create', r.id, { source: 'git', commit: r.commitSha });
    return { release: r };
  });

  app.get('/api/releases/git-head', async (req) => {
    requireRole(req, 'viewer');
    return gitHead();
  });

  app.post<{ Querystring: { notes?: string; commit?: string; ref?: string } }>('/api/releases/upload', async (req) => {
    requireRole(req, 'admin', { tokenScope: 'release' });
    const r = await releaseFromUpload(req.body as Readable, { createdBy: actorOf(req).name, notes: req.query.notes?.slice(0, 500), commitSha: req.query.commit?.slice(0, 64), ref: req.query.ref?.slice(0, 100) });
    audit(actorOf(req), 'release.create', r.id, { source: 'upload' });
    return { release: r };
  });

  app.post<{ Params: { rid: string } }>('/api/releases/:rid/rollout', async (req) => {
    requireRole(req, 'admin', { tokenScope: 'release' });
    const r = getRelease(req.params.rid);
    if (!r) throw new HttpError(404, 'Release not found');
    const b = z.object({ serverIds: z.array(z.number().int()).optional(), force: z.boolean().default(false), drainTimeoutSec: z.number().int().min(0).max(21600).optional(), continueOnError: z.boolean().default(false) }).parse(req.body ?? {});
    const running = one<{ id: number }>("SELECT id FROM jobs WHERE kind = 'rollout' AND status IN ('queued','running')");
    if (running) throw new HttpError(409, `Another rollout is running (job #${running.id})`);
    audit(actorOf(req), 'release.rollout', r.id, b);
    return { jobId: enqueue('rollout', { payload: { releaseId: r.id, ...b }, createdBy: actorOf(req).name }).id };
  });

  app.delete<{ Params: { rid: string } }>('/api/releases/:rid', async (req) => {
    requireRole(req, 'admin');
    deleteRelease(req.params.rid);
    audit(actorOf(req), 'release.delete', req.params.rid);
    return { ok: true };
  });

  // ── jobs ─────────────────────────────────────────────────
  app.get<{ Querystring: { server?: string; limit?: string } }>('/api/jobs', async (req) => {
    requireRole(req, 'viewer', { tokenScope: 'release' });
    const limit = Math.min(Number(req.query.limit) || 100, 500);
    const rows = req.query.server
      ? all<JobRow>('SELECT * FROM jobs WHERE server_id = ? ORDER BY id DESC LIMIT ?', Number(req.query.server), limit)
      : all<JobRow>('SELECT * FROM jobs ORDER BY id DESC LIMIT ?', limit);
    return { jobs: rows.map(jobView) };
  });

  app.get<{ Params: { jid: string }; Querystring: { after?: string } }>('/api/jobs/:jid', async (req) => {
    requireRole(req, 'viewer', { tokenScope: 'release' });
    const j = getJob(id(req.params.jid));
    if (!j) throw new HttpError(404, 'Job not found');
    return { job: jobView(j), logs: jobLogs(j.id, Number(req.query.after) || 0) };
  });

  app.post<{ Params: { jid: string } }>('/api/jobs/:jid/cancel', async (req) => {
    requireRole(req, 'admin');
    const ok = cancelJob(id(req.params.jid));
    if (!ok) throw new HttpError(409, 'This job is not running');
    audit(actorOf(req), 'job.cancel', req.params.jid);
    return { ok };
  });

  // ── apps & keys ──────────────────────────────────────────
  app.get('/api/apps', async (req) => {
    requireRole(req, 'viewer');
    return {
      apps: listApps().map((a) => ({
        ...a,
        keys: listKeys(a.id),
        rooms: one<{ n: number }>('SELECT COUNT(*) n FROM rooms WHERE closed_at IS NULL AND app_id = ?', a.id)!.n,
        webhookFailures: one<{ n: number }>("SELECT COUNT(*) n FROM webhook_deliveries WHERE app_id = ? AND (status = 'failed' OR (status = 'pending' AND attempts > 0))", a.id)!.n,
      })),
    };
  });

  app.post('/api/apps', async (req) => {
    requireRole(req, 'admin');
    const b = z.object({ name: NAME }).parse(req.body);
    if (listApps().some((a) => a.name.toLowerCase() === b.name.toLowerCase())) throw new HttpError(409, 'An app with this name exists');
    const { app: a, webhookSecret } = createApp(b.name);
    const { key } = createKey(a.id, 'first key');
    audit(actorOf(req), 'app.create', a.name);
    return { app: a, key, webhookSecret };
  });

  const AppPatch = z.object({
    name: NAME.optional(),
    webhookUrl: z.union([z.string().url().startsWith('https://'), z.literal(''), z.null()]).optional(),
    enabled: z.boolean().optional(),
    limits: z.object({ maxRooms: z.number().int().min(0).optional(), serverIds: z.array(z.number().int()).optional(), ratePerSec: z.number().int().min(1).max(5000).optional() }).optional(),
  });

  app.patch<{ Params: { aid: string } }>('/api/apps/:aid', async (req) => {
    requireRole(req, 'admin');
    const a = getApp(id(req.params.aid));
    if (!a) throw new HttpError(404, 'App not found');
    const b = AppPatch.parse(req.body);
    audit(actorOf(req), 'app.edit', a.name, b);
    return { app: updateApp(a.id, b) };
  });

  app.delete<{ Params: { aid: string } }>('/api/apps/:aid', async (req) => {
    requireRole(req, 'owner');
    const a = getApp(id(req.params.aid));
    if (!a) throw new HttpError(404, 'App not found');
    deleteApp(a.id);
    audit(actorOf(req), 'app.delete', a.name);
    return { ok: true };
  });

  app.post<{ Params: { aid: string } }>('/api/apps/:aid/keys', async (req) => {
    requireRole(req, 'admin');
    const a = getApp(id(req.params.aid));
    if (!a) throw new HttpError(404, 'App not found');
    const b = z.object({ name: z.string().trim().min(1).max(40) }).parse(req.body);
    const { key, info } = createKey(a.id, b.name);
    audit(actorOf(req), 'app.key.create', a.name, { key: info.prefix });
    return { key, info };
  });

  app.delete<{ Params: { aid: string; kid: string } }>('/api/apps/:aid/keys/:kid', async (req) => {
    requireRole(req, 'admin');
    revokeKey(id(req.params.aid), id(req.params.kid));
    audit(actorOf(req), 'app.key.revoke', req.params.aid, { keyId: req.params.kid });
    return { ok: true };
  });

  app.post<{ Params: { aid: string } }>('/api/apps/:aid/webhook-secret', async (req) => {
    requireRole(req, 'admin');
    const a = getApp(id(req.params.aid));
    if (!a) throw new HttpError(404, 'App not found');
    const reveal = z.object({ rotate: z.boolean().default(false) }).parse(req.body ?? {});
    audit(actorOf(req), reveal.rotate ? 'app.webhook.rotate' : 'app.webhook.reveal', a.name);
    return { webhookSecret: reveal.rotate ? rotateWebhookSecret(a.id) : appWebhookSecret(a.id) };
  });

  app.get<{ Params: { aid: string } }>('/api/apps/:aid/deliveries', async (req) => {
    requireRole(req, 'viewer');
    return { deliveries: all('SELECT id, event_id eventId, type, status, attempts, last_error lastError, created_at createdAt, delivered_at deliveredAt FROM webhook_deliveries WHERE app_id = ? ORDER BY id DESC LIMIT 100', id(req.params.aid)) };
  });

  app.get<{ Querystring: { days?: string } }>('/api/usage', async (req) => {
    requireRole(req, 'viewer');
    const since = new Date(Date.now() - (Math.min(Number(req.query.days) || 30, 365)) * 86_400_000).toISOString().slice(0, 10);
    return { days: all('SELECT u.app_id appId, a.name app, day, rooms, joins, peak_peers peakPeers, ROUND(room_minutes) roomMinutes FROM usage_daily u LEFT JOIN apps a ON a.id = u.app_id WHERE day >= ? ORDER BY day', since) };
  });

  // ── settings ─────────────────────────────────────────────
  app.get('/api/settings', async (req) => {
    requireRole(req, 'admin');
    return { settings: publicSettings(), sshPublicKey: fleetKey().publicKey, publicUrl: config.publicUrl, sourceDir: config.sourceDir || null };
  });

  app.put('/api/settings', async (req) => {
    requireRole(req, 'owner');
    const b = z.record(z.string(), z.string().max(20_000)).parse(req.body);
    for (const [k, v] of Object.entries(b)) {
      if (!(k in SETTINGS)) throw new HttpError(400, `Unknown setting ${k}`);
      if (k === 'regionGroups' && v) {
        const parsed = z.record(z.string(), z.array(COUNTRY)).safeParse(JSON.parse(v));
        if (!parsed.success) throw new HttpError(400, 'Region groups must be JSON like {"South Asia": ["IN","BD"]}');
      }
      if (k === 'defaultEnv' && v) {
        const lines = Object.fromEntries(v.split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#')).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
        const problem = validateEnvOverrides(lines);
        if (problem) throw new HttpError(400, problem);
      }
      if (k === 'momoinUrl' && v && !/^https?:\/\//.test(v)) throw new HttpError(400, 'Momoin URL must start with https://');
      setSetting(k as SettingKey, v.trim());
    }
    audit(actorOf(req), 'settings.update', null, { keys: Object.keys(b) });
    return { settings: publicSettings() };
  });

  app.post<{ Params: { what: string } }>('/api/settings/test/:what', async (req) => {
    requireRole(req, 'admin');
    if (req.params.what === 'alert') {
      await notify(`🔔 Test alert from PartyRTC Cloud (${actorOf(req).name})`);
      return { ok: true, message: 'Sent. Check Telegram / your webhook.' };
    }
    if (req.params.what === 'momoin') {
      if (!momoin.configured()) throw new HttpError(409, 'Set the Momoin URL and token first');
      await momoin.call('GET', { id: 0 });
      return { ok: true, message: 'Momoin accepted the token' };
    }
    if (req.params.what === 'cloudflare') {
      if (!cloudflare.configured()) throw new HttpError(409, 'Set the Cloudflare token and zone first');
      await cloudflare.api(`/zones?name=${encodeURIComponent(publicSettings().cloudflareZone!.value)}`);
      return { ok: true, message: 'Cloudflare token works for this zone' };
    }
    if (req.params.what === 'git') {
      const h = await gitHead();
      return { ok: true, message: `${h.branch} is at ${h.sha.slice(0, 7)}: ${h.subject}` };
    }
    throw new HttpError(404, 'Unknown test');
  });

  // ── team ─────────────────────────────────────────────────
  app.get('/api/users', async (req) => {
    requireRole(req, 'owner');
    return { users: all<UserRow>('SELECT * FROM users ORDER BY id').map(publicUser) };
  });

  app.post('/api/users', async (req) => {
    requireRole(req, 'owner');
    const b = z.object({ email: z.string().email(), name: z.string().trim().min(1).max(60), role: z.enum(['owner', 'admin', 'viewer']), password: z.string() }).parse(req.body);
    const problem = passwordProblem(b.password);
    if (problem) throw new HttpError(400, problem);
    if (one('SELECT id FROM users WHERE email = ?', b.email)) throw new HttpError(409, 'This email already has an account');
    run('INSERT INTO users (email, name, password_hash, role, created_at) VALUES (?, ?, ?, ?, ?)', b.email, b.name, hashPassword(b.password), b.role, Date.now());
    audit(actorOf(req), 'user.create', b.email, { role: b.role });
    return { ok: true };
  });

  app.patch<{ Params: { uid: string } }>('/api/users/:uid', async (req) => {
    const p = requireRole(req, 'owner');
    const uid = id(req.params.uid);
    const b = z.object({ role: z.enum(['owner', 'admin', 'viewer']).optional(), disabled: z.boolean().optional(), password: z.string().optional(), resetTotp: z.boolean().optional() }).parse(req.body);
    if (uid === p.user.id && (b.role && b.role !== 'owner' || b.disabled)) throw new HttpError(400, 'You cannot demote or disable yourself');
    if (b.role) run('UPDATE users SET role = ? WHERE id = ?', b.role, uid);
    if (b.disabled !== undefined) {
      run('UPDATE users SET disabled = ? WHERE id = ?', b.disabled ? 1 : 0, uid);
      if (b.disabled) run('DELETE FROM sessions WHERE user_id = ?', uid);
    }
    if (b.password) {
      const problem = passwordProblem(b.password);
      if (problem) throw new HttpError(400, problem);
      run('UPDATE users SET password_hash = ?, failed_logins = 0, locked_until = NULL WHERE id = ?', hashPassword(b.password), uid);
      run('DELETE FROM sessions WHERE user_id = ?', uid);
    }
    if (b.resetTotp) run('UPDATE users SET totp_enabled = 0, totp_secret = NULL WHERE id = ?', uid);
    audit(actorOf(req), 'user.edit', String(uid), { ...b, password: b.password ? '(changed)' : undefined });
    return { ok: true };
  });

  app.get('/api/tokens', async (req) => {
    const p = requireRole(req, 'admin');
    return { tokens: all('SELECT id, name, prefix, scope, created_at createdAt, last_used_at lastUsedAt FROM api_tokens WHERE user_id = ? ORDER BY id DESC', p.user.id) };
  });

  app.post('/api/tokens', async (req) => {
    const p = requireRole(req, 'admin');
    const b = z.object({ name: z.string().trim().min(1).max(40), scope: z.enum(['release', 'admin']).default('release') }).parse(req.body);
    const token = `flt_${randomToken(30)}`;
    run('INSERT INTO api_tokens (user_id, name, token_hash, prefix, scope, created_at) VALUES (?, ?, ?, ?, ?, ?)', p.user.id, b.name, sha256(token), token.slice(0, 10), b.scope, Date.now());
    audit(actorOf(req), 'token.create', b.name, { scope: b.scope });
    return { token };
  });

  app.delete<{ Params: { tid: string } }>('/api/tokens/:tid', async (req) => {
    const p = requireRole(req, 'admin');
    run('DELETE FROM api_tokens WHERE id = ? AND user_id = ?', id(req.params.tid), p.user.id);
    return { ok: true };
  });

  app.get<{ Querystring: { before?: string; limit?: string } }>('/api/audit', async (req) => {
    requireRole(req, 'admin');
    const before = Number(req.query.before) || Number.MAX_SAFE_INTEGER;
    return { entries: all('SELECT id, ts, actor, action, target, detail, ip FROM audit WHERE id < ? ORDER BY id DESC LIMIT ?', before, Math.min(Number(req.query.limit) || 100, 500)) };
  });

  // ── live updates (SSE) ───────────────────────────────────
  app.get<{ Querystring: { job?: string } }>('/api/events', async (req, reply) => {
    requireRole(req, 'viewer', { tokenScope: 'release' });
    streamEvents(req, reply, req.query.job ? Number(req.query.job) : null);
  });
}

function streamEvents(req: FastifyRequest, reply: FastifyReply, jobId: number | null): void {
  reply.hijack();
  const res = reply.raw;
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache, no-transform', connection: 'keep-alive', 'x-accel-buffering': 'no' });
  res.write('retry: 3000\n\n');
  const send = (e: BusEvent) => {
    if (e.type === 'log' && e.jobId !== jobId) return;
    res.write(`event: ${e.type}\ndata: ${JSON.stringify(e.type === 'job' ? jobView(e.job) : e.type === 'log' ? { jobId: e.jobId, ts: e.ts, level: e.level, line: e.line } : e.type === 'server' ? e.server : { id: e.id })}\n\n`);
  };
  bus.on('event', send);
  const ping = setInterval(() => res.write(': ping\n\n'), 20_000);
  req.raw.on('close', () => {
    clearInterval(ping);
    bus.off('event', send);
  });
}
