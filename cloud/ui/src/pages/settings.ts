import { api, type Setting } from '../api';
import { can, type Page } from '../state';
import { card, h, toast } from '../ui';
import { act, button, field, input, secretBox } from '../widgets';

interface SettingsResp { settings: Record<string, Setting>; sshPublicKey: string; publicUrl: string; sourceDir: string | null }

const GROUPS: { title: string; hint: string; keys: string[]; test?: string; area?: string[] }[] = [
  { title: 'New servers', hint: "Used when a server is set up", keys: ['acmeEmail', 'drainTimeoutSec', 'defaultEnv'], area: ['defaultEnv'] },
  { title: 'Load balancer', hint: 'Countries in the same group are tried next when no server serves a country', keys: ['regionGroups'], area: ['regionGroups'] },
  { title: 'Alerts', hint: 'Who hears about a server going down', keys: ['telegramBotToken', 'telegramChatId', 'alertWebhook'], test: 'alert' },
  { title: 'Cloudflare DNS', hint: 'New servers get their DNS record (grey cloud) automatically', keys: ['cloudflareToken', 'cloudflareZone'], test: 'cloudflare' },
  { title: 'Git releases', hint: 'Build releases from a repository', keys: ['gitUrl', 'gitBranch', 'gitToken', 'autoDeploy'], test: 'git' },
  { title: 'Momoin fallback list', hint: 'Laravel keeps a list of servers so new lives still work if the panel is down', keys: ['momoinUrl', 'momoinToken'], test: 'momoin' },
];

export const settingsPage: Page = (main) => {
  const body = h('div');
  main.append(h('div', null, h('h1', null, 'Settings'), h('p', { class: 'sub' }, can('owner') ? 'Secret values are never shown again: leave them empty to keep them.' : 'Only the owner can change settings.')), body);

  const render = (r: SettingsResp) => {
    const owner = can('owner');
    const cards = GROUPS.map((g) => {
      const inputs = new Map<string, HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>();
      const fields = g.keys.map((k) => {
        const s = r.settings[k];
        if (!s) return null;
        let el: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement;
        if (k === 'autoDeploy') {
          el = h('select', { class: 'text', disabled: !owner }, h('option', { value: 'false', selected: s.value !== 'true' }, 'Off'), h('option', { value: 'true', selected: s.value === 'true' }, 'On'));
        } else if (g.area?.includes(k)) {
          el = h('textarea', { class: 'text mono', rows: k === 'regionGroups' ? 8 : 5, disabled: !owner, placeholder: k === 'regionGroups' ? '{"South Asia": ["IN","BD","NP"]}' : 'KEY=value' });
          el.value = k === 'regionGroups' && s.value ? JSON.stringify(JSON.parse(s.value), null, 1) : s.value;
        } else {
          el = input({ type: s.secret ? 'password' : 'text', value: s.value, disabled: !owner, autocomplete: 'off', placeholder: s.secret ? (s.set ? '•••••• saved (type to replace)' : 'not set') : '' });
        }
        inputs.set(k, el);
        return field(s.label, el);
      });
      const save = owner ? button('Save', (b) => {
        const out: Record<string, string> = {};
        for (const [k, el] of inputs) {
          const s = r.settings[k]!;
          if (s.secret && el.value === '') continue;
          out[k] = k === 'regionGroups' && el.value.trim() ? JSON.stringify(JSON.parse(el.value)) : el.value;
        }
        void act(b, () => api.put('settings', out), 'Saved').then(load);
      }, 'btn primary small') : null;
      const test = g.test && can('admin') ? button('Test', (b) => void act(b, () => api.post<{ message: string }>(`settings/test/${g.test}`)).then((x) => x && toast(x.message)), 'btn small') : null;
      return card(g.title, h('div', { class: 'form' }, fields, h('div', { class: 'row' }, save, test)), null, g.hint);
    });
    body.replaceChildren(
      h('div', { class: 'grid cols-2' }, ...cards,
        card('Panel SSH key', h('div', { class: 'form' },
          h('p', { class: 'muted small' }, 'The panel installs this public key on every server. To add a server without a password, put it in ~/.ssh/authorized_keys yourself.'),
          secretBox(r.sshPublicKey)), null, 'Ed25519, made on first start'),
        card('Panel', h('div', { class: 'kv-list' },
          h('div', { class: 'kv' }, h('span', { class: 'muted' }, 'Public URL'), h('span', null, r.publicUrl)),
          h('div', { class: 'kv' }, h('span', { class: 'muted' }, 'Release folder'), h('span', null, r.sourceDir ?? 'not set (SOURCE_DIR)')),
          h('div', { class: 'kv' }, h('span', { class: 'muted' }, 'Server webhooks'), h('code', null, `${r.publicUrl}/hooks/partyrtc/<server id>`)),
          h('div', { class: 'kv' }, h('span', { class: 'muted' }, 'App API'), h('code', null, `${r.publicUrl}/v1/…`)),
        ))),
    );
  };
  const load = () => api.get<SettingsResp>('settings').then(render).catch((e: Error) => body.replaceChildren(h('div', { class: 'err' }, e.message)));
  void load();
  return () => undefined;
};
