import type { Job, Role, Server, User } from './api';

/** Shared state: the signed-in user and the live event feed, used by every page. */
export const session = { user: null as User | null, connected: false };

export const can = (role: Role): boolean => {
  const rank: Record<Role, number> = { viewer: 0, admin: 1, owner: 2 };
  return !!session.user && rank[session.user.role] >= rank[role];
};

type Fn<T> = (v: T) => void;
const jobSubs = new Set<Fn<Job>>();
const serverSubs = new Set<Fn<Server | number>>();
const statusSubs = new Set<Fn<boolean>>();

export const onJob = (fn: Fn<Job>) => (jobSubs.add(fn), () => void jobSubs.delete(fn));
/** A server changed (Server) or was removed (its id). */
export const onServer = (fn: Fn<Server | number>) => (serverSubs.add(fn), () => void serverSubs.delete(fn));
export const onStatus = (fn: Fn<boolean>) => (statusSubs.add(fn), () => void statusSubs.delete(fn));

export const pushJob = (j: Job) => jobSubs.forEach((f) => f(j));
export const pushServer = (s: Server | number) => serverSubs.forEach((f) => f(s));
export const pushStatus = (on: boolean) => ((session.connected = on), statusSubs.forEach((f) => f(on)));

/** A page mounts into <main> and returns its cleanup. */
export type Page = (main: HTMLElement, params: string[]) => () => void;
