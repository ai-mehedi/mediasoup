import { EventEmitter } from 'node:events';
import { openJson, seal, sealJson, open } from './crypto.js';
import { all, one, run } from './db.js';

/** Panel-wide live events for the UI (SSE): job changes, log lines, server changes. */
export const bus = new EventEmitter();
bus.setMaxListeners(500);

export type BusEvent =
  | { type: 'job'; job: JobRow }
  | { type: 'log'; jobId: number; ts: number; level: LogLevel; line: string }
  | { type: 'server'; server: PublicServer }
  | { type: 'serverRemoved'; id: number };

export function emit(e: BusEvent): void {
  bus.emit('event', e);
}

export type LogLevel = 'info' | 'warn' | 'error' | 'cmd' | 'out';

// ── servers ──────────────────────────────────────────────────

export interface ServerSecrets {
  jwtSecret: string;
  apiKey: string;
  adminPassword: string;
  turnSecret: string;
  /** Media server -> panel webhook signature (older installs may not have one yet). */
  webhookSecret?: string;
}

export interface ServerFacts {
  os?: string;
  arch?: string;
  cores?: number;
  ramMb?: number;
  diskFreeMb?: number;
  docker?: string;
  publicIp?: string;
  rtcPort?: number;
  workers?: number;
}

export interface LoadSample {
  rooms?: number;
  peers?: number;
  cameras?: number;
  cpuMax?: number;
  cpuAvg?: number;
  bitrateIn?: number;
  bitrateOut?: number;
  avgRttMs?: number | null;
  workers?: number;
  uptimeSec?: number;
  responseMs?: number;
}

export type ServerStatus = 'new' | 'provisioning' | 'ready' | 'error' | 'removing';
export type Health = 'unknown' | 'up' | 'degraded' | 'down';

export interface ServerRow {
  id: number;
  name: string;
  host: string;
  ssh_port: number;
  ssh_user: string;
  host_key: string | null;
  key_installed: number;
  domain: string | null;
  region: string | null;
  countries: string;
  max_peers: number;
  status: ServerStatus;
  health: Health;
  enabled: number;
  draining: number;
  auto_heal: number;
  compose_project: string;
  release_id: string | null;
  previous_release_id: string | null;
  env_overrides: string;
  secrets: string | null;
  facts: string;
  load: string | null;
  fail_count: number;
  last_error: string | null;
  last_seen_at: number | null;
  last_heal_at: number | null;
  momoin_synced_at: number | null;
  created_at: number;
  updated_at: number;
}

export interface Server {
  id: number;
  name: string;
  host: string;
  sshPort: number;
  sshUser: string;
  hostKey: string | null;
  keyInstalled: boolean;
  domain: string | null;
  region: string | null;
  countries: string[];
  maxPeers: number;
  status: ServerStatus;
  health: Health;
  enabled: boolean;
  draining: boolean;
  autoHeal: boolean;
  composeProject: string;
  releaseId: string | null;
  previousReleaseId: string | null;
  envOverrides: Record<string, string>;
  facts: ServerFacts;
  load: LoadSample | null;
  failCount: number;
  lastError: string | null;
  lastSeenAt: number | null;
  lastHealAt: number | null;
  momoinSyncedAt: number | null;
  createdAt: number;
  updatedAt: number;
  /** Decrypted on demand only. */
  hasSecrets: boolean;
}

export type PublicServer = Server & { url: string | null };

function toServer(r: ServerRow): Server {
  return {
    id: r.id,
    name: r.name,
    host: r.host,
    sshPort: r.ssh_port,
    sshUser: r.ssh_user,
    hostKey: r.host_key,
    keyInstalled: !!r.key_installed,
    domain: r.domain,
    region: r.region,
    countries: JSON.parse(r.countries) as string[],
    maxPeers: r.max_peers,
    status: r.status,
    health: r.health,
    enabled: !!r.enabled,
    draining: !!r.draining,
    autoHeal: !!r.auto_heal,
    composeProject: r.compose_project,
    releaseId: r.release_id,
    previousReleaseId: r.previous_release_id,
    envOverrides: JSON.parse(r.env_overrides) as Record<string, string>,
    facts: JSON.parse(r.facts) as ServerFacts,
    load: r.load ? (JSON.parse(r.load) as LoadSample) : null,
    failCount: r.fail_count,
    lastError: r.last_error,
    lastSeenAt: r.last_seen_at,
    lastHealAt: r.last_heal_at,
    momoinSyncedAt: r.momoin_synced_at,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    hasSecrets: !!r.secrets,
  };
}

