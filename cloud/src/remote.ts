import { config } from './config.js';
import { randomHex } from './crypto.js';
import { fetchLoad } from './integrations.js';
import type { JobContext } from './jobs.js';
import { sleep } from './jobs.js';
import { releaseFile, type Release } from './releases.js';
import { Ssh, fleetKey } from './ssh.js';
import { getSetting, updateServer, type Server, type ServerFacts, type ServerSecrets } from './store.js';

/** Everything on a server lives here. */
export const ROOT = '/opt/partyrtc';
const SHARED_ENV = `${ROOT}/shared/.env`;
const IMAGE = 'partyrtc-server';

const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
const safeId = (id: string) => {
  if (!/^[\w.-]+$/.test(id)) throw new Error(`Bad release id ${id}`);
  return id;
};

/** Pipes command output into the job log. */
export const toLog = (ctx: JobContext) => (line: string) => ctx.log(line, 'out');

// ── connecting ───────────────────────────────────────────────

export async function connect(server: Server, ctx: JobContext, password?: string): Promise<Ssh> {
  const usePassword = !!password && !server.keyInstalled;
  const ssh = await Ssh.connect(
    { host: server.host, port: server.sshPort, username: server.sshUser, hostKey: server.hostKey, password: usePassword ? password : undefined, useFleetKey: !usePassword },
    { signal: ctx.signal },
  );
  if (!server.hostKey) {
    updateServer(server.id, { hostKey: ssh.hostKey });
    ctx.log(`Server identity saved (SSH host key ${ssh.hostKey}). Future connections must match it.`);
  }
  return ssh;
}

// ── facts ────────────────────────────────────────────────────

export async function gatherFacts(ssh: Ssh, ctx: JobContext): Promise<ServerFacts & { privateIp: string | null; osId: string }> {
  const { stdout } = await ssh.userScript(
    `. /etc/os-release 2>/dev/null || true
echo "os=\${PRETTY_NAME:-unknown}"
echo "osid=\${ID:-unknown}"
echo "arch=$(uname -m)"
echo "cores=$(nproc)"
echo "ram=$(awk '/MemTotal/ {print int($2/1024)}' /proc/meminfo)"
echo "disk=$(df -Pm / | awk 'NR==2 {print $4}')"
echo "docker=$(docker --version 2>/dev/null | sed 's/Docker version //; s/,.*//' || true)"
echo "pub=$(curl -4 -fsS --max-time 5 https://api.ipify.org 2>/dev/null || curl -4 -fsS --max-time 5 https://ifconfig.me 2>/dev/null || true)"
echo "priv=$(ip -4 route get 1.1.1.1 2>/dev/null | awk '{for(i=1;i<=NF;i++) if($i=="src") print $(i+1)}' | head -1)"`,
    { label: 'Read server details', timeoutMs: 60_000, signal: ctx.signal },
  );
  const kv = Object.fromEntries(stdout.split('\n').map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1).trim()]));
  const facts = {
    os: kv.os,
    osId: kv.osid ?? 'unknown',
    arch: kv.arch,
    cores: Number(kv.cores) || undefined,
    ramMb: Number(kv.ram) || undefined,
    diskFreeMb: Number(kv.disk) || undefined,
    docker: kv.docker || undefined,
    publicIp: kv.pub || undefined,
    privateIp: kv.priv || null,
  };
  ctx.log(`${facts.os} · ${facts.arch} · ${facts.cores} cores · ${Math.round((facts.ramMb ?? 0) / 1024)} GB RAM · ${Math.round((facts.diskFreeMb ?? 0) / 1024)} GB free · public IP ${facts.publicIp ?? 'unknown'}`);
  return facts;
}

export function checkRequirements(f: { osId: string; arch?: string; ramMb?: number; diskFreeMb?: number }): string[] {
  const problems: string[] = [];
  if (!['ubuntu', 'debian'].includes(f.osId)) problems.push(`Ubuntu or Debian needed (this is ${f.osId})`);
  if (f.arch && !['x86_64', 'aarch64'].includes(f.arch)) problems.push(`64-bit server needed (this is ${f.arch})`);
  if ((f.ramMb ?? 0) < 900) problems.push(`At least 1 GB RAM needed (has ${f.ramMb ?? '?'} MB)`);
  if ((f.diskFreeMb ?? 0) < 4000) problems.push(`At least 4 GB free disk needed (has ${f.diskFreeMb ?? '?'} MB)`);
  return problems;
}

