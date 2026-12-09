import { api, type App, type Server } from '../api';
import { StackedBarChart } from '../charts';
import { can, type Page } from '../state';
import { card, fmt, h, status, toast } from '../ui';
import { act, ago, button, checkbox, confirmModal, field, grid, input, modal, secretBox } from '../widgets';

interface Delivery { id: number; eventId: string; type: string; status: string; attempts: number; lastError: string | null; createdAt: number; deliveredAt: number | null }
interface UsageDay { appId: number; app: string | null; day: string; rooms: number; joins: number; peakPeers: number; roomMinutes: number }

export const appsPage: Page = (main) => {
  const list = h('div');
  const usage = new StackedBarChart(220, 'Room minutes per day by app');
  const usageTable = h('div');
  main.append(
    h('div', { class: 'row spread' },
      h('div', null, h('h1', null, 'Apps and API keys'), h('p', { class: 'sub' }, 'Your app backend (e.g. Laravel) uses one key for every server. Keep keys on your server, never in the phone app.')),
      can('admin') ? button('New app', () => newAppModal(load), 'btn primary') : null),
    card('Apps', list),
    card('Usage: room minutes per day', h('div', null, usage.el, usageTable), null, 'Last 30 days'),
  );

  const load = () => api.get<{ apps: App[] }>('apps').then(({ apps }) => list.replaceChildren(grid(apps, [
    { label: 'App', render: (a) => h('div', null, h('b', null, a.name), h('div', { class: 'muted small' }, `room prefix ${a.roomPrefix}`)) },
    { label: 'Status', render: (a) => (a.enabled ? status('good', 'Enabled') : status('serious', 'Disabled')) },
    { label: 'Keys', render: (a) => `${a.keys.filter((k) => !k.revokedAt).length} active` },
    { label: 'Live rooms', num: true, render: (a) => fmt.int(a.rooms) },
    { label: 'Webhook', render: (a) => (a.webhookUrl ? h('div', null, h('code', { class: 'small' }, a.webhookUrl), a.webhookFailures ? h('div', null, status('serious', `${a.webhookFailures} failing`)) : null) : '–') },
    { label: 'Created', render: (a) => ago(a.createdAt) },
  ], { onRowClick: (a) => void appModal(a, load), empty: 'No apps yet. Press "New app".' }))).catch(() => undefined);

  const loadUsage = () => api.get<{ days: UsageDay[] }>('usage?days=30').then(({ days }) => {
    usage.el.hidden = days.length === 0;
    const labels = [...new Set(days.map((d) => d.day))];
    const apps = [...new Set(days.map((d) => d.app ?? '(deleted)'))];
    usage.update({
      labels: labels.map((d) => fmt.day(Date.parse(d))),
      series: apps.slice(0, 6).map((name, i) => ({ name, color: `var(--series-${i + 1})`, values: labels.map((day) => days.filter((d) => d.day === day && (d.app ?? '(deleted)') === name).reduce((n, d) => n + d.roomMinutes, 0)) })),
      yFormat: (v) => fmt.minutes(v),
    });
    const byApp = apps.map((name) => {
      const rows = days.filter((d) => (d.app ?? '(deleted)') === name);
      return { name, rooms: rows.reduce((n, d) => n + d.rooms, 0), joins: rows.reduce((n, d) => n + d.joins, 0), minutes: rows.reduce((n, d) => n + d.roomMinutes, 0), peak: Math.max(0, ...rows.map((d) => d.peakPeers)) };
    });
    usageTable.replaceChildren(grid(byApp, [
      { label: 'App', render: (a) => a.name },
      { label: 'Lives', num: true, render: (a) => fmt.int(a.rooms) },
      { label: 'Joins', num: true, render: (a) => fmt.int(a.joins) },
      { label: 'Room time', num: true, render: (a) => fmt.minutes(a.minutes) },
      { label: 'Peak people', num: true, render: (a) => fmt.int(a.peak) },
    ], { empty: 'No usage yet' }));
  }).catch(() => undefined);

  void load();
  void loadUsage();
  return () => undefined;
};

function newAppModal(done: () => void): void {
  const name = input({ placeholder: 'Momoin' });
  modal('New app', h('div', { class: 'form' }, field('Name', name)), [
    { label: 'Cancel' },
    { label: 'Create', cls: 'btn primary', onClick: async (m) => {
      const r = await api.post<{ app: App; key: string; webhookSecret: string }>('apps', { name: name.value });
      m.close();
      done();
      modal(`${r.app.name} created`, h('div', { class: 'form' },
        h('p', null, h('b', null, 'Copy these now. '), 'The key is shown only this once.'),
        field('API key (PARTYRTC_CLOUD_KEY)', secretBox(r.key)),
        field('Webhook secret (to check x-partyrtc-signature)', secretBox(r.webhookSecret)),
      ));
    } },
  ]);
}

