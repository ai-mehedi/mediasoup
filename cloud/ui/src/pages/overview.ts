import { api, type MetricPoint, type Overview } from '../api';
import { LineChart } from '../charts';
import { onJob, onServer, type Page } from '../state';
import { card, fmt, h, segmented, status, tile } from '../ui';
import { ago, busyMeter, grid, healthBadge, jobBadge, jobName, openJob } from '../widgets';

type Range = '1h' | '6h' | '24h' | '7d' | '14d';

export const overviewPage: Page = (main) => {
  const tiles = h('div', { class: 'tiles' });
  const servers = h('div');
  const incidents = h('div');
  const jobs = h('div');
  const setup = h('div', { class: 'checks' });
  const people = new LineChart(220, 'People on all servers over time');
  const cpu = new LineChart(180, 'Busiest CPU core over time');
  const bandwidth = new LineChart(180, 'Bandwidth out over time');
  let range: Range = '24h';

  main.append(
    h('div', { class: 'row spread' },
      h('div', null, h('h1', null, 'Overview'), h('p', { class: 'sub' }, 'Every media server, every live, in one place.')),
      segmented<Range>((['1h', '6h', '24h', '7d', '14d'] as Range[]).map((v) => ({ value: v, label: v })), range, (v) => ((range = v), void loadMetrics()))),
    tiles,
    card('Servers', servers, h('a', { class: 'btn small', href: '#/servers' }, 'Manage servers')),
    h('div', { class: 'grid cols-2' },
      card('People online (all servers)', people.el),
      card('Open problems', incidents, null, 'Closed by itself when the server recovers'),
      card('Busiest CPU core', cpu.el, null, 'Highest core across the fleet'),
      card('Bandwidth out', bandwidth.el, null, 'Audio and video sent to phones'),
      card('Recent jobs', jobs, h('a', { class: 'btn small', href: '#/jobs' }, 'All jobs')),
      card('Setup checklist', setup, null, 'What is still missing for a complete setup'),
    ),
  );

  const render = (o: Overview) => {
    const t = o.totals;
    tiles.replaceChildren(
      tile('Online now', fmt.int(t.people), `${fmt.int(t.rooms)} live rooms`, 'users'),
      tile('Servers up', `${t.up} / ${t.servers}`, t.down ? status('critical', `${t.down} down`) : 'none down', 'server'),
      tile('Capacity used', t.capacity ? fmt.pct((t.people / t.capacity) * 100) : '–', `${fmt.int(t.capacity)} people max`, 'cpu'),
      tile('Bandwidth out', fmt.bitrate(t.bitrateOut), 'all servers', 'bandwidth'),
      tile('Open problems', fmt.int(o.incidents.length), o.incidents.length ? status('serious', 'needs a look') : status('good', 'all clear'), 'alert'),
    );
    servers.replaceChildren(grid(o.servers, [
      { label: 'Server', render: (s) => h('div', null, h('b', null, s.name), h('div', { class: 'muted small' }, s.domain ?? s.host)) },
      { label: 'Status', render: (s) => healthBadge(s) },
      { label: 'Region', render: (s) => h('div', null, s.region ?? '–', h('div', { class: 'muted small' }, s.countries.join(' ') || 'all countries')) },
      { label: 'People', num: true, render: (s) => fmt.int(s.load?.peers ?? 0) },
      { label: 'Rooms', num: true, render: (s) => fmt.int(s.load?.rooms ?? 0) },
      { label: 'Busy', render: (s) => busyMeter(s.busy) },
      { label: 'New lives', render: (s) => (s.takesNewRooms ? status('good', 'Yes') : status('warning', 'No')) },
      { label: 'Last seen', render: (s) => ago(s.lastSeenAt) },
    ], { onRowClick: (s) => (location.hash = `#/servers/${s.id}`), empty: 'No servers yet. Add your first one under Servers.' }));
    incidents.replaceChildren(grid(o.incidents, [
      { label: 'Server', render: (i) => i.server ?? '–' },
      { label: 'Problem', render: (i) => h('div', null, h('b', null, i.kind), i.detail ? h('div', { class: 'muted small' }, i.detail) : null) },
      { label: 'Since', render: (i) => ago(i.opened_at) },
    ], { empty: 'No open problems' }));
    jobs.replaceChildren(grid(o.jobs, [
      { label: 'Job', render: (j) => `#${j.id} ${jobName(j.kind)}` },
      { label: 'Server', render: (j) => j.serverName ?? 'fleet' },
      { label: 'Status', render: (j) => jobBadge(j.status) },
      { label: 'When', render: (j) => ago(j.createdAt) },
    ], { onRowClick: (j) => openJob(j.id), empty: 'No jobs yet' }));
    const s = o.setup;
    const item = (ok: boolean, title: string, detail: string, href?: string) =>
      h('div', { class: 'check' }, status(ok ? 'good' : 'warning', ok ? 'Done' : 'To do'), h('div', null, h('b', null, title), h('div', { class: 'detail' }, detail, href && !ok ? [' ', h('a', { href }, 'Open')] : null)));
    setup.replaceChildren(
      item(s.publicHttps, 'Panel on HTTPS', 'Set PUBLIC_URL to an https:// address (Caddy does the certificate).'),
      item(s.release, 'A release of the media server', 'Build one from the folder, git or an upload.', '#/releases'),
      item(s.acmeEmail, "Let's Encrypt email", 'Needed for the certificates on new servers.', '#/settings'),
      item(s.apps, 'An app with an API key', 'Your backend joins lives with it.', '#/apps'),
      item(s.alerts, 'Alerts', 'Telegram or a webhook, so a dead server wakes someone.', '#/settings'),
      item(s.cloudflare, 'Cloudflare DNS (optional)', 'New servers get their DNS names automatically.', '#/settings'),
      item(s.momoin, 'Momoin fallback list (optional)', 'Laravel keeps a server list if the panel is down.', '#/settings'),
    );
  };

  const load = () => api.get<Overview>('overview').then(render).catch(() => undefined);
  async function loadMetrics() {
    const { points } = await api.get<{ points: MetricPoint[] }>(`metrics?range=${range}`);
    const xs = points.map((p) => p.ts);
    const xFormat = range === '1h' || range === '6h' || range === '24h' ? fmt.time : fmt.day;
    people.update({ xs, xFormat, tipFormat: fmt.dateTime, yFormat: (v) => fmt.int(v), series: [{ name: 'People', color: 'var(--series-1)', values: points.map((p) => p.peers) }, { name: 'Rooms', color: 'var(--series-2)', values: points.map((p) => p.rooms) }] });
    cpu.update({ xs, xFormat, tipFormat: fmt.dateTime, yMax: 100, yFormat: (v) => `${Math.round(v)}%`, series: [{ name: 'Busiest core', color: 'var(--series-3)', values: points.map((p) => p.cpuMax) }] });
    bandwidth.update({ xs, xFormat, tipFormat: fmt.dateTime, yFormat: fmt.bitrate, series: [{ name: 'Out', color: 'var(--series-1)', values: points.map((p) => p.bitrateOut) }] });
  }

  void load();
  void loadMetrics().catch(() => undefined);
  const timer = setInterval(load, 15_000);
  const metricsTimer = setInterval(() => void loadMetrics().catch(() => undefined), 60_000);
  let pending: number | undefined;
  const soon = () => (clearTimeout(pending), (pending = window.setTimeout(load, 800)));
  const offs = [onServer(soon), onJob(soon)];
  return () => (clearInterval(timer), clearInterval(metricsTimer), clearTimeout(pending), offs.forEach((f) => f()));
};
