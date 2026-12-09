import { api, type Release, type Server } from '../api';
import { can, onJob, type Page } from '../state';
import { card, fmt, h, status, toast } from '../ui';
import { act, ago, button, checkbox, confirmModal, field, grid, input, modal, openJob } from '../widgets';

interface ReleasesResp { releases: Release[]; sourceDir: string | null; git: { url: string | null; branch: string; autoDeploy: boolean } }

export const releasesPage: Page = (main) => {
  const list = h('div');
  const sources = h('div', { class: 'checks' });
  main.append(
    h('div', null, h('h1', null, 'Releases'), h('p', { class: 'sub' }, 'A release is a packed copy of the media server code. Roll it out one server at a time: drain, update, health check, and automatic rollback when it fails.')),
    card('Make a release', sources),
    card('Releases', list, null, 'The newest is used for new servers. Each server keeps the last few for instant rollback.'),
  );

  const render = (r: ReleasesResp) => {
    const admin = can('admin');
    const notes = input({ placeholder: 'Notes (optional)', style: { maxWidth: '280px' } });
    sources.replaceChildren(
      h('div', { class: 'check' }, status(r.sourceDir ? 'good' : 'warning', 'Folder'), h('div', null, h('b', null, 'From the folder on this machine'),
        h('div', { class: 'detail' }, r.sourceDir ? h('code', null, r.sourceDir) : 'Set SOURCE_DIR in the panel .env to use this.'),
        admin && r.sourceDir ? h('div', { class: 'row', style: { marginTop: '6px' } }, notes, button('Build release', (b) => void act(b, () => api.post('releases/folder', { notes: notes.value || undefined }), 'Release built').then(load), 'btn primary small')) : null)),
      h('div', { class: 'check' }, status(r.git.url ? 'good' : 'warning', 'Git'), h('div', null, h('b', null, 'From git'),
        h('div', { class: 'detail' }, r.git.url ? `${r.git.url} · ${r.git.branch}${r.git.autoDeploy ? ' · new commits deploy by themselves' : ''}` : 'Set the repository in Settings.'),
        admin && r.git.url ? h('div', { class: 'row', style: { marginTop: '6px' } }, button('Build from latest commit', (b) => void act(b, () => api.post('releases/git'), 'Release built').then(load), 'btn small')) : null)),
      h('div', { class: 'check' }, status('good', 'Upload'), h('div', null, h('b', null, 'Upload from your computer or CI'),
        h('div', { class: 'detail' }, 'Run ', h('code', null, 'npm run release -- --dir .. --rollout'), ' with PANEL_URL and a release API token (Team → API tokens).'))),
    );
    list.replaceChildren(grid(r.releases, [
      { label: 'Version', render: (x) => h('div', null, h('b', null, x.version), h('div', { class: 'muted small' }, x.id)) },
      { label: 'Source', render: (x) => h('div', null, x.source, x.commitSha ? h('div', { class: 'muted small' }, `${x.ref ?? ''} ${x.commitSha.slice(0, 7)}`) : null) },
      { label: 'Size', num: true, render: (x) => fmt.bytes(x.size) },
      { label: 'Notes', render: (x) => x.notes ?? '' },
      { label: 'On servers', render: (x) => x.servers.join(', ') || '–' },
      { label: 'Made', render: (x) => h('div', null, ago(x.createdAt), h('div', { class: 'muted small' }, x.createdBy ?? '')) },
      ...(admin ? [{
        label: '', render: (x: Release) => h('div', { class: 'row', style: { gap: '4px' } },
          button('Roll out', () => void rolloutModal(x), 'btn small primary'),
          x.servers.length ? null : button('Delete', () => confirmModal('Delete release', `Delete ${x.version}?`, 'Delete', () => api.del(`releases/${x.id}`).then(load), true), 'btn small danger')),
      }] : []),
    ], { empty: 'No releases yet. Make one above.' }));
  };
  const load = () => api.get<ReleasesResp>('releases').then(render).catch((e: Error) => toast(e.message));
  void load();
  const off = onJob((j) => j.kind === 'rollout' && (j.status === 'succeeded' || j.status === 'failed') && void load());
  return off;
};

async function rolloutModal(r: Release): Promise<void> {
  const { servers } = await api.get<{ servers: Server[] }>('servers');
  const ready = servers.filter((s) => s.status === 'ready');
  const boxes = ready.map((s) => ({ s, c: checkbox(`${s.name}${s.releaseId === r.id ? ' (already on it)' : ''}`, s.releaseId !== r.id, `${s.region ?? ''} · ${s.load?.peers ?? 0} people now`) }));
  const drain = input({ type: 'number', placeholder: 'from Settings', min: 0 });
  const force = checkbox('Also servers already on this release', false);
  const cont = checkbox('Keep going when one server fails', false, 'Off: the rollout stops at the first failure (that server is rolled back).');
  modal(`Roll out ${r.version}`, h('div', { class: 'form' },
    ready.length ? h('div', { class: 'checks-list' }, boxes.map((b) => b.c.el)) : h('p', { class: 'muted' }, 'No ready servers.'),
    field('Wait for lives to end (seconds)', drain, 'Each server stops taking new lives, then waits this long at most before it updates.'),
    force.el, cont.el,
  ), [
    { label: 'Cancel' },
    { label: 'Start rollout', cls: 'btn primary', onClick: async (m) => {
      const ids = boxes.filter((b) => b.c.input.checked).map((b) => b.s.id);
      if (!ids.length) throw new Error('Pick at least one server');
      const res = await api.post<{ jobId: number }>(`releases/${r.id}/rollout`, {
        serverIds: ids, force: force.input.checked, continueOnError: cont.input.checked, ...(drain.value ? { drainTimeoutSec: Number(drain.value) } : {}),
      });
      m.close();
      openJob(res.jobId);
    } },
  ]);
}
