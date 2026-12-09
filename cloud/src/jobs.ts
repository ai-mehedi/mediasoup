import { config } from './config.js';
import { all, one, run } from './db.js';
import { emit, getJob, type JobRow, type LogLevel } from './store.js';

/**
 * Background jobs (provision, release rollouts, restarts, healing...).
 *
 * - Rows live in the database, so the history survives restarts; a job that was running when the
 *   panel stopped is marked failed on boot.
 * - A server runs one job at a time. Rollouts take servers one by one through acquireServer().
 * - Passwords given for a job stay in memory only ("ephemeral") and are redacted from logs.
 */

export interface JobContext {
  readonly id: number;
  readonly serverId: number | null;
  readonly payload: Record<string, unknown>;
  readonly signal: AbortSignal;
  readonly ephemeral: Record<string, string>;
  log(line: string, level?: LogLevel): void;
  step(name: string): void;
  /** Hides this value from every later log line. */
  redact(secret: string | null | undefined): void;
  setResult(result: unknown): void;
  /** Waits until no other job works on the server, then holds it until release or job end. */
  acquireServer(serverId: number): Promise<() => void>;
}

export type JobHandler = (ctx: JobContext) => Promise<void>;

const handlers = new Map<string, JobHandler>();
const controllers = new Map<number, AbortController>();
const ephemeralByJob = new Map<number, Record<string, string>>();
/** serverId -> jobId working on it. */
const busy = new Map<number, number>();
const waiters: (() => void)[] = [];
let running = 0;
let started = false;
let pumping = false;

const MAX_LOG_LINES = 25_000;
const logCount = new Map<number, number>();

export function registerJob(kind: string, handler: JobHandler): void {
  handlers.set(kind, handler);
}

export interface EnqueueOptions {
  serverId?: number | null;
  payload?: Record<string, unknown>;
  ephemeral?: Record<string, string>;
  createdBy?: string;
}

export function enqueue(kind: string, opts: EnqueueOptions = {}): JobRow {
  if (!handlers.has(kind)) throw new Error(`Unknown job kind ${kind}`);
  const { lastId } = run(
    'INSERT INTO jobs (kind, server_id, payload, status, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    kind, opts.serverId ?? null, JSON.stringify(opts.payload ?? {}), 'queued', opts.createdBy ?? 'system', Date.now(),
  );
  if (opts.ephemeral && Object.keys(opts.ephemeral).length) ephemeralByJob.set(lastId, opts.ephemeral);
  const job = getJob(lastId)!;
  emit({ type: 'job', job });
  setImmediate(pump);
  return job;
}

/** A queued or running job for this server, if any. */
export function activeJobFor(serverId: number): JobRow | undefined {
  return one<JobRow>("SELECT * FROM jobs WHERE server_id = ? AND status IN ('queued','running') ORDER BY id LIMIT 1", serverId);
}

export function cancelJob(id: number): boolean {
  const job = getJob(id);
  if (!job) return false;
  if (job.status === 'queued') {
    finishRow(id, 'cancelled', 'Cancelled before it started');
    ephemeralByJob.delete(id);
    return true;
  }
  const c = controllers.get(id);
  if (job.status === 'running' && c) {
    c.abort();
    return true;
  }
  return false;
}

export function startJobs(): void {
  if (started) return;
  started = true;
  const stale = all<{ id: number }>("SELECT id FROM jobs WHERE status = 'running'");
  for (const j of stale) {
    appendLog(j.id, 'error', 'The panel restarted while this job was running. Start it again.');
    finishRow(j.id, 'failed', 'Interrupted by a panel restart');
  }
  // Queued jobs that needed a password cannot run any more (it was only in memory).
  setImmediate(pump);
}

export function stopJobs(): void {
  started = false;
  for (const c of controllers.values()) c.abort();
}

/** Jobs still running (for graceful shutdown). */
export function runningCount(): number {
  return running;
}

function pump(): void {
  if (!started || pumping) return;
  pumping = true;
  try {
    while (running < config.jobConcurrency) {
      const queued = all<JobRow>("SELECT * FROM jobs WHERE status = 'queued' ORDER BY id LIMIT 50");
      const next = queued.find((j) => j.server_id === null || !busy.has(j.server_id));
      if (!next) break;
      void runJob(next);
    }
  } finally {
    pumping = false;
  }
}