// ── access ───────────────────────────────────────────────────

/**
 * Installs the panel's public key for the login user. For a non-root login, also allows that user
 * to run sudo without a password (the panel then never needs the password again).
 */
export async function installAccess(ssh: Ssh, server: Server, ctx: JobContext, password: string): Promise<void> {
  const pub = fleetKey().publicKey;
  await ssh.userScript(
    `mkdir -p ~/.ssh && chmod 700 ~/.ssh
touch ~/.ssh/authorized_keys && chmod 600 ~/.ssh/authorized_keys
grep -qxF ${q(pub)} ~/.ssh/authorized_keys || echo ${q(pub)} >> ~/.ssh/authorized_keys`,
    { label: 'Install panel SSH key', signal: ctx.signal },
  );
  ctx.log('Panel SSH key installed (the password is not stored)');
  if (!ssh.isRoot) {
    const user = server.sshUser;
    if (!/^[a-z_][a-z0-9_-]*$/.test(user)) throw new Error('Unusual user name: use root or a normal Linux user');
    const rule = `${user} ALL=(ALL) NOPASSWD:ALL`;
    await ssh.script(
      `printf '%s\\n' ${q(rule)} > /etc/sudoers.d/90-partyrtc-fleet.tmp
chmod 440 /etc/sudoers.d/90-partyrtc-fleet.tmp
visudo -cf /etc/sudoers.d/90-partyrtc-fleet.tmp >/dev/null
mv -f /etc/sudoers.d/90-partyrtc-fleet.tmp /etc/sudoers.d/90-partyrtc-fleet`,
      { label: 'Allow sudo for the panel', sudoPassword: password, signal: ctx.signal },
    );
    ctx.log(`User ${user} may now use sudo without a password (/etc/sudoers.d/90-partyrtc-fleet)`);
  }
}

/** Turns off SSH password logins. Only called after a key login was proven to work. */
export async function disablePasswordLogin(ssh: Ssh, ctx: JobContext): Promise<void> {
  await ssh.script(
    `mkdir -p /etc/ssh/sshd_config.d
printf 'PasswordAuthentication no\\nKbdInteractiveAuthentication no\\n' > /etc/ssh/sshd_config.d/10-partyrtc-fleet.conf
grep -qE '^\\s*Include\\s+/etc/ssh/sshd_config.d' /etc/ssh/sshd_config || sed -i '1i Include /etc/ssh/sshd_config.d/*.conf' /etc/ssh/sshd_config
sshd -t
systemctl reload ssh 2>/dev/null || systemctl reload sshd`,
    { label: 'Turn off SSH password login', signal: ctx.signal },
  );
  ctx.log('SSH password login turned off: only keys work now (your cloud provider console still works)');
}

// ── existing install (adopt servers set up by hand with setup.sh) ──

export interface Existing {
  project: string;
  dir: string | null;
  env: Record<string, string>;
}

export function parseEnv(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const i = line.indexOf('=');
    if (i <= 0) continue;
    let v = line.slice(i + 1).trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    out[line.slice(0, i).trim()] = v;
  }
  return out;
}

export async function detectExisting(ssh: Ssh, ctx: JobContext): Promise<Existing | null> {
  const { stdout } = await ssh.script(
    `if [ -f ${SHARED_ENV} ]; then echo "managed"; cat ${SHARED_ENV}; exit 0; fi
command -v docker >/dev/null || exit 0
line="$(docker ps -a --filter label=com.docker.compose.service=partyrtc --format '{{.Label "com.docker.compose.project"}}|{{.Label "com.docker.compose.project.working_dir"}}' | head -1)"
[ -n "$line" ] || exit 0
echo "adopt|$line"
dir="\${line#*|}"
[ -f "$dir/.env" ] && cat "$dir/.env" || true`,
    { label: 'Look for an existing PartyRTC install', signal: ctx.signal },
  );
  const [first, ...rest] = stdout.split('\n');
  if (!first) return null;
  if (first === 'managed') {
    return { project: '', dir: ROOT, env: parseEnv(rest.join('\n')) };
  }
  const [, project, dir] = first.split('|');
  if (!project) return null;
  ctx.log(`Found PartyRTC already running (compose project "${project}" in ${dir}). Its secrets and certificates are kept.`);
  return { project, dir: dir ?? null, env: parseEnv(rest.join('\n')) };
}

