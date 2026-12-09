#!/usr/bin/env node
// Packs the PartyRTC media server code, uploads it to the panel as a release and (optionally) rolls it out.
//
//   PANEL_URL=https://cloud.example.com PANEL_TOKEN=flt_... npm run release -- --dir .. --rollout
//
// Options:
//   --dir <folder>        media server code (default: SOURCE_DIR, else the repository root above cloud/)
//   --notes "<text>"      release notes
//   --rollout             roll it out after the upload, and follow the job log until it ends
//   --servers a,b         only these servers (names); default: every ready server
//   --drain <seconds>     wait at most this long for lives to end on each server
//   --continue-on-error   keep going when one server fails
//   --force               also servers already on this release
//
// PANEL_TOKEN: Team → API tokens → scope "release". Exit code is non-zero when anything fails (good for CI).
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { parseArgs, promisify } from 'node:util';

const exec = promisify(execFile);

const { values: opt } = parseArgs({
  options: {
    dir: { type: 'string' },
    notes: { type: 'string' },
    rollout: { type: 'boolean', default: false },
    servers: { type: 'string' },
    drain: { type: 'string' },
    'continue-on-error': { type: 'boolean', default: false },
    force: { type: 'boolean', default: false },
    help: { type: 'boolean', short: 'h', default: false },
  },
});

if (opt.help) {
  const src = fs.readFileSync(new URL(import.meta.url), 'utf8');
  console.log(src.split('\n').filter((l) => l.startsWith('//')).map((l) => l.slice(3)).join('\n'));
  process.exit(0);
}

const panel = (process.env.PANEL_URL ?? '').replace(/\/+$/, '');
const token = process.env.PANEL_TOKEN ?? '';
if (!panel || !token) fail('Set PANEL_URL and PANEL_TOKEN (Team → API tokens, scope "release").');

const dir = path.resolve(opt.dir ?? process.env.SOURCE_DIR ?? path.join(import.meta.dirname, '../..'));
if (!fs.existsSync(path.join(dir, 'package.json'))) fail(`${dir} has no package.json: pass --dir <media server folder>`);

const EXCLUDES = ['cloud', 'node_modules', 'dist', 'dashboard/dist', 'data', '.env', '.env.*', '*.log', '.git', '.DS_Store', '._*'];

function fail(msg) {
  console.error(`✖ ${msg}`);
  process.exit(1);
}

async function api(method, p, body, headers = {}) {
  const res = await fetch(`${panel}/api/${p}`, {
    method,
    headers: { authorization: `Bearer ${token}`, ...(body && !(body instanceof Readable) ? { 'content-type': 'application/json' } : {}), ...headers },
    body: body instanceof Readable ? Readable.toWeb(body) : body ? JSON.stringify(body) : undefined,
    ...(body instanceof Readable ? { duplex: 'half' } : {}),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`${method} /api/${p}: ${data.error ?? `HTTP ${res.status}`}`);
  return data;
}

async function git(args) {
  try {
    return (await exec('git', ['-C', dir, ...args])).stdout.trim();
  } catch {
    return '';
  }
}

const tmp = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'prtc-release-')), 'release.tar.gz');
process.on('exit', () => fs.rmSync(path.dirname(tmp), { recursive: true, force: true }));
try {
  console.log(`• Packing ${dir}`);
  await exec('tar', ['-czf', tmp, ...EXCLUDES.flatMap((e) => ['--exclude', e]), '-C', dir, '.'], { env: { ...process.env, COPYFILE_DISABLE: '1' } });
  const size = fs.statSync(tmp).size;
  const commit = await git(['rev-parse', 'HEAD']);
  const branch = await git(['rev-parse', '--abbrev-ref', 'HEAD']);
  const dirty = (await git(['status', '--porcelain'])) !== '';
  const q = new URLSearchParams();
  if (opt.notes) q.set('notes', opt.notes);
  if (commit) q.set('commit', commit);
  if (branch) q.set('ref', dirty ? `${branch} (local changes)` : branch);

  console.log(`• Uploading ${(size / 1024 / 1024).toFixed(1)} MB to ${panel}`);
  const { release } = await api('POST', `releases/upload?${q}`, fs.createReadStream(tmp), { 'content-type': 'application/gzip', 'content-length': String(size) });
  console.log(`✔ Release ${release.id} (version ${release.version})`);

  if (!opt.rollout) {
    console.log('  Roll it out in the panel (Releases), or run again with --rollout.');
    process.exit(0);
  }

  let serverIds;
  if (opt.servers) {
    const { servers } = await api('GET', 'servers').catch(() => fail('Listing servers needs an "admin" token; leave out --servers to roll out to every server.'));
    const names = opt.servers.split(',').map((s) => s.trim()).filter(Boolean);
    serverIds = names.map((n) => servers.find((s) => s.name === n)?.id ?? fail(`No server named ${n}`));
  }
  const { jobId } = await api('POST', `releases/${release.id}/rollout`, {
    ...(serverIds ? { serverIds } : {}),
    force: opt.force,
    continueOnError: opt['continue-on-error'],
    ...(opt.drain ? { drainTimeoutSec: Number(opt.drain) } : {}),
  });
  console.log(`• Rollout job #${jobId} started`);

  let after = 0;
  for (;;) {
    const { job, logs } = await api('GET', `jobs/${jobId}?after=${after}`);
    for (const l of logs) {
      console.log(`  ${new Date(l.ts).toISOString().slice(11, 19)} ${l.level === 'error' ? '✖' : l.level === 'warn' ? '!' : ' '} ${l.line}`);
      after = l.id;
    }
    if (['succeeded', 'failed', 'cancelled'].includes(job.status)) {
      if (job.status === 'succeeded') console.log(`✔ Rollout done`);
      else fail(`Rollout ${job.status}${job.error ? `: ${job.error}` : ''}`);
      break;
    }
    await new Promise((r) => setTimeout(r, 2000));
  }
} catch (e) {
  fail(e.message);
}
