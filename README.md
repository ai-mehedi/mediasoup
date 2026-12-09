# mediasoup party-room server

Self-hosted, low-latency live audio (and video) rooms for apps like voice party rooms:
host + 9 mic seats + up to thousands of listeners. Built on **mediasoup** (C++ SFU) with
Socket.IO signaling, a built-in **admin dashboard**, usage history and load-test tools.

```
 phone app ──(1) join token──► your app backend (signs a JWT with JWT_SECRET)
     │
     ├─(2) signaling  https://rtc.example.com  ──► this server (Node.js)
     │                                               │ controls
     └─(3) audio/video over UDP :40000+ ──────────► mediasoup workers (1 per CPU core)

 you ──► https://rtc.example.com/dashboard/  (live users, rooms, usage, events)
```

## What it does

- **Rooms**: 9 mic seats (seat 0 for the host), unlimited listeners (default cap 5000/room)
- **Host / admin controls**: invite to seat, move to audience, mute a seat (user can't unmute), lock seats, kick, 24 h ban, promote admins
- **Low latency**: UDP first, Opus mono 20 ms with FEC (loss recovery without retransmit delay) and DTX
- **Video**: 3-layer simulcast (180p/360p/720p). Each viewer gets the layer their phone and network can handle, so weak phones get a lower picture instead of freezing. Viewers can also pick low/medium/high per tile
- **1000+ people per room**: a room spreads across every CPU core (`PEERS_PER_ROUTER`); joins/leaves are batched so phones are not flooded
- **Reconnect**: a phone switching Wi-Fi ↔ 4G keeps its seat for 20 s and its mic comes back on by itself; ICE restart on network change
- **Weak network mode**: when a viewer's network can't carry even the lowest video layer, their video is paused (last frame stays) while audio keeps playing smoothly; video is tried again after 20 s, then 40 s, 80 s … (max 2 min). The phone gets a `weakNetwork` event; the dashboard shows "audio only"
- **Crash recovery**: if one CPU core's mediasoup worker crashes, only that core restarts (same port) and only its rooms close with `server_restart`, so phones rejoin by themselves; the other cores keep running. A worker that keeps crashing restarts the whole process
- **Speaking indicators** every 300 ms, chat/reactions, system messages (gifts) from your backend
- **Dashboard** (`/dashboard/`): online now, rooms, people on mic, bandwidth, CPU per core, ping and packet loss per user, UDP/TCP/relay mix, phone models, usage minutes per day, top rooms/users, live event log, kick/mute/ban/close from the browser, setup health checks
- **Usage history** in SQLite (built into Node, no extra service): sessions, minutes, on-mic minutes, per-minute metrics
- **Webhooks** for room/peer/seat events; **REST API** for your backend

## Quick start (local)

```bash
npm install                 # first install on macOS compiles mediasoup (a few minutes); Linux downloads a prebuilt binary
DEV_TOKENS=true npm run dev # http://localhost:3000/dashboard/  (password: admin)
```

Open `http://<your-LAN-IP>:3000/test/` in two browser tabs (one as `host`) to talk between them.

## Deploy with Docker (Ubuntu 22.04/24.04)

Everything runs in Docker: the server, **Caddy** (HTTPS with automatic Let's Encrypt certificates)
and **coturn** (TURN relay). All use host networking, so UDP media has no Docker NAT in the way.

1. **Server**: dedicated CPU cores (not shared/burstable), close to your users
   (South Asia → Singapore or Mumbai), 1 Gbps network. See *Capacity* below.
2. **DNS**: add an `A` record `rtc.yourdomain.com → server public IP`.
   On Cloudflare set it to **DNS only (grey cloud)**: the proxy does not carry WebRTC media.
3. **Cloud firewall / security group**, inbound:

   | Port | Protocol | For |
   |---|---|---|
   | 80, 443 | TCP | HTTPS (signaling, dashboard, API) and certificate checks |
   | 443 | UDP | HTTP/3 (optional) |
   | 40000 … 40000 + cores − 1 | **UDP and TCP** | audio/video |
   | 3478 | UDP and TCP | TURN |
   | 5349 | TCP | TURN over TLS |
   | 49160 – 49999 | UDP | TURN relay |

4. **Install and start** (installs Docker if missing, writes `.env` with random secrets,
   tunes the kernel, opens ufw ports, starts everything, waits for the certificate):
   ```bash
   git clone https://github.com/ai-mehedi/mediasoup.git && cd mediasoup
   sudo ./deploy/setup.sh rtc.yourdomain.com you@yourdomain.com
   ```
   It prints the dashboard URL and password at the end. Secrets are in `.env`.
5. Open `https://rtc.yourdomain.com/dashboard/` and check the **Health checks** card.

Day to day:

```bash
docker compose ps                    # what is running
docker compose logs -f partyrtc      # server logs   (caddy, coturn for the others)
git pull && docker compose up -d --build   # update
docker compose up -d                 # after editing .env (recreates the server; phones reconnect by themselves)
```

Without Docker: `npm ci && npm run build && node --env-file=.env dist/index.js` under systemd or pm2,
with your own HTTPS proxy and coturn.

### TURN, UDP, CDN: what you need

| | Needed? | Why |
|---|---|---|
| **UDP** | **Yes** | The fast path. Most phones connect over UDP directly to mediasoup. |
| **TCP fallback** | Built in | mediasoup also listens on TCP on the same ports, for networks that block UDP. |
| **TURN (coturn)** | **Yes, as a fallback** | Included in docker-compose. About 5–10 % of users are on networks (offices, hotels, some carriers) that block UDP. They go through TURN over TCP 3478 or TLS 5349. The dashboard counts relayed users. For networks that allow only port 443, run coturn on a second IP with `tls-listening-port=443`. |
| **CDN** | **No** | CDNs serve HLS with 5–30 s delay. Live talk needs WebRTC straight to your server. For far-away regions, add another media server there instead. |

## Your app backend

Sign a join token after you checked who the user is:

```js
import jwt from 'jsonwebtoken';
const token = jwt.sign(
  { sub: user.id, roomId: 'room_123', name: user.name, avatar: user.avatarUrl, role: isOwner ? 'host' : 'user' },
  process.env.PARTYRTC_JWT_SECRET, // = JWT_SECRET of this server
  { algorithm: 'HS256', expiresIn: '6h' },
);
```

REST API (header `x-api-key: API_KEY`):

| Endpoint | Purpose |
|---|---|
| `POST /v1/token` `{userId, roomId, name, avatar?, role?, ttlSec?}` | Mint a join token (alternative to signing yourself) |
| `GET /v1/load` | Rooms, people, CPU and bandwidth of this server, for a backend that spreads lives over several servers |
| `GET /v1/rooms` · `GET /v1/rooms/:id` | Live rooms / one room |
| `POST /v1/rooms/:id/broadcast` `{type, data}` | System message, e.g. a gift after you charged coins |
| `POST /v1/rooms/:id/kick` `{peerId, ban?}` | Remove someone |
| `POST /v1/rooms/:id/mute` `{peerId, muted}` | Mute a seat (the user cannot unmute) or allow the mic again |
| `POST /v1/rooms/:id/close` | End a room |
| `GET /health` | Rooms, people, load per core (for uptime monitors) |
| `GET /metrics` | Prometheus metrics (rooms, people, bandwidth, CPU per core, ping, poor / audio-only connections). Also accepts `Authorization: Bearer API_KEY`, so in `prometheus.yml` set `authorization: { credentials: <API_KEY> }` |

Webhooks (`WEBHOOK_URL`): `room.created`, `room.closed`, `peer.joined`, `peer.left`, `seat.taken`,
`seat.left`, signed with header `x-partyrtc-signature` = hex HMAC-SHA256(body, `WEBHOOK_SECRET`).

## Client SDK

Phones talk to this server with the React Native / Expo SDK (`partyrtc-react-native`, built on
`mediasoup-client` + `react-native-webrtc`). The wire protocol is in [`src/protocol.ts`](src/protocol.ts).
Expo apps need a development build (`npx expo run:android|ios` or EAS), not Expo Go.

## Capacity and load testing

Measured on a 4-core laptop (server and test clients on the same machine):

- **Signaling**: 9 speakers + 1000 listeners joined one room in 10.7 s, **0 errors**, join p50 39 ms / p95 89 ms,
  ~9000 audio streams created, room spread evenly over 4 cores (253/252/252/252).
- **Real audio** (headless Chrome, 3 speakers + 40 listeners): 0 % packet loss, 5 ms ping.
  Bigger browser runs saturated the laptop itself, so measure on your real server:

```bash
# from one or more OTHER machines, server started with DEV_TOKENS=true for the test
JWT_SECRET=... node loadtest/signaling.mjs --url https://rtc.example.com --listeners 1000 --speakers 9
node loadtest/media.mjs --url https://rtc.example.com --speakers 3 --tabs 4 --per-tab 50 --password <ADMIN_PASSWORD>
```

Watch the dashboard while it runs. Rules of thumb for audio rooms:

- Server CPU grows with **listeners × people talking at the same time**. Silence costs almost nothing (DTX).
- Start with **8 dedicated cores** for ~1000 concurrent listeners in busy rooms; scale `NUM_WORKERS` with cores.
- Bandwidth: ~40 kbps per listener per active speaker (1000 listeners × 2 talking ≈ 80 Mbps).
- Video with 1000 viewers needs far more bandwidth; keep cameras to the seats and let viewers use `low` tiles.
- Keep the busiest core under ~70 % (dashboard warns at 65 % and 85 %).

## Project layout

```
src/            server (TypeScript)
  index.ts        entry: workers, HTTP, Socket.IO, metrics
  Room.ts         seats, roles, media routing, multi-core piping
  signaling.ts    Socket.IO request handlers + validation
  admin.ts        dashboard API, login, live stream, health checks
  metrics.ts      CPU / bandwidth / per-user network sampling
  store.ts        SQLite usage history
  protocol.ts     wire protocol shared with the SDK
dashboard/      admin dashboard (no framework, bundled with esbuild)
test-client/    browser test pages served at /test/ when DEV_TOKENS=true
loadtest/       signaling.mjs (1000+ clients), media.mjs (real Chrome WebRTC clients)
docker-compose.yml  server + Caddy (HTTPS) + coturn, host networking
deploy/         setup.sh, Caddyfile, turnserver.conf, sysctl
```
