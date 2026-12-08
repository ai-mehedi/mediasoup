#!/usr/bin/env bash
# One-time setup on a fresh Ubuntu/Debian server. Safe to run again (keeps existing secrets).
#
#   git clone https://github.com/ai-mehedi/mediasoup.git && cd mediasoup
#   sudo ./deploy/setup.sh rtc.example.com you@example.com
#
# Before running: point the domain's DNS A record at this server's public IP.
set -euo pipefail

cd "$(dirname "$0")/.."
ROOT="$(pwd)"
ENV_FILE="$ROOT/.env"

say()  { printf '\n\033[1;34m==>\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33m[!]\033[0m %s\n' "$*"; }
die()  { printf '\033[1;31m[x]\033[0m %s\n' "$*"; exit 1; }

[ "$(id -u)" -eq 0 ] || die "Run with sudo: sudo ./deploy/setup.sh <domain> <email>"

# ── existing values (re-runs keep secrets) ────────────────────
get() { [ -f "$ENV_FILE" ] && grep -E "^$1=" "$ENV_FILE" | tail -1 | cut -d= -f2- || true; }

DOMAIN="${1:-$(get DOMAIN)}"
ACME_EMAIL="${2:-$(get ACME_EMAIL)}"
[ -n "$DOMAIN" ] || read -rp "Domain for this server (e.g. rtc.example.com): " DOMAIN
[ -n "$ACME_EMAIL" ] || read -rp "Email for Let's Encrypt notices: " ACME_EMAIL
[ -n "$DOMAIN" ] && [ -n "$ACME_EMAIL" ] || die "Domain and email are required."

# ── Docker ────────────────────────────────────────────────────
if ! command -v docker >/dev/null || ! docker compose version >/dev/null 2>&1; then
  say "Installing Docker"
  curl -fsSL https://get.docker.com | sh
fi

# ── IP addresses ──────────────────────────────────────────────
say "Detecting IP addresses"
PUBLIC_IP="$(get ANNOUNCED_ADDRESS)"
[ -n "$PUBLIC_IP" ] || PUBLIC_IP="$(curl -4 -fsS --max-time 5 https://api.ipify.org || curl -4 -fsS --max-time 5 https://ifconfig.me || true)"
[ -n "$PUBLIC_IP" ] || read -rp "Could not detect the public IP. Enter it: " PUBLIC_IP
PRIVATE_IP="$(ip -4 route get 1.1.1.1 2>/dev/null | awk '{for(i=1;i<=NF;i++) if($i=="src") print $(i+1)}' | head -1)"
if [ -n "$PRIVATE_IP" ] && [ "$PRIVATE_IP" != "$PUBLIC_IP" ]; then
  TURN_EXTERNAL_IP="$PUBLIC_IP/$PRIVATE_IP"   # cloud NAT (AWS, GCP, Azure…)
  echo "public $PUBLIC_IP, private $PRIVATE_IP (NAT)"
else
  TURN_EXTERNAL_IP="$PUBLIC_IP"
  echo "public $PUBLIC_IP"
fi

DNS_IP="$(getent ahostsv4 "$DOMAIN" | awk 'NR==1{print $1}' || true)"
if [ "$DNS_IP" != "$PUBLIC_IP" ]; then
  warn "$DOMAIN resolves to '${DNS_IP:-nothing}', not $PUBLIC_IP."
  warn "Add a DNS A record  $DOMAIN -> $PUBLIC_IP  (Cloudflare: DNS only / grey cloud, NOT proxied)."
  read -rp "Continue anyway? HTTPS will fail until DNS is right. [y/N] " ok
  [ "${ok:-n}" = "y" ] || exit 1
fi

# ── secrets ───────────────────────────────────────────────────
rand() { openssl rand -hex "$1"; }
JWT_SECRET="$(get JWT_SECRET)";         JWT_SECRET="${JWT_SECRET:-$(rand 32)}"
API_KEY="$(get API_KEY)";               API_KEY="${API_KEY:-$(rand 24)}"
ADMIN_PASSWORD="$(get ADMIN_PASSWORD)"; ADMIN_PASSWORD="${ADMIN_PASSWORD:-$(rand 10)}"
TURN_SECRET="$(get TURN_SECRET)";       TURN_SECRET="${TURN_SECRET:-$(rand 32)}"
WEBHOOK_URL="$(get WEBHOOK_URL)";       WEBHOOK_SECRET="$(get WEBHOOK_SECRET)"
CORES="$(nproc)"
NUM_WORKERS="$(get NUM_WORKERS)";       NUM_WORKERS="${NUM_WORKERS:-$CORES}"

# Media ports: RTC_PORT .. RTC_PORT+NUM_WORKERS-1 (UDP and TCP) must be free.
# Stop our own server first so a re-run does not see its ports as busy.
docker compose stop partyrtc >/dev/null 2>&1 || true
ports_free() {
  local p
  for p in $(seq "$1" $(($1 + NUM_WORKERS - 1))); do
    ss -Hltun "sport = :$p" | grep -q . && return 1
  done
  return 0
}
RTC_PORT="$(get RTC_PORT)"; RTC_PORT="${RTC_PORT:-40000}"
if ! ports_free "$RTC_PORT"; then
  warn "Ports $RTC_PORT-$((RTC_PORT + NUM_WORKERS - 1)) are used by another program:"
  ss -ltunp | awk -v a="$RTC_PORT" -v b="$((RTC_PORT + NUM_WORKERS - 1))" '{n=split($5,x,":"); p=x[n]+0; if (p>=a && p<=b) print "    " $0}'
  for try in 41000 42000 43000 44000 45000 46000 47000 48000 50000 51000; do
    if ports_free "$try"; then RTC_PORT=$try; break; fi
  done
  ports_free "$RTC_PORT" || die "No free media port range found. Set RTC_PORT in .env by hand."
  echo "using media ports $RTC_PORT-$((RTC_PORT + NUM_WORKERS - 1)) instead"
