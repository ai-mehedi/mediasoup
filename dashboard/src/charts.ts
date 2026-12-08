import { h, svg } from './ui';

/**
 * Minimal SVG charts following the dataviz rules: thin 2px lines, recessive
 * grid, one y-axis, legend for 2+ series, crosshair tooltip listing every
 * series, bar segments separated by a 2px surface gap with rounded data ends.
 */

const M = { top: 10, right: 14, bottom: 24, left: 56 };

function niceMax(v: number): number {
  if (!(v > 0)) return 1;
  const exp = Math.pow(10, Math.floor(Math.log10(v)));
  for (const m of [1, 1.2, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10]) if (m * exp >= v) return m * exp;
  return 10 * exp;
}

function legend(series: { name: string; color: string }[]): HTMLElement | null {
  if (series.length < 2) return null;
  return h('div', { class: 'legend' }, series.map((s) => h('span', null, h('i', { style: { background: s.color } }), s.name)));
}

function placeTooltip(tip: HTMLElement, host: HTMLElement, x: number, y: number): void {
  const hostW = host.clientWidth;
  const w = tip.offsetWidth;
  const left = x + 14 + w > hostW ? x - 14 - w : x + 14;
  tip.style.left = `${Math.max(0, left)}px`;
  tip.style.top = `${Math.max(0, y - 10)}px`;
}

function tipContent(title: string, rows: { color: string; name: string; value: string }[]): Node[] {
  return [
    h('div', { class: 't-title' }, title),
    ...rows.map((r) => h('div', { class: 't-row' }, h('i', { style: { background: r.color } }), h('b', null, r.value), h('span', { class: 'muted' }, r.name))),
  ];
}

export interface LineSeries {
  name: string;
  /** CSS colour, e.g. 'var(--series-1)'. */
  color: string;
  values: (number | null)[];
}

export interface LineData {
  xs: number[];
  series: LineSeries[];
  yFormat: (v: number) => string;
  xFormat: (x: number) => string;
  tipFormat?: (x: number) => string;
  /** Force the y-scale top (e.g. 100 for percentages). */
  yMax?: number;
  /** Smallest y-scale top, so an idle chart still has sensible ticks. */
  minTop?: number;
}

export class LineChart {
  readonly el: HTMLElement;
  private readonly plot: HTMLElement;
  private readonly tip: HTMLElement;
  private readonly legendSlot: HTMLElement;
  private data: LineData | null = null;
  private readonly ro: ResizeObserver;

  constructor(private readonly height = 200, label = 'Line chart') {
    this.plot = h('div', { class: 'chart', role: 'img', 'aria-label': label });
    this.tip = h('div', { class: 'tooltip', hidden: true });
    this.legendSlot = h('div');
    this.el = h('div', null, this.plot, this.legendSlot);
    this.plot.append(this.tip);
    this.ro = new ResizeObserver(() => this.render());
    this.ro.observe(this.plot);
  }

  update(data: LineData): void {
    this.data = data;
    this.legendSlot.replaceChildren(legend(data.series) ?? '');
    this.render();
  }

