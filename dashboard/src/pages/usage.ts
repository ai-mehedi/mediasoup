import { api } from '../api';
import { StackedBarChart } from '../charts';
import { card, fmt, h, rttLevel, segmented, status, table, tile } from '../ui';
import type { Page } from '../state';

interface Usage {
  totals: { sessions: number; users: number; rooms: number; ms: number; seatMs: number };
  days: { date: number; sessions: number; users: number; minutes: number; micMinutes: number; peak: number | null }[];
  topRooms: { roomId: string; users: number; ms: number; seatMs: number }[];
  topUsers: { userId: string; name: string; sessions: number; ms: number; seatMs: number }[];
  platforms: { platform: string; users: number }[];
  models: { model: string; users: number; avgRttMs: number | null }[];
}

export const usagePage: Page = (main) => {
  let days = 7;
  const tiles = h('div', { class: 'tiles' });
  const minutes = new StackedBarChart(240, 'Minutes used per day');
  const users = new StackedBarChart(200, 'People per day');
  const dayTable = h('div');
  const rooms = h('div');
  const people = h('div');
  const platforms = h('div');
  const models = h('div');

  main.append(
    h('div', { class: 'row spread' },
      h('div', null, h('h1', null, 'Usage'), h('p', { class: 'sub' }, 'Minutes are person-minutes in rooms (like Agora billing minutes). Mic minutes count when the session ends.')),
      segmented([{ value: '7', label: '7 days' }, { value: '30', label: '30 days' }, { value: '90', label: '90 days' }], '7', (v) => ((days = Number(v)), void load())),
    ),
    tiles,
    h('div', { class: 'grid cols-2' },
      card('Minutes per day', minutes.el, null, 'Listening vs on a mic seat'),
      card('People per day', users.el, null, 'Unique users who joined at least one room'),
    ),
    h('div', { class: 'grid', style: { marginTop: '16px' } }, card('By day', dayTable)),
    h('div', { class: 'grid cols-2', style: { marginTop: '16px' } },
      card('Top rooms', rooms),
      card('Top users', people),
      card('Platforms', platforms),
      card('Phone models', models, null, 'Average ping per model helps spot weak devices'),
    ),
  );

  const load = async () => {
    const tz = -new Date().getTimezoneOffset();
    const u = await api.get<Usage>(`usage?days=${days}&tz=${tz}`);
    const totalMin = u.totals.ms / 60_000;
    const micMin = u.totals.seatMs / 60_000;
    tiles.replaceChildren(
      tile('Total minutes', fmt.minutes(totalMin)),
      tile('On-mic minutes', fmt.minutes(micMin)),
      tile('Unique people', fmt.int(u.totals.users)),
      tile('Sessions', fmt.int(u.totals.sessions), totalMin && u.totals.sessions ? `avg ${fmt.minutes(totalMin / u.totals.sessions)} each` : undefined),
      tile('Rooms used', fmt.int(u.totals.rooms)),
      tile('Peak online', fmt.int(Math.max(0, ...u.days.map((d) => d.peak ?? 0)))),
    );

    // Fill missing days with zeros so gaps are visible.
    const byDay = new Map(u.days.map((d) => [new Date(d.date).toDateString(), d]));
    const allDays = Array.from({ length: days }, (_, i) => {
      const date = new Date();
      date.setHours(0, 0, 0, 0);
      date.setDate(date.getDate() - (days - 1 - i));
      return byDay.get(date.toDateString()) ?? { date: date.getTime(), sessions: 0, users: 0, minutes: 0, micMinutes: 0, peak: null };
    });
    const labels = allDays.map((d) => fmt.day(d.date));
    minutes.update({
      labels,
      yFormat: (v) => fmt.minutes(v),
      series: [
        { name: 'Listening', color: 'var(--series-1)', values: allDays.map((d) => Math.max(0, d.minutes - d.micMinutes)) },
        { name: 'On mic', color: 'var(--series-2)', values: allDays.map((d) => d.micMinutes) },
      ],
    });
    users.update({ labels, yFormat: fmt.int, series: [{ name: 'People', color: 'var(--series-1)', values: allDays.map((d) => d.users) }] });

    dayTable.replaceChildren(
      table(
        [
          { label: 'Day', render: (d) => fmt.day(d.date) },
          { label: 'People', num: true, render: (d) => fmt.int(d.users) },
          { label: 'Sessions', num: true, render: (d) => fmt.int(d.sessions) },
          { label: 'Minutes', num: true, render: (d) => fmt.int(d.minutes) },
          { label: 'On mic', num: true, render: (d) => fmt.int(d.micMinutes) },
          { label: 'Peak online', num: true, render: (d) => fmt.int(d.peak) },
        ],
        [...allDays].reverse(),
      ),
    );
    rooms.replaceChildren(
      table(
        [
          { label: 'Room', render: (r) => h('b', null, r.roomId) },
          { label: 'People', num: true, render: (r) => fmt.int(r.users) },
          { label: 'Minutes', num: true, render: (r) => fmt.int(r.ms / 60_000) },
          { label: 'On mic', num: true, render: (r) => fmt.int(r.seatMs / 60_000) },
        ],
        u.topRooms,
        { empty: 'No rooms in this period' },
      ),
    );
    people.replaceChildren(
      table(
        [
          { label: 'User', render: (r) => h('div', null, h('b', null, r.name ?? r.userId), h('div', { class: 'muted', style: { fontSize: '11px' } }, r.userId)) },
          { label: 'Sessions', num: true, render: (r) => fmt.int(r.sessions) },
          { label: 'Minutes', num: true, render: (r) => fmt.int(r.ms / 60_000) },
          { label: 'On mic', num: true, render: (r) => fmt.int(r.seatMs / 60_000) },
        ],
        u.topUsers,
        { empty: 'No users in this period' },
      ),
    );
    const totalUsers = u.platforms.reduce((a, p) => a + p.users, 0) || 1;
    platforms.replaceChildren(
      table(
        [
          { label: 'Platform', render: (r) => r.platform },
          { label: 'People', num: true, render: (r) => fmt.int(r.users) },
          { label: 'Share', num: true, render: (r) => fmt.pct((r.users / totalUsers) * 100) },
        ],
        u.platforms,
      ),
    );
    models.replaceChildren(
      table(
        [
          { label: 'Model', render: (r) => r.model },
          { label: 'People', num: true, render: (r) => fmt.int(r.users) },
          { label: 'Avg ping', num: true, render: (r) => { const l = rttLevel(r.avgRttMs); return l ? status(l, fmt.ms(r.avgRttMs)) : '–'; } },
        ],
        u.models,
        { empty: 'Send device info from the app (see SDK clientInfo)' },
      ),
    );
  };
  void load();
  const t = setInterval(() => void load(), 60_000);
  return () => clearInterval(t);
};