function wake(): void {
  for (const w of waiters.splice(0)) w();
  setImmediate(pump);
}

async function runJob(job: JobRow): Promise<void> {
  const handler = handlers.get(job.kind);
  running++;
  const controller = new AbortController();
  controllers.set(job.id, controller);
  const held = new Set<number>();
  if (job.server_id !== null) {
    busy.set(job.server_id, job.id);
    held.add(job.server_id);
  }
  run("UPDATE jobs SET status = 'running', started_at = ? WHERE id = ?", Date.now(), job.id);
  emit({ type: 'job', job: getJob(job.id)! });

  const secrets: string[] = [];
  const ephemeral = ephemeralByJob.get(job.id) ?? {};
  for (const v of Object.values(ephemeral)) if (v) secrets.push(v);
  const redactLine = (line: string) => secrets.reduce((l, s) => (s.length >= 4 ? l.split(s).join('••••') : l), line);

  const ctx: JobContext = {
    id: job.id,
    serverId: job.server_id,
    payload: JSON.parse(job.payload) as Record<string, unknown>,
    signal: controller.signal,
    ephemeral,
    log: (line, level = 'info') => appendLog(job.id, level, redactLine(line)),
    step: (name) => {
      run('UPDATE jobs SET step = ? WHERE id = ?', name, job.id);
      appendLog(job.id, 'info', `▸ ${name}`);
      emit({ type: 'job', job: getJob(job.id)! });
    },
    redact: (s) => {
      if (s) secrets.push(s);
    },
    setResult: (r) => {
      run('UPDATE jobs SET result = ? WHERE id = ?', JSON.stringify(r), job.id);
    },
    acquireServer: async (serverId) => {
      while (busy.has(serverId) && busy.get(serverId) !== job.id) {
        if (controller.signal.aborted) throw new Error('Cancelled');
        await new Promise<void>((r) => waiters.push(r));
      }
      busy.set(serverId, job.id);
      held.add(serverId);
      return () => {
        if (busy.get(serverId) === job.id) busy.delete(serverId);
        held.delete(serverId);
        wake();
      };
    },
  };

  try {
    if (!handler) throw new Error(`No handler for ${job.kind}`);
    await handler(ctx);
    if (controller.signal.aborted) throw new Error('Cancelled');
    finishRow(job.id, 'succeeded', null);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    const cancelled = controller.signal.aborted;
    appendLog(job.id, 'error', redactLine(cancelled ? 'Cancelled' : msg));
    finishRow(job.id, cancelled ? 'cancelled' : 'failed', redactLine(cancelled ? 'Cancelled' : msg));
  } finally {
    for (const id of held) if (busy.get(id) === job.id) busy.delete(id);
    controllers.delete(job.id);
    ephemeralByJob.delete(job.id);
    logCount.delete(job.id);
    running--;
    wake();
  }
}

function finishRow(id: number, status: 'succeeded' | 'failed' | 'cancelled', error: string | null): void {
  run('UPDATE jobs SET status = ?, error = ?, finished_at = ? WHERE id = ?', status, error ? error.slice(0, 4000) : null, Date.now(), id);
  emit({ type: 'job', job: getJob(id)! });
}

function appendLog(jobId: number, level: LogLevel, line: string): void {
  const n = (logCount.get(jobId) ?? 0) + 1;
  logCount.set(jobId, n);
  if (n > MAX_LOG_LINES && level === 'out') return;
  if (n === MAX_LOG_LINES) line = `${line}\n(log limit reached: further command output is not stored)`;
  const ts = Date.now();
  const text = line.length > 4000 ? `${line.slice(0, 4000)}…` : line;
  run('INSERT INTO job_logs (job_id, ts, level, line) VALUES (?, ?, ?, ?)', jobId, ts, level, text);
  emit({ type: 'log', jobId, ts, level, line: text });
}

export function jobLogs(jobId: number, afterId = 0, limit = 5000): { id: number; ts: number; level: LogLevel; line: string }[] {
  return all('SELECT id, ts, level, line FROM job_logs WHERE job_id = ? AND id > ? ORDER BY id LIMIT ?', jobId, afterId, limit);
}

/** Waits, but wakes up early when the job is cancelled. */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error('Cancelled'));
    const t = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      reject(new Error('Cancelled'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