async function appModal(a: App, done: () => void): Promise<void> {
  const admin = can('admin');
  const servers = await api.get<{ servers: Server[] }>('servers').then((r) => r.servers).catch(() => [] as Server[]);
  const webhookUrl = input({ value: a.webhookUrl ?? '', placeholder: 'https://api.example.com/partyrtc/webhook', disabled: !admin });
  const maxRooms = input({ type: 'number', min: 0, value: String(a.limits.maxRooms ?? 0), disabled: !admin });
  const rate = input({ type: 'number', min: 1, max: 5000, value: String(a.limits.ratePerSec ?? 50), disabled: !admin });
  const enabled = checkbox('Enabled', a.enabled);
  const allowed = servers.map((s) => ({ s, c: checkbox(s.name, !!a.limits.serverIds?.includes(s.id)) }));
  const keys = h('div');
  const deliveries = h('div', { class: 'muted' }, 'Loading…');

  const renderKeys = (list: App['keys']) => keys.replaceChildren(grid(list, [
    { label: 'Name', render: (k) => k.name },
    { label: 'Key', render: (k) => h('code', null, `${k.prefix}…`) },
    { label: 'Last used', render: (k) => ago(k.lastUsedAt) },
    { label: 'Status', render: (k) => (k.revokedAt ? status('serious', 'revoked') : status('good', 'active')) },
    ...(admin ? [{ label: '', render: (k: App['keys'][number]) => (k.revokedAt ? null : button('Revoke', () => confirmModal('Revoke key', `Revoke "${k.name}"? Calls with it stop working at once.`, 'Revoke', async () => {
      await api.del(`apps/${a.id}/keys/${k.id}`);
      k.revokedAt = Date.now();
      renderKeys(list);
    }, true), 'btn small danger')) }] : []),
  ]));
  renderKeys(a.keys);
  void api.get<{ deliveries: Delivery[] }>(`apps/${a.id}/deliveries`).then(({ deliveries: d }) => deliveries.replaceChildren(grid(d, [
    { label: 'Event', render: (x) => x.type },
    { label: 'Status', render: (x) => (x.status === 'delivered' ? status('good', 'delivered') : x.status === 'failed' ? status('critical', 'failed') : status('warning', `pending (${x.attempts} tries)`)) },
    { label: 'Error', render: (x) => x.lastError ?? '' },
    { label: 'When', render: (x) => ago(x.createdAt) },
  ], { empty: 'No webhooks sent yet' }))).catch((e: Error) => (deliveries.textContent = e.message));

  const newKey = admin ? button('New key', (b) => {
    const name = `key ${new Date().toISOString().slice(0, 10)}`;
    void act(b, () => api.post<{ key: string; info: App['keys'][number] }>(`apps/${a.id}/keys`, { name })).then((r) => {
      if (!r) return;
      a.keys.unshift(r.info);
      renderKeys(a.keys);
      modal('New API key', h('div', { class: 'form' }, h('p', null, h('b', null, 'Copy it now. '), 'It is shown only this once.'), secretBox(r.key)));
    });
  }, 'btn small') : null;
  const secretBtns = admin ? h('div', { class: 'row' },
    button('Show webhook secret', (b) => void act(b, () => api.post<{ webhookSecret: string }>(`apps/${a.id}/webhook-secret`, {})).then((r) => r && modal('Webhook secret', secretBox(r.webhookSecret))), 'btn small'),
    button('Rotate webhook secret', () => confirmModal('Rotate webhook secret', 'Your backend must use the new secret at once, or it rejects webhooks.', 'Rotate', async () => {
      const r = await api.post<{ webhookSecret: string }>(`apps/${a.id}/webhook-secret`, { rotate: true });
      modal('New webhook secret', secretBox(r.webhookSecret));
    }, true), 'btn small')) : null;

  const m = modal(a.name, h('div', { class: 'form' },
    h('h3', null, 'API keys'), h('div', { class: 'row spread' }, h('span', { class: 'muted small' }, 'Add a new key, switch your backend, then revoke the old one: no downtime.'), newKey), keys,
    h('h3', null, 'Webhooks'), field('Webhook URL', webhookUrl, 'room.assigned, room.created, room.closed, peer.joined, peer.left … signed with HMAC-SHA256'), secretBtns,
    h('h3', null, 'Limits'),
    h('div', { class: 'form-2' }, field('Max live rooms at once', maxRooms, '0 = no limit'), field('Join calls per second', rate)),
    servers.length ? field('Only these servers', h('div', { class: 'checks-list' }, allowed.map((x) => x.c.el)), 'None ticked = any server') : null,
    enabled.el,
    h('h3', null, 'Recent webhook deliveries'), deliveries,
  ), [
    ...(admin && can('owner') ? [{ label: 'Delete app', cls: 'btn danger', onClick: async (mm: { close: () => void }) => {
      confirmModal('Delete app', `Delete ${a.name} and all its keys?`, 'Delete', async () => {
        await api.del(`apps/${a.id}`);
        mm.close();
        done();
      }, true);
    } }] : []),
    { label: 'Close' },
    ...(admin ? [{ label: 'Save', cls: 'btn primary', onClick: async (mm: { close: () => void }) => {
      await api.patch(`apps/${a.id}`, {
        webhookUrl: webhookUrl.value.trim() || null, enabled: enabled.input.checked,
        limits: { maxRooms: Number(maxRooms.value) || 0, ratePerSec: Number(rate.value) || 50, serverIds: allowed.filter((x) => x.c.input.checked).map((x) => x.s.id) },
      });
      mm.close();
      toast('Saved');
      done();
    } }] : []),
  ]);
  m.body.closest('.modal')?.classList.add('wide');
}
