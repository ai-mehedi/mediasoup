import { api, openStream, type Health, type Job, type JobStatus, type LogLine, type Server } from './api';
import { onJob } from './state';
import { fmt, h, status, table, toast, type Child, type Level } from './ui';

// ── badges ───────────────────────────────────────────────────

export function healthBadge(s: Pick<Server, 'health' | 'status' | 'draining' | 'enabled'>): HTMLElement {
  if (s.status === 'provisioning') return status('warning', 'Setting up');
  if (s.status === 'new') return status('warning', 'Not set up');
  if (s.status === 'error') return status('critical', 'Setup failed');
  if (s.status === 'removing') return status('serious', 'Removing');
  if (!s.enabled) return status('serious', 'Disabled');
  if (s.draining) return status('warning', 'Draining');
  const map: Record<Health, [Level, string]> = { up: ['good', 'Up'], degraded: ['warning', 'Degraded'], down: ['critical', 'Down'], unknown: ['warning', 'Checking'] };
  const [lvl, text] = map[s.health];
  return status(lvl, text);
}

export function jobBadge(st: JobStatus): HTMLElement {
  const map: Record<JobStatus, [Level, string]> = { queued: ['warning', 'Queued'], running: ['warning', 'Running'], succeeded: ['good', 'Done'], failed: ['critical', 'Failed'], cancelled: ['serious', 'Cancelled'] };
  const [lvl, text] = map[st];
  return status(lvl, text);
}

export const JOB_NAMES: Record<string, string> = {
  provision: 'Set up server', rollout: 'Roll out release', configure: 'Apply settings', rotateSecrets: 'Rotate secrets',
  restart: 'Restart', heal: 'Repair', remove: 'Remove server',
};
export const jobName = (k: string) => JOB_NAMES[k] ?? k;

export function busyMeter(busy: number | undefined): HTMLElement {
  const pct = Math.round((busy ?? 0) * 100);
  const lvl = pct >= 90 ? 'serious' : pct >= 70 ? 'warning' : '';
  return h('div', { class: 'hbar mini', title: `${pct}% busy` }, h('div', { class: 'track' }, h('div', { class: `fill ${lvl}`, style: { width: `${Math.min(100, pct)}%` } })), h('span', { class: 'val' }, `${pct}%`));
}

export const ago = (ts: number | null | undefined): string => (ts ? `${fmt.duration(Date.now() - ts)} ago` : 'never');

// ── forms ────────────────────────────────────────────────────

export function field(label: string, input: HTMLElement, hint?: string): HTMLElement {
  return h('label', { class: 'field' }, h('span', { class: 'field-label' }, label), input, hint ? h('span', { class: 'field-hint' }, hint) : null);
}

export function input(props: Record<string, unknown> = {}): HTMLInputElement {
  return h('input', { class: 'text', ...props });
}

export function checkbox(label: string, checked = false, hint?: string): { el: HTMLElement; input: HTMLInputElement } {
  const i = h('input', { type: 'checkbox', checked });
  return { input: i, el: h('label', { class: 'check-field' }, i, h('span', null, label, hint ? h('span', { class: 'field-hint' }, hint) : null)) };
}

export function select(options: { value: string; label: string }[], value?: string): HTMLSelectElement {
  const s = h('select', { class: 'text' }, options.map((o) => h('option', { value: o.value, selected: o.value === value }, o.label)));
  return s;
}

export const splitCountries = (v: string): string[] => v.split(/[\s,]+/).map((x) => x.trim().toUpperCase()).filter(Boolean);

/** Runs an action, disabling the button and reporting errors in a toast. */
export async function act<T>(btn: HTMLButtonElement | null, fn: () => Promise<T>, ok?: string): Promise<T | undefined> {
  if (btn) btn.disabled = true;
  try {
    const r = await fn();
    if (ok) toast(ok);
    return r;
  } catch (e) {
    toast(`⚠ ${(e as Error).message}`);
    return undefined;
  } finally {
    if (btn) btn.disabled = false;
  }
}

export function button(label: Child, onClick: (btn: HTMLButtonElement) => void, cls = 'btn'): HTMLButtonElement {
  const b = h('button', { class: cls, type: 'button' }, label);
  b.onclick = () => onClick(b);
  return b;
}

// ── modal dialog (never window.alert/confirm) ────────────────

export interface ModalHandle { close: () => void; body: HTMLElement; error: (msg: string) => void }

