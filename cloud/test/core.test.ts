import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-test-'));
process.env.DATA_DIR = tmp;
process.env.MASTER_KEY = crypto.randomBytes(32).toString('hex');
process.env.PUBLIC_URL = 'https://cloud.test';
process.env.SOURCE_DIR = path.resolve(import.meta.dirname, '../..');
process.env.LOG_LEVEL = 'silent';

const cryptoMod = await import('../src/crypto.js');
const db = await import('../src/db.js');
cryptoMod.loadMasterKey();
db.openDb();
const store = await import('../src/store.js');
const remote = await import('../src/remote.js');
const rooms = await import('../src/rooms.js');
const apps = await import('../src/apps.js');
const releases = await import('../src/releases.js');
const monitor = await import('../src/monitor.js');
const { buildServer } = await import('../src/http/server.js');
const admin = await import('../src/http/admin.js');
await import('../src/ops.js');

function readyServer(name: string, opts: { countries?: string[]; peers?: number; cpu?: number; maxPeers?: number; health?: 'up' | 'down' | 'degraded'; seenAgoMs?: number } = {}) {
  const s = store.createServer({ name, host: `10.0.0.${Math.floor(Math.random() * 250)}`, sshPort: 22, sshUser: 'root', domain: `${name}.rtc.test`, region: name, countries: opts.countries ?? [], maxPeers: opts.maxPeers ?? 1000, autoHeal: true });
  store.saveServerSecrets(s.id, { jwtSecret: `jwt-${name}`, apiKey: `key-${name}`, adminPassword: 'x', turnSecret: 'y', webhookSecret: `hook-${name}` });
  return store.updateServer(s.id, {
    status: 'ready', health: opts.health ?? 'up', lastSeenAt: Date.now() - (opts.seenAgoMs ?? 1000),
    load: { peers: opts.peers ?? 0, cpuMax: opts.cpu ?? 5, rooms: 0 },
  }, { quiet: true });
}

function verifyJwt(token: string, secret: string): Record<string, unknown> {
  const [h, p, sig] = token.split('.');
  const expected = crypto.createHmac('sha256', secret).update(`${h}.${p}`).digest('base64url');
  assert.equal(sig, expected, `token must be signed with ${secret}`);
  return JSON.parse(Buffer.from(p!, 'base64url').toString()) as Record<string, unknown>;
}

function reset() {
  db.run('DELETE FROM rooms');
  db.run('DELETE FROM servers');
  db.run('DELETE FROM apps');
}

