#!/bin/bash
# Provision a fresh Ubuntu box (26.04 preferred) as a Neuron super-node relay (archive + attester).
# Installs Node 26, pm2 + pm2-logrotate, raises the fd limit, clones/updates the
# repo, runs `npm ci`, installs coturn (STUN + TURN on 3478) and Caddy (TLS on
# 443 for <dashed-ip>.nip.io, Let's Encrypt, auto-renewed) and starts the relay.
#
# Run ON the box (as root, or a sudoer):
#   curl -fsSL https://raw.githubusercontent.com/GratitudeTokenWorld/neuron-web/main/scripts/setup-relay-box.sh | sudo bash
# or copy it over:
#   scp -i ~/.ssh/neuron-ops scripts/setup-relay-box.sh ubuntu@<IP>:/tmp/ && ssh -i ~/.ssh/neuron-ops ubuntu@<IP> "sudo bash /tmp/setup-relay-box.sh"
#
# It clones GitHub `origin` unless ~/neuron-web already exists, in which case it
# pulls that clone's own origin. To ship a commit GitHub does not have, clone a
# git bundle to ~/neuron-web first (docs/CLOUD.md → Rebuild checklist); the
# bundle must then still be at its path whenever this script is re-run.
#
# Env: RELAY_USER (default ubuntu) · SETUP_TURN=0 skips coturn · PUBLIC_IP sets
# coturn's external-ip and the default TLS hostname (default: the box's outbound
# IPv4 — right on the `public` network, wrong behind NAT) · SETUP_TLS=0 skips
# Caddy · TLS_HOST overrides the hostname (default <a-b-c-d>.nip.io; sslip.io
# works too, but some ISP resolvers redirect all of sslip.io — CLOUD.md).
# Ports 80 (ACME HTTP-01) and 443 must be open in the cloud firewall first, or
# the certificate is never issued.
#
# After ALL boxes run this, federate them (each lists every OTHER box — three
# boxes, so two entries each; docs/CLOUD.md → Building or rebuilding a relay):
#   ssh box1:  sed -i '/^export PEER_RELAYS=/d' ~/.relay-env; echo 'export PEER_RELAYS=/ip4/<IP2>/tcp/9091/p2p/<peerId2>,/ip4/<IP3>/tcp/9091/p2p/<peerId3>' >> ~/.relay-env
#   ssh box2:  likewise naming box1 + box3;  ssh box3: naming box1 + box2
#   on each :  cd ~/neuron-web && set -a && . ~/.relay-env && set +a && pm2 restart neuron-relay --update-env && pm2 save
# (peerIds: curl https://<a-b-c-d>.nip.io/relay-info). Replace the PEER_RELAYS
# line only — never `>` the file: this script keeps TLS_HOST there too.
#
# Idempotent: safe to re-run. The relay runs as RELAY_USER under pm2;
# identity/state lives in ~/neuron-web/.relay-data/ and is generated on first
# start — nothing is backed up or restored, a rebuilt box is a new identity.
set -euo pipefail

RELAY_USER="${RELAY_USER:-ubuntu}"
RELAY_HOME="$(getent passwd "$RELAY_USER" | cut -d: -f6)"
REPO_DIR="$RELAY_HOME/neuron-web"

export DEBIAN_FRONTEND=noninteractive
# A fresh box runs unattended-upgrades on first boot: wait for its dpkg lock
# instead of failing (exit 100 on 2026-10-17; a first-boot run took >10 min).
APT="apt-get -o DPkg::Lock::Timeout=1800"
$APT update
$APT install -y git curl ca-certificates

# Node 26 = newest release line (LTS from Oct 2026). Rule: newest patched Node,
# 0 high/critical vulns on the boxes. NOT 25 (odd line, EOL mid-2026, unpatched).
# libp2p v3 / tsx need >=20, so 24 LTS is the fallback if 26 ever misbehaves.
if ! command -v node >/dev/null || [ "$(node -v | cut -c2-3)" -lt 26 ]; then
  curl -fsSL https://deb.nodesource.com/setup_26.x | bash -
  $APT install -y nodejs
  npm install -g pm2   # global modules don't survive the nodejs package swap
fi
npm install -g pm2

