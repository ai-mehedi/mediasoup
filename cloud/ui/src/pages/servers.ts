import { api, type Incident, type Job, type MetricPoint, type Release, type Room, type Server } from '../api';
import { LineChart } from '../charts';
import { can, onJob, onServer, type Page } from '../state';
import { card, fmt, h, segmented, status, toast } from '../ui';
import {
  act, ago, busyMeter, button, checkbox, confirmModal, field, grid, healthBadge, input, jobBadge, jobName, modal, openJob, secretBox, select,
  splitCountries, startJob,
} from '../widgets';

// ── list ─────────────────────────────────────────────────────

export const serversPage: Page = (main) => {
  const list = h('div');
  const sim = h('div', { class: 'muted' }, 'Type a country code to see where a new live would go.');
  const country = input({ placeholder: 'Country, e.g. IN', maxLength: 2, style: { width: '140px' } });
  country.oninput = () => {
    const c = country.value.trim();
    if (c.length !== 2) return void sim.replaceChildren('Type a 2-letter country code.');
    void api.get<{ server: Server | null; why: string }>(`placement/simulate?country=${encodeURIComponent(c)}`).then((r) =>
      sim.replaceChildren(r.server ? h('span', null, 'A new live from ', h('b', null, c.toUpperCase()), ' goes to ', h('b', null, r.server.name), ` (${r.why})`) : status('critical', r.why)));
  };

  main.append(
    h('div', { class: 'row spread' },
      h('div', null, h('h1', null, 'Servers'), h('p', { class: 'sub' }, 'Media servers in every country. Add one with its IP, user and password.')),
      can('admin') ? button('Add server', () => addServerModal(), 'btn primary') : null),
    card('All servers', list),
    card('Where would a new live go?', h('div', { class: 'row' }, country, sim), null, 'Uses the same rules as the load balancer'),
  );

  const load = () => api.get<{ servers: Server[] }>('servers').then(({ servers }) => list.replaceChildren(grid(servers, [
    { label: 'Server', render: (s) => h('div', null, h('b', null, s.name), h('div', { class: 'muted small' }, s.domain ?? 'no domain yet')) },
    { label: 'Status', render: (s) => h('div', null, healthBadge(s), s.activeJob ? h('div', { class: 'muted small' }, `job #${s.activeJob} running`) : null) },
    { label: 'IP', render: (s) => h('code', null, s.host) },
    { label: 'Region', render: (s) => h('div', null, s.region ?? '–', h('div', { class: 'muted small' }, s.countries.join(' ') || 'all countries')) },
    { label: 'People', num: true, render: (s) => `${fmt.int(s.load?.peers ?? 0)} / ${fmt.int(s.maxPeers)}` },
    { label: 'Busy', render: (s) => busyMeter(s.busy) },
    { label: 'Release', render: (s) => (s.releaseId ? h('code', null, s.releaseId.slice(0, 18)) : '–') },
    { label: 'Last seen', render: (s) => ago(s.lastSeenAt) },
  ], { onRowClick: (s) => (location.hash = `#/servers/${s.id}`), empty: 'No servers yet. Press "Add server".' })));

  void load();
  let pending: number | undefined;
  const off = onServer(() => (clearTimeout(pending), (pending = window.setTimeout(load, 500))));
  const timer = setInterval(load, 15_000);
  return () => (off(), clearInterval(timer), clearTimeout(pending));
};

