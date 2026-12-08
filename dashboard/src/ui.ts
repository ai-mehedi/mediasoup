type Child = Node | string | number | null | undefined | false | Child[];
type Props = Record<string, unknown> | null;

/**
 * Tiny element builder. Strings always become text nodes (user names, room ids
 * and event details are untrusted), never HTML.
 */
export function h<K extends keyof HTMLElementTagNameMap>(tag: K, props?: Props, ...children: Child[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props ?? {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') el.className = String(v);
    else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v as EventListener);
    else if (k === 'dataset' && typeof v === 'object') Object.assign(el.dataset, v);
    else if (k in el && typeof v !== 'string') (el as unknown as Record<string, unknown>)[k] = v;
    else el.setAttribute(k, v === true ? '' : String(v));
  }
  append(el, children);
  return el;
}

function append(el: Node, children: Child[]): void {
  for (const c of children) {
    if (c === null || c === undefined || c === false) continue;
    if (Array.isArray(c)) append(el, c);
    else el.appendChild(c instanceof Node ? c : document.createTextNode(String(c)));
  }
}

export function svg<K extends keyof SVGElementTagNameMap>(tag: K, attrs: Record<string, string | number> = {}): SVGElementTagNameMap[K] {
  const el = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
  return el;
}

export const fmt = {
  int: (n: number | null | undefined) => (n === null || n === undefined ? '–' : Math.round(n).toLocaleString()),
  bitrate(bps: number | null | undefined) {
    if (bps === null || bps === undefined) return '–';
    if (bps >= 1e9) return `${(bps / 1e9).toFixed(2)} Gbps`;
    if (bps >= 1e6) return `${(bps / 1e6).toFixed(1)} Mbps`;
    if (bps >= 1e3) return `${Math.round(bps / 1e3)} kbps`;
    return `${Math.round(bps)} bps`;
  },
  bytes(b: number | null | undefined) {
    if (!b) return '–';
    const u = ['B', 'KB', 'MB', 'GB', 'TB'];
    let i = 0;
    while (b >= 1024 && i < u.length - 1) (b /= 1024), i++;
    return `${b.toFixed(i ? 1 : 0)} ${u[i]}`;
  },
  ms: (n: number | null | undefined) => (n === null || n === undefined ? '–' : `${Math.round(n)} ms`),
  pct: (n: number | null | undefined) => (n === null || n === undefined ? '–' : `${Math.round(n)}%`),
  duration(ms: number | null | undefined) {
    if (ms === null || ms === undefined) return '–';
    const s = Math.floor(ms / 1000);
    if (s < 60) return `${s}s`;
    const m = Math.floor(s / 60);
    if (m < 60) return `${m}m ${s % 60}s`;
    const h = Math.floor(m / 60);
    if (h < 48) return `${h}h ${m % 60}m`;
    return `${Math.floor(h / 24)}d ${h % 24}h`;
  },
  minutes(min: number | null | undefined) {
    if (min === null || min === undefined) return '–';
    if (min < 600) return `${Math.round(min).toLocaleString()} min`;
    return `${(min / 60).toLocaleString(undefined, { maximumFractionDigits: 0 })} h`;
  },
  time: (ts: number) => new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }),
  dateTime: (ts: number) => new Date(ts).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }),
  day: (ts: number) => new Date(ts).toLocaleDateString([], { month: 'short', day: 'numeric' }),
};

export type Level = 'good' | 'warning' | 'serious' | 'critical';

/** Status always carries an icon and a word, never colour alone. */
export function status(level: Level, label: string): HTMLElement {
  return h('span', { class: `status ${level}` }, label);
}

export function rttLevel(ms: number | null | undefined): Level | null {
  if (ms === null || ms === undefined) return null;
  return ms < 120 ? 'good' : ms < 250 ? 'warning' : 'serious';
}

export function tile(label: string, value: string, note?: string | Node): HTMLElement {
  return h('div', { class: 'tile' }, h('div', { class: 'label' }, label), h('div', { class: 'value' }, value), note ? h('div', { class: 'note' }, note) : null);
}

export function card(title: string, body: Child, right?: Child, hint?: string): HTMLElement {
  return h('section', { class: 'card' }, h('div', { class: 'card-head' }, h('div', null, h('h2', null, title), hint ? h('div', { class: 'hint' }, hint) : null), right ?? null), body);
}

export function segmented<T extends string>(options: { value: T; label: string }[], current: T, onChange: (v: T) => void): HTMLElement {
  const wrap = h('div', { class: 'seg', role: 'group' });
  for (const o of options) {
    const b = h('button', { class: o.value === current ? 'on' : '', type: 'button', 'aria-pressed': String(o.value === current) }, o.label);
    b.onclick = () => {
      wrap.querySelectorAll('button').forEach((x) => (x.className = '', x.setAttribute('aria-pressed', 'false')));
      b.className = 'on';
      b.setAttribute('aria-pressed', 'true');
      onChange(o.value);
    };
    wrap.append(b);
  }
  return wrap;
}

export function toast(text: string): void {
  const t = h('div', { class: 'toast', role: 'status' }, text);
  document.body.append(t);
  setTimeout(() => t.remove(), 2600);
}

export function table<T>(
  columns: { label: string; num?: boolean; render: (row: T) => Child }[],
  rows: T[],
  opts: { onRowClick?: (row: T) => void; empty?: string } = {},
): HTMLElement {
  if (rows.length === 0) return h('div', { class: 'empty' }, opts.empty ?? 'Nothing here yet');
  return h(
    'div',
    { class: 'table-wrap' },
    h(
      'table',
      null,
      h('thead', null, h('tr', null, columns.map((c) => h('th', { class: c.num ? 'num' : '' }, c.label)))),
      h(
        'tbody',
        null,
        rows.map((r) =>
          h(
            'tr',
            { class: opts.onRowClick ? 'click' : '', onclick: opts.onRowClick ? () => opts.onRowClick!(r) : undefined },
            columns.map((c) => h('td', { class: c.num ? 'num' : '' }, c.render(r))),
          ),
        ),
      ),
    ),
  );
}
