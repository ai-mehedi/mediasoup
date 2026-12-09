import { api, AuthError, openStream } from './api';
import { eventsPage } from './pages/events';
import { overviewPage } from './pages/overview';
import { roomPage, roomsPage } from './pages/rooms';
import { serverPage } from './pages/server';
import { usagePage } from './pages/usage';
import { live, onLive, pushEvent, pushLive, type Page } from './state';
import { fmt, h, icon, type Level } from './ui';

const app = document.getElementById('app')!;

const routes: { pattern: RegExp; page: Page; nav: string }[] = [
  { pattern: /^#\/rooms\/(.+)$/, page: roomPage, nav: 'rooms' },
  { pattern: /^#\/rooms$/, page: roomsPage, nav: 'rooms' },
  { pattern: /^#\/usage$/, page: usagePage, nav: 'usage' },
  { pattern: /^#\/events$/, page: eventsPage, nav: 'events' },
  { pattern: /^#\/server$/, page: serverPage, nav: 'server' },
  { pattern: /^(#\/?)?$/, page: overviewPage, nav: 'overview' },
];

function brand(): HTMLElement {
  return h('div', { class: 'brand' }, h('span', { class: 'logo' }, icon('rooms', 18)), h('div', null, h('div', { class: 'brand-name' }, 'PartyRTC'), h('div', { class: 'brand-sub' }, 'Media control center')));
}

function loginScreen(): void {
  const pw = h('input', { class: 'text', type: 'password', placeholder: 'Dashboard password', autocomplete: 'current-password', autofocus: true, 'aria-label': 'Dashboard password' });
  const err = h('div', { class: 'err', role: 'alert' });
  const form = h('form', { class: 'login-card' },
    brand(),
    h('div', null, h('h1', null, 'Sign in'), h('p', { class: 'sub' }, location.host)),
    pw, h('button', { class: 'btn primary' }, 'Sign in'), err);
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

/** One overall state for the top bar, from the latest snapshot. */
function systemState(): { level: Level; text: string } {
  const s = live.snapshot;
  if (!live.connected) return { level: 'critical', text: 'Dashboard offline, reconnecting' };
  if (!s) return { level: 'warning', text: 'Waiting for data' };
  if (s.cpuMax >= 85) return { level: 'critical', text: `CPU overloaded (${Math.round(s.cpuMax)}% on one core)` };
  if (s.cpuMax >= 65) return { level: 'serious', text: `High CPU (${Math.round(s.cpuMax)}% on one core)` };
  if (s.eventLoopLagMs >= 200) return { level: 'serious', text: 'Signaling is slow' };
  if ((s.p95RttMs ?? 0) >= 250) return { level: 'warning', text: 'Slow connections for some users' };
  if (s.peers >= 10 && s.poorNetwork / s.peers > 0.25) return { level: 'warning', text: `${s.poorNetwork} users on poor networks` };
  return { level: 'good', text: 'All systems normal' };
}

function shell(): void {
  const main = h('main');
  const navLinks = [
    ['overview', '#/', 'Overview'],
    ['rooms', '#/rooms', 'Live rooms'],
    ['usage', '#/usage', 'Usage'],
    ['events', '#/events', 'Events'],
    ['server', '#/server', 'Server'],
  ].map(([key, href, label]) => h('a', { href, dataset: { key } }, icon(key!), h('span', null, label)));
  const roomCount = h('span', { class: 'nav-count' });
  navLinks[1]!.append(roomCount);
  const theme = h('button', { class: 'icon-btn', title: 'Light / dark theme', 'aria-label': 'Switch light or dark theme' }, icon('moon', 16));
  theme.onclick = () => {
    const root = document.documentElement;
    const dark = root.dataset.theme ? root.dataset.theme === 'dark' : matchMedia('(prefers-color-scheme: dark)').matches;
    root.dataset.theme = dark ? 'light' : 'dark';
    localStorage.setItem('prtc-theme', root.dataset.theme);
  };
  const logout = h('button', { class: 'icon-btn', title: 'Sign out', 'aria-label': 'Sign out' }, icon('logout', 16));
  logout.onclick = async () => {
    await api.post('logout').catch(() => undefined);
    location.reload();
  };

  const statePill = h('div', { class: 'state-pill' });
  const counters = h('div', { class: 'top-counters' });
  const clock = h('div', { class: 'top-clock' });
  const liveDot = h('span', { class: 'live-dot' }, 'Live');
  const renderTop = () => {
    const st = systemState();
    statePill.className = `state-pill ${st.level}`;
    statePill.replaceChildren(h('span', { class: 'pulse' }), st.text);
    const s = live.snapshot;
    counters.replaceChildren(
      ...(s ? [
        h('span', null, h('b', null, fmt.int(s.peers)), ' online'),
        h('span', null, h('b', null, fmt.int(s.rooms)), s.rooms === 1 ? ' room' : ' rooms'),
        h('span', null, h('b', null, fmt.bitrate(s.bitrateOut)), ' out'),
      ] : []),
    );
    roomCount.textContent = s ? fmt.int(s.rooms) : '';
    liveDot.classList.toggle('on', live.connected);
    liveDot.textContent = live.connected ? 'Live' : 'Reconnecting…';
  };
  const tick = () => (clock.textContent = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }));
  tick();
  setInterval(tick, 1000);
  onLive(renderTop);
  renderTop();

  app.replaceChildren(
    h('div', { class: 'shell' },
      h('nav', { class: 'nav', 'aria-label': 'Main' },
        brand(),
        h('div', { class: 'nav-section' }, 'Monitor'), ...navLinks.slice(0, 4),
        h('div', { class: 'nav-section' }, 'System'), navLinks[4]!,
        h('div', { class: 'spacer' }),
        h('div', { class: 'foot' }, h('div', { class: 'host' }, location.host), h('div', { class: 'row spread' }, liveDot, h('div', { class: 'row', style: { gap: '4px' } }, theme, logout)))),
      h('div', { class: 'content' },
        h('header', { class: 'topbar' }, statePill, counters, h('div', { class: 'spacer' }), clock),
        main),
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
      renderTop();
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
