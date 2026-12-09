export type Child = Node | string | number | null | undefined | false | Child[];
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

/** Line icons (24×24, stroke) for navigation and KPI tiles. */
const ICONS: Record<string, string[]> = {
  overview: ['M3 13h8V3H3z', 'M13 21h8V11h-8z', 'M13 3v6h8V3z', 'M3 21h8v-6H3z'],
  rooms: ['M3 10a9 9 0 0 1 18 0', 'M7 10a5 5 0 0 1 10 0', 'M12 10v.01', 'M5 14h14v6H5z'],
  usage: ['M3 3v18h18', 'M7 15l4-4 3 3 5-6'],
  events: ['M4 6h16', 'M4 12h16', 'M4 18h10'],
  server: ['M3 4h18v6H3z', 'M3 14h18v6H3z', 'M7 7h.01', 'M7 17h.01'],
  users: ['M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2', 'M9 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8', 'M22 21v-2a4 4 0 0 0-3-3.87', 'M16 3.13a4 4 0 0 1 0 7.75'],
  mic: ['M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3', 'M19 10v2a7 7 0 0 1-14 0v-2', 'M12 19v3'],
  bandwidth: ['M7 17V7', 'M3 11l4-4 4 4', 'M17 7v10', 'M13 13l4 4 4-4'],
  cpu: ['M6 6h12v12H6z', 'M9 9h6v6H9z', 'M9 2v4', 'M15 2v4', 'M9 18v4', 'M15 18v4', 'M2 9h4', 'M2 15h4', 'M18 9h4', 'M18 15h4'],
  ping: ['M22 12h-4l-3 9L9 3l-3 9H2'],
  alert: ['M12 9v4', 'M12 17h.01', 'M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0'],
  clock: ['M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20', 'M12 6v6l4 2'],
  moon: ['M21 12.8A9 9 0 1 1 11.2 3 7 7 0 0 0 21 12.8'],
  servers: ['M3 4h18v6H3z', 'M3 14h18v6H3z', 'M7 7h.01', 'M7 17h.01'],
  releases: ['M12 3v12', 'M7 10l5 5 5-5', 'M5 21h14'],
  apps: ['M4 4h6v6H4z', 'M14 4h6v6h-6z', 'M4 14h6v6H4z', 'M14 14h6v6h-6z'],
  release: ['M12 3v12', 'M7 10l5 5 5-5', 'M5 21h14'],
  jobs: ['M9 6h11', 'M9 12h11', 'M9 18h11', 'M4 6h.01', 'M4 12h.01', 'M4 18h.01'],
  settings: ['M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6', 'M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z'],
  team: ['M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2', 'M9 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8'],
  audit: ['M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z', 'M14 2v6h6', 'M8 13h8', 'M8 17h8'],
  globe: ['M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20', 'M2 12h20', 'M12 2a15 15 0 0 1 0 20 15 15 0 0 1 0-20'],
  logout: ['M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4', 'M16 17l5-5-5-5', 'M21 12H9'],
};

export function icon(name: keyof typeof ICONS | string, size = 18): SVGSVGElement {
  const el = svg('svg', { viewBox: '0 0 24 24', width: size, height: size, fill: 'none', stroke: 'currentColor', 'stroke-width': 1.8, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true', class: 'icon' });
  for (const d of ICONS[name] ?? []) el.append(svg('path', { d }));
  return el;
}

export function tile(label: string, value: string, note?: string | Node, iconName?: string): HTMLElement {
  return h('div', { class: 'tile' },
    h('div', { class: 'tile-head' }, h('div', { class: 'label' }, label), iconName ? h('span', { class: 'tile-icon' }, icon(iconName, 16)) : null),
    h('div', { class: 'value' }, value),
    note ? h('div', { class: 'note' }, note) : null);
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