# file-descriptor headroom for libp2p (SUPERNODE.md → Operational hardening #3)
grep -q "nofile  65535" /etc/security/limits.conf || cat >> /etc/security/limits.conf <<EOF
$RELAY_USER  soft  nofile  65535
$RELAY_USER  hard  nofile  65535
EOF

# clone / update + install as the relay user.
# checkout -- package-lock.json first: a locally-rewritten lockfile silently
# aborts `git pull` (bit us 2026-08-09); `npm ci` instead of `npm install` so the
# lockfile is never rewritten on the box (exact reproducible tree, prunes removed deps).
if [ ! -d "$REPO_DIR/.git" ]; then
  sudo -u "$RELAY_USER" -H git clone https://github.com/GratitudeTokenWorld/neuron-web.git "$REPO_DIR"
else
  sudo -u "$RELAY_USER" -H git -C "$REPO_DIR" checkout -- package-lock.json 2>/dev/null || true
  # A bundle-cloned box's origin is /tmp/<bundle>, gone after a reboot: keep
  # the code already there rather than abort the whole re-run.
  sudo -u "$RELAY_USER" -H git -C "$REPO_DIR" pull --ff-only || echo "WARN: git pull failed (bundle origin gone?) — keeping the current checkout"
fi
cd "$REPO_DIR"
sudo -u "$RELAY_USER" -H npm ci

# relay env: PEER_RELAYS is added to ~/.relay-env AFTER all boxes exist
# (needs the other boxes' peerIds). Sourced by .profile for interactive logins,
# and explicitly below before pm2 starts.
sudo -u "$RELAY_USER" -H bash -c "touch $RELAY_HOME/.relay-env"
sudo -u "$RELAY_USER" -H grep -q '.relay-env' "$RELAY_HOME/.profile" || \
  sudo -u "$RELAY_USER" -H bash -c "echo '[ -f ~/.relay-env ] && . ~/.relay-env' >> $RELAY_HOME/.profile"

PUBLIC_IP="${PUBLIC_IP:-$(ip -4 route get 1.1.1.1 | awk '{for(i=1;i<=NF;i++) if($i=="src") print $(i+1)}')}"

# TURN/STUN (coturn) on 3478 — clients' only path across symmetric NAT, and
# their STUN fallback (docs/CLOUD.md → TURN). SETUP_TURN=0 skips it. The secret
# is kept if present, so re-running never invalidates issued credentials.
if [ "${SETUP_TURN:-1}" = "1" ]; then
  $APT install -y coturn
  SECRET_FILE="$REPO_DIR/.relay-data/.relay-turn-secret"
  sudo -u "$RELAY_USER" -H mkdir -p "$REPO_DIR/.relay-data"
  [ -s "$SECRET_FILE" ] || sudo -u "$RELAY_USER" -H bash -c "umask 077; openssl rand -hex 32 > $SECRET_FILE"
  cat > /etc/turnserver.conf <<EOF
use-auth-secret
static-auth-secret=$(cat "$SECRET_FILE")
realm=neuron
listening-port=3478
min-port=49160
max-port=49200
external-ip=$PUBLIC_IP
no-tls
no-dtls
no-cli
EOF
  chmod 640 /etc/turnserver.conf; chown root:turnserver /etc/turnserver.conf 2>/dev/null || true
  sed -i 's/^#*TURNSERVER_ENABLED=.*/TURNSERVER_ENABLED=1/' /etc/default/coturn 2>/dev/null || true
  systemctl enable coturn; systemctl restart coturn
fi

# TLS (Caddy, official apt repo) — what lets an https page reach this relay at
# all (mixed content blocks ws:// and http:// from one). One port, one hostname:
#   https://<host>/…        → the HTTP API on PORT+2 (incl. the /smoke-hub WebSocket)
#   wss://<host>/relay-ws   → libp2p WebSocket on PORT, dialled by browsers as
#                             /dns4/<host>/tcp/443/wss/http-path/relay-ws/p2p/<peerId>
# Caddy obtains and renews the certificate itself (Let's Encrypt, ZeroSSL as
# fallback). It overwrites X-Forwarded-For with the client address, which is
# what relay/rate-limit.ts → getClientIp trusts from loopback. The relay learns
# its hostname from TLS_HOST in ~/.relay-env (announced in /relay-info and to
# libp2p peers). Everything is proxied, never a per-route allowlist: a missing
# route is a silent 404 that clients read as "this relay does not have it".
if [ "${SETUP_TLS:-1}" = "1" ]; then
  TLS_HOST="${TLS_HOST:-$(echo "$PUBLIC_IP" | tr . -).nip.io}"
  if ! command -v caddy >/dev/null; then
    $APT install -y gpg
    curl -1sLf https://dl.cloudsmith.io/public/caddy/stable/gpg.key | gpg --dearmor --yes -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
    curl -1sLf https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt > /etc/apt/sources.list.d/caddy-stable.list
    chmod o+r /usr/share/keyrings/caddy-stable-archive-keyring.gpg /etc/apt/sources.list.d/caddy-stable.list
    $APT update
    $APT install -y caddy
  fi
  cat > /etc/caddy/Caddyfile <<EOF
