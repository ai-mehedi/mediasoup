import { isIP } from 'node:net';
import { cloudflare, fetchLoad, momoin, notify, resolvesTo } from './integrations.js';
import { registerJob, sleep, type JobContext } from './jobs.js';
import { getRelease, latestRelease, type Release } from './releases.js';
import {
  acmeEmail, activateRelease, buildRelease, checkRequirements, composeLogs, connect, defaultEnv, detectExisting, disablePasswordLogin,
  ensureDocker, gatherFacts, installAccess, newSecrets, parseEnv, panelWebhookUrl, pickRtcPort, pruneReleases, reloadTurnCert, renderEnv, ROOT, secretsFromEnv,
  stageRelease, toLog, tuneSystem, waitHealthy, writeEnv,
} from './remote.js';
import type { Ssh } from './ssh.js';
import {
  deleteServer, getSetting, listServers, mustServer, saveServerSecrets, serverSecrets, updateServer, type Server, type ServerSecrets,
} from './store.js';

const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));

function needSecrets(server: Server): ServerSecrets {
  const s = serverSecrets(server.id);
  if (!s) throw new Error('This server has no secrets yet: run Setup first');
  return s;
}

function redactSecrets(ctx: JobContext, s: ServerSecrets): void {
  ctx.redact(s.jwtSecret);
  ctx.redact(s.apiKey);
  ctx.redact(s.adminPassword);
  ctx.redact(s.turnSecret);
  ctx.redact(s.webhookSecret);
}

async function withSsh<T>(server: Server, ctx: JobContext, fn: (ssh: Ssh) => Promise<T>): Promise<T> {
  const ssh = await connect(server, ctx);
  try {
    return await fn(ssh);
  } finally {
    ssh.close();
  }
}

/** Drain in the panel and in Momoin (no new lives go there). */
export async function setDraining(server: Server, draining: boolean, ctx?: JobContext): Promise<Server> {
  const s = updateServer(server.id, { draining });
  try {
    await momoin.setState(s, { draining });
  } catch (e) {
    const msg = `Could not tell Momoin (draining=${draining}): ${errMsg(e)}`;
    if (ctx) ctx.log(msg, 'warn');
    else throw new Error(msg);
  }
  return s;
}

/** Waits until no room is left on the server, or the time is up. */
async function waitDrained(server: Server, secrets: ServerSecrets, ctx: JobContext, timeoutSec: number): Promise<void> {
  if (timeoutSec <= 0) {
    ctx.log('Not waiting for lives to end (restart now)', 'warn');
    return;
  }
  const until = Date.now() + timeoutSec * 1000;
  let lastLog = 0;
  while (Date.now() < until) {
    let rooms = 0;
    let peers = 0;
    try {
      ({ rooms, peers } = (await fetchLoad(server, secrets.apiKey)).load);
    } catch {
      ctx.log('Server not answering: no need to wait for lives', 'warn');
      return;
    }
    if (rooms === 0) {
      ctx.log('No lives left on the server');
      return;
    }
    if (Date.now() - lastLog > 30_000) {
      lastLog = Date.now();
      ctx.log(`${rooms} lives (${peers} people) still on this server; new lives go elsewhere. Waiting up to ${Math.ceil((until - Date.now()) / 60_000)} min`);
    }
    await sleep(10_000, ctx.signal);
  }
  ctx.log('Wait time over: restarting now. People in the remaining lives reconnect by themselves.', 'warn');
}

function drainTimeout(payload: Record<string, unknown>): number {
  const v = payload.drainTimeoutSec ?? getSetting('drainTimeoutSec');
  const n = Number(v === '' || v === undefined ? 600 : v);
  return Number.isFinite(n) ? Math.min(Math.max(n, 0), 6 * 3600) : 600;
}

// ── setup (provision) ────────────────────────────────────────

