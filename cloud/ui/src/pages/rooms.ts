import { api, type Room } from '../api';
import { can, type Page } from '../state';
import { card, fmt, h, status, tile, toast } from '../ui';
import { act, ago, button, confirmModal, field, grid, input, modal } from '../widgets';

export const roomsPage: Page = (main) => {
  const list = h('div');
  const tiles = h('div', { class: 'tiles' });
  const filter = input({ placeholder: 'Filter by room, host, app or server', style: { maxWidth: '320px' } });
  let rooms: Room[] = [];
  const render = () => {
    const q = filter.value.trim().toLowerCase();
    const shown = q ? rooms.filter((r) => [r.room, r.host, r.app, r.server?.name, r.country].some((v) => v?.toLowerCase().includes(q))) : rooms;
    tiles.replaceChildren(
      tile('Live rooms', fmt.int(rooms.length), 'all servers', 'rooms'),
      tile('People', fmt.int(rooms.reduce((n, r) => n + r.peers, 0)), 'last reported by servers', 'users'),
      tile('Biggest room', fmt.int(Math.max(0, ...rooms.map((r) => r.peers))), 'people', 'mic'),
    );
    list.replaceChildren(grid(shown, [
      { label: 'Room', render: (r) => h('b', null, r.room) },
      { label: 'App', render: (r) => r.app ?? '–' },
      { label: 'Host', render: (r) => r.host ?? '–' },
      { label: 'Server', render: (r) => (r.server ? h('div', null, r.server.name, h('div', { class: 'muted small' }, r.server.region ?? '')) : status('critical', 'none')) },
      { label: 'Country', render: (r) => r.country ?? '–' },
      { label: 'People', num: true, render: (r) => fmt.int(r.peers) },
      { label: 'Peak', num: true, render: (r) => fmt.int(r.peak) },
      { label: 'Joins', num: true, render: (r) => fmt.int(r.joins) },
      { label: 'Started', render: (r) => ago(r.createdAt) },
    ], { onRowClick: (r) => (location.hash = `#/rooms/${encodeURIComponent(r.mediaRoomId)}`), empty: q ? 'No room matches' : 'No lives right now' }));
  };
  filter.oninput = render;
  main.append(
    h('div', null, h('h1', null, 'Live rooms'), h('p', { class: 'sub' }, 'Every live on every server. Numbers refresh every 15 seconds.')),
    tiles,
    card('Rooms', h('div', null, filter, list)),
  );
  const load = () => api.get<{ rooms: Room[] }>('rooms').then((r) => ((rooms = r.rooms), render())).catch(() => undefined);
  void load();
  const timer = setInterval(load, 15_000);
  return () => clearInterval(timer);
};

interface LivePeer { id: string; name: string; avatar?: string | null; role: string; seat: number | null; connected: boolean; canPublish?: boolean }
interface LiveRoom { peers?: LivePeer[] | number; seated?: number; speakers?: number; cameras?: number; bitrateOut?: number; avgRttMs?: number | null; error?: string }