fi

say "Writing .env"
[ -f "$ENV_FILE" ] && cp "$ENV_FILE" "$ENV_FILE.bak"
cat > "$ENV_FILE" <<EOF
# Written by deploy/setup.sh on $(date -u +%F). Edit and run: docker compose up -d
DOMAIN=$DOMAIN
ACME_EMAIL=$ACME_EMAIL

# Shared with your app backend: it signs join tokens with this (HS256).
JWT_SECRET=$JWT_SECRET
# REST API key (x-api-key header) for your backend.
API_KEY=$API_KEY
# Dashboard login: https://$DOMAIN/dashboard/
ADMIN_PASSWORD=$ADMIN_PASSWORD

ANNOUNCED_ADDRESS=$PUBLIC_IP
PORT=3000
RTC_PORT=$RTC_PORT
NUM_WORKERS=$NUM_WORKERS
CORS_ORIGIN=*
CONNECT_RATE_PER_IP=20

TURN_URLS=turn:$DOMAIN:3478?transport=udp,turn:$DOMAIN:3478?transport=tcp,turns:$DOMAIN:5349?transport=tcp
TURN_SECRET=$TURN_SECRET
TURN_RELAY_IPS=$PUBLIC_IP
TURN_EXTERNAL_IP=$TURN_EXTERNAL_IP

SEATS=9
HOST_SEAT=true
MAX_PEERS_PER_ROOM=5000
PEERS_PER_ROUTER=100
RECONNECT_GRACE_MS=20000
ALLOW_VIDEO=true
MAX_INCOMING_BITRATE=2500000

WEBHOOK_URL=$WEBHOOK_URL
WEBHOOK_SECRET=$WEBHOOK_SECRET

RETAIN_METRICS_DAYS=90
RETAIN_EVENTS_DAYS=30
RETAIN_SESSIONS_DAYS=365
LOG_LEVEL=info
EOF
chmod 600 "$ENV_FILE"

# ── kernel network tuning ─────────────────────────────────────
say "Tuning kernel UDP buffers"
cp deploy/sysctl-partyrtc.conf /etc/sysctl.d/99-partyrtc.conf
sysctl --system >/dev/null

# ── firewall ──────────────────────────────────────────────────
RTC_LAST=$((RTC_PORT + NUM_WORKERS - 1))
if command -v ufw >/dev/null && ufw status | grep -q "Status: active"; then
  say "Opening firewall ports (ufw)"
  ufw allow 22/tcp >/dev/null
  ufw allow 80/tcp >/dev/null
  ufw allow 443/tcp >/dev/null
  ufw allow 443/udp >/dev/null
  ufw allow "$RTC_PORT:$RTC_LAST/udp" >/dev/null
  ufw allow "$RTC_PORT:$RTC_LAST/tcp" >/dev/null
  ufw allow 3478 >/dev/null
  ufw allow 5349/tcp >/dev/null
  ufw allow 49160:49999/udp >/dev/null
fi

# ── start ─────────────────────────────────────────────────────
say "Building and starting (first build takes a few minutes)"
docker compose up -d --build

say "Waiting for the HTTPS certificate"
CERT="/data/caddy/certificates/acme-v02.api.letsencrypt.org-directory/$DOMAIN/$DOMAIN.crt"
got_cert=0
for _ in $(seq 1 60); do
  if docker compose exec -T caddy test -f "$CERT" 2>/dev/null; then got_cert=1; break; fi
  sleep 3
done
if [ "$got_cert" = 1 ]; then
  docker compose restart coturn >/dev/null   # load the certificate for TURN over TLS
  echo "certificate ready"
else
  warn "No certificate yet. Check: docker compose logs caddy   (DNS, ports 80/443 open?)"
fi

# coturn reads the certificate at start; Caddy renews it ~30 days before expiry.
cat > /etc/cron.d/partyrtc-coturn <<EOF
0 4 1 * * root cd $ROOT && docker compose restart coturn >/dev/null 2>&1
EOF

say "Checking"
sleep 2
if curl -fsS --max-time 10 "https://$DOMAIN/health" >/dev/null; then
  echo "https://$DOMAIN/health OK"
else
  warn "https://$DOMAIN/health not reachable yet. See: docker compose logs"
fi

cat <<EOF

────────────────────────────────────────────────────────────
 Done.

 Dashboard   https://$DOMAIN/dashboard/
 Password    $ADMIN_PASSWORD
 App SDK     serverUrl: 'https://$DOMAIN'
 Backend     JWT_SECRET and API_KEY are in $ENV_FILE

 Cloud firewall / security group must allow (inbound):
   TCP 80, 443          UDP 443
   UDP+TCP $RTC_PORT-$RTC_LAST     (media)
   UDP+TCP 3478, TCP 5349, UDP 49160-49999   (TURN)

 Logs:     docker compose logs -f partyrtc
 Update:   git pull && docker compose up -d --build
────────────────────────────────────────────────────────────
EOF