async function ensureDns(server: Server, ip: string, ctx: JobContext): Promise<void> {
  const domain = server.domain!;
  if (cloudflare.configured() && cloudflare.covers(domain)) {
    const r = await cloudflare.upsertA(domain, ip);
    ctx.log(`Cloudflare DNS ${domain} → ${ip}: ${r}`);
  }
  const until = Date.now() + 15 * 60_000;
  let told = 0;
  while (Date.now() < until) {
    const ips = await resolvesTo(domain);
    if (ips.includes(ip)) {
      ctx.log(`${domain} points to ${ip}`);
      return;
    }
    if (Date.now() - told > 60_000) {
      told = Date.now();
      ctx.log(`${domain} points to ${ips.join(', ') || 'nothing'}, waiting for ${ip}. Add a DNS A record ${domain} → ${ip} (Cloudflare: DNS only, grey cloud).`, 'warn');
    }
    await sleep(10_000, ctx.signal);
  }
  throw new Error(`${domain} does not point to ${ip}. Fix the DNS A record and run Setup again.`);
}

function autoDomain(server: Server): string | null {
  const zone = getSetting('cloudflareZone');
  if (!cloudflare.configured() || !zone) return null;
  const slug = server.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || `server-${server.id}`;
  return `rtc-${slug}.${zone}`;
}