export const serverUrl = (s: Pick<Server, 'domain'>) => (s.domain ? `https://${s.domain}` : null);
export const publicServer = (s: Server): PublicServer => ({ ...s, url: serverUrl(s) });

export function getServer(id: number): Server | undefined {
  const r = one<ServerRow>('SELECT * FROM servers WHERE id = ?', id);
  return r ? toServer(r) : undefined;
}

export function mustServer(id: number): Server {
  const s = getServer(id);
  if (!s) throw new Error(`Server ${id} not found`);
  return s;
}

export function listServers(): Server[] {
  return all<ServerRow>('SELECT * FROM servers ORDER BY name').map(toServer);
}

const COLUMNS: Record<string, string> = {
  name: 'name', host: 'host', sshPort: 'ssh_port', sshUser: 'ssh_user', hostKey: 'host_key', keyInstalled: 'key_installed',
  domain: 'domain', region: 'region', countries: 'countries', maxPeers: 'max_peers', status: 'status', health: 'health',
  enabled: 'enabled', draining: 'draining', autoHeal: 'auto_heal', composeProject: 'compose_project', releaseId: 'release_id',
  previousReleaseId: 'previous_release_id', envOverrides: 'env_overrides', facts: 'facts', load: 'load', failCount: 'fail_count',
  lastError: 'last_error', lastSeenAt: 'last_seen_at', lastHealAt: 'last_heal_at', momoinSyncedAt: 'momoin_synced_at',
};

export type ServerPatch = Partial<Omit<Server, 'id' | 'createdAt' | 'updatedAt' | 'hasSecrets'>>;

function encode(v: unknown): string | number | null {
  if (v === null || v === undefined) return null;
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (typeof v === 'object') return JSON.stringify(v);
  return v as string | number;
}

export function updateServer(id: number, patch: ServerPatch, opts: { quiet?: boolean } = {}): Server {
  const sets: string[] = [];
  const vals: (string | number | null)[] = [];
  for (const [k, v] of Object.entries(patch)) {
    const col = COLUMNS[k];
    if (!col || v === undefined) continue;
    sets.push(`${col} = ?`);
    vals.push(encode(v));
  }
  sets.push('updated_at = ?');
  vals.push(Date.now());
  run(`UPDATE servers SET ${sets.join(', ')} WHERE id = ?`, ...vals, id);
  const s = mustServer(id);
  if (!opts.quiet) emit({ type: 'server', server: publicServer(s) });
  return s;
}