// ── .env ─────────────────────────────────────────────────────

/** Keys only the panel sets (they must match Momoin and DNS). */
export const MANAGED_KEYS = ['WEBHOOK_URL', 'WEBHOOK_SECRET', 'DOMAIN', 'ACME_EMAIL', 'JWT_SECRET', 'API_KEY', 'ADMIN_PASSWORD', 'ANNOUNCED_ADDRESS', 'RTC_PORT', 'TURN_URLS', 'TURN_SECRET', 'TURN_RELAY_IPS', 'TURN_EXTERNAL_IP', 'PORT', 'DATA_DIR', 'HOST'];

export const ENV_DEFAULTS: Record<string, string> = {
  CORS_ORIGIN: '*',
  CONNECT_RATE_PER_IP: '20',
  SEATS: '9',
  HOST_SEAT: 'true',
  MAX_PEERS_PER_ROOM: '5000',
  PEERS_PER_ROUTER: '100',
  RECONNECT_GRACE_MS: '20000',
  ALLOW_VIDEO: 'true',
  MAX_INCOMING_BITRATE: '2500000',
  WEAK_NET_MODE: 'true',
  RETAIN_METRICS_DAYS: '90',
  RETAIN_EVENTS_DAYS: '30',
  RETAIN_SESSIONS_DAYS: '365',
  LOG_LEVEL: 'info',
};

export function validateEnvOverrides(env: Record<string, string>): string | null {
  for (const [k, v] of Object.entries(env)) {
    if (!/^[A-Z][A-Z0-9_]{0,63}$/.test(k)) return `Bad setting name ${k}`;
    if (MANAGED_KEYS.includes(k)) return `${k} is set by the panel`;
    if (/[\r\n]/.test(v) || v.length > 2000) return `Bad value for ${k}`;
  }
  return null;
}

export function newSecrets(): ServerSecrets {
  return { jwtSecret: randomHex(32), apiKey: randomHex(24), adminPassword: randomHex(10), turnSecret: randomHex(32), webhookSecret: randomHex(32) };
}

export function secretsFromEnv(env: Record<string, string>): ServerSecrets | null {
  if (!env.JWT_SECRET || !env.API_KEY) return null;
  return { jwtSecret: env.JWT_SECRET, apiKey: env.API_KEY, adminPassword: env.ADMIN_PASSWORD || randomHex(10), turnSecret: env.TURN_SECRET || randomHex(32), webhookSecret: randomHex(32) };
}

export function renderEnv(input: {
  server: Pick<Server, 'domain' | 'envOverrides'>;
  secrets: ServerSecrets;
  publicIp: string;
  privateIp: string | null;
  rtcPort: number;
  acmeEmail: string;
  existing?: Record<string, string>;
  defaults?: Record<string, string>;
  /** Room events go to the panel (it forwards them to each app). Null: keep what the server had. */
  webhookUrl?: string | null;
}): string {
  const { server, secrets, publicIp, privateIp, rtcPort } = input;
  const domain = server.domain!;
  const managed: Record<string, string> = {
    DOMAIN: domain,
    ACME_EMAIL: input.acmeEmail,
    JWT_SECRET: secrets.jwtSecret,
    API_KEY: secrets.apiKey,
    ADMIN_PASSWORD: secrets.adminPassword,
    ANNOUNCED_ADDRESS: publicIp,
    PORT: '3000',
    RTC_PORT: String(rtcPort),
    TURN_URLS: `turn:${domain}:3478?transport=udp,turn:${domain}:3478?transport=tcp,turns:${domain}:5349?transport=tcp`,
    TURN_SECRET: secrets.turnSecret,
    TURN_RELAY_IPS: publicIp,
    TURN_EXTERNAL_IP: privateIp && privateIp !== publicIp ? `${publicIp}/${privateIp}` : publicIp,
  };
  if (input.webhookUrl && secrets.webhookSecret) {
    managed.WEBHOOK_URL = input.webhookUrl;
    managed.WEBHOOK_SECRET = secrets.webhookSecret;
  }
  const merged: Record<string, string> = { ...ENV_DEFAULTS, ...(input.existing ?? {}), ...(input.defaults ?? {}), ...server.envOverrides, ...managed };
  delete merged.HOST;
  delete merged.DATA_DIR;
  const lines = [
    `# Written by PartyRTC Fleet. Change settings in the panel, not here (they are overwritten).`,
    ...Object.entries(merged).map(([k, v]) => `${k}=${v}`),
  ];
  return `${lines.join('\n')}\n`;
}

