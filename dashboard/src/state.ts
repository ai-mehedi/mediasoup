import type { RoomSummary, RtcEvent, Snapshot } from './api';

/** Live data pushed by the SSE stream, shared by all pages. */
export const live = {
  snapshot: null as Snapshot | null,
  rooms: [] as RoomSummary[],
  events: [] as RtcEvent[],
  connected: false,
};

type Fn = () => void;
const liveSubs = new Set<Fn>();
const eventSubs = new Set<(e: RtcEvent) => void>();

export function onLive(fn: Fn): () => void {
  liveSubs.add(fn);
  return () => liveSubs.delete(fn);
}
export function onLiveEvent(fn: (e: RtcEvent) => void): () => void {
  eventSubs.add(fn);
  return () => eventSubs.delete(fn);
}
export function pushLive(snapshot: Snapshot | null, rooms: RoomSummary[]): void {
  live.snapshot = snapshot;
  live.rooms = rooms;
  liveSubs.forEach((f) => f());
}
export function pushEvent(e: RtcEvent): void {
  live.events.unshift(e);
  if (live.events.length > 300) live.events.pop();
  eventSubs.forEach((f) => f(e));
}

/** A page mounts into <main> and returns its cleanup. */
export type Page = (main: HTMLElement, params: string[]) => () => void;