export function modal(title: string, content: Child, actions: { label: string; cls?: string; onClick?: (m: ModalHandle, btn: HTMLButtonElement) => void | Promise<void> }[] = [{ label: 'Close' }]): ModalHandle {
  const err = h('div', { class: 'err', role: 'alert' });
  const body = h('div', { class: 'modal-body' }, content);
  const foot = h('div', { class: 'modal-foot' });
  const box = h('div', { class: 'modal', role: 'dialog', 'aria-modal': 'true', 'aria-label': title }, h('h2', null, title), body, err, foot);
  const back = h('div', { class: 'modal-back' }, box);
  const close = () => {
    back.remove();
    document.removeEventListener('keydown', onKey);
  };
  const onKey = (e: KeyboardEvent) => e.key === 'Escape' && close();
  const handle: ModalHandle = { close, body, error: (m) => (err.textContent = m) };
  for (const a of actions) {
    const b = h('button', { class: a.cls ?? 'btn', type: 'button' }, a.label);
    b.onclick = async () => {
      if (!a.onClick) return close();
      err.textContent = '';
      b.disabled = true;
      try {
        await a.onClick(handle, b);
      } catch (e) {
        err.textContent = (e as Error).message;
      } finally {
        b.disabled = false;
      }
    };
    foot.append(b);
  }
  back.addEventListener('mousedown', (e) => e.target === back && close());
  document.addEventListener('keydown', onKey);
  document.body.append(back);
  (box.querySelector('input, select, textarea') as HTMLElement | null)?.focus();
  return handle;
}

export function confirmModal(title: string, text: Child, label: string, run: () => Promise<unknown>, danger = false): void {
  modal(title, h('p', null, text), [
    { label: 'Cancel' },
    { label, cls: danger ? 'btn danger' : 'btn primary', onClick: async (m) => (await run(), m.close()) },
  ]);
}

/** Shows a secret once with a copy button. */
export function secretBox(value: string): HTMLElement {
  const code = h('code', { class: 'secret' }, value);
  const copy = button('Copy', () => void navigator.clipboard.writeText(value).then(() => toast('Copied')), 'btn small');
  return h('div', { class: 'secret-row' }, code, copy);
}

// ── job log viewer ───────────────────────────────────────────

/** Opens a job with its live log; follows new lines until the job ends. */
export function openJob(jobId: number): void {
  const log = h('div', { class: 'log', role: 'log', 'aria-live': 'polite' });
  const head = h('div', { class: 'row' });
  let follow = true;
  log.addEventListener('scroll', () => (follow = log.scrollTop + log.clientHeight >= log.scrollHeight - 30));
  const addLine = (l: LogLine) => {
    log.append(h('div', { class: `ln ${l.level}` }, h('span', { class: 'ts' }, fmt.time(l.ts)), l.line));
    if (follow) log.scrollTop = log.scrollHeight;
  };
  const renderHead = (j: Job) => {
    const cancel = j.status === 'running' || j.status === 'queued'
      ? button('Cancel job', (b) => void act(b, () => api.post(`jobs/${j.id}/cancel`), 'Cancelling…'), 'btn small danger')
      : null;
    head.replaceChildren(h('div', { class: 'row' }, jobBadge(j.status), h('b', null, `#${j.id} ${jobName(j.kind)}`), j.serverName ? h('span', { class: 'muted' }, j.serverName) : null,
      j.step ? h('span', { class: 'muted' }, `· ${j.step}`) : null, h('span', { class: 'spacer' }), cancel));
    if (j.error) head.append(h('div', { class: 'err', style: { width: '100%' } }, j.error));
  };
  const m = modal(`Job #${jobId}`, h('div', { class: 'job-view' }, head, log));
  m.body.closest('.modal')?.classList.add('wide');

  // Subscribe first and buffer, then load history, so no line is lost in between.
  let buffered: LogLine[] | null = [];
  const stop = openStream({ log: (l) => l.jobId === jobId && (buffered ? buffered.push(l) : addLine(l)) }, jobId);
  const offJob = onJob((j) => j.id === jobId && renderHead(j));
  void api.get<{ job: Job; logs: (LogLine & { id: number })[] }>(`jobs/${jobId}`).then((r) => {
    renderHead(r.job);
    log.replaceChildren();
    let lastTs = 0;
    for (const l of r.logs) addLine(l), (lastTs = l.ts);
    for (const l of buffered ?? []) if (l.ts > lastTs) addLine(l);
    buffered = null;
  }).catch((e: Error) => m.error(e.message));
  const observer = new MutationObserver(() => {
    if (!document.body.contains(log)) {
      stop();
      offJob();
      observer.disconnect();
    }
  });
  observer.observe(document.body, { childList: true });
}

/** Starts an action that returns {jobId} and opens its log. */
export async function startJob(btn: HTMLButtonElement | null, fn: () => Promise<{ jobId: number | null }>): Promise<void> {
  const r = await act(btn, fn);
  if (r?.jobId) openJob(r.jobId);
  else if (r) toast('Saved');
}

/** table() with rows first, so column callbacks get the row type from the data. */
export function grid<T>(rows: T[], columns: { label: string; num?: boolean; render: (row: T) => Child }[], opts: { onRowClick?: (row: T) => void; empty?: string } = {}): HTMLElement {
  return table(columns, rows, opts);
}