  private render(): void {
    const d = this.data;
    const width = this.plot.clientWidth;
    if (!d || width === 0) return;
    this.plot.querySelector('svg')?.remove();
    const H = this.height;
    const iw = width - M.left - M.right;
    const ih = H - M.top - M.bottom;
    const root = svg('svg', { width, height: H, viewBox: `0 0 ${width} ${H}` });

    if (d.xs.length === 0) {
      const t = svg('text', { x: width / 2, y: H / 2, 'text-anchor': 'middle', class: 'tick' });
      t.textContent = 'No data yet: collecting every 5 s';
      root.append(t);
      this.plot.prepend(root);
      return;
    }

    let max = 0;
    for (const s of d.series) for (const v of s.values) if (v !== null && v > max) max = v;
    const yMax = d.yMax ?? niceMax(Math.max(max, d.minTop ?? 4));
    const x0 = d.xs[0]!;
    const x1 = d.xs[d.xs.length - 1]!;
    const sx = (x: number) => M.left + (x1 === x0 ? iw / 2 : ((x - x0) / (x1 - x0)) * iw);
    const sy = (v: number) => M.top + ih - (v / yMax) * ih;

    for (let i = 0; i <= 4; i++) {
      const v = (yMax / 4) * i;
      const y = sy(v);
      root.append(svg('line', { x1: M.left, x2: M.left + iw, y1: y, y2: y, class: i === 0 ? 'axis-line' : 'grid-line' }));
      const t = svg('text', { x: M.left - 8, y: y + 4, 'text-anchor': 'end', class: 'tick' });
      t.textContent = d.yFormat(v);
      root.append(t);
    }
    const ticks = Math.min(6, d.xs.length);
    for (let i = 0; i < ticks; i++) {
      const idx = ticks === 1 ? 0 : Math.round((i / (ticks - 1)) * (d.xs.length - 1));
      const x = sx(d.xs[idx]!);
      const t = svg('text', { x, y: H - 6, 'text-anchor': i === 0 ? 'start' : i === ticks - 1 ? 'end' : 'middle', class: 'tick' });
      t.textContent = d.xFormat(d.xs[idx]!);
      root.append(t);
    }

    for (const s of d.series) {
      let path = '';
      let pen = false;
      s.values.forEach((v, i) => {
        if (v === null) return void (pen = false);
        path += `${pen ? 'L' : 'M'}${sx(d.xs[i]!).toFixed(1)},${sy(v).toFixed(1)}`;
        pen = true;
      });
      root.append(svg('path', { d: path, class: 'line', stroke: s.color }));
    }

    // Hover layer: crosshair snaps to the nearest x and the tooltip lists every series.
    const cross = svg('line', { y1: M.top, y2: M.top + ih, class: 'cross', visibility: 'hidden' });
    const dots = d.series.map((s) => svg('circle', { r: 4, class: 'dot', fill: s.color, visibility: 'hidden' }));
    const hit = svg('rect', { x: M.left, y: M.top, width: iw, height: ih, fill: 'transparent' });
    root.append(cross, ...dots, hit);
    const hide = () => {
      cross.setAttribute('visibility', 'hidden');
      dots.forEach((dt) => dt.setAttribute('visibility', 'hidden'));
      this.tip.hidden = true;
    };
    hit.addEventListener('pointerleave', hide);
    hit.addEventListener('pointermove', (ev) => {
      const rect = root.getBoundingClientRect();
      const px = ev.clientX - rect.left;
      let best = 0;
      let bestDist = Infinity;
      d.xs.forEach((x, i) => {
        const dist = Math.abs(sx(x) - px);
        if (dist < bestDist) (bestDist = dist), (best = i);
      });
      const x = sx(d.xs[best]!);
      cross.setAttribute('x1', String(x));
      cross.setAttribute('x2', String(x));
      cross.setAttribute('visibility', 'visible');
      d.series.forEach((s, i) => {
        const v = s.values[best];
        const dot = dots[i]!;
        if (v === null || v === undefined) return dot.setAttribute('visibility', 'hidden');
        dot.setAttribute('cx', String(x));
        dot.setAttribute('cy', String(sy(v)));
        dot.setAttribute('visibility', 'visible');
      });
      this.tip.replaceChildren(
        ...tipContent(
          (d.tipFormat ?? d.xFormat)(d.xs[best]!),
          d.series.map((s) => ({ color: s.color, name: s.name, value: s.values[best] === null || s.values[best] === undefined ? '–' : d.yFormat(s.values[best]!) })),
        ),
      );
      this.tip.hidden = false;
      placeTooltip(this.tip, this.plot, x, ev.clientY - rect.top);
    });

    this.plot.prepend(root);
  }
}

export interface BarData {
  labels: string[];
  /** Stacked bottom → top. */
  series: { name: string; color: string; values: number[] }[];
  yFormat: (v: number) => string;
}

export class StackedBarChart {
  readonly el: HTMLElement;
  private readonly plot: HTMLElement;
  private readonly tip: HTMLElement;
  private readonly legendSlot: HTMLElement;
  private data: BarData | null = null;

  constructor(private readonly height = 220, label = 'Bar chart') {
    this.plot = h('div', { class: 'chart', role: 'img', 'aria-label': label });
    this.tip = h('div', { class: 'tooltip', hidden: true });
    this.legendSlot = h('div');
    this.el = h('div', null, this.plot, this.legendSlot);
    this.plot.append(this.tip);
    new ResizeObserver(() => this.render()).observe(this.plot);
  }

