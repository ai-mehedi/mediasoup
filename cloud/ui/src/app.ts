import { api, AuthError, openStream, type User } from './api';
import { appsPage } from './pages/apps';
import { auditPage } from './pages/audit';
import { jobsPage } from './pages/jobs';
import { overviewPage } from './pages/overview';
import { releasesPage } from './pages/releases';
import { roomPage, roomsPage } from './pages/rooms';
import { serverPage, serversPage } from './pages/servers';
import { settingsPage } from './pages/settings';
import { teamPage } from './pages/team';
import { can, onStatus, pushJob, pushServer, pushStatus, session, type Page } from './state';
import { h, icon } from './ui';

const app = document.getElementById('app')!;

const routes: { pattern: RegExp; page: Page; nav: string; role?: 'admin' | 'owner' }[] = [
  { pattern: /^#\/servers\/(\d+)$/, page: serverPage, nav: 'servers' },
  { pattern: /^#\/servers$/, page: serversPage, nav: 'servers' },
  { pattern: /^#\/rooms\/(.+)$/, page: roomPage, nav: 'rooms' },
  { pattern: /^#\/rooms$/, page: roomsPage, nav: 'rooms' },
  { pattern: /^#\/releases$/, page: releasesPage, nav: 'releases' },
  { pattern: /^#\/jobs$/, page: jobsPage, nav: 'jobs' },
  { pattern: /^#\/apps$/, page: appsPage, nav: 'apps' },
  { pattern: /^#\/settings$/, page: settingsPage, nav: 'settings', role: 'admin' },
  { pattern: /^#\/team$/, page: teamPage, nav: 'team' },
  { pattern: /^#\/audit$/, page: auditPage, nav: 'audit', role: 'admin' },
  { pattern: /^(#\/?)?$/, page: overviewPage, nav: 'overview' },
];

function brand(): HTMLElement {
  return h('div', { class: 'brand' }, h('span', { class: 'logo' }, icon('globe', 18)), h('div', null, h('div', { class: 'brand-name' }, 'PartyRTC Cloud'), h('div', { class: 'brand-sub' }, 'Fleet control panel')));
}

function authScreen(setupNeeded: boolean): void {
  const err = h('div', { class: 'err', role: 'alert' });
  const email = h('input', { class: 'text', type: 'email', placeholder: 'Email', autocomplete: 'username', 'aria-label': 'Email', required: true });
  const password = h('input', { class: 'text', type: 'password', placeholder: setupNeeded ? 'Password (12+ characters)' : 'Password', autocomplete: setupNeeded ? 'new-password' : 'current-password', 'aria-label': 'Password', required: true });
  const code = h('input', { class: 'text', inputMode: 'numeric', placeholder: '6-digit code', autocomplete: 'one-time-code', 'aria-label': '2-step code', hidden: true });
  const name = h('input', { class: 'text', placeholder: 'Your name', 'aria-label': 'Your name', required: true });
  const setupCode = h('input', { class: 'text', placeholder: 'Setup code from the panel log', 'aria-label': 'Setup code', required: true });
  const form = h('form', { class: 'login-card' },
    brand(),
    h('div', null, h('h1', null, setupNeeded ? 'Create the owner account' : 'Sign in'), h('p', { class: 'sub' }, setupNeeded ? 'First start: the setup code is printed in the panel log.' : location.host)),
    setupNeeded ? [setupCode, name] : null, email, password, code,
    h('button', { class: 'btn primary' }, setupNeeded ? 'Create account' : 'Sign in'), err);
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    err.textContent = '';
    try {
      if (setupNeeded) await api.post('auth/setup', { code: setupCode.value, name: name.value, email: email.value, password: password.value });
      else await api.post('auth/login', { email: email.value, password: password.value, code: code.value || undefined });
      void start();
    } catch (ex) {
      const data = (ex as Error & { data?: { needTotp?: boolean } }).data;
      if (data?.needTotp) {
        code.hidden = false;
        code.focus();
      }
      err.textContent = (ex as Error).message;
    }
  });
  app.replaceChildren(h('div', { class: 'login' }, form));
  (setupNeeded ? setupCode : email).focus();
}

function shell(): void {
  const main = h('main');
  const links: [string, string, string, string?][] = [
    ['overview', '#/', 'Overview'],
    ['servers', '#/servers', 'Servers'],
    ['rooms', '#/rooms', 'Live rooms'],
    ['releases', '#/releases', 'Releases'],
    ['jobs', '#/jobs', 'Jobs'],
    ['apps', '#/apps', 'Apps and keys'],
    ['settings', '#/settings', 'Settings', 'admin'],
    ['team', '#/team', 'Team'],
    ['audit', '#/audit', 'Audit log', 'admin'],
  ];
  const navLinks = links.filter(([, , , role]) => !role || can(role as 'admin')).map(([key, href, label]) => h('a', { href, dataset: { key } }, icon(key), h('span', null, label)));
  const theme = h('button', { class: 'icon-btn', title: 'Light / dark theme', 'aria-label': 'Switch light or dark theme' }, icon('moon', 16));
  theme.onclick = () => {
    const root = document.documentElement;
    const dark = root.dataset.theme ? root.dataset.theme === 'dark' : matchMedia('(prefers-color-scheme: dark)').matches;
    root.dataset.theme = dark ? 'light' : 'dark';
    localStorage.setItem('fleet-theme', root.dataset.theme);
  };
  const logout = h('button', { class: 'icon-btn', title: 'Sign out', 'aria-label': 'Sign out' }, icon('logout', 16));
  logout.onclick = async () => {
    await api.post('auth/logout').catch(() => undefined);
    location.reload();
  };
  const liveDot = h('span', { class: 'live-dot' }, 'Live');
  onStatus((on) => {
    liveDot.classList.toggle('on', on);
    liveDot.textContent = on ? 'Live' : 'Reconnecting…';
  });
  const user = session.user!;
  app.replaceChildren(
    h('div', { class: 'shell' },
      h('nav', { class: 'nav', 'aria-label': 'Main' },
        brand(),
        h('div', { class: 'nav-section' }, 'Fleet'), ...navLinks.slice(0, 5),
        h('div', { class: 'nav-section' }, 'Manage'), ...navLinks.slice(5),
        h('div', { class: 'spacer' }),
        h('div', { class: 'foot' }, h('div', { class: 'host' }, `${user.name} · ${user.role}`), h('div', { class: 'row spread' }, liveDot, h('div', { class: 'row', style: { gap: '4px' } }, theme, logout)))),
      h('div', { class: 'content' }, main)),
  );

  let cleanup: (() => void) | null = null;
  const route = () => {
    cleanup?.();
    main.replaceChildren();
    const hash = location.hash || '#/';
    let r = routes.find((x) => x.pattern.test(hash)) ?? routes[routes.length - 1]!;
    if (r.role && !can(r.role)) r = routes[routes.length - 1]!;
    const params = hash.match(r.pattern)?.slice(1) ?? [];
    navLinks.forEach((a) => a.classList.toggle('active', a.dataset.key === r.nav));
    cleanup = r.page(main, params);
    window.scrollTo(0, 0);
  };
  window.addEventListener('hashchange', route);
  route();

  openStream({ job: pushJob, server: pushServer, serverRemoved: pushServer, status: pushStatus });
}

async function start(): Promise<void> {
  try {
    const st = await api.get<{ setupNeeded: boolean; user: User | null }>('auth/state');
    if (!st.user) return authScreen(st.setupNeeded);
    session.user = st.user;
    shell();
  } catch (err) {
    if (err instanceof AuthError) return authScreen(false);
    app.replaceChildren(h('div', { class: 'login' }, h('p', null, `Cannot reach the panel: ${(err as Error).message}`)));
  }
}

const saved = localStorage.getItem('fleet-theme');
if (saved) document.documentElement.dataset.theme = saved;
void start();
