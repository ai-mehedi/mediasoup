import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import type { Readable } from 'node:stream';
import { promisify } from 'node:util';
import { config } from './config.js';
import { all, one, run } from './db.js';
import { getSetting } from './store.js';

const exec = promisify(execFile);

/**
 * A release is one .tar.gz of the PartyRTC server code, stored by the panel and uploaded to servers.
 * Sources: a folder on this machine, a git branch, or an upload (scripts/release.mjs).
 */

export interface Release {
  id: string;
  version: string;
  source: 'folder' | 'git' | 'upload';
  ref: string | null;
  commitSha: string | null;
  sha256: string;
  size: number;
  notes: string | null;
  createdBy: string | null;
  createdAt: number;
}

interface ReleaseRow {
  id: string; version: string; source: Release['source']; ref: string | null; commit_sha: string | null;
  sha256: string; size: number; notes: string | null; created_by: string | null; created_at: number;
}

const toRelease = (r: ReleaseRow): Release => ({
  id: r.id, version: r.version, source: r.source, ref: r.ref, commitSha: r.commit_sha, sha256: r.sha256,
  size: r.size, notes: r.notes, createdBy: r.created_by, createdAt: r.created_at,
});

export const listReleases = () => all<ReleaseRow>('SELECT * FROM releases ORDER BY created_at DESC').map(toRelease);
export function getRelease(id: string): Release | undefined {
  const r = one<ReleaseRow>('SELECT * FROM releases WHERE id = ?', id);
  return r ? toRelease(r) : undefined;
}
export const latestRelease = () => listReleases()[0];
export const releaseFile = (id: string) => path.join(config.releasesDir, `${id}.tar.gz`);

/** Files a PartyRTC server release must contain. */
export const REQUIRED_FILES = ['Dockerfile', 'docker-compose.yml', 'package.json', 'deploy/Caddyfile', 'deploy/turnserver.conf', 'deploy/sysctl-partyrtc.conf', 'src/index.ts'];

// cloud/ is this panel itself: it lives in the same repository but is not part of a media server release.
const EXCLUDES = ['cloud', 'node_modules', 'dist', 'dashboard/dist', 'data', '.env', '.env.*', '*.log', '.git', '.DS_Store', '._*'];

function newId(commit?: string | null): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, '0');
  const stamp = `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}-${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}`;
  const id = `r${stamp}-${(commit ?? crypto.randomBytes(3).toString('hex')).slice(0, 7)}`;
  // Two different builds of one commit in the same second (e.g. with local changes): keep both.
  return getRelease(id) ? `${id}-${crypto.randomBytes(2).toString('hex')}` : id;
}

async function fileSha256(file: string): Promise<string> {
  const h = crypto.createHash('sha256');
  await pipeline(fs.createReadStream(file), h);
  return h.digest('hex');
}

