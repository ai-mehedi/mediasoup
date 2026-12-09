#!/usr/bin/env bash
# One-time setup of the PartyRTC Cloud panel on Ubuntu 22.04 / 24.04 / 26.04.
#
#   sudo ./deploy/setup.sh <panel domain> <email> [media server code folder] [--behind-media]
#
# Installs Docker if missing, writes .env with a new MASTER_KEY, starts the panel and prints the
# one-time setup code for the owner account.
#
# --behind-media: this machine also runs a PartyRTC media server, whose Caddy already owns ports
# 80/443. The panel then listens on 127.0.0.1:8080 only and the media server's Caddy serves the
# panel domain (site file in /etc/partyrtc/caddy-sites). Without it the panel brings its own Caddy.
set -euo pipefail
cd "$(dirname "$0")/.."

BEHIND=""
ARGS=()
for a in "$@"; do
  if [[ "$a" == "--behind-media" ]]; then BEHIND=1; else ARGS+=("$a"); fi
done
DOMAIN="${ARGS[0]:-}"
EMAIL="${ARGS[1]:-}"
SOURCE="${ARGS[2]:-}"
if [[ -z "$DOMAIN" || -z "$EMAIL" ]]; then
  echo "Usage: sudo $0 <panel domain> <email for Let's Encrypt> [media server code folder] [--behind-media]" >&2
  exit 1
fi
if [[ $EUID -ne 0 ]]; then echo "Run with sudo" >&2; exit 1; fi

if ! command -v docker >/dev/null 2>&1; then
  echo "• Installing Docker"
  curl -fsSL https://get.docker.com | sh
fi

set_env() { # key value
  if grep -q "^$1=" .env; then sed -i "s|^$1=.*|$1=$2|" .env; else echo "$1=$2" >> .env; fi
}

if [[ -f .env ]]; then
  echo "• .env exists: keeping MASTER_KEY"
else
  echo "• Writing .env"
  umask 077
  echo "MASTER_KEY=$(openssl rand -hex 32)" > .env
fi
set_env DOMAIN "$DOMAIN"
set_env ACME_EMAIL "$EMAIL"
if [[ -n "$BEHIND" ]]; then
  sed -i '/^COMPOSE_PROFILES=/d' .env
else
  set_env COMPOSE_PROFILES caddy
fi
if [[ -n "$SOURCE" ]]; then
  SOURCE="$(cd "$SOURCE" && pwd)"
  set_env SOURCE_DIR "$SOURCE"
  set_env SOURCE_DIR_IN_CONTAINER /source
fi
chmod 600 .env

if [[ -n "$BEHIND" ]]; then
  echo "• Serving https://$DOMAIN through the media server's Caddy"
  mkdir -p /etc/partyrtc/caddy-sites
  PORT="$(grep -E '^PANEL_PORT=' .env | cut -d= -f2 || true)"
  cat > /etc/partyrtc/caddy-sites/panel.caddy <<SITE
# PartyRTC Cloud panel (written by cloud/deploy/setup.sh --behind-media)
$DOMAIN {
	encode zstd gzip
	reverse_proxy 127.0.0.1:${PORT:-8080} {
		flush_interval -1
		stream_timeout 24h
	}
	request_body {
		max_size 320MB
	}
	header {
		Strict-Transport-Security "max-age=31536000"
		-Server
	}
}
SITE
else
  if command -v ufw >/dev/null 2>&1 && ufw status | grep -q active; then
    ufw allow 80/tcp >/dev/null; ufw allow 443/tcp >/dev/null; ufw allow 443/udp >/dev/null
  fi
fi

echo "• Starting (first build takes a minute or two)"
docker compose up -d --build

if [[ -n "$BEHIND" ]]; then
  CADDY="$(docker ps --filter volume=/etc/caddy/sites --format '{{.Names}}' | head -1)"
  if [[ -z "$CADDY" ]]; then
    echo "! No media server Caddy with the extra-sites folder is running." >&2
    echo "  Update the media server first (its docker-compose.yml mounts /etc/partyrtc/caddy-sites), then run this again." >&2
    exit 1
  fi
  docker exec "$CADDY" caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile
fi

echo "• Waiting for https://$DOMAIN"
ok=""
for _ in $(seq 1 60); do
  if curl -fsS "https://$DOMAIN/healthz" >/dev/null 2>&1; then ok=1; break; fi
  sleep 3
done
[[ -n "$ok" ]] || echo "! https://$DOMAIN does not answer yet: check DNS (A record to this machine) and 'docker compose logs'." >&2

CODE="$(docker compose logs fleet 2>/dev/null | grep -o 'setup code to create the owner: [A-Za-z0-9_-]*' | tail -1 | awk '{print $NF}')"
echo
echo "PartyRTC Cloud: https://$DOMAIN"
if [[ -n "$CODE" ]]; then
  echo "Create the owner account there with this one-time setup code: $CODE"
fi
echo
echo "BACK UP .env (MASTER_KEY) and the fleet-data volume. Without MASTER_KEY the database cannot be read."
