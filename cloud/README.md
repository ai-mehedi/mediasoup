# PartyRTC Cloud (control panel + load balancer)

One panel for every PartyRTC media server (the code one folder up, at the repository root): add a server with its IP, SSH user and password, and the panel
installs, updates, watches and repairs it. Your app backend uses **one API key** to place lives on the best server.
The full design is in [DOCUMENTATION.md](DOCUMENTATION.md).

```
Laravel ──(API key)──► panel /v1/rooms/{room}/join ──► {url, token} ──► phone connects straight to the media server
panel ──SSH──► media servers (setup, releases, restart, repair)      media servers ──webhooks──► panel ──► your app
```

## Run locally

```bash
npm install
SOURCE_DIR=.. npm run dev     # http://localhost:8080
```

The first start prints a **setup code** in the log; open the panel and create the owner account with it.
Without `MASTER_KEY` a key file is created in `./data` (development only).

## Deploy (Ubuntu 22.04 / 24.04, its own small server)

```bash
git clone … && cd backend
sudo ./deploy/setup.sh cloud.example.com you@example.com ..
```

Docker + Caddy (HTTPS). The script writes `.env` with a new `MASTER_KEY` and prints the setup code.
Same machine as a media server? Add `--behind-media`: the media server's Caddy then serves the panel domain
(update the media server first, so its Caddy reads `/etc/partyrtc/caddy-sites`).
**Back up `.env` and the `fleet-data` volume.** Update with `git pull && docker compose up -d --build`.

## Releases from your computer or CI

Create a token under **Team → API tokens** (scope *release*), then:

```bash
PANEL_URL=https://cloud.example.com PANEL_TOKEN=flt_… npm run release -- --dir .. --rollout
```

It packs the code (no `node_modules`, `.env`, `data`), uploads it, rolls it out one server at a time and follows the log.
Exit code is non-zero on failure. `--help` lists the options.

## Scripts

| | |
|---|---|
| `npm run dev` | Panel with auto-reload (builds the UI first) |
| `npm run build` / `npm start` | Production build / run |
| `npm test` | Tests (crypto, load balancer, rooms, releases, HTTP API) |
| `npm run typecheck` | Server and UI types |
| `npm run release` | Upload a release (see above) |
| `npm run user -- list \| reset-password <email> <pw> \| reset-2fa <email>` | Account rescue from the server shell (Docker: `docker compose exec fleet node dist/cli.js …`) |

## Layout

```
src/            server: config, crypto, db, store, ssh, jobs, ops (setup/rollout/repair), remote, monitor,
                rooms (load balancer + directory + webhooks), apps, releases, integrations, http/ (routes)
ui/             dashboard (TypeScript, no framework, bundled with esbuild)
scripts/        release.mjs
deploy/         setup.sh, Caddyfile
test/           node:test suite
```
