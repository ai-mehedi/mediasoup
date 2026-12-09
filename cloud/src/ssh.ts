import crypto from 'node:crypto';
import ssh2, { type ClientChannel, type ConnectConfig } from 'ssh2';

const { Client, utils } = ssh2;
type Client = InstanceType<typeof Client>;
import { open, seal } from './crypto.js';
import { one, run } from './db.js';

export interface SshTarget {
  host: string;
  port: number;
  username: string;
  /** Only while bootstrapping: never stored. */
  password?: string;
  /** The panel's own key (the default once installed). */
  useFleetKey?: boolean;
  /** Pinned "SHA256:..." fingerprint; null = first connection (trust on first use). */
  hostKey: string | null;
}

export class HostKeyChangedError extends Error {
  constructor(readonly expected: string, readonly got: string) {
    super(
      `The server's identity (SSH host key) changed: expected ${expected}, got ${got}. ` +
        'If you reinstalled the server this is expected: press "Trust new host key". Otherwise someone may be intercepting the connection.',
    );
  }
}

export class CommandError extends Error {
  constructor(readonly code: number | null, readonly output: string, label: string) {
    const tail = output.trim().split('\n').slice(-8).join('\n');
    super(`${label} failed (exit ${code ?? 'signal'})${tail ? `:\n${tail}` : ''}`);
  }
}

export interface ExecOptions {
  /** Each output line (already without ANSI colours). */
  onLine?: (line: string, stream: 'out' | 'err') => void;
  timeoutMs?: number;
  signal?: AbortSignal;
  /** Label for errors ("Install Docker"). */
  label?: string;
  /** Do not throw on non-zero exit. */
  allowFail?: boolean;
  /** For non-root logins before passwordless sudo exists: sudo -S with this password. */
  sudoPassword?: string;
}

export interface ExecResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

export function fingerprint(key: Buffer): string {
  return `SHA256:${crypto.createHash('sha256').update(key).digest('base64').replace(/=+$/, '')}`;
}

