import { api } from '../api';
import { type Page } from '../state';
import { card, fmt, h } from '../ui';
import { button, grid } from '../widgets';

interface Entry { id: number; ts: number; actor: string; action: string; target: string | null; detail: string | null; ip: string | null }

export const auditPage: Page = (main) => {
  const list = h('div');
  const more = button('Load older', () => void load(), 'btn small');
  let entries: Entry[] = [];
  main.append(h('div', null, h('h1', null, 'Audit log'), h('p', { class: 'sub' }, 'Who did what, and when. Kept forever.')), card('Entries', h('div', null, list, h('div', { style: { marginTop: '10px' } }, more))));
  const load = async () => {
    const before = entries.length ? entries[entries.length - 1]!.id : '';
    const r = await api.get<{ entries: Entry[] }>(`audit?limit=200${before ? `&before=${before}` : ''}`);
    entries = entries.concat(r.entries);
    more.hidden = r.entries.length < 200;
    list.replaceChildren(grid(entries, [
      { label: 'When', render: (e) => fmt.dateTime(e.ts) },
      { label: 'Who', render: (e) => e.actor },
      { label: 'Action', render: (e) => h('code', null, e.action) },
      { label: 'Target', render: (e) => e.target ?? '' },
      { label: 'Detail', render: (e) => (e.detail && e.detail !== '{}' ? h('code', { class: 'small' }, e.detail.slice(0, 200)) : '') },
      { label: 'IP', render: (e) => e.ip ?? '' },
    ], { empty: 'Nothing yet' }));
  };
  void load().catch(() => undefined);
  return () => undefined;
};
