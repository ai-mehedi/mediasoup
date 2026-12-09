import { api, type HistoryPoint } from '../api';
import { LineChart, meterRows } from '../charts';
import { card, fmt, h, rttLevel, segmented, status, tile, type Level } from '../ui';
import { live, onLive, type Page } from '../state';

type Range = '15m' | '1h' | '6h' | '24h' | '7d' | '30d';

export const overviewPage: Page = (main) => {
  const tiles = h('div', { class: 'tiles' });
  const checks = h('div', { class: 'checks' }, h('div', { class: 'muted' }, 'Checking…'));
  const mix = h('div');
  const workers = h('div');
  const people = new LineChart(220, 'People online over time');
  const bandwidth = new LineChart(220, 'Bandwidth over time');
  const cpu = new LineChart(180, 'CPU over time');
  const ping = new LineChart(180, 'Average ping over time');
  let range: Range = '1h';
  let today: { users?: number; ms?: number; seatMs?: number; sessions?: number } = {};

  const rangeSel = segmented<Range>(
    (['15m', '1h', '6h', '24h', '7d', '30d'] as Range[]).map((v) => ({ value: v, label: v })),
    range,
    (v) => ((range = v), void loadHistory()),
  );

  main.append(
    h('div', { class: 'row spread' }, h('div', null, h('h1', null, 'Overview'), h('p', { class: 'sub' }, 'Live numbers update every 2 seconds.')), rangeSel),
    tiles,
    h('div', { class: 'grid cols-2' },
      card('People online', people.el, null, 'Everyone in a room, and how many are on a mic seat'),
      card('Bandwidth', bandwidth.el, null, 'Out = audio/video sent to phones · In = from speakers'),
      card('Health checks', checks),
      card('How people connect', mix, null, 'UDP is fastest. TCP and relay add delay.'),
      card('CPU', cpu.el, null, 'Busiest core and average across cores'),
      card('Ping (phone → server → phone)', ping.el, null, 'Average round trip reported by phones'),
      card('CPU cores (mediasoup workers)', workers, null, 'Each core runs its own media worker'),
    ),
  );

  const renderLive = () => {
    const s = live.snapshot;
    if (!s) return;
    const lvl = rttLevel(s.p95RttMs);
    tiles.replaceChildren(
      tile('Online now', fmt.int(s.peers), `${fmt.int(s.rooms)} live rooms`, 'users'),
      tile('On mic seats', fmt.int(s.seated), `${fmt.int(s.speakers)} mics on · ${fmt.int(s.cameras)} cameras`, 'mic'),
      tile('Bandwidth out', fmt.bitrate(s.bitrateOut), `in ${fmt.bitrate(s.bitrateIn)}`, 'bandwidth'),
      tile('Busiest CPU core', fmt.pct(s.cpuMax), `average ${fmt.pct(s.cpuAvg)}`, 'cpu'),
      tile('Ping (average)', s.avgRttMs === null ? '–' : `${s.avgRttMs} ms`, lvl ? status(lvl, `slowest 5%: ${fmt.ms(s.p95RttMs)}`) : 'waiting for phones', 'ping'),
      tile('Poor connections', fmt.int(s.poorNetwork), [s.peers ? `${fmt.pct((s.poorNetwork / s.peers) * 100)} of users` : '–', s.audioOnly ? ` · ${fmt.int(s.audioOnly)} on audio only` : ''].join(''), 'alert'),
      tile('Used today', fmt.minutes((today.ms ?? 0) / 60_000), `${fmt.int(today.users ?? 0)} people · ${fmt.minutes((today.seatMs ?? 0) / 60_000)} on mic`, 'clock'),
    );

    const t = s.transport;
    const total = t.udp + t.tcp + t.relay + t.unknown;
    const parts: { key: keyof typeof t; label: string; color: string; level: Level }[] = [
      { key: 'udp', label: 'UDP (best)', color: 'var(--good)', level: 'good' },
      { key: 'tcp', label: 'TCP', color: 'var(--warning)', level: 'warning' },
      { key: 'relay', label: 'TURN relay', color: 'var(--serious)', level: 'serious' },
      { key: 'unknown', label: 'Connecting', color: 'var(--axis)', level: 'good' },
    ];
    mix.replaceChildren(
      total === 0
        ? h('div', { class: 'empty' }, 'Nobody connected right now')
        : h('div', null,
            h('div', { class: 'mix', role: 'img', 'aria-label': 'Connection types' }, parts.filter((p) => t[p.key] > 0).map((p) => h('div', { style: { width: `${(t[p.key] / total) * 100}%`, background: p.color }, title: `${p.label}: ${t[p.key]}` }))),
            h('table', { style: { marginTop: '12px' } }, h('tbody', null, parts.map((p) =>
              h('tr', null, h('td', null, h('span', { class: 'row', style: { gap: '8px' } }, h('i', { style: { width: '10px', height: '10px', borderRadius: '3px', background: p.color, display: 'inline-block' } }), p.label)), h('td', { class: 'num' }, fmt.int(t[p.key])), h('td', { class: 'num muted' }, fmt.pct((t[p.key] / total) * 100)))))),
          ),
    );

    workers.replaceChildren(
      meterRows(s.workers.map((w) => ({
        label: `Core ${w.index}`,
        value: w.cpu,
        max: 100,
        text: `${fmt.pct(w.cpu)}`,
        level: w.cpu > 85 ? 'serious' : w.cpu > 65 ? 'warning' : undefined,
      }))),
      h('div', { class: 'muted', style: { fontSize: '12px', marginTop: '8px' } }, s.workers.map((w) => `core ${w.index}: ${w.peers} people / ${w.routers} rooms`).join(' · ')),
    );
  };

  const loadHistory = async () => {
    const { points } = await api.get<{ points: HistoryPoint[] }>(`history?range=${range}`);
    const xs = points.map((p) => p.ts);
    const long = range === '7d' || range === '30d';
    const xFormat = long ? fmt.day : (ts: number) => new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    people.update({ xs, xFormat, tipFormat: fmt.dateTime, yFormat: fmt.int, series: [
      { name: 'Online', color: 'var(--series-1)', values: points.map((p) => p.peers) },
      { name: 'On mic seats', color: 'var(--series-2)', values: points.map((p) => p.seated) },
    ] });
    bandwidth.update({ xs, xFormat, tipFormat: fmt.dateTime, yFormat: fmt.bitrate, minTop: 400_000, series: [
      { name: 'Out to phones', color: 'var(--series-1)', values: points.map((p) => p.bitrateOut) },
      { name: 'In from phones', color: 'var(--series-2)', values: points.map((p) => p.bitrateIn) },
    ] });
    cpu.update({ xs, xFormat, tipFormat: fmt.dateTime, yFormat: (v) => `${Math.round(v)}%`, yMax: 100, series: [
      { name: 'Busiest core', color: 'var(--series-1)', values: points.map((p) => p.cpuMax) },
      { name: 'Average', color: 'var(--series-2)', values: points.map((p) => p.cpuAvg) },
    ] });
    ping.update({ xs, xFormat, tipFormat: fmt.dateTime, yFormat: (v) => `${Math.round(v)} ms`, minTop: 200, series: [
      { name: 'Average ping', color: 'var(--series-1)', values: points.map((p) => p.avgRttMs) },
    ] });
  };

  const loadOverview = async () => {
    const o = await api.get<{ checks: { level: Level; title: string; detail: string }[]; today: typeof today }>('overview');
    today = o.today ?? {};
    checks.replaceChildren(...o.checks.map((c) => h('div', { class: 'check' }, status(c.level, c.title), h('div', { class: 'detail' }, c.detail))));
    renderLive();
  };

  renderLive();
  void loadHistory();
  void loadOverview();
  const off = onLive(renderLive);
  const t1 = setInterval(() => void loadHistory(), 10_000);
  const t2 = setInterval(() => void loadOverview(), 15_000);
  return () => {
    off();
    clearInterval(t1);
    clearInterval(t2);
  };
};