/** Checks the archive and reads the version from its package.json. */
export async function inspectArchive(file: string): Promise<{ version: string }> {
  let listing: string;
  try {
    ({ stdout: listing } = await exec('tar', ['-tzf', file], { maxBuffer: 64 * 1024 * 1024 }));
  } catch {
    throw new Error('Not a valid .tar.gz archive');
  }
  const entries = new Set(listing.split('\n').map((e) => e.replace(/^\.\//, '').replace(/\/$/, '')).filter(Boolean));
  for (const e of entries) {
    if (e.startsWith('/') || e.split('/').includes('..')) throw new Error(`Unsafe path in archive: ${e}`);
  }
  const missing = REQUIRED_FILES.filter((f) => !entries.has(f));
  if (missing.length) throw new Error(`This is not the PartyRTC server code: missing ${missing.join(', ')}`);
  const pkgName = listing.split('\n').find((e) => e.replace(/^\.\//, '') === 'package.json')!;
  const { stdout } = await exec('tar', ['-xOzf', file, pkgName], { maxBuffer: 1024 * 1024 });
  const version = String((JSON.parse(stdout) as { version?: string }).version ?? '0.0.0');
  return { version };
}

async function store(tmp: string, meta: { source: Release['source']; ref?: string | null; commitSha?: string | null; notes?: string | null; createdBy: string; version?: string }): Promise<Release> {
  try {
    const { version } = await inspectArchive(tmp);
    const sha = await fileSha256(tmp);
    const dup = one<ReleaseRow>('SELECT * FROM releases WHERE sha256 = ?', sha);
    if (dup) {
      fs.rmSync(tmp, { force: true });
      return toRelease(dup);
    }
    const id = newId(meta.commitSha ?? sha);
    fs.renameSync(tmp, releaseFile(id));
    const size = fs.statSync(releaseFile(id)).size;
    run(
      'INSERT INTO releases (id, version, source, ref, commit_sha, sha256, size, notes, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      id, meta.version || version, meta.source, meta.ref ?? null, meta.commitSha ?? null, sha, size, meta.notes ?? null, meta.createdBy, Date.now(),
    );
    return getRelease(id)!;
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e;
  }
}

function tmpFile(): string {
  fs.mkdirSync(config.releasesDir, { recursive: true });
  return path.join(config.releasesDir, `.tmp-${crypto.randomBytes(6).toString('hex')}.tar.gz`);
}

/** Packs a folder on this machine (SOURCE_DIR), leaving out build output, data and .env files. */
export async function releaseFromFolder(dir: string, createdBy: string, notes?: string): Promise<Release> {
  if (!dir) throw new Error('No source folder: set SOURCE_DIR in the panel .env (e.g. ..)');
  if (!fs.existsSync(path.join(dir, 'package.json'))) throw new Error(`${dir} has no package.json`);
  const tmp = tmpFile();
  const args = ['-czf', tmp, ...EXCLUDES.flatMap((e) => ['--exclude', e]), '-C', dir, '.'];
  await exec('tar', args, { env: { ...process.env, COPYFILE_DISABLE: '1' }, maxBuffer: 16 * 1024 * 1024 });
  let commit: string | null = null;
  let dirty = false;
  try {
    commit = (await exec('git', ['-C', dir, 'rev-parse', 'HEAD'])).stdout.trim() || null;
    dirty = (await exec('git', ['-C', dir, 'status', '--porcelain'])).stdout.trim() !== '';
  } catch {
    // not a git checkout
  }
  return store(tmp, { source: 'folder', ref: dirty ? 'local changes' : null, commitSha: commit, notes: notes ?? null, createdBy });
}

const MAX_UPLOAD = 300 * 1024 * 1024;

/** Stores an uploaded .tar.gz (from scripts/release.mjs or the browser). */
export async function releaseFromUpload(body: Readable, meta: { createdBy: string; notes?: string; ref?: string; commitSha?: string }): Promise<Release> {
  const tmp = tmpFile();
  let size = 0;
  body.on('data', (c: Buffer) => {
    size += c.length;
    if (size > MAX_UPLOAD) body.destroy(new Error('Release is larger than 300 MB'));
  });
  await pipeline(body, fs.createWriteStream(tmp, { mode: 0o600 }));
  return store(tmp, { source: 'upload', notes: meta.notes ?? null, ref: meta.ref ?? null, commitSha: meta.commitSha ?? null, createdBy: meta.createdBy });
}

// ── git ──────────────────────────────────────────────────────

function gitEnv(): NodeJS.ProcessEnv {
  fs.mkdirSync(config.gitDir, { recursive: true });
  const askpass = path.join(config.gitDir, 'askpass.sh');
  if (!fs.existsSync(askpass)) {
    fs.writeFileSync(askpass, '#!/bin/sh\ncase "$1" in Username*) echo x-access-token ;; *) echo "$FLEET_GIT_TOKEN" ;; esac\n', { mode: 0o700 });
  }
  return { ...process.env, GIT_ASKPASS: askpass, FLEET_GIT_TOKEN: getSetting('gitToken'), GIT_TERMINAL_PROMPT: '0' };
}

function gitSource(): { url: string; branch: string } {
  const url = getSetting('gitUrl');
  const branch = getSetting('gitBranch') || 'main';
  if (!url) throw new Error('Set the git repository in Settings first');
  if (!/^(https:\/\/|git@[\w.-]+:)[\w./~-]+$/.test(url)) throw new Error('Git URL must look like https://github.com/you/repo.git');
  if (!/^[\w./-]+$/.test(branch) || branch.startsWith('-')) throw new Error('Invalid branch name');
  return { url, branch };
}

/** Fetches the branch and returns its newest commit. */
export async function gitHead(): Promise<{ sha: string; subject: string; branch: string }> {
  const { url, branch } = gitSource();
  const repo = path.join(config.gitDir, 'repo.git');
  const env = gitEnv();
  if (!fs.existsSync(repo)) await exec('git', ['init', '--bare', '-q', repo], { env });
  await exec('git', ['-C', repo, 'fetch', '--depth', '50', '--force', '--', url, `+refs/heads/${branch}:refs/heads/${branch}`], { env, timeout: 120_000 });
  const sha = (await exec('git', ['-C', repo, 'rev-parse', `refs/heads/${branch}`], { env })).stdout.trim();
  const subject = (await exec('git', ['-C', repo, 'log', '-1', '--format=%s', sha], { env })).stdout.trim();
  return { sha, subject, branch };
}

export async function releaseFromGit(createdBy: string, notes?: string): Promise<Release> {
  const head = await gitHead();
  const existing = one<ReleaseRow>("SELECT * FROM releases WHERE source = 'git' AND commit_sha = ?", head.sha);
  if (existing) return toRelease(existing);
  const tmp = tmpFile();
  const repo = path.join(config.gitDir, 'repo.git');
  await exec('git', ['-C', repo, 'archive', '--format=tar.gz', '-o', tmp, head.sha, '--', '.', ':(exclude)cloud'], { env: gitEnv() });
  return store(tmp, { source: 'git', ref: head.branch, commitSha: head.sha, notes: notes ?? head.subject, createdBy });
}

export function deleteRelease(id: string): void {
  const inUse = one<{ n: number }>('SELECT COUNT(*) n FROM servers WHERE release_id = ? OR previous_release_id = ?', id, id)!.n;
  if (inUse) throw new Error('This release is running on a server (or kept for rollback)');
  run('DELETE FROM releases WHERE id = ?', id);
  fs.rmSync(releaseFile(id), { force: true });
}
