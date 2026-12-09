import { Resolver } from 'node:dns/promises';
import { getSetting, serverUrl, type Server, type ServerSecrets } from './store.js';

async function fetchJson<T>(url: string, init: RequestInit & { timeoutMs?: number } = {}): Promise<{ status: number; data: T | null }> {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(init.timeoutMs ?? 10_000) });
  const text = await res.text();
  let data: T | null = null;
  try {
    data = text ? (JSON.parse(text) as T) : null;
  } catch {
    data = null;
  }
  return { status: res.status, data };
}

// ── Momoin backend ───────────────────────────────────────────

/**
 * Keeps the Momoin backend's "Live servers" list in step with the fleet. The backend places new
 * lives on these servers; draining here stops new lives there.
 */
export const momoin = {
  configured(): boolean {
    return !!getSetting('momoinUrl') && !!getSetting('momoinToken');
  },

  key: (s: Pick<Server, 'id'>) => `fleet-${s.id}`,

  async call<T>(method: string, s: Pick<Server, 'id'>, body?: unknown): Promise<T | null> {
    const base = getSetting('momoinUrl').replace(/\/+$/, '');
    const url = `${base}/api/v1/fleet/media-servers/${encodeURIComponent(this.key(s))}`;
    const { status, data } = await fetchJson<T & { message?: string }>(url, {
      method,
      headers: { authorization: `Bearer ${getSetting('momoinToken')}`, accept: 'application/json', 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (status === 404 && method !== 'PUT') return null;
    if (status === 401 || status === 403) throw new Error('Momoin backend refused the fleet token (it must match "PartyRTC fleet token" in Momoin Admin -> Settings -> Live video)');
    if (status >= 400) throw new Error(`Momoin backend answered HTTP ${status}${data?.message ? `: ${data.message}` : ''}`);
    return data;
  },

  /** Adds or updates the server (url, secrets, countries, capacity, state). */
  async upsert(s: Server, secrets: ServerSecrets): Promise<void> {
    if (!this.configured()) return;
    await this.call('PUT', s, {
      name: s.name,
      region: s.region,
      url: serverUrl(s),
      countries: s.countries,
      jwt_secret: secrets.jwtSecret,
      api_key: secrets.apiKey,
      max_peers: s.maxPeers,
      enabled: s.enabled,
      draining: s.draining,
    });
  },

  async setState(s: Server, state: { draining?: boolean; enabled?: boolean }): Promise<void> {
    if (!this.configured()) return;
    await this.call('PATCH', s, state);
  },

  /** Lives the backend has placed on this server that are still on air. */
  async liveCount(s: Server): Promise<number | null> {
    if (!this.configured()) return null;
    const r = await this.call<{ data?: { live_count?: number } }>('GET', s);
    return r?.data?.live_count ?? null;
  },

  async remove(s: Server): Promise<void> {
    if (!this.configured()) return;
    await this.call('DELETE', s);
  },
};

// ── PartyRTC server API ──────────────────────────────────────

export interface LoadResponse {
  rooms: number; peers: number; cameras: number; cpuMax: number; cpuAvg: number;
  bitrateOut: number; bitrateIn: number; avgRttMs: number | null; workers: number; uptimeSec: number;
}

export async function fetchLoad(s: Server, apiKey: string, timeoutMs = 6000): Promise<{ load: LoadResponse; responseMs: number }> {
  const url = serverUrl(s);
  if (!url) throw new Error('No domain');
  const t0 = performance.now();
  const { status, data } = await fetchJson<LoadResponse & { error?: string }>(`${url}/v1/load`, { headers: { 'x-api-key': apiKey }, timeoutMs });
  const responseMs = Math.round(performance.now() - t0);
  if (status === 404) {
    // Older server code without /v1/load
    const h = await fetchJson<{ rooms?: number; peers?: number }>(`${url}/health`, { timeoutMs });
    if (h.status !== 200) throw new Error(`HTTP ${h.status}`);
    return { load: { rooms: h.data?.rooms ?? 0, peers: h.data?.peers ?? 0, cameras: 0, cpuMax: 0, cpuAvg: 0, bitrateIn: 0, bitrateOut: 0, avgRttMs: null, workers: 0, uptimeSec: 0 }, responseMs };
  }
  if (status === 401) throw new Error('API key refused');
  if (status !== 200 || !data) throw new Error(`HTTP ${status}`);
  return { load: data, responseMs };
}

// ── DNS ──────────────────────────────────────────────────────

const resolver = new Resolver({ timeout: 4000, tries: 2 });
resolver.setServers(['1.1.1.1', '8.8.8.8']);

export async function resolvesTo(domain: string): Promise<string[]> {
  try {
    return await resolver.resolve4(domain);
  } catch {
    return [];
  }
}

/** Cloudflare: points domain -> ip (A record, DNS only so WebRTC/TURN work), when the zone is set up in Settings. */
export const cloudflare = {
  configured(): boolean {
    return !!getSetting('cloudflareToken') && !!getSetting('cloudflareZone');
  },

  covers(domain: string): boolean {
    const zone = getSetting('cloudflareZone').toLowerCase();
    return !!zone && (domain === zone || domain.endsWith(`.${zone}`));
  },

  async api<T>(path: string, init: RequestInit = {}): Promise<T> {
    const { status, data } = await fetchJson<{ success: boolean; errors?: { message: string }[]; result: T }>(`https://api.cloudflare.com/client/v4${path}`, {
      ...init,
      headers: { authorization: `Bearer ${getSetting('cloudflareToken')}`, 'content-type': 'application/json' },
    });
    if (!data?.success) throw new Error(`Cloudflare: ${data?.errors?.map((e) => e.message).join(', ') || `HTTP ${status}`}`);
    return data.result;
  },

  async upsertA(domain: string, ip: string): Promise<'created' | 'updated' | 'unchanged'> {
    const zones = await this.api<{ id: string }[]>(`/zones?name=${encodeURIComponent(getSetting('cloudflareZone'))}`);
    const zone = zones[0];
    if (!zone) throw new Error(`Cloudflare zone ${getSetting('cloudflareZone')} not found for this token`);
    const records = await this.api<{ id: string; content: string; proxied: boolean }[]>(`/zones/${zone.id}/dns_records?type=A&name=${encodeURIComponent(domain)}`);
    const body = JSON.stringify({ type: 'A', name: domain, content: ip, ttl: 120, proxied: false, comment: 'PartyRTC fleet' });
    const rec = records[0];
    if (!rec) {
      await this.api(`/zones/${zone.id}/dns_records`, { method: 'POST', body });
      return 'created';
    }
    if (rec.content === ip && !rec.proxied) return 'unchanged';
    await this.api(`/zones/${zone.id}/dns_records/${rec.id}`, { method: 'PUT', body });
    return 'updated';
  },
};

// ── alerts ───────────────────────────────────────────────────

/** Sends to the alert webhook (Slack / Discord / any JSON endpoint) and Telegram, when set. Never throws. */
export async function notify(text: string): Promise<void> {
  const tasks: Promise<unknown>[] = [];
  const hook = getSetting('alertWebhook');
  if (hook) {
    const discord = /discord(app)?\.com\/api\/webhooks/.test(hook);
    tasks.push(fetch(hook, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(discord ? { content: text } : { text }), signal: AbortSignal.timeout(8000) }));
  }
  const bot = getSetting('telegramBotToken');
  const chat = getSetting('telegramChatId');
  if (bot && chat) {
    tasks.push(fetch(`https://api.telegram.org/bot${bot}/sendMessage`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ chat_id: chat, text, disable_web_page_preview: true }), signal: AbortSignal.timeout(8000) }));
  }
  await Promise.allSettled(tasks);
}