  update(data: BarData): void {
    this.data = data;
    this.legendSlot.replaceChildren(legend(data.series) ?? '');
    this.render();
  }

  private render(): void {
    const d = this.data;
    const width = this.plot.clientWidth;
    if (!d || width === 0) return;
    this.plot.querySelector('svg')?.remove();
    const H = this.height;
    const iw = width - M.left - M.right;
    const ih = H - M.top - M.bottom;
    const root = svg('svg', { width, height: H, viewBox: `0 0 ${width} ${H}` });
    const totals = d.labels.map((_, i) => d.series.reduce((a, s) => a + (s.values[i] ?? 0), 0));
    const yMax = niceMax(Math.max(0, ...totals));
    const sy = (v: number) => M.top + ih - (v / yMax) * ih;

    for (let i = 0; i <= 4; i++) {
      const v = (yMax / 4) * i;
      root.append(svg('line', { x1: M.left, x2: M.left + iw, y1: sy(v), y2: sy(v), class: i === 0 ? 'axis-line' : 'grid-line' }));
      const t = svg('text', { x: M.left - 8, y: sy(v) + 4, 'text-anchor': 'end', class: 'tick' });
      t.textContent = d.yFormat(v);
      root.append(t);
    }

    const n = d.labels.length;
    const slot = iw / Math.max(1, n);
    const bw = Math.max(2, Math.min(36, slot * 0.7));
    const labelEvery = Math.ceil(n / Math.max(1, Math.floor(iw / 60)));
    d.labels.forEach((label, i) => {
      const cx = M.left + slot * i + slot / 2;
      const g = svg('g');
      let base = 0;
      const segs = d.series.map((s) => ({ s, v: s.values[i] ?? 0 })).filter((x) => x.v > 0);
      segs.forEach(({ s, v }, k) => {
        const yTop = sy(base + v);
        const yBot = sy(base);
        const gap = k > 0 ? 2 : 0; // 2px surface gap between stacked segments
        const hgt = Math.max(0, yBot - yTop - gap);
        const isTop = k === segs.length - 1;
        const r = isTop ? Math.min(4, hgt, bw / 2) : 0;
        const x = cx - bw / 2;
        const y = yTop;
        const path = r
          ? `M${x},${y + hgt}V${y + r}Q${x},${y} ${x + r},${y}H${x + bw - r}Q${x + bw},${y} ${x + bw},${y + r}V${y + hgt}Z`
          : `M${x},${y}H${x + bw}V${y + hgt}H${x}Z`;
        g.append(svg('path', { d: path, fill: s.color }));
        base += v;
      });
      // Hit target is the whole column, bigger than the mark.
      const hit = svg('rect', { x: cx - slot / 2, y: M.top, width: slot, height: ih, fill: 'transparent' });
      hit.addEventListener('pointerenter', (ev) => {
        this.tip.replaceChildren(
          ...tipContent(label, [
            ...d.series.map((s) => ({ color: s.color, name: s.name, value: d.yFormat(s.values[i] ?? 0) })),
            ...(d.series.length > 1 ? [{ color: 'transparent', name: 'total', value: d.yFormat(totals[i]!) }] : []),
          ]),
        );
        this.tip.hidden = false;
        placeTooltip(this.tip, this.plot, cx, (ev as PointerEvent).offsetY);
      });
      hit.addEventListener('pointerleave', () => (this.tip.hidden = true));
      g.append(hit);
      root.append(g);
      if (i % labelEvery === 0) {
        const t = svg('text', { x: cx, y: H - 6, 'text-anchor': 'middle', class: 'tick' });
        t.textContent = label;
        root.append(t);
      }
    });
    this.plot.prepend(root);
  }
}

/** Horizontal meter rows (CPU per core etc.) with the value always printed. */
export function meterRows(rows: { label: string; value: number; max: number; text: string; level?: 'warning' | 'serious' }[]): HTMLElement {
  return h(
    'div',
    null,
    rows.map((r) =>
      h(
        'div',
        { class: 'hbar' },
        h('span', null, r.label),
        h('div', { class: 'track' }, h('div', { class: 'fill', style: { width: `${Math.min(100, (r.value / r.max) * 100)}%`, background: r.level ? `var(--${r.level})` : '' } })),
        h('span', { class: 'val' }, r.text),
      ),
    ),
  );
}
