import { api, type RtcEvent } from '../api';
import { card, fmt, h } from '../ui';
import { onLiveEvent, type Page } from '../state';

const LABELS: Record<string, string> = {
  'peer.joined': 'joined',
  'peer.left': 'left',
  'peer.reconnected': 'reconnected',
  'seat.taken': 'took a seat',
  'seat.left': 'left a seat',
  'room.created': 'room started',
  'room.closed': 'room ended',
  'room.scaled': 'room spread to another CPU core',
  'room.broadcast': 'system message',
  'moderation.kick': 'kicked',
  'moderation.mute': 'host mute',
  'moderation.removeFromSeat': 'removed from seat',
};

function describe(e: RtcEvent): string {
  const d = e.detail as Record<string, unknown>;
  const who = (d.name as string) ?? e.peerId ?? '';
  const bits = [who, LABELS[e.type] ?? e.type];
  if (e.type === 'peer.left') bits.push(`(${d.reason}, stayed ${fmt.duration(d.durationMs as number)})`);
  if (e.type === 'peer.joined' && (d.platform || d.model)) bits.push(`on ${[d.platform, d.model].filter(Boolean).join(' ')}`);
  if (e.type.startsWith('seat.')) bits.push(`#${d.index}`);
  if (e.type === 'moderation.kick' && d.ban) bits.push('(banned)');
  if (e.type === 'moderation.mute') bits.push(d.muted ? 'muted' : 'unmuted');
  if (e.type === 'room.closed') bits.push(`(${d.reason}, peak ${d.peak})`);
  return bits.filter(Boolean).join(' ');
}

export const eventsPage: Page = (main) => {
  let type = '';
  const feed = h('div', { class: 'feed' });
  const sel = h('select', { class: 'text' },
    h('option', { value: '' }, 'All events'),
    h('option', { value: 'peer.' }, 'Joins & leaves'),
    h('option', { value: 'seat.' }, 'Seats'),
    h('option', { value: 'room.' }, 'Rooms'),
    h('option', { value: 'moderation.' }, 'Moderation'),
  );
  sel.addEventListener('change', () => ((type = sel.value), void load()));
  main.append(h('div', { class: 'row spread' }, h('div', null, h('h1', null, 'Events'), h('p', { class: 'sub' }, 'Live. Kept for 30 days.')), sel), card('Log', feed));

  const row = (e: RtcEvent) =>
    h('div', { class: 'ev' },
      h('span', { class: 'ts', title: new Date(e.ts).toLocaleString() }, fmt.time(e.ts)),
      e.roomId ? h('a', { href: `#/rooms/${encodeURIComponent(e.roomId)}` }, e.roomId) : h('span', { class: 'muted' }, '—'),
      h('span', null, describe(e)),
    );

  const load = async () => {
    const { events } = await api.get<{ events: RtcEvent[] }>(`events?limit=300${type ? `&type=${encodeURIComponent(type)}` : ''}`);
    feed.replaceChildren(...(events.length ? events.map(row) : [h('div', { class: 'empty' }, 'No events yet')]));
  };
  void load();
  return onLiveEvent((e) => {
    if (type && !e.type.startsWith(type)) return;
    feed.querySelector('.empty')?.remove();
    feed.prepend(row(e));
    while (feed.childElementCount > 500) feed.lastElementChild?.remove();
  });
};
