import crypto from 'node:crypto';
import { open, randomToken, seal, sha256 } from './crypto.js';
import { all, one, run } from './db.js';

/**
 * Apps use the fleet through one API key each. The key is shown once; only its SHA-256 is stored.
 * Each app has a room prefix so two apps can never land in the same room on a server
 * (the first app gets an empty prefix: its room ids are used as they are).
 */

export interface AppLimits {
  /** Max open rooms at once (0 = no limit). */
  maxRooms?: number;
  /** Only these servers (empty = all). */
  serverIds?: number[];
  /** join + token calls per second. */
  ratePerSec?: number;
}

export interface App {
  id: number;
  name: string;
  roomPrefix: string;
  webhookUrl: string | null;
  hasWebhookSecret: boolean;
  limits: AppLimits;
  enabled: boolean;
  createdAt: number;
}

interface AppRow {
  id: number; name: string; room_prefix: string; webhook_url: string | null; webhook_secret: string | null;
  limits: string; enabled: number; created_at: number;
}

const toApp = (r: AppRow): App => ({
  id: r.id, name: r.name, roomPrefix: r.room_prefix, webhookUrl: r.webhook_url, hasWebhookSecret: !!r.webhook_secret,
  limits: JSON.parse(r.limits) as AppLimits, enabled: !!r.enabled, createdAt: r.created_at,
});

export const listApps = () => all<AppRow>('SELECT * FROM apps ORDER BY id').map(toApp);
export function getApp(id: number): App | undefined {
  const r = one<AppRow>('SELECT * FROM apps WHERE id = ?', id);
  return r ? toApp(r) : undefined;
}

export function appWebhookSecret(id: number): string | null {
  const r = one<{ webhook_secret: string | null }>('SELECT webhook_secret FROM apps WHERE id = ?', id);
  return r?.webhook_secret ? open(r.webhook_secret) : null;
}

export function createApp(name: string): { app: App; webhookSecret: string } {
  const first = !one('SELECT id FROM apps LIMIT 1');
  const prefix = first ? '' : `a${crypto.randomBytes(2).toString('hex')}-`;
  const webhookSecret = randomToken(24);
  const { lastId } = run('INSERT INTO apps (name, room_prefix, webhook_secret, created_at) VALUES (?, ?, ?, ?)', name, prefix, seal(webhookSecret), Date.now());
  return { app: getApp(lastId)!, webhookSecret };
}

export function updateApp(id: number, patch: { name?: string; webhookUrl?: string | null; limits?: AppLimits; enabled?: boolean }): App {
  if (patch.name !== undefined) run('UPDATE apps SET name = ? WHERE id = ?', patch.name, id);
  if (patch.webhookUrl !== undefined) run('UPDATE apps SET webhook_url = ? WHERE id = ?', patch.webhookUrl || null, id);
  if (patch.limits !== undefined) run('UPDATE apps SET limits = ? WHERE id = ?', JSON.stringify(patch.limits), id);
  if (patch.enabled !== undefined) run('UPDATE apps SET enabled = ? WHERE id = ?', patch.enabled ? 1 : 0, id);
  return getApp(id)!;
}

export function rotateWebhookSecret(id: number): string {
  const s = randomToken(24);
  run('UPDATE apps SET webhook_secret = ? WHERE id = ?', seal(s), id);
  return s;
}

export function deleteApp(id: number): void {
  run('DELETE FROM apps WHERE id = ?', id);
}

// ── keys ─────────────────────────────────────────────────────

export interface AppKey {
  id: number;
  appId: number;
  name: string;
  prefix: string;
  createdAt: number;
  lastUsedAt: number | null;
  revokedAt: number | null;
}

export function listKeys(appId: number): AppKey[] {
  return all<{ id: number; app_id: number; name: string; prefix: string; created_at: number; last_used_at: number | null; revoked_at: number | null }>(
    'SELECT id, app_id, name, prefix, created_at, last_used_at, revoked_at FROM app_keys WHERE app_id = ? ORDER BY id DESC', appId,
  ).map((k) => ({ id: k.id, appId: k.app_id, name: k.name, prefix: k.prefix, createdAt: k.created_at, lastUsedAt: k.last_used_at, revokedAt: k.revoked_at }));
}

/** Returns the full key: the only time it exists in clear. */
export function createKey(appId: number, name: string): { key: string; info: AppKey } {
  const key = `prtc_live_${randomToken(30)}`;
  const { lastId } = run('INSERT INTO app_keys (app_id, name, prefix, key_hash, created_at) VALUES (?, ?, ?, ?, ?)', appId, name, key.slice(0, 16), sha256(key), Date.now());
  return { key, info: listKeys(appId).find((k) => k.id === lastId)! };
}

export function revokeKey(appId: number, keyId: number): void {
  run('UPDATE app_keys SET revoked_at = ? WHERE id = ? AND app_id = ? AND revoked_at IS NULL', Date.now(), keyId, appId);
}

const lastUsedWrite = new Map<number, number>();

/** The app for an API key, or null (unknown, revoked or app disabled). */
export function appForKey(key: string): App | null {
  if (!key.startsWith('prtc_')) return null;
  const r = one<{ id: number; app_id: number }>('SELECT id, app_id FROM app_keys WHERE key_hash = ? AND revoked_at IS NULL', sha256(key));
  if (!r) return null;
  const app = getApp(r.app_id);
  if (!app?.enabled) return null;
  const now = Date.now();
  if (now - (lastUsedWrite.get(r.id) ?? 0) > 60_000) {
    lastUsedWrite.set(r.id, now);
    run('UPDATE app_keys SET last_used_at = ? WHERE id = ?', now, r.id);
  }
  return app;
}
