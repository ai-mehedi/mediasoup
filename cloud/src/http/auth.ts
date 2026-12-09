import type { FastifyReply, FastifyRequest } from 'fastify';
import { config } from '../config.js';
import { hashPassword, open, randomToken, sha256, verifyPassword, verifyTotp } from '../crypto.js';
import { one, run } from '../db.js';
import type { Actor } from '../store.js';

export type Role = 'owner' | 'admin' | 'viewer';
const RANK: Record<Role, number> = { viewer: 0, admin: 1, owner: 2 };

export interface UserRow {
  id: number;
  email: string;
  name: string;
  password_hash: string;
  role: Role;
  totp_secret: string | null;
  totp_enabled: number;
  disabled: number;
  failed_logins: number;
  locked_until: number | null;
  created_at: number;
  last_login_at: number | null;
}

export interface Principal {
  user: UserRow;
  via: 'session' | 'token';
  tokenScope?: 'release' | 'admin';
  sessionHash?: string;
}

declare module 'fastify' {
  interface FastifyRequest {
    principal?: Principal;
  }
}

export const COOKIE = 'fleet_sid';
const secureCookie = () => config.publicUrl.startsWith('https://');

export function publicUser(u: UserRow) {
  return { id: u.id, email: u.email, name: u.name, role: u.role, totpEnabled: !!u.totp_enabled, disabled: !!u.disabled, createdAt: u.created_at, lastLoginAt: u.last_login_at };
}

export function actorOf(req: FastifyRequest): Actor {
  const p = req.principal;
  return { userId: p?.user.id ?? null, name: p ? `${p.user.email}${p.via === 'token' ? ' (token)' : ''}` : 'anonymous', ip: req.ip };
}

function cookieValue(req: FastifyRequest, name: string): string | null {
  const header = req.headers.cookie;
  if (!header) return null;
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return null;
}

export function createSession(reply: FastifyReply, req: FastifyRequest, userId: number): void {
  const token = randomToken(32);
  const now = Date.now();
  run('INSERT INTO sessions (id_hash, user_id, created_at, expires_at, last_seen_at, ip, user_agent) VALUES (?, ?, ?, ?, ?, ?, ?)',
    sha256(token), userId, now, now + config.sessionHours * 3600_000, now, req.ip, String(req.headers['user-agent'] ?? '').slice(0, 200));
  reply.header('set-cookie', `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${config.sessionHours * 3600}${secureCookie() ? '; Secure' : ''}`);
}

export function clearSession(reply: FastifyReply, req: FastifyRequest): void {
  if (req.principal?.sessionHash) run('DELETE FROM sessions WHERE id_hash = ?', req.principal.sessionHash);
  reply.header('set-cookie', `${COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${secureCookie() ? '; Secure' : ''}`);
}

/** Reads the session cookie or a Bearer API token. Does not reject: routes decide. */
export function identify(req: FastifyRequest): void {
  const auth = req.headers.authorization;
  if (auth?.startsWith('Bearer ')) {
    const t = one<{ id: number; user_id: number; scope: 'release' | 'admin' }>('SELECT id, user_id, scope FROM api_tokens WHERE token_hash = ?', sha256(auth.slice(7).trim()));
    if (!t) return;
    const user = one<UserRow>('SELECT * FROM users WHERE id = ? AND disabled = 0', t.user_id);
    if (!user) return;
    run('UPDATE api_tokens SET last_used_at = ? WHERE id = ?', Date.now(), t.id);
    req.principal = { user, via: 'token', tokenScope: t.scope };
    return;
  }
  const token = cookieValue(req, COOKIE);
  if (!token) return;
  const hash = sha256(token);
  const s = one<{ user_id: number; expires_at: number; last_seen_at: number }>('SELECT user_id, expires_at, last_seen_at FROM sessions WHERE id_hash = ?', hash);
  if (!s || s.expires_at < Date.now()) return;
  const user = one<UserRow>('SELECT * FROM users WHERE id = ? AND disabled = 0', s.user_id);
  if (!user) return;
  if (Date.now() - s.last_seen_at > 60_000) run('UPDATE sessions SET last_seen_at = ? WHERE id_hash = ?', Date.now(), hash);
  req.principal = { user, via: 'session', sessionHash: hash };
}

export class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

/** Throws unless signed in with at least this role. API tokens: "release" tokens only reach release routes. */
export function requireRole(req: FastifyRequest, role: Role, opts: { tokenScope?: 'release' } = {}): Principal {
  const p = req.principal;
  if (!p) throw new HttpError(401, 'Sign in required');
  if (p.via === 'token' && p.tokenScope === 'release' && opts.tokenScope !== 'release') throw new HttpError(403, 'This API token may only upload and roll out releases');
  if (RANK[p.user.role] < RANK[role]) throw new HttpError(403, `Needs the ${role} role`);
  // Browser sessions must send the custom header (blocks cross-site form posts).
  if (p.via === 'session' && req.method !== 'GET' && req.headers['x-fleet-csrf'] !== '1') throw new HttpError(403, 'Missing request header');
  return p;
}

// ── login ────────────────────────────────────────────────────

const attempts = new Map<string, { n: number; reset: number }>();

function ipLimited(ip: string): boolean {
  const now = Date.now();
  const a = attempts.get(ip);
  if (!a || a.reset < now) {
    attempts.set(ip, { n: 1, reset: now + 60_000 });
    return false;
  }
  a.n++;
  return a.n > 15;
}

export type LoginResult = { ok: true; user: UserRow } | { ok: false; status: number; error: string; needTotp?: boolean };

const DUMMY_HASH = hashPassword('not-a-real-password-just-timing');

export function checkLogin(ip: string, email: string, password: string, code: string | undefined): LoginResult {
  if (ipLimited(ip)) return { ok: false, status: 429, error: 'Too many tries. Wait a minute.' };
  const user = one<UserRow>('SELECT * FROM users WHERE email = ?', email.trim());
  if (!user) {
    verifyPassword(password, DUMMY_HASH);
    return { ok: false, status: 401, error: 'Wrong email or password' };
  }
  if (user.disabled) return { ok: false, status: 403, error: 'This account is disabled' };
  if (user.locked_until && user.locked_until > Date.now()) return { ok: false, status: 429, error: 'Too many wrong passwords. Try again in 15 minutes.' };
  if (!verifyPassword(password, user.password_hash)) {
    const n = user.failed_logins + 1;
    run('UPDATE users SET failed_logins = ?, locked_until = ? WHERE id = ?', n >= 5 ? 0 : n, n >= 5 ? Date.now() + 15 * 60_000 : null, user.id);
    return { ok: false, status: 401, error: 'Wrong email or password' };
  }
  if (user.totp_enabled && user.totp_secret) {
    if (!code) return { ok: false, status: 401, error: 'Enter the 6-digit code from your authenticator app', needTotp: true };
    if (!verifyTotp(open(user.totp_secret), code)) return { ok: false, status: 401, error: 'Wrong code', needTotp: true };
  }
  run('UPDATE users SET failed_logins = 0, locked_until = NULL, last_login_at = ? WHERE id = ?', Date.now(), user.id);
  return { ok: true, user };
}
