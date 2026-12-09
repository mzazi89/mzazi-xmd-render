#!/usr/bin/env bash
# MZAZI XMD — one-shot installer for a free, always-on Linux box.
#
# Written for Oracle Cloud "Always Free" (Ampere A1, Ubuntu 22.04/24.04), and it
# also runs unchanged on any Debian/Ubuntu VPS, on a home Raspberry Pi, or inside
# Termux via `proot-distro login ubuntu`.
#
#   bash deploy/install.sh
#
# Re-running it is safe: it pulls, reinstalls, and restarts. It never touches
# /etc/mzazi-xmd.env once that file exists, so your credentials survive an update.

set -euo pipefail

REPO_URL="${REPO_URL:-https://github.com/mzazi89/mzazi-xmd-render.git}"
APP_DIR="${APP_DIR:-/opt/mzazi-xmd}"
APP_USER="${APP_USER:-mzazi}"
ENV_FILE="/etc/mzazi-xmd.env"
SERVICE="mzazi-xmd"
NODE_MAJOR=22

say() { printf '\n\033[1;32m==> %s\033[0m\n' "$*"; }
die() { printf '\n\033[1;31m!!  %s\033[0m\n' "$*" >&2; exit 1; }

# Oracle's Ubuntu images ship an iptables ruleset that REJECTs everything except
# 22, on top of the cloud Security List. Opening the port in the console alone
# still leaves the panel unreachable — this is the single most common reason a
# fresh Oracle instance "has no web server". Prepend an ACCEPT so it is evaluated
# before the reject, then persist it across reboots.
open_port() {
  local port="$1"
  if command -v ufw >/dev/null 2>&1 && ufw status 2>/dev/null | grep -q 'Status: active'; then
    ufw allow "${port}/tcp" >/dev/null 2>&1 && echo "ufw: allowed ${port}/tcp"
  fi
  if command -v iptables >/dev/null 2>&1; then
    iptables -C INPUT -p tcp --dport "${port}" -j ACCEPT 2>/dev/null \
      || iptables -I INPUT -p tcp --dport "${port}" -j ACCEPT
    echo "iptables: allowed ${port}/tcp"
    if [ -d /etc/iptables ]; then
      if command -v netfilter-persistent >/dev/null 2>&1; then
        netfilter-persistent save >/dev/null 2>&1 && echo "iptables: rules persisted"
      elif command -v iptables-save >/dev/null 2>&1; then
        iptables-save > /etc/iptables/rules.v4 && echo "iptables: rules persisted"
      fi
    fi
  fi
}

[ "$(id -u)" -eq 0 ] || die "run as root: sudo bash deploy/install.sh"

say "1/7  system packages (ffmpeg is required by the audio/voice commands)"
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq \
  curl ca-certificates git ffmpeg python3 build-essential pkg-config \
  libcairo2-dev libpango1.0-dev libjpeg-dev libgif-dev librsvg2-dev >/dev/null

say "2/7  Node ${NODE_MAJOR}"
if ! command -v node >/dev/null || [ "$(node -p 'process.versions.node.split(".")[0]')" != "$NODE_MAJOR" ]; then
  curl -fsSL "https://deb.nodesource.com/setup_${NODE_MAJOR}.x" | bash - >/dev/null
  apt-get install -y -qq nodejs >/dev/null
fi
node -v

say "3/7  service user ${APP_USER}"
id -u "$APP_USER" >/dev/null 2>&1 || useradd --system --create-home --shell /bin/bash "$APP_USER"

say "4/7  code into ${APP_DIR}"
if [ -d "$APP_DIR/.git" ]; then
  git -C "$APP_DIR" fetch --depth 1 origin main
  git -C "$APP_DIR" reset --hard origin/main
else
  mkdir -p "$APP_DIR"
  git clone --depth 1 "$REPO_URL" "$APP_DIR"
fi
chown -R "$APP_USER":"$APP_USER" "$APP_DIR"

say "5/7  dependencies"
sudo -u "$APP_USER" bash -lc "cd '$APP_DIR' && npm ci --no-audit --no-fund && npx prisma generate"
# yt-dlp is fetched on demand by lib/connection/ytdlp.js; nothing to install here.

say "6/7  environment"
if [ ! -f "$ENV_FILE" ]; then
  install -m 600 -o root -g root "$APP_DIR/deploy/env.example" "$ENV_FILE"
  say "edit $ENV_FILE and fill DATABASE_URL / DIRECT_URL / DIAG_TOKEN, then: systemctl restart $SERVICE"
else
  echo "keeping existing $ENV_FILE"
fi
chmod 600 "$ENV_FILE"

say "7/7  systemd unit"
install -m 644 "$APP_DIR/deploy/${SERVICE}.service" "/etc/systemd/system/${SERVICE}.service"
systemctl daemon-reload
systemctl enable "$SERVICE" >/dev/null
systemctl restart "$SERVICE"

say "opening port 3000 on the box (the cloud firewall is separate)"
open_port 3000

sleep 3
systemctl --no-pager --lines=15 status "$SERVICE" || true

IP="$(curl -fsS --max-time 5 https://api.ipify.org || echo '<server-ip>')"
cat <<EOF

  Panel:  http://${IP}:3000
  Health: http://${IP}:3000/health
  Logs:   journalctl -u ${SERVICE} -f

  Still required: open TCP 3000 in the cloud firewall.
  Oracle: VCN -> Security List -> Add Ingress Rule -> 0.0.0.0/0, TCP, 3000.
  (The box itself has been opened for you above.)
EOF