// ── Docker and system ────────────────────────────────────────

export async function ensureDocker(ssh: Ssh, ctx: JobContext): Promise<string> {
  const { stdout } = await ssh.script(
    `if command -v docker >/dev/null && docker compose version >/dev/null 2>&1; then docker --version; exit 0; fi
export DEBIAN_FRONTEND=noninteractive
command -v curl >/dev/null || (apt-get update -qq && apt-get install -y -qq curl ca-certificates)
curl -fsSL https://get.docker.com -o /tmp/get-docker.sh
sh /tmp/get-docker.sh
rm -f /tmp/get-docker.sh
systemctl enable --now docker
docker --version`,
    { label: 'Install Docker', onLine: toLog(ctx), timeoutMs: 15 * 60_000, signal: ctx.signal },
  );
  return stdout.trim().split('\n').pop()?.replace('Docker version ', '').replace(/,.*/, '') ?? '';
}

/** First free block of `count` UDP+TCP ports, starting at the preferred one. */
export async function pickRtcPort(ssh: Ssh, count: number, preferred: number, ctx: JobContext): Promise<number> {
  const { stdout } = await ssh.script(
    `for base in ${preferred} 40000 41000 42000 43000 44000 45000 46000 47000 48000 50000 51000; do
  busy=0
  for p in $(seq $base $((base + ${count} - 1))); do
    if ss -Hltun "sport = :$p" | grep -q .; then busy=1; break; fi
  done
  if [ $busy = 0 ]; then echo $base; exit 0; fi
done
echo none`,
    { label: 'Find free media ports', signal: ctx.signal },
  );
  const port = Number(stdout.trim());
  if (!port) throw new Error('No free media port range found on the server');
  if (port !== preferred) ctx.log(`Ports ${preferred}+ are used by another program: using ${port}-${port + count - 1}`, 'warn');
  return port;
}

export async function tuneSystem(ssh: Ssh, server: Server, rtcPort: number, workers: number, ctx: JobContext): Promise<void> {
  const last = rtcPort + workers - 1;
  await ssh.script(
    `cp ${ROOT}/current/deploy/sysctl-partyrtc.conf /etc/sysctl.d/99-partyrtc.conf
sysctl --system >/dev/null
if command -v ufw >/dev/null && ufw status | grep -q "Status: active"; then
  ufw allow ${server.sshPort}/tcp >/dev/null
  ufw allow 80/tcp >/dev/null; ufw allow 443/tcp >/dev/null; ufw allow 443/udp >/dev/null
  ufw allow ${rtcPort}:${last}/udp >/dev/null; ufw allow ${rtcPort}:${last}/tcp >/dev/null
  ufw allow 3478 >/dev/null; ufw allow 5349/tcp >/dev/null; ufw allow 49160:49999/udp >/dev/null
  echo "firewall (ufw) opened"
fi
printf '%s\\n' '0 4 1 * * root cd ${ROOT}/current && docker compose -p ${server.composeProject} restart coturn >/dev/null 2>&1' > /etc/cron.d/partyrtc-coturn
chmod 644 /etc/cron.d/partyrtc-coturn`,
    { label: 'Tune network and firewall', onLine: toLog(ctx), signal: ctx.signal },
  );
  ctx.log(`Cloud firewall (security group) must allow: TCP 80, 443 · UDP 443 · UDP+TCP ${rtcPort}-${last} · UDP+TCP 3478 · TCP 5349 · UDP 49160-49999`);
}