async function addServerModal(): Promise<void> {
  const releases = await api.get<{ releases: Release[] }>('releases').then((r) => r.releases).catch(() => [] as Release[]);
  const name = input({ placeholder: 'rtc-in-1' });
  const host = input({ placeholder: '203.0.113.10' });
  const sshPort = input({ type: 'number', value: '22' });
  const sshUser = input({ value: 'root' });
  const password = input({ type: 'password', autocomplete: 'new-password' });
  const domain = input({ placeholder: 'rtc-in-1.example.com' });
  const region = input({ placeholder: 'Mumbai' });
  const countries = input({ placeholder: 'IN NP LK' });
  const maxPeers = input({ type: 'number', value: '1000' });
  const release = select([{ value: '', label: releases.length ? 'Newest release' : 'No release yet: build one first' }, ...releases.map((r) => ({ value: r.id, label: `${r.version} (${r.source})` }))]);
  const autoHeal = checkbox('Repair by itself when it goes down', true);
  const noPw = checkbox('Turn off SSH password login after setup', true, 'Recommended. The panel uses its own key from then on.');
  modal('Add a server', h('div', { class: 'form' },
    h('p', { class: 'muted' }, 'A fresh Ubuntu 22.04 / 24.04 machine. The password is used once to install the panel\'s SSH key and is never stored.'),
    h('div', { class: 'form-2' }, field('Name', name), field('IP address', host)),
    h('div', { class: 'form-2' }, field('SSH user', sshUser), field('SSH port', sshPort)),
    field('SSH password', password, 'Leave empty if you already put the panel SSH key (Settings) on the server.'),
    field('Domain', domain, 'An A record pointing to the IP (DNS only, grey cloud). Left empty: set up with Cloudflare later.'),
    h('div', { class: 'form-2' }, field('Region', region), field('Max people', maxPeers)),
    field('Countries served first', countries, 'Country codes, space separated. Empty = any country.'),
    field('Release', release),
    autoHeal.el, noPw.el,
  ), [
    { label: 'Cancel' },
    {
      label: 'Add and set up', cls: 'btn primary', onClick: async (m) => {
        const r = await api.post<{ server: Server; jobId: number }>('servers', {
          name: name.value, host: host.value, sshPort: Number(sshPort.value), sshUser: sshUser.value, password: password.value || undefined,
          domain: domain.value.trim(), region: region.value.trim() || undefined, countries: splitCountries(countries.value), maxPeers: Number(maxPeers.value),
          autoHeal: autoHeal.input.checked, disablePasswordLogin: noPw.input.checked, releaseId: release.value || undefined,
        });
        m.close();
        location.hash = `#/servers/${r.server.id}`;
        openJob(r.jobId);
      },
    },
  ]);
}

// ── one server ───────────────────────────────────────────────

interface Detail { server: Server; jobs: Job[]; incidents: Incident[]; rooms: Room[] }
type Range = '1h' | '6h' | '24h' | '7d';