export const roomPage: Page = (main, [rid]) => {
  const roomId = decodeURIComponent(rid ?? '');
  const head = h('div');
  const tiles = h('div', { class: 'tiles' });
  const people = h('div');
  main.append(h('div', null, h('a', { href: '#/rooms', class: 'muted' }, '← Live rooms')), head, tiles, card('People', people, null, 'Straight from the media server'));

  const render = (d: { room: Room; live: LiveRoom & { peers?: LivePeer[] }; dashboardUrl: string }) => {
    const r = d.room;
    const actions = can('admin')
      ? h('div', { class: 'actions' },
        button('Send message', () => broadcastModal(r)),
        button('End live', () => confirmModal('End live', `End "${r.room}" for everyone?`, 'End live', () => api.post(`rooms/${encodeURIComponent(r.mediaRoomId)}/close`).then(() => (toast('Live ended'), (location.hash = '#/rooms'))), true), 'btn danger'))
      : null;
    head.replaceChildren(
      h('div', { class: 'row spread' },
        h('div', null, h('h1', null, r.room), h('p', { class: 'sub' }, [r.app, r.server?.name, r.country].filter(Boolean).join(' · '), ' · ', h('a', { href: d.dashboardUrl, target: '_blank', rel: 'noopener' }, 'Open on the media server'))),
        actions),
    );
    const live = d.live;
    if (live.error) {
      tiles.replaceChildren(tile('People', fmt.int(r.peers), 'last report'));
      people.replaceChildren(h('div', { class: 'err' }, `Server did not answer: ${live.error}`));
      return;
    }
    const list = Array.isArray(live.peers) ? live.peers : [];
    tiles.replaceChildren(
      tile('People', fmt.int(list.length), `peak ${fmt.int(r.peak)}`, 'users'),
      tile('On seats', fmt.int(live.seated ?? list.filter((p) => p.seat !== null).length), `${fmt.int(live.speakers ?? 0)} mics on`, 'mic'),
      tile('Bandwidth out', fmt.bitrate(live.bitrateOut ?? 0), `${fmt.int(live.cameras ?? 0)} cameras`, 'bandwidth'),
      tile('Ping', live.avgRttMs === null || live.avgRttMs === undefined ? '–' : `${live.avgRttMs} ms`, 'average', 'ping'),
      tile('Started', ago(r.createdAt), `${fmt.int(r.joins)} joins`, 'clock'),
    );
    list.sort((a, b) => (a.seat ?? 99) - (b.seat ?? 99) || a.name.localeCompare(b.name));
    people.replaceChildren(grid(list, [
      { label: 'Name', render: (p) => h('div', null, h('b', null, p.name), h('div', { class: 'muted small' }, p.id)) },
      { label: 'Role', render: (p) => p.role },
      { label: 'Seat', render: (p) => (p.seat === null ? 'listener' : p.seat === 0 ? 'host seat' : `seat ${p.seat}`) },
      { label: 'Connection', render: (p) => (p.connected ? status('good', 'online') : status('warning', 'reconnecting')) },
      ...(can('admin') ? [{
        label: '', render: (p: LivePeer) => h('div', { class: 'row', style: { gap: '4px' } },
          p.seat !== null ? button('Mute', (b) => void act(b, () => api.post(`rooms/${encodeURIComponent(r.mediaRoomId)}/mute`, { peerId: p.id, muted: true }), `${p.name} muted`), 'btn small') : null,
          p.seat !== null ? button('Unmute', (b) => void act(b, () => api.post(`rooms/${encodeURIComponent(r.mediaRoomId)}/mute`, { peerId: p.id, muted: false }), `${p.name} may talk again`), 'btn small') : null,
          button('Kick', () => kickModal(r, p), 'btn small danger')),
      }] : []),
    ], { empty: 'Nobody in this room' }));
  };

  const load = () => api.get<{ room: Room; live: LiveRoom & { peers?: LivePeer[] }; dashboardUrl: string }>(`rooms/${encodeURIComponent(roomId)}`).then(render).catch((e: Error & { status?: number }) => {
    if (e.status !== 404) return;
    clearInterval(timer);
    main.replaceChildren(h('p', null, 'This live has ended. ', h('a', { href: '#/rooms' }, 'Back to rooms')));
  });
  const timer = setInterval(load, 5000);
  void load();
  return () => clearInterval(timer);

  function kickModal(r: Room, p: LivePeer) {
    const ban = h('input', { type: 'checkbox' });
    modal(`Kick ${p.name}`, h('label', { class: 'check-field' }, ban, h('span', null, 'Also ban from this room for 24 hours')), [
      { label: 'Cancel' },
      { label: 'Kick', cls: 'btn danger', onClick: async (m) => {
        await api.post(`rooms/${encodeURIComponent(r.mediaRoomId)}/kick`, { peerId: p.id, ban: ban.checked });
        m.close();
        toast(`${p.name} removed`);
        void load();
      } },
    ]);
  }
};

function broadcastModal(r: Room): void {
  const type = input({ value: 'system', maxLength: 32 });
  const text = h('textarea', { class: 'text', rows: 3, placeholder: 'Message shown to everyone in the room' });
  modal('Send a message to the room', h('div', { class: 'form' }, field('Type', type, 'Your app decides how to show each type, e.g. system, gift, notice'), field('Text', text)), [
    { label: 'Cancel' },
    { label: 'Send', cls: 'btn primary', onClick: async (m) => {
      await api.post(`rooms/${encodeURIComponent(r.mediaRoomId)}/broadcast`, { type: type.value.trim(), data: { text: text.value } });
      m.close();
      toast('Sent');
    } },
  ]);
}
