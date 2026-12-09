import { api, type Job } from '../api';
import { onJob, type Page } from '../state';
import { card, fmt, h } from '../ui';
import { ago, grid, jobBadge, jobName, openJob } from '../widgets';

export const jobsPage: Page = (main) => {
  const list = h('div');
  let jobs: Job[] = [];
  main.append(h('div', null, h('h1', null, 'Jobs'), h('p', { class: 'sub' }, 'Everything the panel does on servers: setup, updates, restarts, repairs. Click one for its log.')), card('Jobs', list));
  const render = () => list.replaceChildren(grid(jobs, [
    { label: 'Job', render: (j) => h('b', null, `#${j.id} ${jobName(j.kind)}`) },
    { label: 'Server', render: (j) => j.serverName ?? 'fleet' },
    { label: 'Status', render: (j) => h('div', null, jobBadge(j.status), j.step && j.status === 'running' ? h('div', { class: 'muted small' }, j.step) : null, j.error ? h('div', { class: 'muted small' }, j.error.split('\n')[0]) : null) },
    { label: 'By', render: (j) => j.createdBy ?? 'system' },
    { label: 'Started', render: (j) => ago(j.startedAt ?? j.createdAt) },
    { label: 'Took', render: (j) => (j.startedAt ? fmt.duration((j.finishedAt ?? Date.now()) - j.startedAt) : '–') },
  ], { onRowClick: (j) => openJob(j.id), empty: 'No jobs yet' }));
  const load = () => api.get<{ jobs: Job[] }>('jobs?limit=200').then((r) => ((jobs = r.jobs), render())).catch(() => undefined);
  void load();
  const off = onJob((j) => {
    const i = jobs.findIndex((x) => x.id === j.id);
    if (i >= 0) jobs[i] = j;
    else jobs.unshift(j);
    render();
  });
  return off;
};
