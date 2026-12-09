# PartyRTC Cloud: Control Panel and Load Balancer

**Status:** version 1.1 (9 December 2026). Phases 1–3 are built; see §19.

**Folder:** `/Users/mehedihasan/Documents/agora/backend`.

**Goal:** one backend that runs all your live-media servers, in every country, from one place.

- Your apps use **one API key**. They never need to know how many servers you have or where they are.
- You add a server by typing its **IP, SSH user and password**. The panel installs, configures, starts and monitors it, with no manual steps and no `git push`.
- The panel picks the **best server** for every live: nearest, healthy, not full.
- One dashboard shows **every server, every live room and every person**, and lets you control them.

---

## Contents

1. [The big picture](#1-the-big-picture)
2. [The three parts](#2-the-three-parts)
3. [One API key: how an app uses it](#3-one-api-key-how-an-app-uses-it)
4. [Load balancing: how a server is chosen](#4-load-balancing-how-a-server-is-chosen)
5. [Adding a server with IP, user and password](#5-adding-a-server-with-ip-user-and-password)
6. [Updates without git push: releases and rolling deploys](#6-updates-without-git-push-releases-and-rolling-deploys)
7. [Monitoring, alerts and auto-repair](#7-monitoring-alerts-and-auto-repair)
8. [The control panel (dashboard)](#8-the-control-panel-dashboard)
9. [Public API reference (for your apps)](#9-public-api-reference-for-your-apps)
10. [Webhooks (events to your app backend)](#10-webhooks-events-to-your-app-backend)
11. [Security](#11-security)
12. [Workflows step by step](#12-workflows-step-by-step)
13. [Advanced features](#13-advanced-features)
14. [Beauty filter and AR effects](#14-beauty-filter-and-ar-effects)
15. [Third-party services](#15-third-party-services)
16. [Choosing servers and countries](#16-choosing-servers-and-countries)
17. [Technology and data model](#17-technology-and-data-model)
18. [What changes in Momoin](#18-what-changes-in-momoin)
19. [Build plan and status](#19-build-plan-and-status)
20. [Recommendations](#20-recommendations)

---

## 1. The big picture

```mermaid
flowchart LR
    subgraph Phones
      A1[Momoin app<br/>India]
      A2[Momoin app<br/>Bangladesh]
      A3[Momoin app<br/>UAE]
    end

    L[Momoin backend<br/>Laravel]
    F[PartyRTC Cloud<br/>control panel + load balancer<br/>ONE API key]

    subgraph Media servers
      S1[Mumbai<br/>rtc-in-1]
      S2[Singapore<br/>rtc-sg-1]
      S3[Dubai<br/>rtc-ae-1]
      S4[Mumbai<br/>rtc-in-2]
    end

    A1 & A2 & A3 -- "1. join live" --> L
    L -- "2. which server? (API key)" --> F
    F -- "3. server URL + token" --> L
    L -- "4. URL + token" --> A1
    A1 -- "5. audio / video (WebRTC)" --> S1
    F -. "SSH: install, update, repair" .-> S1 & S2 & S3 & S4
    S1 & S2 & S3 & S4 -. "health, rooms, events" .-> F
    F -. "webhooks" .-> L
```

What each part does:

- **The app** asks your Laravel backend to join a live, as it does today. Nothing new on the phone.
- **Laravel** asks PartyRTC Cloud with one API key: "user 42 joins live 9001, they are in India".
- **PartyRTC Cloud** knows every server's health and load. It picks one, signs a join token for that server, and returns `{url, token}`.
- **The phone** connects straight to that media server. Audio and video never pass through the control panel or Laravel, so the panel can never be a bottleneck.
- **The panel** manages the servers over SSH: setup, updates, restarts and repairs. It watches them every 15 seconds.

> **Important:** the control panel is *not* in the media path. If the panel goes down for a minute, lives that are already running continue. Only new joins wait. Laravel also keeps a fallback; see §13.6.

---

## 2. The three parts

| Part | What it is | Where it runs | Who talks to it |
|---|---|---|---|
| **PartyRTC media server** | mediasoup SFU + signaling (`mediasoup-server/`). Carries audio and video. | One per machine, in each country | Phones (WebRTC) and the control panel |
| **PartyRTC Cloud** (this project) | Control panel, load balancer, public API, dashboard | One small server (2 vCPU / 4 GB is enough) | Laravel (API key), you (browser), media servers (webhooks) |
| **Momoin backend** (Laravel) | Users, coins, gifts, lives and so on | As today | App, and the control panel (webhooks) |

**Why a separate control panel, and not inside Laravel?**

- **SSH and long jobs.** Builds take 5–10 minutes and stream logs. That fits a Node service with a job queue, not PHP requests.
- **Reusable.** Any future app (a second app, a white-label customer) gets its own API key and uses the same servers.
- **Separation of power.** Root SSH access to all media servers lives in one hardened place, not in the main app backend.

---

## 3. One API key: how an app uses it

### 3.1 Apps and keys

In the panel, under **Apps**, you create an app, for example "Momoin". The panel shows its key once:

```
prtc_live_4f9c0a...   (store it in Laravel .env as PARTYRTC_CLOUD_KEY)
```

- An app can have **several keys**, so you can rotate without downtime: add the new key, switch Laravel, then delete the old one.
- Each app has its own **limits**: max live rooms, max people, which countries or servers it may use, and video on or off.
- Usage is counted **per app**: minutes, peak users and bandwidth. That is useful if you later sell the service to others.

### 3.2 The key stays on a server, never in the phone

The key goes in **Laravel**, not in the mobile app. Anything inside an APK can be extracted within minutes. With the key in Laravel:

- only logged-in, allowed users get tokens, because Laravel decides who may join, who is host and who may speak;
- tokens are short-lived (6 hours) and work for **one room and one user only**.

### 3.3 The join call

```http
POST https://cloud.momoin.app/v1/rooms/stream-9001/join
Authorization: Bearer prtc_live_4f9c0a...
Content-Type: application/json

{
  "user":   { "id": "42", "name": "Asha", "avatar": "https://..." },
  "role":   "host",            // host | speaker | listener | admin
  "publish": true,             // may send mic/camera now (your seats decide)
  "client": { "ip": "103.21.4.9", "country": "IN" },   // from the phone's request to Laravel
  "hint":   { "country": "IN" }                        // optional: host's country for a NEW room
}
```

Answer:

```json
{
  "room": "stream-9001",
  "url": "https://rtc-in-1.momoin.app",
  "token": "eyJhbGciOiJIUzI1NiIs...",
  "expiresIn": 21600,
  "server": { "name": "rtc-in-1", "region": "Mumbai", "country": "IN" },
  "created": true
}
```

- **The first join creates the room** on the chosen server. Everyone after that gets **the same server**, so the room is "sticky".
- Laravel passes `url` and `token` to the app. This is exactly what the app already uses today (`media.url`, `media.token`), so **no app update is needed**.

### 3.4 Everything else through the same key

| Need | Call |
|---|---|
| Refresh a token before it expires | `POST /v1/rooms/{room}/token` |
| Kick someone out of the media room | `POST /v1/rooms/{room}/kick` |
| Mute or unmute someone | `POST /v1/rooms/{room}/mute` |
| End a live for everyone | `POST /v1/rooms/{room}/close` |
| Send a message to everyone in a room | `POST /v1/rooms/{room}/broadcast` |
| See all live rooms (all servers) | `GET /v1/rooms` |
| One room: people, seats, network quality | `GET /v1/rooms/{room}` |
| Fleet status for your own admin panel | `GET /v1/status` |

The panel forwards each call to whichever server holds the room. Laravel never needs to know server addresses or secrets.

---

## 4. Load balancing: how a server is chosen

### 4.1 Rules, in order

When a **new room** is created, the panel scores all servers.

1. **Must pass:**
   - the server is *enabled* and not *draining*;
   - its health is *up*: it answered within the last 45 s;
   - it is under 90% full (people / capacity) and its busiest CPU core is under 85%;
   - the app is allowed to use it (§3.1).
2. **Region:** servers mapped to the host's country come first. Next come servers in the same **region group**, for example South Asia = IN, BD, NP, LK, PK. Then any server.
3. **Measured latency (when available):** if the app has measured ping to the regions (§4.3), the lowest real ping wins over the country map.
4. **Least busy:** among the remaining servers, the lowest `busy` score wins: `busy = max(people / capacity, cpuMax / 100)`.
5. **Ties:** the server with more free capacity wins, then a random one, so that two identical servers share the load evenly.

For **joining an existing room**: always the room's server. Viewers must be on the same server as the host. Mixing would need server-to-server cascading; see §13.2.

### 4.2 Country to region map (example)

| Server | Region | Countries served first |
|---|---|---|
| rtc-in-1, rtc-in-2 | Mumbai | IN, NP, LK |
| rtc-bd-1 | Dhaka / Singapore | BD |
| rtc-ae-1 | Dubai | AE, SA, QA, KW, OM, BH |
| rtc-sg-1 | Singapore | SG, MY, ID, TH, PH, (fallback for all) |
| rtc-eu-1 | Frankfurt | GB, DE, FR, IT… |

You edit this in the panel. The country comes from (best first):

1. the country Laravel sends (user profile, or Cloudflare's `CF-IPCountry` header);
2. GeoIP on the phone's IP. The panel includes a GeoLite2 database (§15).

### 4.3 Real latency (phase 2)

Country is a guess. A phone in Bangladesh may have a better path to Singapore than to Mumbai. Better:

1. On app start, at most once per hour, the app calls `GET /v1/probe` through Laravel. It gets one small test URL per region.
2. The app pings each one 3 times (a tiny HTTPS request) and keeps the best region and its RTT.
3. Laravel sends `"hint": {"regions": {"in": 62, "sg": 95, "ae": 140}}` when the host starts a live.
4. The panel uses this host's real numbers to choose the server.

The panel also learns **per network**. It stores the average RTT that media servers measure for users of each country and mobile operator (ASN). Over time it knows, for example, "Jio users → Mumbai 45 ms, Singapore 70 ms" without any probing.

### 4.4 Live rebalancing and failover

- **A server goes down:** new rooms skip it within 45 s.
  - **Today:** people in rooms on that server see "reconnecting". The app rejoins, and the panel gives a *new* server: the room moves.
  - **Requires app 1.1.30:** on reconnect, the app must use the fresh `url` from the token refresh (one small change, see §18).
- **A server becomes busy:** nothing moves. New rooms simply go elsewhere until it cools down. Moving live rooms would interrupt people, so the panel never does it automatically.
- **Draining** (maintenance, update): no new rooms. Existing ones finish normally, then the update runs.

---

## 5. Adding a server with IP, user and password

### 5.1 What you type

| Field | Example | Notes |
|---|---|---|
| Name | `rtc-in-1` | Shown everywhere |
| IP or host | `139.99.107.152` | |
| SSH port | `22` | |
| SSH user | `root` | Or a normal user with sudo |
| SSH password | `••••••` | **Used once, never stored** |
| Domain | `rtc-in-1.momoin.app` | Optional if Cloudflare is connected; it is created automatically |
| Region / countries | Mumbai / `IN, NP, LK` | For load balancing |
| Capacity | `1500` people | Optional; the panel suggests a value from the CPU core count |
| Turn off SSH password login | ☑ | Recommended: only the panel key works afterwards |

Press **Add & set up**. Then watch the live log.

### 5.2 What the panel does (automatic)

```mermaid
sequenceDiagram
    participant P as Panel
    participant S as New server
    participant CF as Cloudflare DNS
    participant M as Momoin / apps
    P->>S: SSH login with password (one time)
    P->>S: save server fingerprint, install panel SSH key
    Note over P,S: password forgotten — from now on key only
    P->>S: check OS, CPU, RAM, disk, public IP
    P->>CF: create A record rtc-in-1.momoin.app → IP
    P->>S: install Docker (if missing)
    P->>S: upload release, build image
    P->>S: write settings (.env) with fresh secrets
    P->>S: tune network, open firewall ports
    P->>S: start PartyRTC + HTTPS (Caddy) + TURN (coturn)
    P->>S: wait for HTTPS certificate and health
    P->>M: server is ready — start placing lives on it
```

Each step:

1. **Connect.**
   - The panel saves the server's SSH fingerprint (*trust on first use*). If it ever changes, the panel refuses to connect and warns you, because someone may be intercepting the connection.
2. **Panel key.**
   - The panel adds its own ed25519 public key to the server and forgets the password.
   - For a non-root user it adds a sudo rule, `/etc/sudoers.d/90-partyrtc-fleet`.
3. **Check.**
   - Ubuntu or Debian, 64-bit, at least 1 GB RAM and 4 GB free disk.
   - Reads the cores, the public IP, and the private IP (for cloud NAT).
4. **Existing install?**
   - If PartyRTC already runs there (for example your current rtc.momoin.app, set up with `setup.sh`), the panel **adopts** it.
   - It keeps the same secrets, certificates and history, so the apps don't notice.
5. **DNS.**
   - With Cloudflare connected, the panel creates the record itself ("DNS only", not proxied, which WebRTC needs).
   - Otherwise it tells you which record to add and waits for it.
6. **Docker:** installed if missing.
7. **Release:** the current code is uploaded and checked with SHA-256, then built on the server.
8. **Settings:** `/opt/partyrtc/shared/.env` gets fresh random secrets (JWT, API key, TURN, dashboard password) and the global defaults from the panel.
9. **System:**
   - Kernel UDP buffers.
   - Firewall (ufw) ports: 80, 443, media ports, TURN ports.
   - A monthly cron job that reloads the TURN certificate.
10. **Start:** `docker compose up -d`. HTTPS certificates come from Let's Encrypt automatically.
11. **Health:** checks the server locally, then from outside over HTTPS.
12. **Ready:** the server joins the load balancer. You get an alert: "✅ rtc-in-1 is ready".

The first setup takes about **5–10 minutes**, mostly the Docker build.

### 5.3 Layout on each server

```
/opt/partyrtc/
├── current -> releases/r20261208-1912-c0f2d50     (running version)
├── releases/
│   ├── r20261208-1912-c0f2d50/   (code; .env is a link to shared/.env)
│   └── r20261201-0930-96bc0e5/   (previous, kept for instant rollback)
└── shared/
    └── .env                       (settings + secrets, mode 600)
```

Docker images are tagged per release (`partyrtc-server:r2026…`), so a rollback is a re-tag and restart, which takes seconds, with no rebuild.

---

## 6. Updates without git push: releases and rolling deploys

### 6.1 Make a release (pick any one)

| Source | When to use | How |
|---|---|---|
| **Folder on this computer** | You edit code on your Mac | Panel → Releases → **Build from folder** (packs `mediasoup-server/`, leaving out `node_modules`, `.env` and `data`) |
| **Upload** | Panel runs on a VPS, code on your Mac | `npm run release -- ..` uploads with an API token |
| **Git** | Code is on GitHub | Panel → Releases → **From git** (branch `main`) |
| **Auto-deploy** | Fully hands-off | Settings → *Deploy new commits automatically*. The panel checks git every 3 minutes. |

Every release is checked (it must contain the Dockerfile, compose file, etc.), stored with a SHA-256 hash and named like `r20261208-1912-c0f2d50`.

### 6.2 Roll it out

Press **Roll out** and choose all servers or some. For **each server, one at a time**:

1. Upload and build the new release **while the old one keeps serving**.
2. **Drain:** new lives go to other servers.
3. **Wait** until the server's lives end (default up to 10 min, configurable).
   - When the time is up, it restarts anyway. People reconnect automatically in about 2–5 s.
4. **Switch:** start the new release.
5. **Health check** (up to 2.5 min).
   - **OK:** undrain, then go to the next server.
   - **Failed:** **automatic rollback** to the previous release, undrain, **stop the rollout**. The other servers stay on the old version, and you get an alert.

Optional strategies:

- **Canary:** one server first, watch it for 30 minutes, then the rest.
- **Batch size:** 1 at a time (safe) or N at a time (fast).
- **Maintenance window:** only roll out between 03:00 and 06:00 Dhaka time, when there are fewest lives.

### 6.3 Rollback

On any server, **Roll back** goes to the previous release in seconds (the image is still there). You can roll back the whole fleet with one click.

---

## 7. Monitoring, alerts and auto-repair

### 7.1 Every 15 seconds, per server

| Measure | Source | Used for |
|---|---|---|
| Up / down, response time | HTTPS `GET /v1/load` from the panel | Health, failover |
| Rooms, people, cameras | `/v1/load` | Placement, charts |
| CPU (busiest core, average) | `/v1/load` | Placement ("busy") |
| Bandwidth in/out | `/v1/load` | Charts, capacity planning |
| Average ping of users | `/v1/load` | Quality per region |
| Disk, RAM, Docker state | SSH (every 5 min) | Early warnings |
| Certificate expiry | TLS handshake (daily) | Alert at 14 days |

### 7.2 Health states

| State | Meaning | Effect |
|---|---|---|
| **Up** | Answers, CPU < 85%, < 90% full | Gets new lives |
| **Degraded** | Answers but hot or full or slow | No new lives until it recovers |
| **Down** | 3 failed checks in a row (45 s) | No new lives, alert, auto-repair after 2 min |
| **Draining** | You or an update asked for it | No new lives, existing lives continue |

### 7.3 Auto-repair (self-healing)

If a server has been down for 2 minutes and auto-repair is on, the panel works through these steps:

1. Connects over SSH and starts Docker if it stopped.
2. If the disk is almost full, removes old images and logs.
3. Starts any stopped containers.
4. Restarts PartyRTC if it is still unhealthy.
5. If it is still down, opens an incident and alerts you: "needs a human". The server is likely dead (hardware or network).

It tries at most once every 15 minutes per server, so it never loops.

### 7.4 Alerts

The panel can alert through:

- **Telegram** (bot token + chat id): recommended, instant on your phone;
- **Slack / Discord** webhook;
- **email** (SMTP);
- any URL as JSON, to plug into PagerDuty, BetterStack and similar.

Alert events:

- server down or back up;
- auto-repair tried;
- release live or failed and rolled back;
- server degraded for more than 10 min;
- disk under 15%;
- certificate expiring;
- whole fleet above 70% busy ("buy a server").

---

## 8. The control panel (dashboard)

Same look as the PartyRTC dashboard: navy sidebar, light and dark themes.

| Page | What you see / do |
|---|---|
| **Overview** | Fleet health; people online; live rooms; bandwidth; map or list of regions with load bars; alerts; recent jobs |
| **Servers** | Every server: status, region, people / capacity bar, CPU, ping, release, last check. Add server. |
| **Server detail** | Charts (people, CPU, bandwidth, ping, 1h / 24h / 7d), hardware, actions (update, restart, drain, repair, rotate secrets, logs, remove), settings (`.env` overrides), job history, link to its own dashboard |
| **Live rooms** | All rooms on all servers in one list: host, people, speakers, cameras, server, duration, quality. Search, sort. |
| **Room detail** | Seats, each person (device, network, ping, audio-only), actions: kick, mute, close live, broadcast message |
| **Releases** | Every release (source, commit, notes, which servers run it). Build from folder, git, upload; roll out; roll back. |
| **Jobs** | Every setup, update and repair with a live log console; cancel |
| **Apps & keys** | Apps, API keys, limits, usage per app |
| **Load balancing** | Country → region map, region groups, rules, a "simulate" box ("user in BD → which server?") |
| **Usage** | Minutes, peak users and bandwidth per day / app / server / country; export CSV |
| **Alerts & incidents** | History of downs, repairs and failures with durations (uptime %) |
| **Activity log** | Who did what and when (audit), with filters |
| **Settings** | Momoin link, Cloudflare, git, alerts, `.env` defaults for all servers, drain time, maintenance window |
| **Team** | Users, roles (owner / admin / viewer), 2-step login, sessions |

---

## 9. Public API reference (for your apps)

Base URL: `https://cloud.momoin.app` (your panel's domain).

Authentication on every call: `Authorization: Bearer <app API key>`.

Errors are JSON, for example `{"error": "room_not_found", "message": "..."}`, with HTTP status codes 400, 401, 403, 404, 409, 429, 503.

| Method & path | Body / query | Answer |
|---|---|---|
| `POST /v1/rooms/{room}/join` | `user{id,name,avatar}`, `role`, `publish`, `client{ip,country}`, `hint{country,regions}` | `{room, url, token, expiresIn, server, created}` |
| `POST /v1/rooms/{room}/token` | `user{id}`, `role`, `publish` | Fresh `{url, token, expiresIn}`. `url` changes if the room moved. |
| `GET /v1/rooms` | `?server=&country=&limit=&cursor=` | Live rooms (all servers) |
| `GET /v1/rooms/{room}` | — | Room: server, seats, people, quality |
| `POST /v1/rooms/{room}/kick` | `{userId, ban?: bool}` (ban = 24 h for this room) | `{ok}` |
| `POST /v1/rooms/{room}/mute` | `{userId, muted?: bool}` (default `true`; `false` lets them turn the mic on again) | `{ok}` |
| `POST /v1/rooms/{room}/broadcast` | `{type, data}` | `{ok}`: delivered to everyone in the room |
| `POST /v1/rooms/{room}/close` | `{reason?}` | `{ok}`: everyone leaves |
| `GET /v1/status` | — | Fleet: servers up / total, people, rooms per region |
| `GET /v1/probe` | — | Test URLs per region for latency measuring (§4.3) |
| `GET /v1/usage` | `?from=&to=&group=day` | Minutes, peak users, bandwidth for this app |

**Rate limits:**

- `join` / `token`: 50 per second per app (burst 200).
- Other calls: 20 per second.
- You can change these per app.

**Idempotent:** calling `join` twice for the same user and room gives the same server. This is safe to retry.

---

## 10. Webhooks (events to your app backend)

Set one URL per app, for example `https://api.momoin.app/api/partyrtc/webhook`. Each event is a POST with JSON and the header `x-prtc-signature: sha256=<HMAC of body with the app's webhook secret>`.

| Event | When | Useful for |
|---|---|---|
| `room.created` | First person joined | "Live started" |
| `room.closed` | Last person left / closed / server died | End the live in Laravel, stop billing timers |
| `peer.joined` / `peer.left` | Someone connected / left the media room | Viewer counts, watch time |
| `seat.taken` / `seat.left` | Mic seat changes | Speaking minutes, rewards |
| `room.moved` | Failover moved a room to another server | Logs |
| `server.down` / `server.up` | Health change | Admin notice |

Delivery:

- Retried with backoff for up to 24 h if your server answers with an error.
- Each event has an `id`, so you can ignore duplicates.
- The panel collects these from all media servers (it sets each server's `WEBHOOK_URL` to itself), so you configure **one** webhook, not one per server.

---

## 11. Security

| Area | How |
|---|---|
| **Server passwords** | Used once to install the panel's SSH key, then forgotten (memory only, removed from logs). Option to turn off SSH password login. |
| **SSH** | One ed25519 key for the panel, stored encrypted. Each server's fingerprint is pinned, and a change blocks the connection. |
| **Secrets at rest** | Server secrets, API keys, tokens and the SSH key are encrypted with AES-256-GCM using `MASTER_KEY`, which lives only in the panel's `.env` and your password manager. |
| **App API keys** | Only a SHA-256 hash is stored. The key is shown once. Keys can be rotated, and each app has its own key. |
| **Panel login** | Email + strong password (scrypt), optional 2-step code (authenticator app), lockout after 5 wrong tries, 12 h sessions, HttpOnly + Secure + SameSite=Strict cookie, CSRF header. |
| **Roles** | *Owner* (everything, team, settings), *admin* (servers, releases, rooms), *viewer* (read only). |
| **Audit** | Every action is logged with user, time and IP, kept for 1 year. |
| **First start** | Creating the first owner needs a one-time setup code printed in the panel log, so nobody else can claim a fresh panel. |
| **Network** | Panel behind HTTPS (Caddy). You can restrict the admin pages to your IPs or Cloudflare Access. Media servers allow SSH, 80/443, media and TURN ports only. |
| **Tokens to phones** | Short-lived (6 h), for one user + one room, signed with that server's secret. A token for one server is useless on another. |
| **Backups** | Encrypted daily database backup to S3 / Cloudflare R2 (§15). |

**Before going live:** change the JWT secret, API key and admin password that were pasted in chat earlier. The panel's **Rotate secrets** button does this for each server and updates everything automatically.

---

## 12. Workflows step by step

### 12.1 First-time setup (once)

1. Rent a small VPS for the panel (2 vCPU, 4 GB, any region; Singapore is central for you).
2. Run:

   ```bash
   git clone ... && cd backend
   sudo ./deploy/setup.sh cloud.momoin.app you@momoin.app ..
   ```

   It installs Docker, writes `.env` with a new `MASTER_KEY`, starts the panel behind Caddy (HTTPS) and prints the one-time setup code. **Back up `.env`**: without `MASTER_KEY` the database cannot be read.

3. Open `https://cloud.momoin.app` and create the owner account with the setup code (also in `docker compose logs fleet`).
4. **Settings:**
   - Let's Encrypt email.
   - Cloudflare token + zone `momoin.app` (recommended).
   - Telegram alerts.
   - `.env` defaults.
5. **Releases:** build the first release (folder or git).
6. **Servers:** add rtc.momoin.app with its IP and root password. The panel **adopts** it without downtime of the apps.
7. **Apps:** create "Momoin", copy the API key into Laravel `.env`, deploy Laravel (§18).

### 12.2 Add a new country

1. Buy a server in that country (§16).
2. **Servers → Add**: name `rtc-ae-1`, IP, root, password, region "Dubai", countries `AE, SA, QA`.
3. Wait about 8 minutes, then you get "✅ rtc-ae-1 ready". New lives from the UAE now go there.

### 12.3 Update the media server code

1. Change the code in `mediasoup-server/` on your Mac.
2. **Releases → Build from folder** (or push to git if auto-deploy is on).
3. Press **Roll out → all servers**. Watch each server update one by one. On failure it rolls back by itself.

### 12.4 A server dies at 3 AM

1. 45 s: marked down, new lives go elsewhere, Telegram "🔴 rtc-in-1 down".
2. 2 min: auto-repair tries (Docker, disk, restart).
3. It recovers: "✅ back up". Or it doesn't: "needs a human". You check the provider (OVH console) in the morning. The users already moved to other servers.

### 12.5 Getting busy (growth)

1. The fleet stays above 70% busy at peak for 3 days. You get an alert: "Add capacity in Mumbai".
2. Add `rtc-in-2` (12.2). The load is shared automatically.
3. Optional: auto-scaling (§13.1) does this for you on cloud providers with an API.

### 12.6 Maintenance (OS updates, reboot)

1. **Server → Drain**: lives finish naturally (watch the counter go to 0).
2. **Reboot**: the panel restarts it, checks health and undrains.

---

## 13. Advanced features

### 13.1 Auto-scaling (cloud API servers)

Connect a cloud account in Settings (Hetzner Cloud, DigitalOcean, Vultr, Linode/Akamai, AWS Lightsail, all of which have APIs). Rules, for example:

- **Scale out:** region busy > 70% for 10 min → create a new server (size, region), set up automatically (§5), add to the pool.
- **Scale in:** region busy < 25% for 2 h and more than the minimum count of servers → drain the newest auto server → delete it when empty.
- **Limits:** min / max servers per region, monthly budget cap.

Dedicated servers (OVH) can't be created by API in minutes, so keep them as the fixed base and use cloud servers for peaks.

### 13.2 Very big rooms (cascading)

One server handles one room up to its capacity (about 5000 people per room, spread across CPU cores). Above that, or for viewers far away:

- **Cascading:** the host's server pipes the streams to a second server in another region (mediasoup PipeTransport). Far viewers join their nearest server, so a host in Mumbai, viewers in Dubai and both get low ping.
- The panel decides when to add an "edge" server to a room and returns the right URL per viewer.
- This is phase 3. It needs server-to-server links and a little code in PartyRTC.

### 13.3 Recording and replays

- Record a live (audio or video) on the media server.
- Upload to Cloudflare R2 / S3.
- Serve it through a CDN as a replay (HLS).
- Useful for "watch again", moderation evidence and highlights.

### 13.4 HLS for very large audiences

For 50,000+ passive viewers:

- Convert the live to HLS (FFmpeg on a worker) and serve it from a **CDN**.
- 3–8 s delay, but cheap at any scale.
- Viewers who want to join the mic switch to WebRTC.

### 13.5 Quality analytics

- Per country, operator and device: average ping, loss, reconnects, audio-only switches.
- Shows where a new server would help most ("BD users average 140 ms → add a Dhaka server").

### 13.6 High availability of the panel itself

- **Laravel keeps a fallback:** if the panel doesn't answer within 2 s, Laravel uses its local copy of the server list (synced every minute) to place the live. The media keeps working even if the panel is down.
- **Option:** run 2 panel instances with PostgreSQL instead of SQLite.
- **Daily encrypted backups.**

### 13.7 Multi-tenant (sell it)

Each customer app gets keys, limits, usage reports and invoices (minutes × price). The servers are shared, or you give big customers their own dedicated servers.

### 13.8 Moderation hooks

- Snapshots of camera streams every N seconds go to an AI moderation service (§15).
- An automatic warning, blur or close happens on nudity or violence.
- Moderators see flagged rooms in the panel.

---

## 14. Beauty filter and AR effects

### 14.1 Where it happens

Beauty filters run **on the phone**, before the video is sent. The media server only forwards video, so nothing changes in PartyRTC or the panel.

```
Camera → [beauty / AR processing on phone GPU] → WebRTC encoder → PartyRTC server → viewers
```

The Momoin app uses **react-native-webrtc**, so the filter plugs in as a **video frame processor**:

- **Android:** a `VideoProcessor` / `VideoSink` on the camera capturer.
- **iOS:** an `RTCVideoCapturerDelegate`.

Both need a small native module (Expo config plugin). This is work on the app side.

### 14.2 Options

| Option | Type | Features | Pros | Cons |
|---|---|---|---|---|
| **Banuba Face AR SDK** | Commercial | Beauty (skin smoothing, slimming, eyes), makeup, 1000+ AR masks, background blur | Has a WebRTC / RN integration path, used in many live apps | Paid licence (quote-based, per app/MAU) |
| **DeepAR** | Commercial | Beauty, masks, makeup, background | Easy SDK, free tier for testing / small MAU | Paid at scale; check current pricing |
| **BytePlus Effects** (TikTok's tech) | Commercial | Top-quality beauty, stickers, filters, the same effects style as TikTok | Very popular in Asian live-streaming apps; best "look" | Enterprise sales process, quote-based |
| **Tencent Effect / Agora extensions** | Commercial | Beauty, filters | Good quality | Tied to their ecosystems; licensing |
| **GPUPixel** (open source) | Free (MIT) | Skin smoothing, whitening, face slimming, big eyes, lipstick, blush | Free, C++ (iOS + Android), made for real-time video | You build the RN native bridge; no AR masks |
| **MediaPipe Face Mesh + own shaders** | Free | Whatever you build (468 face points) | Full control, free | Most engineering work |

### 14.3 Recommendation

- **Fast, cheap first step:** **GPUPixel** for basic beauty (smooth, whiten, slim face, big eyes). It's free and good enough for most live apps. Estimated work: 1–2 weeks for the native Android + iOS bridge to react-native-webrtc.
- **If you want TikTok-level beauty and stickers:** **BytePlus Effects** or **Banuba**. Ask both for a quote based on your monthly active hosts. Only hosts and speakers with cameras need it, not viewers, which keeps the cost lower.
- **Performance:**
  - Beauty adds GPU load, so offer an on/off switch and strength sliders.
  - Turn it off automatically on weak phones (under 3 GB RAM) and when the phone gets hot.
  - Process at the sending resolution (e.g. 540p), not full camera resolution.

---

## 15. Third-party services

| Need | Recommended | Alternatives | Required? |
|---|---|---|---|
| **DNS + automatic server names** | **Cloudflare DNS** (free) | Route 53 | Strongly recommended |
| **Panel protection** | Cloudflare (proxy) + Cloudflare Access (free up to 50 users) | IP allow-list | Recommended |
| **HTTPS certificates** | Let's Encrypt via Caddy (built in, free) | ZeroSSL | Built in |
| **TURN relay** (blocked networks) | coturn on each server (built in) | Cloudflare Calls TURN, Twilio | Built in |
| **GeoIP** (country from IP) | MaxMind **GeoLite2** (free, account needed) | IPinfo, ip-api | Recommended |
| **Alerts** | **Telegram bot** (free) | Slack, Discord, email, PagerDuty | Recommended |
| **Uptime from outside** | **BetterStack** / UptimeRobot (free tier) watching the panel itself | Uptime Kuma (self-hosted) | Recommended |
| **Error tracking** | **Sentry** (panel + app) | GlitchTip | Recommended |
| **Metrics long-term** (optional) | Prometheus + Grafana (servers already expose `/metrics`) | Grafana Cloud free tier | Optional |
| **Backups** | **Cloudflare R2** (no egress fees) | Backblaze B2, S3 | Recommended |
| **CDN** | **Cloudflare** (static files, avatars, gift animations, replays) | Bunny CDN (cheap, good in Asia), CloudFront | For app assets, replays and HLS, **not** for live WebRTC |
| **Recording storage** | Cloudflare R2 + CDN | S3 + CloudFront | Only if you add replays |
| **AI moderation** | **Hive** / Sightengine | AWS Rekognition, Google Vision | Later |
| **Beauty / AR** | GPUPixel (free) → BytePlus / Banuba | DeepAR | Your choice (§14) |
| **Cloud servers for auto-scaling** | Hetzner, Vultr, DigitalOcean (APIs) | AWS Lightsail, Linode | Optional (§13.1) |

> **About CDNs and live audio/video:** a normal CDN can't carry WebRTC. Live rooms need media servers near users, which is what this project does. A CDN helps with images, gift animations, app downloads, replays and very big HLS audiences.

---

## 16. Choosing servers and countries

Your users are mostly in South Asia, on mobile networks. Ping matters more than raw bandwidth.

| Region | City | Why | Provider ideas |
|---|---|---|---|
| **India** | Mumbai (first) | Biggest user base; ~30–60 ms for most Indian mobiles vs ~90–100 ms to Singapore | OVH Mumbai, AWS Lightsail Mumbai, Vultr Mumbai, DigitalOcean Bangalore |
| **Bangladesh** | Dhaka, or Singapore / Mumbai | Local servers have the best ping, but quality providers are fewer; test Singapore vs Mumbai with real users | Local BDIX data centres, Vultr Singapore |
| **Middle East** | Dubai / Bahrain | Many South Asian workers in the Gulf | AWS Bahrain/UAE, Vultr (check), G-Core Dubai |
| **Southeast Asia** | Singapore (you have this) | Fallback for everything | OVH Singapore (current) |
| **Europe** | Frankfurt / London | Diaspora users | Hetzner, OVH |

**Size guide for one PartyRTC server:** 1 CPU core ≈ 400–800 audio listeners, or 150–300 video viewers.

- 8 cores / 16 GB / 1 Gbps ≈ 3,000–5,000 people (mixed).
- **Bandwidth is the real limit:** 1 Gbps ≈ 2,000 video viewers at 400 kbps.

Start each new region with **one 8-core server**. Add a second one when peak busy stays above 60%. Two servers per big region also give you failover.

---

## 17. Technology and data model

**Stack**

- Node.js 24 + TypeScript.
- Fastify (HTTP).
- ssh2 (SSH/SFTP).
- Zod (validation).
- SQLite in WAL mode, built into Node. PostgreSQL is an option for 2+ panel instances.
- The dashboard is a small TypeScript single-page app (no framework, same style as the PartyRTC dashboard).
- Docker Compose deploy with Caddy for HTTPS.

**Main tables**

| Table | Holds |
|---|---|
| `users`, `sessions`, `api_tokens` | Panel team, logins, CLI tokens |
| `apps`, `app_keys` | Apps using the API, hashed keys, limits, webhook URL |
| `servers` | Address, SSH user, pinned fingerprint, domain, region, countries, capacity, status, health, release, encrypted secrets, hardware facts, last load |
| `regions`, `country_map` | Load-balancing map |
| `rooms` | Live room directory: room → server, app, created, people (from webhooks + polling) |
| `releases` | Code versions (hash, source, commit, notes) |
| `jobs`, `job_logs` | Setup / update / repair runs and their logs |
| `metrics` | Per-server samples every 15 s (14 days), rolled up hourly (1 year) |
| `usage` | Minutes, peaks, bandwidth per app/server/country per day |
| `incidents`, `audit` | Downtime history, who did what |
| `webhook_deliveries` | Outgoing events with retry state |
| `settings` | Panel settings (secrets encrypted) |

---

## 18. What changes in Momoin

### Laravel (backend)

Momoin keeps placing lives and signing tokens itself (`MediaServerPool`, `PartyRtcService`, the
`media_servers` table = Admin -> Live servers). The panel keeps that list up to date:

1. In Momoin, **Admin -> Settings -> Live video -> PartyRTC fleet token**: set a long random value.
2. In the panel, **Settings -> Momoin fallback list**: the backend URL (e.g. `https://api.momoin.app`)
   and the same token. **Test** checks it; **Sync Momoin** on a server pushes it now.
3. From then on the panel calls `PUT|PATCH|GET|DELETE {backend}/api/v1/fleet/media-servers/fleet-{id}`:
   - adds a server after setup, or takes over one entered by hand with the same address;
   - pushes new secrets after **Rotate secrets** (tokens keep working);
   - drains / disables, so no new lives go there;
   - asks how many lives are still on a server (`data.live_count`) before an update;
   - removes it with the server.
4. Ending a live closes its room on the media server (`POST /v1/rooms/{room}/close`).

The panel's own `POST /v1/rooms/{room}/join` is for other apps; Momoin does not need it.

### App

- **Nothing is needed** for placement: it already uses `media.url` + `media.token` from Laravel.
- **Version 1.1.30, small change:** on reconnect, if the refreshed token comes with a different `url`, rejoin there (automatic failover for running lives).
- **Optional, phase 2:** latency probe on start (§4.3).
- **Optional:** beauty filter (§14).

---

## 19. Build plan and status

| Phase | Content | Status |
|---|---|---|
| **1. Core control panel** | Settings, encryption, team login + 2-step + roles, audit; servers: add with IP/user/password, automatic setup, adopt existing server; releases from folder / git / upload; rolling deploy with drain, health check and auto-rollback; restart, repair, rotate secrets, remove; health monitor every 15 s, incidents, alerts, auto-repair; jobs with live logs | **Done.** `src/`, HTTP routes, tests (`npm test`), Docker deploy (`Dockerfile`, `docker-compose.yml`, `deploy/`), release CLI (`npm run release`). |
| **2. One API key + load balancer** | Apps & keys, `POST /v1/rooms/{room}/join`, room directory, country / region map, room actions (kick/mute/close/broadcast), webhook hub with retries, usage counting, Momoin fallback list | **Done.** GeoIP on the phone's IP is not included: send `client.country` from Laravel (`CF-IPCountry`). |
| **3. Dashboard** | All pages in §8, live updates (SSE), charts | **Done.** `ui/`: overview, servers (+ detail, logs, `.env`, secrets), live rooms (+ mute/kick/message/end), releases + rollout, jobs with live log, apps & keys + usage, settings with tests, team / API tokens / 2-step login, audit log. |
| **4. Real latency** | Probe endpoint, app probe, per-network learning | After 2 |
| **5. Auto-scaling** | Hetzner / Vultr / DigitalOcean APIs, scale rules, budget cap | Optional |
| **6. Cascading** | Big rooms across servers / regions | Optional |
| **7. Recording / HLS / moderation** | R2 storage, CDN replays, AI moderation hooks | Optional |
| **App side** | Failover on reconnect (1.1.30), beauty filter (GPUPixel or SDK) | Separate track |

Still open from phases 1–3: GeoIP lookup inside the panel (§15), and a run against real servers (setup, rollout and auto-repair are covered by unit tests and the job engine, not yet by a live SSH install). Phases 4–7 are each a focused session or two.

---

## 20. Recommendations

1. **Put the panel in front, keep media direct.** Laravel asks the panel and phones connect straight to media servers. It is fast, and a panel outage never drops lives.
2. **Mumbai first.** Your biggest win for ping is an Indian server. Singapore stays as the fallback.
3. **Two servers per big region** as soon as you can. Updates and failures then never reach users.
4. **Connect Cloudflare** so new servers get their DNS names automatically, and add Telegram alerts.
5. **Turn off SSH passwords** on every server (one checkbox). Rotate the secrets that were shared in chat.
6. **Ship app 1.1.30 with reconnect failover** so a dead server moves its lives automatically.
7. **Beauty:** start with GPUPixel (free), and move to BytePlus or Banuba if users want stickers and AR.
8. **Do not use a CDN for live rooms.** Use it for images, gifts and replays.
9. Later, **real latency probing** gives better placement than country rules, especially for Bangladesh and the Gulf.

---

*Questions or changes to this design: edit this file, or ask Claude to update it, before the next build phase.*
