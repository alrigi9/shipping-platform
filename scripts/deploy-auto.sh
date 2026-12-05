#!/usr/bin/env bash
# ============================================================
# Auto-deploy — run by scripts/webhook.js after a verified
# GitHub push to main (HMAC-SHA256 signature checked there).
#
# Steps: git pull → npm ci → syntax check → pm2 restart → health check.
#
# SAFETY — this script NEVER deletes or overwrites:
#   .env            (Torod/Moyasar/Tap keys + webhook secret)
#   data/app.db     (SQLite: shipments, settings, admin auth, keys)
# Both files are gitignored, so `git pull` cannot touch them either.
# If either file is missing after the pull, the deploy ABORTS.
# ============================================================
set -u
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT" || exit 1

log() { printf '[%s] %s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$*"; }
fail() { log "FAIL: $*"; exit 1; }

log "Auto-deploy started (repo: $ROOT)"

# --- Guard: record protected files BEFORE the pull -----------------------
ENV_BEFORE=0; DB_BEFORE=0
[ -f .env ] && ENV_BEFORE=1
[ -f data/app.db ] && DB_BEFORE=1
[ "$ENV_BEFORE" = 1 ] || log "WARNING: .env is missing before pull (first install? make sure it exists)"
[ "$DB_BEFORE" = 1 ] || log "WARNING: data/app.db is missing before pull (app may not have started yet)"

# --- 1. Pull latest main -------------------------------------------------
git pull --ff-only || fail "git pull failed — the server has local modifications. Commit and push them to GitHub first (see README: النشر التلقائي), then push again."

# --- Guard: protected files must still exist AFTER the pull --------------
[ -f .env ] || fail ".env disappeared after git pull — aborting deploy, app left as-is"
[ -f data/app.db ] || fail "data/app.db disappeared after git pull — aborting deploy, app left as-is"
log "Guard OK: .env and data/app.db are intact"

# --- 2. Install dependencies ---------------------------------------------
if ! npm ci --omit=dev; then
  log "npm ci failed — falling back to npm install"
  npm install || fail "npm install failed"
fi

# --- 3. Syntax check ------------------------------------------------------
# Prefer `npm run check` when the project defines it, else node --check.
if node -e "const s=require('./package.json').scripts||{}; process.exit(s.check ? 0 : 1)" 2>/dev/null; then
  npm run check || fail "npm run check failed"
else
  for f in server/*.js scripts/*.js; do
    [ -f "$f" ] || continue
    node --check "$f" || fail "syntax check failed: $f"
  done
fi
log "Syntax check OK"

# --- 4. Restart the app ----------------------------------------------------
pm2 restart shipping-platform || pm2 start ecosystem.config.js || fail "pm2 restart/start failed"
log "PM2 restart issued"

# --- 5. Health check --------------------------------------------------------
sleep 3
APP_PORT="${PORT:-3000}"
if curl -fsS -m 10 "http://127.0.0.1:${APP_PORT}/api/health"; then
  echo
  log "Health check: PASS"
else
  fail "Health check: FAIL — app did not answer /api/health (run: pm2 logs shipping-platform)"
fi

log "Auto-deploy finished OK"