registerJob('provision', async (ctx) => {
  let server = mustServer(ctx.serverId!);
  updateServer(server.id, { status: 'provisioning', lastError: null });
  try {
    const email = acmeEmail();
    const releaseId = (ctx.payload.releaseId as string | undefined) ?? server.releaseId ?? latestRelease()?.id;
    const release = releaseId ? getRelease(releaseId) : undefined;
    if (!release) throw new Error('No release yet: open Releases and create one first');
    const password = ctx.ephemeral.password;

    ctx.step('Connect');
    if (!server.keyInstalled && !password) {
      // No password: works when the panel's public key was already put on the server by hand
      // (Settings shows it) and the login user may sudo without a password.
      try {
        const probe = await connect({ ...server, keyInstalled: true }, ctx);
        try {
          await probe.script('true', { label: 'Check root access' });
        } finally {
          probe.close();
        }
      } catch (e) {
        throw new Error(`The SSH password is needed for the first setup (the panel key does not work yet: ${(e as Error).message})`);
      }
      server = updateServer(server.id, { keyInstalled: true });
      ctx.log('The panel key was already installed: no password needed');
    }
    let ssh = await connect(server, ctx, password);
    try {
      if (!server.keyInstalled) {
        ctx.step('Install panel access');
        await installAccess(ssh, server, ctx, password!);
        ssh.close();
        server = updateServer(server.id, { keyInstalled: true });
        ssh = await connect(server, ctx);
        await ssh.script('true', { label: 'Check root access' });
        ctx.log('Key login and root access work');
      }
      if (ctx.payload.disablePasswordLogin) await disablePasswordLogin(ssh, ctx);

      ctx.step('Check server');
      const facts = await gatherFacts(ssh, ctx);
      const problems = checkRequirements(facts);
      if (problems.length) throw new Error(problems.join('; '));
      const publicIp = facts.publicIp ?? (isIP(server.host) ? server.host : (await resolvesTo(server.host))[0]);
      if (!publicIp) throw new Error('Could not find the public IP of the server');

      const existing = await detectExisting(ssh, ctx);
      if (existing?.project) server = updateServer(server.id, { composeProject: existing.project });
      const found = serverSecrets(server.id) ?? (existing ? secretsFromEnv(existing.env) : null) ?? newSecrets();
      const secrets = { ...found, webhookSecret: found.webhookSecret ?? newSecrets().webhookSecret };
      saveServerSecrets(server.id, secrets);
      redactSecrets(ctx, secrets);

      const domain = server.domain || existing?.env.DOMAIN || autoDomain(server);
      if (!domain) throw new Error('Give the server a domain (e.g. rtc-in.momoin.app), or connect Cloudflare in Settings to name it automatically');
      server = updateServer(server.id, { domain: domain.toLowerCase() });

      ctx.step('DNS');
      await ensureDns(server, publicIp, ctx);

      ctx.step('Docker');
      const docker = await ensureDocker(ssh, ctx);
      ctx.log(`Docker ${docker}`);

      ctx.step(`Upload release ${release.version} (${release.id})`);
      await stageRelease(ssh, release, ctx);

      ctx.step('Build (first time takes a few minutes)');
      await buildRelease(ssh, release.id, ctx);

      ctx.step('Configure');
      const env = existing?.env ?? {};
      const workers = Number(server.envOverrides.NUM_WORKERS ?? env.NUM_WORKERS ?? facts.cores ?? 1);
      const rtcPort = env.RTC_PORT ? Number(env.RTC_PORT) : await pickRtcPort(ssh, workers, 40000, ctx);
      await writeEnv(ssh, renderEnv({ server, secrets, publicIp, privateIp: facts.privateIp, rtcPort, acmeEmail: email, existing: env, defaults: defaultEnv(), webhookUrl: panelWebhookUrl(server.id) }));
      ctx.log(`Settings written (${ROOT}/shared/.env): media ports ${rtcPort}-${rtcPort + workers - 1}, ${workers} workers`);

      ctx.step('Start');
      const previous = server.releaseId && server.releaseId !== release.id ? server.releaseId : server.previousReleaseId;
      await activateRelease(ssh, server, release.id, ctx);
      await tuneSystem(ssh, server, rtcPort, workers, ctx);
      if (existing?.dir && existing.dir !== ROOT) ctx.log(`The old folder ${existing.dir} is no longer used. You can delete it later.`);

      ctx.step('Health check');
      await waitHealthy(ssh, server, secrets, ctx, 6 * 60_000);
      await reloadTurnCert(ssh, server, ctx);
      await pruneReleases(ssh, [release.id, previous ?? ''], ctx);

      server = updateServer(server.id, {
        status: 'ready', health: 'up', lastError: null, releaseId: release.id, previousReleaseId: previous ?? null, failCount: 0,
        facts: { os: facts.os, arch: facts.arch, cores: facts.cores, ramMb: facts.ramMb, diskFreeMb: facts.diskFreeMb, docker, publicIp, rtcPort, workers },
      });

      ctx.step('Add to Momoin');
      if (momoin.configured()) {
        await momoin.upsert(server, secrets);
        updateServer(server.id, { momoinSyncedAt: Date.now() });
        ctx.log('Momoin backend now places lives on this server');
      } else {
        ctx.log('Momoin link not set in Settings: the server runs, but Momoin does not use it yet', 'warn');
      }
      ctx.log(`Ready: https://${server.domain} (dashboard https://${server.domain}/dashboard/)`);
      void notify(`✅ ${server.name} (${server.domain}) is ready`);
    } finally {
      ssh.close();
    }
  } catch (e) {
    updateServer(server.id, { status: 'error', lastError: errMsg(e) });
    throw e;
  }
});

// ── release rollout ──────────────────────────────────────────

interface RolloutResult {
  serverId: number;
  name: string;
  status: 'updated' | 'skipped' | 'failed' | 'rolled back';
  detail?: string;
}

