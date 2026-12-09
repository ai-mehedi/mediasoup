import { api, type Role, type User } from '../api';
import { can, session, type Page } from '../state';
import { card, fmt, h, status, toast } from '../ui';
import { act, ago, button, confirmModal, field, grid, input, modal, secretBox, select } from '../widgets';

interface Token { id: number; name: string; prefix: string; scope: 'release' | 'admin'; createdAt: number; lastUsedAt: number | null }
const ROLES: { value: Role; label: string }[] = [
  { value: 'viewer', label: 'Viewer: sees everything, changes nothing' },
  { value: 'admin', label: 'Admin: runs servers, releases and apps' },
  { value: 'owner', label: 'Owner: also team, settings and secrets' },
];

export const teamPage: Page = (main) => {
  const me = h('div');
  const users = h('div');
  const tokens = h('div');
  main.append(
    h('div', null, h('h1', null, 'Team and account'), h('p', { class: 'sub' }, 'Who can use the panel, and your own sign-in.')),
    h('div', { class: 'grid cols-2' },
      card('Your account', me),
      can('admin') ? card('API tokens', tokens, button('New token', () => newToken(), 'btn small'), 'For CI and scripts: a release token can only upload and roll out') : null),
    can('owner') ? card('Team', users, button('Add person', () => addUser(), 'btn small primary')) : '',
  );

  const renderMe = () => {
    const u = session.user!;
    me.replaceChildren(h('div', { class: 'form' },
      h('div', { class: 'kv-list' },
        h('div', { class: 'kv' }, h('span', { class: 'muted' }, 'Name'), h('span', null, u.name)),
        h('div', { class: 'kv' }, h('span', { class: 'muted' }, 'Email'), h('span', null, u.email)),
        h('div', { class: 'kv' }, h('span', { class: 'muted' }, 'Role'), h('span', null, u.role)),
        h('div', { class: 'kv' }, h('span', { class: 'muted' }, '2-step login'), u.totpEnabled ? status('good', 'On') : status('warning', 'Off'))),
      h('div', { class: 'row' },
        button('Change password', () => changePassword(), 'btn small'),
        u.totpEnabled ? button('Turn off 2-step login', () => totpOff(), 'btn small') : button('Turn on 2-step login', () => void totpOn(), 'btn small primary'))));
  };

  const loadTokens = () => can('admin') && api.get<{ tokens: Token[] }>('tokens').then(({ tokens: t }) => tokens.replaceChildren(grid(t, [
    { label: 'Name', render: (x) => x.name },
    { label: 'Token', render: (x) => h('code', null, `${x.prefix}…`) },
    { label: 'Scope', render: (x) => x.scope },
    { label: 'Last used', render: (x) => ago(x.lastUsedAt) },
    { label: '', render: (x) => button('Delete', () => confirmModal('Delete token', `Delete "${x.name}"?`, 'Delete', () => api.del(`tokens/${x.id}`).then(() => void loadTokens()), true), 'btn small danger') },
  ], { empty: 'No tokens' }))).catch(() => undefined);

  const loadUsers = () => can('owner') && api.get<{ users: User[] }>('users').then(({ users: list }) => users.replaceChildren(grid(list, [
    { label: 'Person', render: (u) => h('div', null, h('b', null, u.name), h('div', { class: 'muted small' }, u.email)) },
    { label: 'Role', render: (u) => u.role },
    { label: '2-step', render: (u) => (u.totpEnabled ? status('good', 'on') : status('warning', 'off')) },
    { label: 'Status', render: (u) => (u.disabled ? status('serious', 'disabled') : status('good', 'active')) },
    { label: 'Last sign-in', render: (u) => (u.lastLoginAt ? fmt.dateTime(u.lastLoginAt) : 'never') },
    { label: '', render: (u) => (u.id === session.user?.id ? h('span', { class: 'muted small' }, 'you') : button('Edit', () => editUser(u), 'btn small')) },
  ]))).catch(() => undefined);

  function changePassword() {
    const current = input({ type: 'password', autocomplete: 'current-password' });
    const next = input({ type: 'password', autocomplete: 'new-password' });
    modal('Change password', h('div', { class: 'form' }, field('Current password', current), field('New password', next, 'At least 12 characters. A sentence works well.')), [
      { label: 'Cancel' },
      { label: 'Change', cls: 'btn primary', onClick: async (m) => {
        await api.post('auth/password', { current: current.value, next: next.value });
        m.close();
        toast('Password changed. Other sessions were signed out.');
      } },
    ]);
  }

  async function totpOn() {
    const r = await act(null, () => api.post<{ secret: string; uri: string }>('auth/totp/setup'));
    if (!r) return;
    const code = input({ inputMode: 'numeric', maxLength: 7, placeholder: '123456', autocomplete: 'one-time-code' });
    modal('Turn on 2-step login', h('div', { class: 'form' },
      h('p', null, 'In your authenticator app (Google Authenticator, 1Password, Authy…) add an account with this key, or open the link on your phone:'),
      field('Key', secretBox(r.secret)), field('Link', secretBox(r.uri)), field('Code from the app', code)), [
      { label: 'Cancel' },
      { label: 'Turn on', cls: 'btn primary', onClick: async (m) => {
        await api.post('auth/totp/enable', { code: code.value });
        session.user!.totpEnabled = true;
        m.close();
        renderMe();
        toast('2-step login is on');
      } },
    ]);
  }

  function totpOff() {
    const pw = input({ type: 'password', autocomplete: 'current-password' });
    modal('Turn off 2-step login', h('div', { class: 'form' }, field('Your password', pw)), [
      { label: 'Cancel' },
      { label: 'Turn off', cls: 'btn danger', onClick: async (m) => {
        await api.post('auth/totp/disable', { password: pw.value });
        session.user!.totpEnabled = false;
        m.close();
        renderMe();
      } },
    ]);
  }

  function newToken() {
    const name = input({ placeholder: 'GitHub Actions' });
    const scope = select([{ value: 'release', label: 'Release: upload and roll out only' }, { value: 'admin', label: 'Admin: everything you can do' }]);
    modal('New API token', h('div', { class: 'form' }, field('Name', name), field('Scope', scope)), [
      { label: 'Cancel' },
      { label: 'Create', cls: 'btn primary', onClick: async (m) => {
        const r = await api.post<{ token: string }>('tokens', { name: name.value, scope: scope.value });
        m.close();
        void loadTokens();
        modal('Token created', h('div', { class: 'form' }, h('p', null, h('b', null, 'Copy it now. '), 'Use it as "Authorization: Bearer <token>" (PANEL_TOKEN for npm run release).'), secretBox(r.token)));
      } },
    ]);
  }

  function addUser() {
    const name = input();
    const email = input({ type: 'email' });
    const role = select(ROLES, 'viewer');
    const pw = input({ type: 'password', autocomplete: 'new-password' });
    modal('Add a person', h('div', { class: 'form' }, field('Name', name), field('Email', email), field('Role', role), field('First password', pw, 'Give it to them privately; they can change it.')), [
      { label: 'Cancel' },
      { label: 'Add', cls: 'btn primary', onClick: async (m) => {
        await api.post('users', { name: name.value, email: email.value, role: role.value, password: pw.value });
        m.close();
        void loadUsers();
      } },
    ]);
  }

  function editUser(u: User) {
    const role = select(ROLES, u.role);
    const pw = input({ type: 'password', autocomplete: 'new-password', placeholder: 'Leave empty to keep' });
    const disabled = h('input', { type: 'checkbox', checked: u.disabled });
    const resetTotp = h('input', { type: 'checkbox' });
    modal(`Edit ${u.name}`, h('div', { class: 'form' },
      field('Role', role), field('New password', pw),
      h('label', { class: 'check-field' }, disabled, h('span', null, 'Disabled (signs them out)')),
      u.totpEnabled ? h('label', { class: 'check-field' }, resetTotp, h('span', null, 'Reset 2-step login (lost phone)')) : null), [
      { label: 'Cancel' },
      { label: 'Save', cls: 'btn primary', onClick: async (m) => {
        await api.patch(`users/${u.id}`, { role: role.value, disabled: disabled.checked, ...(pw.value ? { password: pw.value } : {}), ...(resetTotp.checked ? { resetTotp: true } : {}) });
        m.close();
        void loadUsers();
      } },
    ]);
  }

  renderMe();
  void loadTokens();
  void loadUsers();
  return () => undefined;
};
