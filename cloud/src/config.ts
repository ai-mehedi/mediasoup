import path from 'node:path';

function str(name: string, def = ''): string {
  const v = process.env[name];
  return v !== undefined && v !== '' ? v : def;
}

function num(name: string, def: number): number {
  const v = process.env[name];
  if (v === undefined || v === '') return def;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new Error(`Env var ${name} must be a number, got "${v}"`);
  return n;
}

function bool(name: string, def: boolean): boolean {
  const v = process.env[name];
  if (v === undefined || v === '') return def;
  return v === 'true' || v === '1';
}

const dataDir = path.resolve(str('DATA_DIR', './data'));

export const config = {
  port: num('PORT', 8080),
  host: str('HOST', '0.0.0.0'),
  /** Where people open the panel, e.g. https://fleet.momoin.app. Cookies are Secure when it is https. */
  publicUrl: str('PUBLIC_URL', 'http://localhost:8080'),
  /** Behind Caddy / nginx: take the client IP from X-Forwarded-For. */
  trustProxy: bool('TRUST_PROXY', false),
  logLevel: str('LOG_LEVEL', 'info'),
  production: str('NODE_ENV') === 'production',

  dataDir,
  dbFile: path.join(dataDir, 'fleet.db'),
  releasesDir: path.join(dataDir, 'releases'),
  gitDir: path.join(dataDir, 'git'),

  /**
   * 64 hex chars (32 bytes). Encrypts SSH keys and server secrets in the database.
   * Generate: openssl rand -hex 32. Outside production a key file in DATA_DIR is created when empty.
   */
  masterKey: str('MASTER_KEY'),

  /** A folder with the PartyRTC server code on this machine: "Build release from folder" packs it. */
  sourceDir: str('SOURCE_DIR') ? path.resolve(str('SOURCE_DIR')) : '',

  sessionHours: num('SESSION_HOURS', 12),
  /** Jobs that may run at once (each server still runs one job at a time). */
  jobConcurrency: num('JOB_CONCURRENCY', 4),
  /** Health check of every server, seconds. */
  monitorIntervalSec: num('MONITOR_INTERVAL_SEC', 15),
  metricsRetentionDays: num('METRICS_RETENTION_DAYS', 14),
  jobLogRetentionDays: num('JOB_LOG_RETENTION_DAYS', 60),
  /** Releases kept on each server for instant rollback. */
  keepReleases: num('KEEP_RELEASES', 3),
};

export type Config = typeof config;