async function deployOne(ctx: JobContext, serverId: number, release: Release, opts: { force: boolean; drainSec: number }): Promise<RolloutResult> {
  let server = mustServer(serverId);
  const tag = `[${server.name}]`;
  if (server.releaseId === release.id && !opts.force) {
    ctx.log(`${tag} already runs ${release.id}`);
    return { serverId, name: server.name, status: 'skipped', detail: 'already on this release' };
  }
  const secrets = needSecrets(server);
  redactSecrets(ctx, secrets);
  return withSsh(server, ctx, async (ssh) => {
    ctx.step(`${tag} upload and build`);
    await stageRelease(ssh, release, ctx);
    await buildRelease(ssh, release.id, ctx);

    const wasDraining = server.draining;
    if (!wasDraining) server = await setDraining(server, true, ctx);
    try {
      ctx.step(`${tag} wait for lives to end`);
      await waitDrained(server, secrets, ctx, opts.drainSec);

      ctx.step(`${tag} switch to ${release.id}`);
      const previous = server.releaseId;
      try {
        await activateRelease(ssh, server, release.id, ctx);
        await waitHealthy(ssh, server, secrets, ctx, 150_000);
      } catch (e) {
        if (!previous) throw e;
        ctx.log(`${tag} new release failed: ${errMsg(e)}. Rolling back to ${previous}`, 'error');
        await activateRelease(ssh, server, previous, ctx);
        await waitHealthy(ssh, server, secrets, ctx, 150_000);
        updateServer(server.id, { lastError: `Release ${release.id} failed and was rolled back: ${errMsg(e)}` });
        void notify(`⚠️ ${server.name}: release ${release.id} failed, rolled back to ${previous}`);
        return { serverId, name: server.name, status: 'rolled back', detail: errMsg(e) };
      }
      server = updateServer(server.id, { releaseId: release.id, previousReleaseId: previous, lastError: null, status: 'ready' });
      await pruneReleases(ssh, [release.id, previous ?? ''], ctx);
      ctx.log(`${tag} now runs ${release.version} (${release.id})`);
      return { serverId, name: server.name, status: 'updated' };
    } finally {
      if (!wasDraining) await setDraining(mustServer(serverId), false, ctx);
    }
  });
}

registerJob('rollout', async (ctx) => {
  const release = getRelease(String(ctx.payload.releaseId));
  if (!release) throw new Error('Release not found');
  const ids = Array.isArray(ctx.payload.serverIds) ? (ctx.payload.serverIds as number[]) : null;
  const targets = (ids ? ids.map((id) => mustServer(id)) : listServers()).filter((s) => s.status === 'ready' || (ids && s.status === 'error' && s.releaseId));
  if (!targets.length) throw new Error('No ready servers to update');
  const opts = { force: !!ctx.payload.force, drainSec: drainTimeout(ctx.payload) };
  const continueOnError = !!ctx.payload.continueOnError;
  ctx.log(`Rolling out ${release.version} (${release.id}) to ${targets.length} server(s), one at a time`);
  const results: RolloutResult[] = [];
  for (const t of targets) {
    const releaseLock = await ctx.acquireServer(t.id);
    try {
      const r = await deployOne(ctx, t.id, release, opts);
      results.push(r);
      ctx.setResult(results);
      if (r.status === 'rolled back' && !continueOnError) {
        throw new Error(`Stopped: ${t.name} could not run the new release and went back to the old one. Other servers were not changed.`);
      }
    } catch (e) {
      if (!results.some((r) => r.serverId === t.id)) results.push({ serverId: t.id, name: t.name, status: 'failed', detail: errMsg(e) });
      ctx.setResult(results);
      if (!continueOnError) throw e;
      ctx.log(`[${t.name}] failed: ${errMsg(e)}. Continuing with the next server.`, 'error');
    } finally {
      releaseLock();
    }
  }
  const failed = results.filter((r) => r.status === 'failed' || r.status === 'rolled back');
  void notify(failed.length ? `⚠️ Release ${release.id}: ${failed.length} of ${results.length} servers failed` : `🚀 Release ${release.id} is live on ${results.filter((r) => r.status === 'updated').length} server(s)`);
  if (failed.length) throw new Error(`${failed.length} server(s) failed: ${failed.map((f) => f.name).join(', ')}`);
});

// ── settings change (.env) ───────────────────────────────────