const ANSI = /\x1b\[[0-9;?]*[A-Za-z]/g;

/** Wraps a bash script so quoting never matters: the script travels base64-encoded. */
export function wrapScript(script: string, sudo: 'none' | 'n' | 'S'): string {
  const b64 = Buffer.from(`set -euo pipefail\n${script}`, 'utf8').toString('base64');
  const body = `bash -c "$(printf %s ${b64} | base64 -d)"`;
  if (sudo === 'n') return `sudo -n ${body}`;
  if (sudo === 'S') return `sudo -S -p '' ${body}`;
  return body;
}

export class Ssh {
  private constructor(private readonly conn: Client, readonly target: SshTarget, readonly hostKey: string) {}

  get isRoot(): boolean {
    return this.target.username === 'root';
  }

  static connect(target: SshTarget, opts: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<Ssh> {
    return new Promise((resolve, reject) => {
      const conn = new Client();
      let seen: string | null = null;
      let mismatch: HostKeyChangedError | null = null;
      let settled = false;
      const fail = (e: Error) => {
        if (settled) return;
        settled = true;
        conn.end();
        reject(e);
      };
      opts.signal?.addEventListener('abort', () => fail(new Error('Cancelled')), { once: true });

      const cfg: ConnectConfig = {
        host: target.host,
        port: target.port,
        username: target.username,
        readyTimeout: opts.timeoutMs ?? 25_000,
        keepaliveInterval: 15_000,
        keepaliveCountMax: 4,
        tryKeyboard: !!target.password,
        hostVerifier: (key: Buffer) => {
          seen = fingerprint(key);
          if (target.hostKey && target.hostKey !== seen) {
            mismatch = new HostKeyChangedError(target.hostKey, seen);
            return false;
          }
          return true;
        },
      };
      if (target.password) cfg.password = target.password;
      if (target.useFleetKey) cfg.privateKey = fleetKey().privateKey;

      conn.on('keyboard-interactive', (_n, _i, _l, prompts, finish) => finish(prompts.map(() => target.password ?? '')));
      conn.on('ready', () => {
        if (settled) return conn.end();
        settled = true;
        resolve(new Ssh(conn, target, seen!));
      });
      conn.on('error', (e: Error & { level?: string }) => {
        if (mismatch) return fail(mismatch);
        if (e.level === 'client-authentication') {
          return fail(new Error(target.password ? 'Login refused: wrong user or password' : 'Login with the panel key refused (was the key removed from the server?)'));
        }
        fail(new Error(`Cannot reach ${target.host}:${target.port} over SSH: ${e.message}`));
      });
      conn.connect(cfg);
    });
  }

  /** Runs a bash script as root (directly, or via sudo). */
  async script(script: string, opts: ExecOptions = {}): Promise<ExecResult> {
    const sudo = this.isRoot ? 'none' : opts.sudoPassword ? 'S' : 'n';
    return this.exec(wrapScript(script, sudo), opts);
  }

  /** Runs a bash script as the login user (no sudo). */
  async userScript(script: string, opts: ExecOptions = {}): Promise<ExecResult> {
    return this.exec(wrapScript(script, 'none'), opts);
  }

  private exec(command: string, opts: ExecOptions): Promise<ExecResult> {
    return new Promise((resolve, reject) => {
      this.conn.exec(command, (err, stream: ClientChannel) => {
        if (err) return reject(err);
        let stdout = '';
        let stderr = '';
        const buf = { out: '', err: '' };
        let done = false;
        const timer = setTimeout(() => finish(new Error(`${opts.label ?? 'Command'} timed out after ${Math.round((opts.timeoutMs ?? 600_000) / 1000)}s`)), opts.timeoutMs ?? 600_000);
        const onAbort = () => finish(new Error('Cancelled'));
        opts.signal?.addEventListener('abort', onAbort, { once: true });

        const feed = (which: 'out' | 'err', chunk: Buffer) => {
          const text = chunk.toString('utf8');
          if (which === 'out') stdout += text;
          else stderr += text;
          if (stdout.length > 4_000_000) stdout = stdout.slice(-2_000_000);
          if (stderr.length > 4_000_000) stderr = stderr.slice(-2_000_000);
          if (!opts.onLine) return;
          buf[which] += text;
          const parts = buf[which].split(/\r?\n|\r/);
          buf[which] = parts.pop() ?? '';
          for (const p of parts) {
            const line = p.replace(ANSI, '').trimEnd();
            if (line) opts.onLine(line, which);
          }
        };

        const finish = (e: Error | null, code: number | null = null) => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          opts.signal?.removeEventListener('abort', onAbort);
          for (const which of ['out', 'err'] as const) {
            const rest = buf[which].replace(ANSI, '').trim();
            if (rest && opts.onLine) opts.onLine(rest, which);
          }
          if (e) {
            stream.close();
            return reject(e);
          }
          if (code !== 0 && !opts.allowFail) return reject(new CommandError(code, `${stdout}\n${stderr}`, opts.label ?? 'Command'));
          resolve({ code, stdout, stderr });
        };

        stream.on('data', (c: Buffer) => feed('out', c));
        stream.stderr.on('data', (c: Buffer) => feed('err', c));
        stream.on('close', (code: number | null) => finish(null, code));
        if (opts.sudoPassword) stream.end(`${opts.sudoPassword}\n`);
        else stream.end();
      });
    });
  }

  /** Uploads a local file (to a path the login user can write, e.g. /tmp). */
  upload(local: string, remote: string, onProgress?: (done: number, total: number) => void, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      this.conn.sftp((err, sftp) => {
        if (err) return reject(err);
        const abort = () => {
          sftp.end();
          reject(new Error('Cancelled'));
        };
        signal?.addEventListener('abort', abort, { once: true });
        sftp.fastPut(local, remote, { step: (done, _c, total) => onProgress?.(done, total), mode: 0o600 }, (e) => {
          signal?.removeEventListener('abort', abort);
          sftp.end();
          if (e) reject(e);
          else resolve();
        });
      });
    });
  }

  /** Writes a small file as root, atomically, with the given mode. Content never appears in a command log. */
  async writeFile(path: string, content: string, mode = '600'): Promise<void> {
    const b64 = Buffer.from(content, 'utf8').toString('base64');
    await this.script(
      `tmp="$(mktemp "${path}.XXXXXX")"\nprintf %s '${b64}' | base64 -d > "$tmp"\nchmod ${mode} "$tmp"\nmv -f "$tmp" "${path}"`,
      { label: `Write ${path}` },
    );
  }

  close(): void {
    this.conn.end();
  }
}

// ── the panel's SSH key ──────────────────────────────────────

export interface FleetKey {
  privateKey: string;
  publicKey: string;
}

let cachedKey: FleetKey | null = null;

/** One ed25519 key for the whole panel, made on first use, stored encrypted (settings row "sshKey"). */
export function fleetKey(): FleetKey {
  if (cachedKey) return cachedKey;
  const stored = one<{ value: string }>("SELECT value FROM settings WHERE key = 'sshKey'");
  if (stored) {
    cachedKey = JSON.parse(open(stored.value)) as FleetKey;
    return cachedKey;
  }
  const pair = utils.generateKeyPairSync('ed25519', { comment: 'partyrtc-fleet' });
  cachedKey = { privateKey: pair.private, publicKey: pair.public.trim() };
  run("INSERT INTO settings (key, value, secret, updated_at) VALUES ('sshKey', ?, 1, ?)", seal(JSON.stringify(cachedKey)), Date.now());
  return cachedKey;
}

export function resetFleetKeyCache(): void {
  cachedKey = null;
}
