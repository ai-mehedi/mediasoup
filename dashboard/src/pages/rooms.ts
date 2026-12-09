import { api, type Person, type RoomDetail, type RoomSummary } from '../api';
import { card, fmt, h, rttLevel, status, table, tile, toast } from '../ui';
import { live, onLive, type Page } from '../state';

export const roomsPage: Page = (main) => {
  let query = '';
  const body = h('div');
  const search = h('input', { class: 'text', placeholder: 'Search room or host…', type: 'search' });
  search.addEventListener('input', () => ((query = search.value.toLowerCase()), render()));
  main.append(
    h('div', { class: 'row spread' }, h('div', null, h('h1', null, 'Live rooms'), h('p', { class: 'sub' }, 'Updates every 2 seconds. Click a room for people, seats and network details.')), search),
    card('Rooms', body),
  );

  const render = () => {
    const rooms = live.rooms.filter((r) => !query || r.id.toLowerCase().includes(query) || r.host?.name.toLowerCase().includes(query));
    body.replaceChildren(
      table<RoomSummary>(
        [
          { label: 'Room', render: (r) => h('b', null, r.id) },
          { label: 'Host', render: (r) => (r.host ? [r.host.name, r.host.connected ? '' : ' (reconnecting)'] : h('span', { class: 'muted' }, 'no host')) },
          { label: 'People', num: true, render: (r) => fmt.int(r.peers) },
          { label: 'Peak', num: true, render: (r) => fmt.int(r.peak) },
          { label: 'On seats', num: true, render: (r) => fmt.int(r.seated) },
          { label: 'Mics on', num: true, render: (r) => fmt.int(r.speakers) },
          { label: 'Cameras', num: true, render: (r) => fmt.int(r.cameras) },
          { label: 'Avg ping', num: true, render: (r) => { const l = rttLevel(r.avgRttMs); return l ? status(l, fmt.ms(r.avgRttMs)) : '–'; } },
          { label: 'Bandwidth out', num: true, render: (r) => fmt.bitrate(r.bitrateOut) },
          { label: 'CPU cores', num: true, render: (r) => fmt.int(r.routers) },
          { label: 'Live for', num: true, render: (r) => fmt.duration(Date.now() - r.createdAt) },
        ],
        rooms,
        { onRowClick: (r) => (location.hash = `#/rooms/${encodeURIComponent(r.id)}`), empty: live.connected ? 'No live rooms right now' : 'Connecting…' },
      ),
    );
  };
  render();
  return onLive(render);
};

function connChip(p: Person) {
  const proto = p.net?.protocol;
  if (!proto) return h('span', { class: 'muted' }, 'connecting');
  if (p.net?.relayed) return status('serious', 'relay');
  return proto === 'udp' ? status('good', 'UDP') : status('warning', 'TCP');
}

function quality(p: Person) {
  const scores = [p.net?.sendScore, p.net?.recvScore].filter((s): s is number => typeof s === 'number');
  if (!scores.length) return '–';
  const s = Math.min(...scores);
  return status(s >= 8 ? 'good' : s >= 6 ? 'warning' : 'serious', `${s}/10`);
}

function loss(p: Person) {
  const ph = p.phone;
  if (!ph || ph.packetsReceived + ph.packetsLost === 0) return '–';
  const pct = (ph.packetsLost / (ph.packetsLost + ph.packetsReceived)) * 100;
  return pct < 1 ? `${pct.toFixed(1)}%` : status(pct < 5 ? 'warning' : 'serious', `${pct.toFixed(1)}%`);
}