async function applyEnv(ctx: JobContext, server: Server, ssh: Ssh, secrets: ServerSecrets): Promise<void> {
  const { stdout } = await ssh.script(`cat ${ROOT}/shared/.env`, { label: 'Read settings' });
  const env = parseEnv(stdout);
  const publicIp = server.facts.publicIp ?? env.ANNOUNCED_ADDRESS ?? server.host;
  const rtcPort = Number(env.RTC_PORT || server.facts.rtcPort || 40000);
  const privateIp = env.TURN_EXTERNAL_IP?.includes('/') ? env.TURN_EXTERNAL_IP.split('/')[1]! : null;
  const managedDefaults = defaultEnv();
  // Keys the panel once set as overrides but the user removed: fall back to defaults.
  const base = Object.fromEntries(Object.entries(env).filter(([k]) => !(k in managedDefaults)));
  await writeEnv(ssh, renderEnv({ server, secrets, publicIp, privateIp, rtcPort, acmeEmail: acmeEmail(), existing: base, defaults: managedDefaults, webhookUrl: panelWebhookUrl(server.id) }));
  await ssh.script(`cd ${ROOT}/current && docker compose -p ${server.composeProject} up -d --no-build --force-recreate partyrtc`, { label: 'Restart with new settings', onLine: toLog(ctx) });
  await waitHealthy(ssh, server, secrets, ctx, 150_000);
}

async function drained<T>(ctx: JobContext, server: Server, fn: () => Promise<T>): Promise<T> {
  const secrets = needSecrets(server);
  const wasDraining = server.draining;
  if (!wasDraining) server = await setDraining(server, true, ctx);
  try {
    ctx.step('Wait for lives to end');
    await waitDrained(server, secrets, ctx, drainTimeout(ctx.payload));
    return await fn();
  } finally {
    if (!wasDraining) await setDraining(mustServer(server.id), false, ctx);
  }
}

registerJob('configure', async (ctx) => {
  const server = mustServer(ctx.serverId!);
  const secrets = needSecrets(server);
  redactSecrets(ctx, secrets);
  await withSsh(server, ctx, (ssh) =>
    drained(ctx, server, async () => {
      ctx.step('Apply settings');
      await applyEnv(ctx, mustServer(server.id), ssh, secrets);
      ctx.log('New settings are live');
    }),
  );
});

registerJob('rotateSecrets', async (ctx) => {
  const server = mustServer(ctx.serverId!);
  const old = needSecrets(server);
  redactSecrets(ctx, old);
  const fresh: ServerSecrets = { ...newSecrets() };
  redactSecrets(ctx, fresh);
  await withSsh(server, ctx, (ssh) =>
    drained(ctx, server, async () => {
      ctx.step('Write new secrets');
      saveServerSecrets(server.id, fresh);
      try {
        await applyEnv(ctx, mustServer(server.id), ssh, fresh);
      } catch (e) {
        saveServerSecrets(server.id, old);
        ctx.log('Putting the old secrets back', 'warn');
        await applyEnv(ctx, mustServer(server.id), ssh, old).catch(() => undefined);
        throw e;
      }
      ctx.step('Update Momoin');
      await momoin.upsert(mustServer(server.id), fresh);
      updateServer(server.id, { momoinSyncedAt: Date.now() });
      ctx.log('New JWT secret, API key, dashboard password and TURN secret are in use (Momoin updated)');
    }),
  );
});

// ── restart / heal ───────────────────────────────────────────

registerJob('restart', async (ctx) => {
  const server = mustServer(ctx.serverId!);
  const secrets = needSecrets(server);
  const service = ctx.payload.service === 'all' ? '' : 'partyrtc';
  const go = async (ssh: Ssh) => {
    ctx.step(`Restart ${service || 'all services'}`);
    await ssh.script(`cd ${ROOT}/current && docker compose -p ${server.composeProject} restart ${service}`, { label: 'Restart', onLine: toLog(ctx) });
    await waitHealthy(ssh, server, secrets, ctx, 150_000);
  };
  await withSsh(server, ctx, (ssh) => (ctx.payload.drain ? drained(ctx, server, () => go(ssh)) : go(ssh)));
});