# Written by scripts/setup-relay-box.sh — re-running it overwrites this file.
# No HTTP/3: UDP 443 is not open in the security group, so advertising it
# (Alt-Svc) would only send browsers to a dead port first.
{
	servers {
		protocols h1 h2
	}
}
$TLS_HOST {
	handle_path /relay-ws* {
		reverse_proxy 127.0.0.1:9090
	}
	# The built client (testnet convenience, docs/CLOUD.md → App): a path that
	# names a file in /var/www/neuron-app is served from it; the rest is the API.
	@app file {
		root /var/www/neuron-app
		try_files {path} {path}/index.html
	}
	handle @app {
		header Cache-Control "no-cache"
		# Another site could lay our page, invisible, under its own buttons.
		# (No Cross-Origin-Opener-Policy: connect.html answers the page that opened it.)
		header Content-Security-Policy "frame-ancestors 'none'"
		header X-Frame-Options "DENY"
		header X-Content-Type-Options "nosniff"
		root * /var/www/neuron-app
		try_files {path} {path}/index.html
		file_server
	}
	handle {
		reverse_proxy 127.0.0.1:9092
	}
}
EOF
  caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile >/dev/null 2>&1 \
    || caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile   # again, to show why; set -e stops here
  systemctl enable caddy
  systemctl reload caddy 2>/dev/null || systemctl restart caddy
  sudo -u "$RELAY_USER" -H bash -c "sed -i '/^export TLS_HOST=/d' $RELAY_HOME/.relay-env; echo 'export TLS_HOST=$TLS_HOST' >> $RELAY_HOME/.relay-env"
fi

# One address may not use up the relay's door (scripts/neuron-door.nft). Its own table: whatever else filters stays as it is.
command -v nft >/dev/null || $APT install -y nftables
bash "$REPO_DIR/scripts/install-door.sh"

# start under pm2 + survive reboot (2 GB box → 1.5G leak backstop). 1500M is a
# DEFAULT only: a RELAY_MAX_MEMORY set in ~/.relay-env wins. The `\$` keeps the
# expansion for the inner shell, which is the one that has sourced the file.
sudo -u "$RELAY_USER" -H bash -c "cd $REPO_DIR && . $RELAY_HOME/.relay-env; : \"\${RELAY_MAX_MEMORY:=1500M}\"; export RELAY_MAX_MEMORY; pm2 start relay/ecosystem.config.cjs || pm2 restart neuron-relay --update-env; pm2 save"
env PATH="$PATH" pm2 startup systemd -u "$RELAY_USER" --hp "$RELAY_HOME" | tail -1 | bash || true

# log rotation backstop (SUPERNODE.md → Operational hardening #1)
sudo -u "$RELAY_USER" -H pm2 install pm2-logrotate || true
sudo -u "$RELAY_USER" -H pm2 set pm2-logrotate:max_size 50M
sudo -u "$RELAY_USER" -H pm2 set pm2-logrotate:retain 10
sudo -u "$RELAY_USER" -H pm2 set pm2-logrotate:compress true

echo "── relay up ──"
sleep 3
curl -s http://localhost:9092/relay-info || true
echo
[ "${SETUP_TLS:-1}" = "1" ] && echo "TLS: https://$TLS_HOST/relay-info (the first certificate can take a minute; journalctl -u caddy)"
echo "peerId + multiaddrs above. Cloud firewall: 80+443/tcp (TLS), 9090-9092/tcp (+22), and for TURN 3478/tcp+udp plus 49160-49200/udp (docs/CLOUD.md → TURN)."