export const roomPage: Page = (main, [rawId]) => {
  const roomId = decodeURIComponent(rawId ?? '');
  let data: RoomDetail | null = null;
  let filter = '';
  let limit = 200;
  const header = h('div');
  const tiles = h('div', { class: 'tiles' });
  const seats = h('div', { class: 'seats' });
  const peopleBody = h('div');
  const search = h('input', { class: 'text', placeholder: 'Search people…', type: 'search' });
  search.addEventListener('input', () => ((filter = search.value.toLowerCase()), renderPeople()));

  const act = async (path: string, payload: unknown, done: string) => {
    try {
      await api.post(`rooms/${encodeURIComponent(roomId)}/${path}`, payload);
      toast(done);
      void load();
    } catch (err) {
      toast(`Failed: ${(err as Error).message}`);
    }
  };

  const msgType = h('input', { class: 'text', value: 'announcement', style: { width: '140px' } });
  const msgText = h('input', { class: 'text', placeholder: 'Message to everyone in the room', style: { flex: '1', minWidth: '200px' } });
  const broadcast = h('form', { class: 'row' }, msgType, msgText, h('button', { class: 'btn primary' }, 'Send'));
  broadcast.addEventListener('submit', (e) => {
    e.preventDefault();
    if (!msgText.value.trim()) return;
    void act('broadcast', { type: msgType.value || 'announcement', data: { text: msgText.value.trim() } }, 'Message sent');
    msgText.value = '';
  });
  const closeBtn = h('button', { class: 'btn danger' }, 'End room for everyone');
  closeBtn.onclick = () => confirm(`End room "${roomId}" for everyone?`) && void act('close', {}, 'Room ended');

  main.append(
    h('p', null, h('a', { href: '#/rooms' }, '← All rooms')),
    header,
    tiles,
    h('div', { class: 'grid' },
      card('Seats', seats),
      card('People', h('div', null, peopleBody), search, 'Seated people first, then poor connections'),
      card('Room actions', h('div', { class: 'grid', style: { gap: '12px' } }, broadcast, h('div', null, closeBtn))),
    ),
  );

  const renderPeople = () => {
    if (!data) return;
    const rows = data.people
      .filter((p) => !filter || p.name.toLowerCase().includes(filter) || p.id.toLowerCase().includes(filter))
      .sort((a, b) => (a.seat ?? 999) - (b.seat ?? 999) || (b.phone?.rttMs ?? 0) - (a.phone?.rttMs ?? 0));
    const shown = rows.slice(0, limit);
    const more = rows.length > limit ? h('button', { class: 'btn', style: { marginTop: '10px' }, onclick: () => ((limit += 300), renderPeople()) }, `Show more (${rows.length - limit} hidden)`) : null;
    peopleBody.replaceChildren(
      table<Person>(
        [
          { label: 'Name', render: (p) => h('div', null, h('b', null, p.name), h('div', { class: 'muted', style: { fontSize: '11px' } }, p.id)) },
          { label: 'Role', render: (p) => h('span', { class: 'chip' }, p.role) },
          { label: 'Seat', num: true, render: (p) => (p.seat === null ? '–' : String(p.seat)) },
          { label: 'Mic', render: (p) => (p.seat === null ? '–' : p.micOn ? 'on' : 'off') + (p.cameraOn ? ' · cam' : '') },
          { label: 'Phone', render: (p) => h('div', null, [p.client.platform, p.client.osVersion].filter(Boolean).join(' ') || '–', h('div', { class: 'muted', style: { fontSize: '11px' } }, [p.client.model, p.client.appVersion && `app ${p.client.appVersion}`].filter(Boolean).join(' · '))) },
          { label: 'Connection', render: (p) => (p.connected ? h('div', null, connChip(p), p.audioOnly ? h('div', { style: { marginTop: '4px' } }, status('warning', 'audio only')) : null) : status('warning', 'reconnecting')) },
          { label: 'Ping', num: true, render: (p) => { const l = rttLevel(p.phone?.rttMs); return l ? status(l, fmt.ms(p.phone?.rttMs)) : '–'; } },
          { label: 'Loss', num: true, render: loss },
          { label: 'Quality', num: true, render: quality },
          { label: 'Bandwidth', num: true, render: (p) => (p.net ? h('div', null, `↓ ${fmt.bitrate(p.net.bitrateOut)}`, h('div', { class: 'muted', style: { fontSize: '11px' } }, `↑ ${fmt.bitrate(p.net.bitrateIn)}`)) : '–') },
          { label: 'In room', num: true, render: (p) => fmt.duration(Date.now() - p.joinedAt) },
          { label: 'On mic', num: true, render: (p) => fmt.duration(p.onMicMs) },
          { label: 'Drops', num: true, render: (p) => fmt.int(p.reconnects) },
          {
            label: '',
            render: (p) =>
              h('div', { class: 'row', style: { gap: '4px', flexWrap: 'nowrap' } },
                p.seat !== null ? h('button', { class: 'btn small', onclick: (e: Event) => (e.stopPropagation(), void act('mute', { peerId: p.id, muted: !data!.seats[p.seat!]?.hostMuted }, 'Done')) }, data!.seats[p.seat]?.hostMuted ? 'Unmute' : 'Mute') : null,
                p.seat !== null ? h('button', { class: 'btn small', onclick: () => void act('unseat', { peerId: p.id }, 'Moved to audience') }, 'Off seat') : null,
                h('button', { class: 'btn small danger', onclick: () => confirm(`Kick ${p.name}?`) && void act('kick', { peerId: p.id }, 'Kicked') }, 'Kick'),
                h('button', { class: 'btn small danger', onclick: () => confirm(`Ban ${p.name} from this room for 24 h?`) && void act('kick', { peerId: p.id, ban: true }, 'Banned') }, 'Ban'),
              ),
          },
        ],
        shown,
        { empty: 'Nobody in this room' },
      ),
      more ?? '',
    );
  };

  const render = () => {
    if (!data) return;
    header.replaceChildren(h('h1', null, `Room ${data.id}`), h('p', { class: 'sub' }, `Live for ${fmt.duration(Date.now() - data.createdAt)} · host ${data.host?.name ?? 'none'} · runs on ${data.workers.length} CPU core(s)`));
    tiles.replaceChildren(
      tile('People', fmt.int(data.peers), `peak ${fmt.int(data.peak)}`),
      tile('On seats', fmt.int(data.seated), `${fmt.int(data.speakers)} mics on`),
      tile('Avg ping', fmt.ms(data.avgRttMs)),
      tile('Bandwidth out', fmt.bitrate(data.bitrateOut), `in ${fmt.bitrate(data.bitrateIn)}`),
      tile('Messages', fmt.int(data.messages)),
    );
    const byId = new Map(data.people.map((p) => [p.id, p]));
    seats.replaceChildren(
      ...data.seats.map((s) => {
        const p = s.peerId ? byId.get(s.peerId) : undefined;
        const lock = h('button', { class: 'btn small', style: { marginTop: '6px' }, onclick: () => void act('lock', { index: s.index, locked: !s.locked }, s.locked ? 'Unlocked' : 'Locked') }, s.locked ? 'Unlock' : 'Lock');
        return h('div', { class: `seat${p ? ' taken' : ''}${p && s.micOn && !s.hostMuted ? ' speaking' : ''}${s.locked ? ' locked' : ''}` },
          h('div', { class: 'meta' }, `Seat ${s.index}${s.reserved === 'host' ? ' · host' : ''}${s.locked ? ' · locked' : ''}`),
          h('div', { class: 'who' }, p ? p.name : h('span', { class: 'muted' }, 'empty')),
          p ? h('div', { class: 'meta' }, s.hostMuted ? 'muted by host' : s.micOn ? 'mic on' : 'mic off') : null,
          s.reserved ? null : lock,
        );
      }),
    );
    renderPeople();
  };

  const load = async () => {
    try {
      data = await api.get<RoomDetail>(`rooms/${encodeURIComponent(roomId)}`);
      render();
    } catch (err) {
      header.replaceChildren(h('h1', null, `Room ${roomId}`), h('p', { class: 'sub' }, (err as Error).message));
      tiles.replaceChildren();
      seats.replaceChildren();
      peopleBody.replaceChildren();
    }
  };
  void load();
  const t = setInterval(() => void load(), 3000);
  return () => clearInterval(t);
};