after(() => {
  db.closeDb();
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('crypto', () => {
  test('seal / open round trip, tamper detected', () => {
    const s = cryptoMod.seal('hello');
    assert.equal(cryptoMod.open(s), 'hello');
    const parts = s.split('.');
    parts[3] = Buffer.from('xxxxx').toString('base64url');
    assert.throws(() => cryptoMod.open(parts.join('.')));
  });

  test('passwords', () => {
    const h = cryptoMod.hashPassword('correct horse battery');
    assert.ok(cryptoMod.verifyPassword('correct horse battery', h));
    assert.ok(!cryptoMod.verifyPassword('wrong', h));
    assert.equal(cryptoMod.passwordProblem('short'), 'Use at least 12 characters');
  });

  test('TOTP matches RFC 6238 test vector', () => {
    const secret = cryptoMod.base32Encode(Buffer.from('12345678901234567890'));
    assert.equal(cryptoMod.totp(secret, 59_000, 8), '94287082');
    assert.equal(cryptoMod.totp(secret, 1111111109_000, 8), '07081804');
    assert.ok(cryptoMod.verifyTotp(secret, cryptoMod.totp(secret, Date.now())));
  });
});

describe('server settings (.env)', () => {
  test('managed keys win, overrides and existing values are kept', () => {
    const env = remote.parseEnv(remote.renderEnv({
      server: { domain: 'rtc.test', envOverrides: { ALLOW_VIDEO: 'false', JWT_SECRET: 'evil' } },
      secrets: { jwtSecret: 'J', apiKey: 'A', adminPassword: 'P', turnSecret: 'T', webhookSecret: 'W' },
      publicIp: '1.2.3.4', privateIp: '10.0.0.5', rtcPort: 41000, acmeEmail: 'a@b.co',
      existing: { CUSTOM: 'yes', API_KEY: 'old' }, webhookUrl: 'https://cloud.test/hooks/partyrtc/1',
    }));
    assert.equal(env.JWT_SECRET, 'J');
    assert.equal(env.API_KEY, 'A');
    assert.equal(env.ALLOW_VIDEO, 'false');
    assert.equal(env.CUSTOM, 'yes');
    assert.equal(env.RTC_PORT, '41000');
    assert.equal(env.TURN_EXTERNAL_IP, '1.2.3.4/10.0.0.5');
    assert.equal(env.WEBHOOK_URL, 'https://cloud.test/hooks/partyrtc/1');
    assert.equal(env.WEBHOOK_SECRET, 'W');
    assert.match(env.TURN_URLS!, /turns:rtc\.test:5349/);
  });

  test('overrides may not touch panel-managed keys', () => {
    assert.match(remote.validateEnvOverrides({ DOMAIN: 'x' })!, /set by the panel/);
    assert.match(remote.validateEnvOverrides({ 'bad key': 'x' })!, /Bad setting name/);
    assert.equal(remote.validateEnvOverrides({ NUM_WORKERS: '4' }), null);
  });

  test('requirements', () => {
    assert.deepEqual(remote.checkRequirements({ osId: 'ubuntu', arch: 'x86_64', ramMb: 2000, diskFreeMb: 20000 }), []);
    assert.equal(remote.checkRequirements({ osId: 'centos', arch: 'x86_64', ramMb: 512, diskFreeMb: 1000 }).length, 3);
  });
});

describe('load balancer', () => {
  before(reset);

  test('country first, then region group, then global, least busy wins', () => {
    reset();
    readyServer('in', { countries: ['IN'], peers: 600 });
    readyServer('ae', { countries: ['AE'] });
    readyServer('sg', { peers: 100 });
    assert.equal(rooms.pickServer('IN')!.server.name, 'in');
    // BD is in the South Asia group → India's server.
    assert.equal(rooms.pickServer('BD')!.server.name, 'in');
    // GB: no country / group server → servers serving every country.
    assert.equal(rooms.pickServer('GB')!.server.name, 'sg');
  });

  test('skips down, stale, draining, degraded and full servers', () => {
    reset();
    readyServer('down', { health: 'down' });
    readyServer('stale', { seenAgoMs: 120_000 });
    const d = readyServer('drain');
    store.updateServer(d.id, { draining: true }, { quiet: true });
    readyServer('hot', { health: 'degraded', cpu: 95 });
    readyServer('full', { peers: 950 });
    readyServer('good', { peers: 700 });
    assert.equal(rooms.pickServer(null)!.server.name, 'good');
  });

  test('busy core counts even with few people', () => {
    reset();
    readyServer('hotcore', { peers: 10, cpu: 70 });
    readyServer('calm', { peers: 300, cpu: 10 });
    assert.equal(rooms.pickServer(null)!.server.name, 'calm');
  });
});

describe('rooms and tokens', () => {
  test('a room is sticky, tokens are signed with the room server secret, and the room moves only after a long outage', () => {
    reset();
    const a = readyServer('a', { countries: ['IN'] });
    readyServer('b', { peers: 400 });
    const { app } = apps.createApp('Momoin');
    const host = rooms.joinRoom(app, 'stream-1', { user: { id: '1', name: 'Asha' }, role: 'host', publish: true, country: 'IN' });
    assert.equal(host.url, 'https://a.rtc.test');
    assert.ok(host.created);
    const claims = verifyJwt(host.token, 'jwt-a');
    assert.equal(claims.roomId, 'stream-1');
    assert.equal(claims.role, 'host');
    assert.equal(claims.publish, true);

    const viewer = rooms.joinRoom(app, 'stream-1', { user: { id: '2', name: 'Ravi' }, role: 'user', country: 'GB' });
    assert.equal(viewer.url, 'https://a.rtc.test');
    assert.ok(!viewer.created);

    // A missed check: stays.
    store.updateServer(a.id, { health: 'down', lastSeenAt: Date.now() - 30_000 }, { quiet: true });
    assert.equal(rooms.joinRoom(app, 'stream-1', { user: { id: '3', name: 'x' }, role: 'user' }).url, 'https://a.rtc.test');
    // Down for minutes: moves.
    store.updateServer(a.id, { health: 'down', lastSeenAt: Date.now() - 5 * 60_000 }, { quiet: true });
    const moved = rooms.joinRoom(app, 'stream-1', { user: { id: '3', name: 'x' }, role: 'user' });
    assert.equal(moved.url, 'https://b.rtc.test');
    assert.ok(moved.moved);
    verifyJwt(moved.token, 'jwt-b');
  });

  test('second app gets a room prefix; room limits apply', () => {
    reset();
    readyServer('a');
    const first = apps.createApp('One').app;
    const second = apps.updateApp(apps.createApp('Two').app.id, { limits: { maxRooms: 1 } });
    assert.equal(first.roomPrefix, '');
    assert.match(second.roomPrefix, /^a[0-9a-f]{4}-$/);
    const r = rooms.joinRoom(second, 'live', { user: { id: '1', name: 'x' }, role: 'host' });
    assert.equal(r.mediaRoomId, `${second.roomPrefix}live`);
    assert.equal(verifyJwt(r.token, 'jwt-a').roomId, `${second.roomPrefix}live`);
    assert.throws(() => rooms.joinRoom(second, 'other', { user: { id: '1', name: 'x' }, role: 'host' }), /1 live rooms at once/);
    assert.throws(() => rooms.joinRoom(first, 'bad room!', { user: { id: '1', name: 'x' }, role: 'host' }), /Room id/);
  });

  test('server webhooks: signature checked, directory updated, event queued for the app', () => {
    reset();
    const s = readyServer('a');
    const { app } = apps.createApp('Hooked');
    apps.updateApp(app.id, { webhookUrl: 'https://app.test/hook' });
    rooms.onRoomEvent(rooms.queueAppEvent);
    rooms.joinRoom(apps.getApp(app.id)!, 'r1', { user: { id: '1', name: 'x' }, role: 'host' });
    const body = JSON.stringify({ type: 'room.closed', roomId: 'r1', reason: 'empty' });
    const sig = crypto.createHmac('sha256', 'hook-a').update(body).digest('hex');
    assert.ok(rooms.verifyServerWebhook(s.id, body, sig));
    assert.ok(!rooms.verifyServerWebhook(s.id, body, 'f'.repeat(64)));
    rooms.handleServerEvent(s.id, JSON.parse(body));
    assert.equal(rooms.openRoom('r1'), undefined);
    const d = db.one<{ type: string; body: string }>('SELECT type, body FROM webhook_deliveries WHERE app_id = ?', app.id)!;
    assert.equal(d.type, 'room.closed');
    assert.equal(JSON.parse(d.body).room, 'r1');
  });
});

describe('monitor', () => {
  test('health classification', () => {
    assert.equal(monitor.classify({ cpuMax: 20, peers: 10, responseMs: 100 }, 1000), 'up');
    assert.equal(monitor.classify({ cpuMax: 90, peers: 10, responseMs: 100 }, 1000), 'degraded');
    assert.equal(monitor.classify({ cpuMax: 20, peers: 950, responseMs: 100 }, 1000), 'degraded');
  });
});

describe('releases', () => {
  test('builds a release from the PartyRTC folder, skips node_modules / .env, de-duplicates', async () => {
    const r = await releases.releaseFromFolder(process.env.SOURCE_DIR!, 'test');
    assert.match(r.id, /^r\d{8}-\d{6}-/);
    const { execFileSync } = await import('node:child_process');
    const list = execFileSync('tar', ['-tzf', releases.releaseFile(r.id)]).toString();
    assert.ok(!/node_modules\//.test(list));
    assert.ok(!/(^|\/)\.env$/m.test(list));
    assert.ok(/docker-compose\.yml/.test(list));
    assert.ok(!/(^|\/)cloud\//m.test(list), 'the panel itself is not part of a media server release');
    const again = await releases.releaseFromFolder(process.env.SOURCE_DIR!, 'test');
    assert.equal(again.id, r.id);
  });

  test('different builds of the same commit in the same second get their own ids', async () => {
    const { Readable } = await import('node:stream');
    const { execFileSync } = await import('node:child_process');
    const ids = new Set<string>();
    for (let i = 0; i < 3; i++) {
      const dir = fs.mkdtempSync(path.join(tmp, 'same-commit'));
      for (const f of releases.REQUIRED_FILES) {
        fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
        fs.writeFileSync(path.join(dir, f), f === 'package.json' ? '{"version":"1.0.0"}' : `build ${i}`);
      }
      const tarFile = path.join(dir, '..', `same-${i}.tar.gz`);
      execFileSync('tar', ['-czf', tarFile, '-C', dir, '.'], { env: { ...process.env, COPYFILE_DISABLE: '1' } });
      const r = await releases.releaseFromUpload(Readable.from(fs.readFileSync(tarFile)), { createdBy: 'test', commitSha: 'abcdef1234567' });
      ids.add(r.id);
    }
    assert.equal(ids.size, 3);
  });

  test('rejects an archive that is not PartyRTC', async () => {
    const dir = fs.mkdtempSync(path.join(tmp, 'x'));
    fs.writeFileSync(path.join(dir, 'package.json'), '{}');
    await assert.rejects(releases.releaseFromFolder(dir, 'test'), /not the PartyRTC server code/);
  });
});

describe('HTTP', () => {
  let http: Awaited<ReturnType<typeof buildServer>>;
  let cookie = '';
  let setupCode = '';
  const csrf = { 'x-fleet-csrf': '1' };

  before(async () => {
    db.run('DELETE FROM users');
    admin.ensureSetupCode((m) => {
      setupCode = /code to create the owner: (\S+)/.exec(m)![1]!;
    });
    http = await buildServer({ logger: false });
  });
  after(() => http.close());

  const call = (method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, payload?: unknown, headers: Record<string, string> = {}) =>
    http.inject({ method, url, payload: payload as object, headers: { cookie, ...(method === 'GET' ? {} : csrf), ...headers } });

  test('first owner needs the setup code; then login works and CSRF header is required', async () => {
    assert.equal((await call('GET', '/api/servers')).statusCode, 401);
    assert.equal((await call('POST', '/api/auth/setup', { code: 'nope', email: 'o@x.co', name: 'Owner', password: 'a long enough password' })).statusCode, 403);
    const ok = await call('POST', '/api/auth/setup', { code: setupCode, email: 'o@x.co', name: 'Owner', password: 'a long enough password' });
    assert.equal(ok.statusCode, 200);
    cookie = String(ok.headers['set-cookie']).split(';')[0]!;
    assert.match(String(ok.headers['set-cookie']), /HttpOnly; SameSite=Strict/);
    assert.equal((await call('POST', '/api/auth/setup', { code: setupCode, email: 'p@x.co', name: 'P', password: 'a long enough password' })).statusCode, 409);
    assert.equal((await http.inject({ method: 'POST', url: '/api/apps', payload: { name: 'X' }, headers: { cookie } })).statusCode, 403);

    const bad = await http.inject({ method: 'POST', url: '/api/auth/login', payload: { email: 'o@x.co', password: 'wrong password here' } });
    assert.equal(bad.statusCode, 401);
    const good = await http.inject({ method: 'POST', url: '/api/auth/login', payload: { email: 'o@x.co', password: 'a long enough password' } });
    assert.equal(good.statusCode, 200);
  });

  test('app key: join through the public API, viewers get the same server, wrong key refused', async () => {
    reset();
    readyServer('mumbai', { countries: ['IN'] });
    readyServer('sg');
    const created = await call('POST', '/api/apps', { name: 'Momoin' });
    assert.equal(created.statusCode, 200);
    const { key } = created.json() as { key: string };
    assert.match(key, /^prtc_live_/);

    const join = await http.inject({ method: 'POST', url: '/v1/rooms/stream-9/join', headers: { authorization: `Bearer ${key}` }, payload: { user: { id: 42, name: 'Asha' }, role: 'host', publish: true, client: { country: 'IN' } } });
    assert.equal(join.statusCode, 200, join.body);
    const j = join.json() as { url: string; token: string; created: boolean };
    assert.equal(j.url, 'https://mumbai.rtc.test');
    assert.equal(verifyJwt(j.token, 'jwt-mumbai').sub, '42');

    const v = await http.inject({ method: 'POST', url: '/v1/rooms/stream-9/join', headers: { authorization: `Bearer ${key}` }, payload: { user: { id: '7', name: 'V' }, role: 'listener', client: { country: 'GB' } } });
    assert.equal((v.json() as { url: string }).url, 'https://mumbai.rtc.test');
    assert.equal(verifyJwt((v.json() as { token: string }).token, 'jwt-mumbai').publish, false);

    assert.equal((await http.inject({ method: 'POST', url: '/v1/rooms/x/join', headers: { authorization: 'Bearer prtc_live_wrong' }, payload: {} })).statusCode, 401);
    const bad = await http.inject({ method: 'POST', url: '/v1/rooms/x/join', headers: { authorization: `Bearer ${key}` }, payload: { user: {} } });
    assert.equal(bad.statusCode, 400);
    assert.equal((bad.json() as { error: string }).error, 'bad_request');

    const list = await http.inject({ method: 'GET', url: '/v1/rooms', headers: { authorization: `Bearer ${key}` } });
    assert.equal((list.json() as { rooms: unknown[] }).rooms.length, 1);
    const status = await http.inject({ method: 'GET', url: '/v1/status', headers: { authorization: `Bearer ${key}` } });
    assert.equal((status.json() as { total: number }).total, 2);
  });

  test('server secrets are never in server lists; settings hide secret values', async () => {
    const list = await call('GET', '/api/servers');
    assert.equal(list.statusCode, 200);
    assert.ok(!list.body.includes('jwt-mumbai'));
    await call('PUT', '/api/settings', { momoinToken: 'super-secret-token', acmeEmail: 'ops@momoin.app' });
    const s = await call('GET', '/api/settings');
    assert.ok(!s.body.includes('super-secret-token'));
    assert.ok(s.body.includes('ops@momoin.app'));
    assert.match((s.json() as { sshPublicKey: string }).sshPublicKey, /^ssh-ed25519 /);
  });

  test('adding a server queues setup and never stores the password', async () => {
    const r = await call('POST', '/api/servers', { name: 'rtc-new', host: '203.0.113.9', sshUser: 'root', password: 'Pa55word-on-the-box', countries: ['in'] });
    assert.equal(r.statusCode, 200, r.body);
    const { jobId, server } = r.json() as { jobId: number; server: { countries: string[] } };
    assert.deepEqual(server.countries, ['IN']);
    const dump = JSON.stringify(db.all('SELECT * FROM jobs')) + JSON.stringify(db.all('SELECT * FROM servers')) + JSON.stringify(db.all('SELECT * FROM job_logs')) + JSON.stringify(db.all('SELECT * FROM audit'));
    assert.ok(!dump.includes('Pa55word-on-the-box'));
    assert.ok(jobId > 0);
    assert.equal((await call('POST', '/api/servers', { name: 'rtc-new', host: '203.0.113.10', password: 'x' })).statusCode, 409);
  });

  test('room actions through the app key reach the room\'s media server (mute, kick)', async () => {
    reset();
    readyServer('mumbai', { countries: ['IN'] });
    const { key } = (await call('POST', '/api/apps', { name: 'MuteApp' })).json() as { key: string };
    const auth = { authorization: `Bearer ${key}` };
    assert.equal((await http.inject({ method: 'POST', url: '/v1/rooms/live-1/join', headers: auth, payload: { user: { id: 1, name: 'H' }, role: 'host', client: { country: 'IN' } } })).statusCode, 200);

    const calls: { url: string; body: unknown; key: unknown }[] = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (url: string, init: RequestInit) => {
      calls.push({ url: String(url), body: init.body ? JSON.parse(String(init.body)) : null, key: (init.headers as Record<string, string>)['x-api-key'] });
      return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch;
    try {
      const mute = await http.inject({ method: 'POST', url: '/v1/rooms/live-1/mute', headers: auth, payload: { userId: 7 } });
      assert.equal(mute.statusCode, 200, mute.body);
      const unmute = await http.inject({ method: 'POST', url: '/v1/rooms/live-1/mute', headers: auth, payload: { userId: '7', muted: false } });
      assert.equal(unmute.statusCode, 200);
      const kick = await http.inject({ method: 'POST', url: '/v1/rooms/live-1/kick', headers: auth, payload: { userId: '7', ban: true } });
      assert.equal(kick.statusCode, 200);
    } finally {
      globalThis.fetch = realFetch;
    }
    assert.equal(calls.length, 3);
    assert.match(calls[0]!.url, /^https:\/\/mumbai\.rtc\.test\/v1\/rooms\/[^/]*live-1\/mute$/);
    assert.deepEqual(calls[0]!.body, { peerId: '7', muted: true });
    assert.deepEqual(calls[1]!.body, { peerId: '7', muted: false });
    assert.deepEqual(calls[2]!.body, { peerId: '7', ban: true });
    assert.equal(calls[0]!.key, 'key-mumbai');
    assert.equal((await http.inject({ method: 'POST', url: '/v1/rooms/no-such-room/mute', headers: auth, payload: { userId: '7' } })).statusCode, 404);
  });

  test('a release API token uploads a release but cannot manage servers', async () => {
    const t = await call('POST', '/api/tokens', { name: 'CI', scope: 'release' });
    assert.equal(t.statusCode, 200);
    const { token } = t.json() as { token: string };
    const bearer = { authorization: `Bearer ${token}` };
    assert.equal((await http.inject({ method: 'GET', url: '/api/servers', headers: bearer })).statusCode, 403);
    assert.equal((await http.inject({ method: 'GET', url: '/api/releases', headers: bearer })).statusCode, 200);

    const tarFile = path.join(tmp, 'upload.tar.gz');
    const { execFileSync } = await import('node:child_process');
    execFileSync('tar', ['-czf', tarFile, '--exclude', 'cloud', '--exclude', 'node_modules', '--exclude', 'dist', '--exclude', 'data', '--exclude', '.git', '-C', process.env.SOURCE_DIR!, '.'], { env: { ...process.env, COPYFILE_DISABLE: '1' } });
    const up = await http.inject({ method: 'POST', url: '/api/releases/upload?notes=ci&commit=abc1234', headers: { ...bearer, 'content-type': 'application/gzip' }, payload: fs.readFileSync(tarFile) });
    assert.equal(up.statusCode, 200, up.body);
    const { release } = up.json() as { release: { id: string; source: string; commitSha: string } };
    assert.equal(release.source, 'upload');
    assert.equal(release.commitSha, 'abc1234');

    const junk = await http.inject({ method: 'POST', url: '/api/releases/upload', headers: { ...bearer, 'content-type': 'application/gzip' }, payload: Buffer.from('not a tarball') });
    assert.ok(junk.statusCode >= 400);
  });

  test('UI is served with security headers', async () => {
    const r = await http.inject({ method: 'GET', url: '/' });
    assert.equal(r.statusCode, 200);
    assert.match(String(r.headers['content-security-policy']), /default-src 'self'/);
    assert.match(r.body, /<script type="module" src="\/dist\/app\.js">/);
    // Client-side routes fall back to the app; API paths do not.
    assert.match((await http.inject({ method: 'GET', url: '/servers/1' })).body, /PartyRTC Cloud/);
    assert.equal((await http.inject({ method: 'GET', url: '/api/nope' })).statusCode, 404);
  });
});