// ── releases on the server ───────────────────────────────────

/** Uploads and unpacks a release next to the running one. Nothing running changes. */
export async function stageRelease(ssh: Ssh, release: Release, ctx: JobContext): Promise<void> {
  const id = safeId(release.id);
  const { stdout } = await ssh.script(`[ -f ${ROOT}/releases/${id}/.ok ] && echo staged || true`, { signal: ctx.signal });
  if (stdout.trim() === 'staged') {
    ctx.log(`Release ${id} already on the server`);
    return;
  }
  const tmp = `/tmp/partyrtc-${id}.tar.gz`;
  let lastPct = -1;
  await ssh.upload(releaseFile(id), tmp, (done, total) => {
    const pct = Math.floor((done / total) * 100);
    if (pct >= lastPct + 25) {
      lastPct = pct;
      ctx.log(`Uploading ${pct}%`);
    }
  }, ctx.signal);
  await ssh.script(
    `echo '${release.sha256}  ${tmp}' | sha256sum -c --quiet -
mkdir -p ${ROOT}/releases ${ROOT}/shared
chmod 700 ${ROOT}/shared
rm -rf ${ROOT}/releases/${id}
mkdir -p ${ROOT}/releases/${id}
tar -xzf ${tmp} -C ${ROOT}/releases/${id} --no-same-owner
rm -f ${tmp}
ln -sfn ../../shared/.env ${ROOT}/releases/${id}/.env
touch ${ROOT}/releases/${id}/.ok`,
    { label: 'Unpack release', signal: ctx.signal },
  );
  ctx.log(`Release ${id} unpacked in ${ROOT}/releases/${id}`);
}

/** Builds the image for a release while the old one keeps serving. */
export async function buildRelease(ssh: Ssh, releaseId: string, ctx: JobContext): Promise<void> {
  const id = safeId(releaseId);
  const { stdout } = await ssh.script(`docker image inspect ${IMAGE}:${id} >/dev/null 2>&1 && echo built || true`, { signal: ctx.signal });
  if (stdout.trim() === 'built') {
    ctx.log('Image already built');
    return;
  }
  await ssh.script(`cd ${ROOT}/releases/${id} && docker build --progress=plain -t ${IMAGE}:${id} .`, {
    label: 'Build',
    onLine: toLog(ctx),
    timeoutMs: 40 * 60_000,
    signal: ctx.signal,
  });
}

/** Points "current" at the release and (re)starts the stack on it. */
export async function activateRelease(ssh: Ssh, server: Server, releaseId: string, ctx: JobContext): Promise<void> {
  const id = safeId(releaseId);
  const p = server.composeProject;
  await ssh.script(
    `cd ${ROOT}
old="$(readlink -f current 2>/dev/null || true)"
ln -sfn releases/${id} current.next && mv -Tf current.next current
docker tag ${IMAGE}:${id} ${IMAGE}:latest
cd ${ROOT}/current
recreate=""
if [ -n "$old" ] && [ -d "$old" ]; then
  for f in deploy/Caddyfile deploy/turnserver.conf docker-compose.yml; do
    cmp -s "$old/$f" "$f" || recreate="--force-recreate"
  done
fi
docker compose -p ${p} up -d --no-build --remove-orphans
if [ -n "$recreate" ]; then docker compose -p ${p} up -d --no-build --force-recreate caddy coturn; fi
docker compose -p ${p} ps --format '{{.Service}}: {{.State}}'`,
    { label: 'Start release', onLine: toLog(ctx), timeoutMs: 10 * 60_000, signal: ctx.signal },
  );
}

/** Keeps the current, previous and a few newest releases; removes older folders and images. */
export async function pruneReleases(ssh: Ssh, keep: string[], ctx: JobContext): Promise<void> {
  const keepList = keep.filter(Boolean).map(safeId).join(' ');
  await ssh.script(
    `cd ${ROOT}/releases 2>/dev/null || exit 0
keep=" ${keepList} "
n=0
for d in $(ls -1t); do
  n=$((n+1))
  case "$keep" in *" $d "*) continue ;; esac
  [ $n -le ${config.keepReleases} ] && continue
  rm -rf "$d"; docker rmi ${IMAGE}:$d >/dev/null 2>&1 || true
  echo "removed old release $d"
done
docker image prune -f >/dev/null 2>&1 || true
docker builder prune -f --filter until=168h >/dev/null 2>&1 || true`,
    { label: 'Clean old releases', onLine: toLog(ctx), allowFail: true, signal: ctx.signal },
  );
}