registerJob('heal', async (ctx) => {
  const server = mustServer(ctx.serverId!);
  const secrets = needSecrets(server);
  await withSsh(server, ctx, async (ssh) => {
    ctx.step('Diagnose');
    const d = await ssh.script(
      `systemctl is-active docker || (echo "docker stopped: starting"; systemctl start docker)
df -Pm / | awk 'NR==2 {print "disk free MB: " $4}'
cd ${ROOT}/current && docker compose -p ${server.composeProject} ps --format '{{.Service}}: {{.State}} {{.Status}}' || true`,
      { label: 'Diagnose', onLine: toLog(ctx), allowFail: true },
    );
    const free = Number(/disk free MB: (\d+)/.exec(d.stdout)?.[1] ?? 99999);
    if (free < 1500) {
      ctx.step('Free disk space');
      await ssh.script('docker system prune -af --filter until=72h >/dev/null 2>&1 || true; journalctl --vacuum-size=200M >/dev/null 2>&1 || true; df -Pm / | awk \'NR==2 {print "disk free MB now: " $4}\'', { onLine: toLog(ctx), allowFail: true });
    }
    ctx.step('Start services');
    await ssh.script(`cd ${ROOT}/current && docker compose -p ${server.composeProject} up -d --no-build`, { label: 'Start', onLine: toLog(ctx) });
    try {
      await waitHealthy(ssh, server, secrets, ctx, 120_000);
    } catch (e) {
      ctx.step('Restart PartyRTC');
      await ssh.script(`cd ${ROOT}/current && docker compose -p ${server.composeProject} restart partyrtc`, { onLine: toLog(ctx) });
      await waitHealthy(ssh, server, secrets, ctx, 120_000).catch((e2: unknown) => {
        throw new Error(`Still down after healing: ${errMsg(e2)} (first try: ${errMsg(e)})`);
      });
    }
    ctx.log('Server healthy again');
  });
});

// ── remove ───────────────────────────────────────────────────

registerJob('remove', async (ctx) => {
  const server = mustServer(ctx.serverId!);
  updateServer(server.id, { status: 'removing' });
  ctx.step('Remove from Momoin');
  try {
    await momoin.remove(server);
    ctx.log('Momoin no longer places lives here');
  } catch (e) {
    if (!ctx.payload.force) {
      updateServer(server.id, { status: 'error', lastError: errMsg(e) });
      throw e;
    }
    ctx.log(`Momoin: ${errMsg(e)} (ignored)`, 'warn');
  }
  if (ctx.payload.stopStack && server.keyInstalled) {
    ctx.step('Stop services on the server');
    try {
      await withSsh(server, ctx, async (ssh) => {
        await ssh.script(`[ -d ${ROOT}/current ] && cd ${ROOT}/current && docker compose -p ${server.composeProject} down || true; rm -f /etc/cron.d/partyrtc-coturn`, { onLine: toLog(ctx) });
        ctx.log('Services stopped (data volumes kept; delete them with "docker volume prune" if you want)');
      });
    } catch (e) {
      if (!ctx.payload.force) {
        updateServer(server.id, { status: 'error', lastError: errMsg(e) });
        throw e;
      }
      ctx.log(`Server: ${errMsg(e)} (ignored)`, 'warn');
    }
  }
  deleteServer(server.id);
  ctx.log(`${server.name} removed from the fleet`);
});

/** Reads logs right away (no job). */
export async function readLogs(server: Server, service: string, lines: number): Promise<string> {
  const ctx = { signal: new AbortController().signal, log: () => undefined } as unknown as JobContext;
  return withSsh(server, ctx, (ssh) => composeLogs(ssh, server, service, lines));
}