export function createServer(input: { name: string; host: string; sshPort: number; sshUser: string; domain: string | null; region: string | null; countries: string[]; maxPeers: number; autoHeal: boolean }): Server {
  const now = Date.now();
  const { lastId } = run(
    `INSERT INTO servers (name, host, ssh_port, ssh_user, domain, region, countries, max_peers, auto_heal, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    input.name, input.host, input.sshPort, input.sshUser, input.domain, input.region, JSON.stringify(input.countries), input.maxPeers, input.autoHeal ? 1 : 0, now, now,
  );
  const s = mustServer(lastId);
  emit({ type: 'server', server: publicServer(s) });
  return s;
}

export function deleteServer(id: number): void {
  run('DELETE FROM servers WHERE id = ?', id);
  emit({ type: 'serverRemoved', id });
}

export function serverSecrets(id: number): ServerSecrets | null {
  const r = one<{ secrets: string | null }>('SELECT secrets FROM servers WHERE id = ?', id);
  return r?.secrets ? openJson<ServerSecrets>(r.secrets) : null;
}

export function saveServerSecrets(id: number, secrets: ServerSecrets): void {
  run('UPDATE servers SET secrets = ?, updated_at = ? WHERE id = ?', sealJson(secrets), Date.now(), id);
}

// ── settings ─────────────────────────────────────────────────

/** Every setting the panel knows. Secret ones are encrypted and never sent back to the browser. */
export const SETTINGS = {
  momoinUrl: { secret: false, label: 'Momoin backend URL (fallback server list)' },
  momoinToken: { secret: true, label: 'Momoin fleet token' },
  regionGroups: { secret: false, label: 'Region groups (JSON: group -> country codes)' },
  acmeEmail: { secret: false, label: "Let's Encrypt email" },
  cloudflareToken: { secret: true, label: 'Cloudflare API token' },
  cloudflareZone: { secret: false, label: 'Cloudflare zone (domain)' },
  gitUrl: { secret: false, label: 'Git repository URL' },
  gitBranch: { secret: false, label: 'Git branch' },
  gitToken: { secret: true, label: 'Git access token' },
  autoDeploy: { secret: false, label: 'Deploy new commits automatically' },
  alertWebhook: { secret: true, label: 'Alert webhook URL' },
  telegramBotToken: { secret: true, label: 'Telegram bot token' },
  telegramChatId: { secret: false, label: 'Telegram chat id' },
  drainTimeoutSec: { secret: false, label: 'Wait for lives to end before update (seconds)' },
  defaultEnv: { secret: false, label: 'Default server settings (.env)' },
} as const;

export type SettingKey = keyof typeof SETTINGS;

export function getSetting(key: SettingKey): string {
  const r = one<{ value: string; secret: number }>('SELECT value, secret FROM settings WHERE key = ?', key);
  if (!r) return '';
  return r.secret ? open(r.value) : r.value;
}

export function setSetting(key: SettingKey, value: string): void {
  const secret = SETTINGS[key].secret;
  if (value === '') {
    run('DELETE FROM settings WHERE key = ?', key);
    return;
  }
  run(
    'INSERT INTO settings (key, value, secret, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, secret = excluded.secret, updated_at = excluded.updated_at',
    key, secret ? seal(value) : value, secret ? 1 : 0, Date.now(),
  );
}

/** What the browser may see: plain values, and only "is set" for secrets. */
export function publicSettings(): Record<string, { value: string; secret: boolean; set: boolean; label: string }> {
  const out: Record<string, { value: string; secret: boolean; set: boolean; label: string }> = {};
  for (const [k, meta] of Object.entries(SETTINGS)) {
    const v = getSetting(k as SettingKey);
    out[k] = { value: meta.secret ? '' : v, secret: meta.secret, set: v !== '', label: meta.label };
  }
  return out;
}

// ── audit ────────────────────────────────────────────────────

export interface Actor {
  userId: number | null;
  name: string;
  ip?: string | null;
}

export const SYSTEM: Actor = { userId: null, name: 'system' };

export function audit(actor: Actor, action: string, target?: string | null, detail?: Record<string, unknown>): void {
  run('INSERT INTO audit (ts, user_id, actor, action, target, detail, ip) VALUES (?, ?, ?, ?, ?, ?, ?)',
    Date.now(), actor.userId, actor.name, action, target ?? null, detail ? JSON.stringify(detail) : null, actor.ip ?? null);
}

// ── jobs (rows; the runner lives in jobs.ts) ─────────────────

export type JobStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled';

export interface JobRow {
  id: number;
  kind: string;
  server_id: number | null;
  payload: string;
  result: string | null;
  status: JobStatus;
  step: string | null;
  error: string | null;
  created_by: string | null;
  created_at: number;
  started_at: number | null;
  finished_at: number | null;
}

export function getJob(id: number): JobRow | undefined {
  return one<JobRow>('SELECT * FROM jobs WHERE id = ?', id);
}