// ── health ───────────────────────────────────────────────────

/** Waits for the server's own /health on the machine (container up), then the public HTTPS API. */
export async function waitHealthy(ssh: Ssh, server: Server, secrets: ServerSecrets, ctx: JobContext, timeoutMs = 180_000): Promise<void> {
  const until = Date.now() + timeoutMs;
  let local = false;
  let lastErr = '';
  while (Date.now() < until) {
    if (!local) {
      const r = await ssh.script('curl -fsS --max-time 4 http://127.0.0.1:3000/health', { allowFail: true, signal: ctx.signal });
      if (r.code === 0) {
        local = true;
        ctx.log('PartyRTC is up on the server');
      }
    }
    if (local) {
      try {
        const { load, responseMs } = await fetchLoad(server, secrets.apiKey);
        ctx.log(`Public check OK: https://${server.domain} answered in ${responseMs} ms (${load.workers} workers)`);
        return;
      } catch (e) {
        lastErr = (e as Error).message;
      }
    }
    await sleep(5000, ctx.signal);
  }
  const logs = await ssh.script(`cd ${ROOT}/current && docker compose -p ${server.composeProject} logs --tail 40 partyrtc caddy 2>&1`, { allowFail: true });
  for (const l of logs.stdout.split('\n').slice(-40)) if (l.trim()) ctx.log(l, 'out');
  throw new Error(local ? `Server runs, but https://${server.domain} is not reachable (${lastErr}). Check DNS and that ports 80/443 are open.` : 'PartyRTC did not start (see the log above)');
}

/** coturn reads the HTTPS certificate at start: restart it once Caddy has one. */
export async function reloadTurnCert(ssh: Ssh, server: Server, ctx: JobContext): Promise<void> {
  const r = await ssh.script(
    `cd ${ROOT}/current
for i in $(seq 1 30); do
  if docker compose -p ${server.composeProject} exec -T caddy sh -c 'ls /data/caddy/certificates/*/${server.domain}/${server.domain}.crt' >/dev/null 2>&1; then
    docker compose -p ${server.composeProject} restart coturn >/dev/null; echo ok; exit 0
  fi
  sleep 3
done
echo missing`,
    { allowFail: true, timeoutMs: 150_000, signal: ctx.signal },
  );
  if (r.stdout.includes('ok')) ctx.log('TURN relay loaded the HTTPS certificate');
  else ctx.log('No HTTPS certificate yet for TURN over TLS (it retries by itself; check DNS)', 'warn');
}

export async function composeLogs(ssh: Ssh, server: Server, service: string, lines: number): Promise<string> {
  if (!['partyrtc', 'caddy', 'coturn'].includes(service)) throw new Error('Unknown service');
  const r = await ssh.script(`cd ${ROOT}/current && docker compose -p ${server.composeProject} logs --no-color --timestamps --tail ${Math.min(Math.max(lines, 10), 2000)} ${service} 2>&1`, { allowFail: true, timeoutMs: 30_000 });
  return r.stdout;
}

export async function writeEnv(ssh: Ssh, content: string): Promise<void> {
  await ssh.script(`mkdir -p ${ROOT}/shared && chmod 700 ${ROOT}/shared`);
  await ssh.writeFile(SHARED_ENV, content, '600');
}

export function acmeEmail(): string {
  const email = getSetting('acmeEmail');
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new Error("Set the Let's Encrypt email in Settings first (HTTPS certificates need it)");
  return email;
}

/** Where media servers send room events: only when the panel has a public https address. */
export function panelWebhookUrl(serverId: number): string | null {
  if (!config.publicUrl.startsWith('https://')) return null;
  return `${config.publicUrl.replace(/\/+$/, '')}/hooks/partyrtc/${serverId}`;
}

export function defaultEnv(): Record<string, string> {
  return parseEnv(getSetting('defaultEnv'));
}
