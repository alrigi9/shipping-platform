#!/usr/bin/env bash
# ============================================================
# Shipping platform — idempotent deploy script for Ubuntu 24.04
# Run as user `hesham` on the VPS. Steps that need sudo are marked [sudo].
# Usage:
#   1. git clone <your-repo-url> ~/shipping-platform   (or upload the files)
#   2. cd ~/shipping-platform
#   3. cp .env.example .env   # then edit .env with YOUR keys
#   4. bash deploy.sh
#   5. sudo bash deploy.sh --nginx yourdomain.com   # optional: nginx + HTTPS
# The script is safe to run again — it will update, reinstall and restart.
# ============================================================
set -euo pipefail
APP_DIR="$(cd "$(dirname "$0")" && pwd)"
DOMAIN="${2:-}"
MODE="${1:-}"

echo "== [1/6] System packages [sudo] =="
sudo apt-get update -y
sudo apt-get install -y curl git build-essential python3 nginx certbot python3-certbot-nginx

echo "== [2/6] Node.js 22 LTS (NodeSource) [sudo] =="
if ! command -v node >/dev/null 2>&1 || ! node --version | grep -q '^v22'; then
  curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
  sudo apt-get install -y nodejs
fi
node --version
npm --version

echo "== [3/6] PM2 (process manager) [sudo for global install] =="
if ! command -v pm2 >/dev/null 2>&1; then
  sudo npm install -g pm2
fi

echo "== [4/6] App dependencies =="
cd "$APP_DIR"
if [ ! -f .env ]; then
  echo "!! No .env found — copying .env.example. EDIT .env with your real keys before going live."
  cp .env.example .env
fi
mkdir -p data logs
npm ci --omit=dev 2>/dev/null || npm install --omit=dev

echo "== [5/6] Start / restart with PM2 =="
pm2 startOrReload ecosystem.config.js --update-env
pm2 save
echo "== Make PM2 start on boot [sudo] =="
sudo env PATH="$PATH:/usr/bin" pm2 startup systemd -u "$USER" --hp "$HOME" || true
pm2 save

if [ "$MODE" = "--nginx" ] && [ -n "$DOMAIN" ]; then
  echo "== [6/6] Nginx + HTTPS for $DOMAIN [sudo] =="
  sudo cp nginx.conf.example /etc/nginx/sites-available/shipping-platform
  sudo sed -i "s/yourdomain.com/$DOMAIN/g" /etc/nginx/sites-available/shipping-platform
  sudo ln -sf /etc/nginx/sites-available/shipping-platform /etc/nginx/sites-enabled/shipping-platform
  sudo nginx -t
  sudo systemctl reload nginx
  sudo certbot --nginx -d "$DOMAIN" --non-interactive --agree-tos --register-unsafely-without-email || \
    echo "!! certbot failed — check that $DOMAIN points to this server's IP, then run: sudo certbot --nginx -d $DOMAIN"
  echo "Done: https://$DOMAIN"
else
  echo "== [6/6] Skipped nginx/HTTPS (run: sudo bash deploy.sh --nginx yourdomain.com) =="
  echo "App should be reachable on http://$(hostname -I | awk '{print $1}'):3000"
fi

pm2 status
echo "Deploy complete."
