#!/usr/bin/env bash
# One-time setup of the PartyRTC Cloud panel on Ubuntu 22.04 / 24.04.
#   sudo ./deploy/setup.sh cloud.example.com you@example.com [/path/to/mediasoup-server]
# Installs Docker if missing, writes .env with a new MASTER_KEY, opens 80/443 in ufw,
# starts the panel and prints the one-time setup code for the owner account.
set -euo pipefail
cd "$(dirname "$0")/.."

DOMAIN="${1:-}"
EMAIL="${2:-}"
SOURCE="${3:-}"
if [[ -z "$DOMAIN" || -z "$EMAIL" ]]; then
  echo "Usage: sudo $0 <panel domain> <email for Let's Encrypt> [media server code folder]" >&2
  exit 1
fi
if [[ $EUID -ne 0 ]]; then echo "Run with sudo" >&2; exit 1; fi

if ! command -v docker >/dev/null 2>&1; then
  echo "• Installing Docker"
  curl -fsSL https://get.docker.com | sh
fi

if [[ -f .env ]]; then
  echo "• .env exists: keeping MASTER_KEY, updating DOMAIN / ACME_EMAIL"
  sed -i "s|^DOMAIN=.*|DOMAIN=$DOMAIN|; s|^ACME_EMAIL=.*|ACME_EMAIL=$EMAIL|" .env
else
  echo "• Writing .env"
  umask 077
  cat > .env <<ENV
DOMAIN=$DOMAIN
ACME_EMAIL=$EMAIL
MASTER_KEY=$(openssl rand -hex 32)
ENV
fi
if [[ -n "$SOURCE" ]]; then
  SOURCE="$(cd "$SOURCE" && pwd)"
  grep -q '^SOURCE_DIR=' .env && sed -i "s|^SOURCE_DIR=.*|SOURCE_DIR=$SOURCE|" .env || echo "SOURCE_DIR=$SOURCE" >> .env
  grep -q '^SOURCE_DIR_IN_CONTAINER=' .env || echo "SOURCE_DIR_IN_CONTAINER=/source" >> .env
fi
chmod 600 .env

if command -v ufw >/dev/null 2>&1 && ufw status | grep -q active; then
  ufw allow 80/tcp >/dev/null; ufw allow 443/tcp >/dev/null; ufw allow 443/udp >/dev/null
fi

echo "• Starting (first build takes a minute or two)"
docker compose up -d --build

echo "• Waiting for https://$DOMAIN"
for _ in $(seq 1 60); do
  if curl -fsS "https://$DOMAIN/healthz" >/dev/null 2>&1; then break; fi
  sleep 3
done

CODE="$(docker compose logs fleet 2>/dev/null | grep -o 'setup code to create the owner: [A-Za-z0-9_-]*' | tail -1 | awk '{print $NF}')"
echo
echo "PartyRTC Cloud is running: https://$DOMAIN"
if [[ -n "$CODE" ]]; then
  echo "Create the owner account there with this one-time setup code: $CODE"
fi
echo
echo "BACK UP .env (MASTER_KEY) and the fleet-data volume. Without MASTER_KEY the database cannot be read."
