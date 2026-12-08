import { api, AuthError, openStream } from './api';
import { eventsPage } from './pages/events';
import { overviewPage } from './pages/overview';
import { roomPage, roomsPage } from './pages/rooms';
import { serverPage } from './pages/server';
import { usagePage } from './pages/usage';
import { live, pushEvent, pushLive, type Page } from './state';
import { h } from './ui';

const app = document.getElementById('app')!;

const routes: { pattern: RegExp; page: Page; nav: string }[] = [
  { pattern: /^#\/rooms\/(.+)$/, page: roomPage, nav: 'rooms' },
  { pattern: /^#\/rooms$/, page: roomsPage, nav: 'rooms' },
  { pattern: /^#\/usage$/, page: usagePage, nav: 'usage' },
  { pattern: /^#\/events$/, page: eventsPage, nav: 'events' },
  { pattern: /^#\/server$/, page: serverPage, nav: 'server' },
  { pattern: /^(#\/?)?$/, page: overviewPage, nav: 'overview' },
];

function loginScreen(): void {
  const pw = h('input', { class: 'text', type: 'password', placeholder: 'Dashboard password', autocomplete: 'current-password', autofocus: true });
  const err = h('div', { class: 'err', role: 'alert' });
  const form = h('form', null, h('div', { class: 'brand' }, h('i'), 'PartyRTC'), pw, h('button', { class: 'btn primary' }, 'Sign in'), err);
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    err.textContent = '';
    try {
      await api.post('login', { password: pw.value });
      start();
    } catch (ex) {
      err.textContent = (ex as Error).message;
    }
  });
  app.replaceChildren(h('div', { class: 'login' }, form));
  pw.focus();
}

function shell(): void {
  const main = h('main');
  const liveDot = h('span', { class: 'live-dot' }, 'Live');
  const navLinks = [
    ['overview', '#/', 'Overview'],
    ['rooms', '#/rooms', 'Rooms'],
    ['usage', '#/usage', 'Usage'],
    ['events', '#/events', 'Events'],
    ['server', '#/server', 'Server'],
  ].map(([key, href, label]) => h('a', { href, dataset: { key } }, label));
  const theme = h('button', { class: 'btn small' }, 'Theme');
  theme.onclick = () => {
    const root = document.documentElement;
    const dark = root.dataset.theme ? root.dataset.theme === 'dark' : matchMedia('(prefers-color-scheme: dark)').matches;
    root.dataset.theme = dark ? 'light' : 'dark';
    localStorage.setItem('prtc-theme', root.dataset.theme);
  };
  const logout = h('button', { class: 'btn small' }, 'Sign out');
  logout.onclick = async () => {
    await api.post('logout').catch(() => undefined);
    location.reload();
  };
  app.replaceChildren(
    h('div', { class: 'shell' },
      h('nav', { class: 'nav' }, h('div', { class: 'brand' }, h('i'), 'PartyRTC'), ...navLinks, h('div', { class: 'spacer' }), h('div', { class: 'foot' }, liveDot, h('div', { class: 'row' }, theme, logout))),
      main,
    ),
  );

  let cleanup: (() => void) | null = null;
  const route = () => {
    cleanup?.();
    main.replaceChildren();
    const hash = location.hash || '#/';
    const r = routes.find((x) => x.pattern.test(hash)) ?? routes[routes.length - 1]!;
    const params = hash.match(r.pattern)?.slice(1) ?? [];
    navLinks.forEach((a) => a.classList.toggle('active', a.dataset.key === r.nav));
    cleanup = r.page(main, params);
    window.scrollTo(0, 0);
  };
  window.addEventListener('hashchange', route);
  route();

  openStream({
    live: (d) => pushLive(d.snapshot, d.rooms),
    event: pushEvent,
    status: (on) => {
      live.connected = on;
      liveDot.classList.toggle('on', on);
      liveDot.textContent = on ? 'Live' : 'Reconnecting…';
    },
  });
}

async function start(): Promise<void> {
  try {
    await api.get('me');
    shell();
  } catch (err) {
    if (err instanceof AuthError) loginScreen();
    else app.replaceChildren(h('div', { class: 'login' }, h('p', null, `Cannot reach the server: ${(err as Error).message}`)));
  }
}

const saved = localStorage.getItem('prtc-theme');
if (saved) document.documentElement.dataset.theme = saved;
void start();
