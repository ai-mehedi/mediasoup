import { api, type Snapshot } from '../api';
import { card, fmt, h, table } from '../ui';
import { live, onLive, type Page } from '../state';

interface Overview {
  host: { hostname: string; platform: string; cpus: number; cpuModel: string; totalMem: number; freeMem: number; loadAvg: number[]; uptimeSec: number; node: string };
  config: Record<string, unknown>;
}

export const serverPage: Page = (main) => {
  const hostBox = h('div');
  const workerBox = h('div');
  const configBox = h('div');
  main.append(
    h('h1', null, 'Server'), h('p', { class: 'sub' }, 'Machine, media workers and settings.'),
    h('div', { class: 'grid cols-2' }, card('Machine', hostBox), card('Settings', configBox)),
    h('div', { class: 'grid', style: { marginTop: '16px' } }, card('Media workers (one per CPU core)', workerBox)),
  );

  const kv = (rows: [string, unknown][]) =>
    h('table', null, h('tbody', null, rows.map(([k, v]) => h('tr', null, h('td', { class: 'muted' }, k), h('td', null, Array.isArray(v) ? (v.length ? v.join(', ') : 'none') : String(v ?? '–'))))));

  const renderWorkers = () => {
    const s: Snapshot | null = live.snapshot;
    if (!s) return;
    workerBox.replaceChildren(
      table(
        [
          { label: 'Core', render: (w) => `#${w.index}` },
          { label: 'PID', num: true, render: (w) => String(w.pid) },
          { label: 'CPU', num: true, render: (w) => fmt.pct(w.cpu) },
          { label: 'Peak memory', num: true, render: (w) => fmt.bytes(w.rss) },
          { label: 'People', num: true, render: (w) => fmt.int(w.peers) },
          { label: 'Rooms', num: true, render: (w) => fmt.int(w.routers) },
        ],
        s.workers,
      ),
      h('p', { class: 'muted' }, `Signaling process memory ${fmt.bytes(s.rss)} · event-loop lag ${s.eventLoopLagMs} ms`),
    );
  };

  void api.get<Overview>('overview').then((o) => {
    const hh = o.host;
    hostBox.replaceChildren(kv([
      ['Hostname', hh.hostname], ['OS', hh.platform], ['CPU', `${hh.cpus} × ${hh.cpuModel}`],
      ['Memory', `${fmt.bytes(hh.totalMem - hh.freeMem)} used of ${fmt.bytes(hh.totalMem)}`],
      ['Load average', hh.loadAvg.map((l) => l.toFixed(2)).join(' / ')], ['Uptime', fmt.duration(hh.uptimeSec * 1000)], ['Node.js', hh.node],
    ]));
    configBox.replaceChildren(kv(Object.entries(o.config)));
  });
  renderWorkers();
  return onLive(renderWorkers);
};