export const serverPage: Page = (main, [sid]) => {
  const id = Number(sid);
  const head = h('div');
  const actions = h('div', { class: 'actions' });
  const info = h('div');
  const rooms = h('div');
  const jobs = h('div');
  const incidents = h('div');
  const env = h('div');
  const people = new LineChart(200, 'People on this server');
  const cpu = new LineChart(160, 'CPU on this server');
  const resp = new LineChart(160, 'Health check response time');
  let range: Range = '24h';
  let current: Server | null = null;

  main.append(
    h('div', null, h('a', { href: '#/servers', class: 'muted' }, '← Servers')),
    head, actions,
    h('div', { class: 'grid cols-2' },
      card('Details', info),
      card('People and rooms', people.el, segmented<Range>((['1h', '6h', '24h', '7d'] as Range[]).map((v) => ({ value: v, label: v })), range, (v) => ((range = v), void loadMetrics()))),
      card('Busiest CPU core', cpu.el),
      card('Health check time', resp.el, null, 'How fast the server answers the panel'),
    ),
    card('Live rooms', rooms),
    h('div', { class: 'grid cols-2' }, card('Jobs', jobs), card('Problems', incidents)),
    can('admin') ? card('Server settings (.env)', env, null, 'Extra settings on top of the defaults. Saving restarts the media server with a drain.') : '',
  );

  const render = (d: Detail) => {
    const s = (current = d.server);
    head.replaceChildren(h('div', { class: 'row spread' },
      h('div', null, h('h1', null, s.name, ' ', healthBadge(s)), h('p', { class: 'sub' }, s.url ? h('a', { href: `${s.url}/dashboard/`, target: '_blank', rel: 'noopener' }, `${s.url}/dashboard/`) : 'No domain yet')),
      s.lastError ? h('div', { class: 'err', style: { maxWidth: '520px' } }, s.lastError) : null));
    renderActions(s);
    const f = s.facts;
    const kv = (k: string, v: unknown) => h('div', { class: 'kv' }, h('span', { class: 'muted' }, k), h('span', null, v === null || v === undefined || v === '' ? '–' : String(v)));
    info.replaceChildren(h('div', { class: 'kv-list' },
      kv('IP / SSH', `${s.sshUser}@${s.host}:${s.sshPort}`),
      kv('SSH key installed', s.keyInstalled ? 'yes' : 'no'),
      kv('Host key', s.hostKey ?? 'not pinned yet'),
      kv('Region', s.region),
      kv('Countries', s.countries.join(' ') || 'all'),
      kv('Max people', fmt.int(s.maxPeers)),
      kv('Busy', `${Math.round((s.busy ?? 0) * 100)}%`),
      kv('Takes new lives', s.takesNewRooms ? 'yes' : 'no'),
      kv('Release', s.releaseId),
      kv('Previous release', s.previousReleaseId),
      kv('Machine', [f.os, f.arch, f.cores ? `${f.cores} cores` : '', f.ramMb ? `${Math.round(f.ramMb / 1024)} GB RAM` : ''].filter(Boolean).join(' · ')),
      kv('Disk free', f.diskFreeMb ? `${(f.diskFreeMb / 1024).toFixed(1)} GB` : null),
      kv('Docker', f.docker),
      kv('Media ports', f.rtcPort ? `${f.rtcPort} … ${f.rtcPort + (f.workers ?? 1) - 1} UDP/TCP` : null),
      kv('Uptime', s.load?.uptimeSec ? fmt.duration(s.load.uptimeSec * 1000) : null),
      kv('Auto repair', s.autoHeal ? `on${s.lastHealAt ? `, last ${ago(s.lastHealAt)}` : ''}` : 'off'),
      kv('Momoin synced', s.momoinSyncedAt ? ago(s.momoinSyncedAt) : 'no'),
      kv('Added', fmt.dateTime(s.createdAt)),
    ));
    rooms.replaceChildren(grid(d.rooms, [
      { label: 'Room', render: (r) => h('b', null, r.room) },
      { label: 'App', render: (r) => r.app ?? '–' },
      { label: 'Host', render: (r) => r.host ?? '–' },
      { label: 'People', num: true, render: (r) => fmt.int(r.peers) },
      { label: 'Peak', num: true, render: (r) => fmt.int(r.peak) },
      { label: 'Started', render: (r) => ago(r.createdAt) },
    ], { onRowClick: (r) => (location.hash = `#/rooms/${encodeURIComponent(r.mediaRoomId)}`), empty: 'No lives on this server right now' }));
    jobs.replaceChildren(grid(d.jobs, [
      { label: 'Job', render: (j) => `#${j.id} ${jobName(j.kind)}` },
      { label: 'Status', render: (j) => jobBadge(j.status) },
      { label: 'By', render: (j) => j.createdBy ?? 'system' },
      { label: 'When', render: (j) => ago(j.createdAt) },
    ], { onRowClick: (j) => openJob(j.id), empty: 'No jobs yet' }));
    incidents.replaceChildren(grid(d.incidents, [
      { label: 'Problem', render: (i) => h('div', null, h('b', null, i.kind), i.detail ? h('div', { class: 'muted small' }, i.detail) : null) },
      { label: 'Opened', render: (i) => fmt.dateTime(i.opened_at) },
      { label: 'Status', render: (i) => (i.closed_at ? status('good', `closed ${ago(i.closed_at)}`) : status('serious', 'open')) },
    ], { empty: 'No problems recorded' }));
    if (can('admin') && !env.dataset.ready) renderEnv(s);
  };

  const renderActions = (s: Server) => {
    if (!can('admin')) return void actions.replaceChildren();
    const ready = s.status === 'ready' || s.status === 'error';
    const btns: (HTMLElement | null)[] = [
      button(s.status === 'ready' ? 'Set up again' : 'Set up', () => setupModal(s), s.status === 'ready' ? 'btn' : 'btn primary'),
      ready ? button('Restart', () => restartModal(s)) : null,
      ready ? button('Repair', (b) => void startJob(b, () => api.post(`servers/${s.id}/heal`))) : null,
      s.status === 'ready' ? button(s.draining ? 'Stop draining' : 'Drain', (b) => void act(b, () => api.post(`servers/${s.id}/drain`, { draining: !s.draining }), s.draining ? 'Takes new lives again' : 'No new lives go here').then(load)) : null,
      button(s.enabled ? 'Disable' : 'Enable', (b) => void act(b, () => api.patch(`servers/${s.id}`, { enabled: !s.enabled })).then(load)),
      s.previousReleaseId ? button('Roll back', () => confirmModal('Roll back', `Go back to ${s.previousReleaseId}? Lives are drained first.`, 'Roll back', async () => openJob((await api.post<{ jobId: number }>(`servers/${s.id}/rollback`)).jobId))) : null,
      button('Edit', () => editModal(s)),
      s.keyInstalled ? button('Logs', () => logsModal(s)) : null,
      s.hasSecrets ? button('Secrets', (b) => void act(b, () => api.post<Record<string, string>>(`servers/${s.id}/reveal`)).then((r) => r && modal(`${s.name} secrets`, h('div', { class: 'form' }, Object.entries(r).map(([k, v]) => field(k, secretBox(v))))))) : null,
      s.hasSecrets && can('owner') ? button('Rotate secrets', () => confirmModal('Rotate secrets', 'New JWT secret, API key, dashboard password and TURN secret. The media server restarts with a drain; tokens signed before stop working.', 'Rotate', async () => openJob((await api.post<{ jobId: number }>(`servers/${s.id}/rotate-secrets`)).jobId), true)) : null,
      s.status === 'ready' ? button('Sync Momoin', (b) => void act(b, () => api.post(`servers/${s.id}/sync-momoin`), 'Sent to Momoin')) : null,
      can('owner') && s.hostKey ? button('Trust new host key', () => confirmModal('Trust new host key', 'Only do this when you reinstalled the server. Otherwise a changed host key can mean someone is intercepting the connection.', 'Trust', () => api.post(`servers/${s.id}/trust-host-key`).then(load), true)) : null,
      button('Remove', () => removeModal(s), 'btn danger'),
    ];
    actions.replaceChildren(...btns.filter((b): b is HTMLElement => !!b));
  };

  const renderEnv = (s: Server) => {
    env.dataset.ready = '1';
    const ta = h('textarea', { class: 'text mono', rows: 6, placeholder: 'PEERS_PER_ROUTER=300\nMAX_PEERS_PER_ROOM=5000' });
    ta.value = Object.entries(s.envOverrides).map(([k, v]) => `${k}=${v}`).join('\n');
    const save = button('Save and apply', (b) => {
      const overrides = Object.fromEntries(ta.value.split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#') && l.includes('=')).map((l) => [l.slice(0, l.indexOf('=')).trim(), l.slice(l.indexOf('=') + 1).trim()]));
      void startJob(b, () => api.put(`servers/${s.id}/env`, { overrides, apply: true }));
    }, 'btn primary');
    env.replaceChildren(ta, h('div', { class: 'row', style: { marginTop: '8px' } }, save, h('span', { class: 'muted small' }, 'Secrets and ports are managed by the panel and cannot be set here.')));
  };

  const load = () => api.get<Detail>(`servers/${id}`).then(render).catch((e: Error & { status?: number }) => {
    if (e.status !== 404) return;
    clearInterval(timer);
    main.replaceChildren(h('p', null, 'This server was removed. ', h('a', { href: '#/servers' }, 'Back to servers')));
  });
  async function loadMetrics() {
    const { points } = await api.get<{ points: MetricPoint[] }>(`servers/${id}/metrics?range=${range}`);
    const xs = points.map((p) => p.ts);
    const xFormat = range === '7d' ? fmt.day : fmt.time;
    people.update({ xs, xFormat, tipFormat: fmt.dateTime, yFormat: (v) => fmt.int(v), series: [{ name: 'People', color: 'var(--series-1)', values: points.map((p) => p.peers) }, { name: 'Rooms', color: 'var(--series-2)', values: points.map((p) => p.rooms) }] });
    cpu.update({ xs, xFormat, tipFormat: fmt.dateTime, yMax: 100, yFormat: (v) => `${Math.round(v)}%`, series: [{ name: 'Busiest core', color: 'var(--series-3)', values: points.map((p) => p.cpuMax) }] });
    resp.update({ xs, xFormat, tipFormat: fmt.dateTime, yFormat: (v) => `${Math.round(v)} ms`, series: [{ name: 'Response', color: 'var(--series-2)', values: points.map((p) => p.responseMs) }] });
  }

  const timer = setInterval(load, 15_000);
  void load();
  void loadMetrics().catch(() => undefined);
  const offServer = onServer((s) => {
    if (s === id) return void main.replaceChildren(h('p', null, 'This server was removed. ', h('a', { href: '#/servers' }, 'Back to servers')));
    if (typeof s !== 'number' && s.id === id) void load();
  });
  const offJob = onJob((j) => j.serverId === id && void load());
  return () => (clearInterval(timer), offServer(), offJob(), void current);
};

async function setupModal(s: Server): Promise<void> {
  const releases = await api.get<{ releases: Release[] }>('releases').then((r) => r.releases).catch(() => [] as Release[]);
  const password = input({ type: 'password', autocomplete: 'new-password', placeholder: s.keyInstalled ? 'Not needed: the panel key is installed' : '' });
  const release = select([{ value: '', label: 'Newest release' }, ...releases.map((r) => ({ value: r.id, label: `${r.version} (${r.source})` }))], s.releaseId ?? '');
  const noPw = checkbox('Turn off SSH password login', false);
  modal(`Set up ${s.name}`, h('div', { class: 'form' },
    h('p', { class: 'muted' }, 'Installs Docker, the media server, Caddy (HTTPS) and coturn, tunes the kernel and opens the firewall. Safe to run again.'),
    field('SSH password', password), field('Release', release), noPw.el,
  ), [
    { label: 'Cancel' },
    { label: 'Start setup', cls: 'btn primary', onClick: async (m) => {
      const r = await api.post<{ jobId: number }>(`servers/${s.id}/setup`, { password: password.value || undefined, releaseId: release.value || undefined, disablePasswordLogin: noPw.input.checked });
      m.close();
      openJob(r.jobId);
    } },
  ]);
}

function restartModal(s: Server): void {
  const service = select([{ value: 'partyrtc', label: 'Media server only' }, { value: 'all', label: 'Everything (media, Caddy, coturn)' }]);
  const drain = checkbox('Wait for lives to end first (drain)', true);
  modal(`Restart ${s.name}`, h('div', { class: 'form' }, field('What', service), drain.el, h('p', { class: 'muted small' }, 'Without drain, phones in a live reconnect by themselves within seconds.')), [
    { label: 'Cancel' },
    { label: 'Restart', cls: 'btn primary', onClick: async (m) => {
      const r = await api.post<{ jobId: number }>(`servers/${s.id}/restart`, { service: service.value, drain: drain.input.checked });
      m.close();
      openJob(r.jobId);
    } },
  ]);
}

function editModal(s: Server): void {
  const name = input({ value: s.name });
  const region = input({ value: s.region ?? '' });
  const countries = input({ value: s.countries.join(' ') });
  const maxPeers = input({ type: 'number', value: String(s.maxPeers) });
  const domain = input({ value: s.domain ?? '', disabled: s.status === 'ready' });
  const autoHeal = checkbox('Repair by itself when it goes down', s.autoHeal);
  modal(`Edit ${s.name}`, h('div', { class: 'form' },
    field('Name', name), h('div', { class: 'form-2' }, field('Region', region), field('Max people', maxPeers)),
    field('Countries served first', countries, 'Space separated. Empty = any country.'),
    field('Domain', domain, s.status === 'ready' ? 'Change the domain with "Set up again" (needs DNS and a new certificate).' : undefined),
    autoHeal.el,
  ), [
    { label: 'Cancel' },
    { label: 'Save', cls: 'btn primary', onClick: async (m) => {
      const r = await api.patch<{ momoinError: string | null }>(`servers/${s.id}`, {
        name: name.value, region: region.value.trim() || null, countries: splitCountries(countries.value), maxPeers: Number(maxPeers.value), autoHeal: autoHeal.input.checked,
        ...(s.status === 'ready' ? {} : { domain: domain.value.trim() }),
      });
      m.close();
      toast(r.momoinError ? `Saved. Momoin sync failed: ${r.momoinError}` : 'Saved');
    } },
  ]);
}

function logsModal(s: Server): void {
  const pre = h('pre', { class: 'log' }, 'Loading…');
  const service = select(['partyrtc', 'caddy', 'coturn'].map((v) => ({ value: v, label: v })));
  const load = () => {
    pre.textContent = 'Loading…';
    void api.get<{ text: string }>(`servers/${s.id}/logs?service=${service.value}&lines=400`).then((r) => {
      pre.textContent = r.text || '(empty)';
      pre.scrollTop = pre.scrollHeight;
    }).catch((e: Error) => (pre.textContent = e.message));
  };
  service.onchange = load;
  const m = modal(`${s.name} logs`, h('div', null, h('div', { class: 'row' }, service, button('Refresh', load, 'btn small')), pre));
  m.body.closest('.modal')?.classList.add('wide');
  load();
}

function removeModal(s: Server): void {
  const stop = checkbox('Also stop the media server on the machine', true, 'Lives on it end. Leave unticked to only forget it here.');
  const force = checkbox('Cancel a running job first', false);
  modal(`Remove ${s.name}`, h('div', { class: 'form' }, h('p', null, 'The server leaves the fleet: no new lives, no monitoring. Its DNS record is removed when Cloudflare is connected.'), stop.el, force.el), [
    { label: 'Cancel' },
    { label: 'Remove', cls: 'btn danger', onClick: async (m) => {
      const r = await api.del<{ jobId: number }>(`servers/${s.id}`, { stopStack: stop.input.checked, force: force.input.checked });
      m.close();
      openJob(r.jobId);
      location.hash = '#/servers';
    } },
  ]);
}
