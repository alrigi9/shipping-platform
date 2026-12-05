#!/usr/bin/env bash
# Installed by the administrator; repository updates cannot replace this script.
set -Eeuo pipefail
umask 077
[[ $EUID == 0 ]] || { echo 'Run through the restricted deployment account.' >&2; exit 77; }
[[ $# == 1 && $1 =~ ^[a-f0-9]{40}$ ]] || { echo 'Expected one full commit SHA.' >&2; exit 64; }
revision=$1
# Tests can select a separate root-owned configuration. sudo strips this variable.
source "${SHIPPING_DEPLOY_CONFIG:-/etc/shipping-platform/deploy.conf}"
: "${REPOSITORY_URL:?}" "${STATE_DIR:?}" "${SHARED_DIR:?}" "${COMPOSE_FILE:?}" "${HEALTH_URL:?}" "${CHECK_SCRIPT:?}" "${IMAGE_PREFIX:?}"
install -d -m 700 "$STATE_DIR" "$STATE_DIR/releases" "$STATE_DIR/backups"
exec 9>"$STATE_DIR/deploy.lock"
flock -w 900 9
mirror="$STATE_DIR/repository.git"
if [[ ! -d $mirror ]]; then git clone --bare "$REPOSITORY_URL" "$mirror"; fi
git --git-dir="$mirror" fetch origin '+refs/heads/main:refs/heads/main'
latest=$(git --git-dir="$mirror" rev-parse refs/heads/main)
if [[ $revision != "$latest" ]]; then
  echo "Skipping superseded commit $revision; main is $latest."
  exit 0
fi
database_file=${DATABASE_FILE:-app.db}
[[ $database_file =~ ^[a-zA-Z0-9_-]+\.db$ ]] || { echo "Invalid database filename" >&2; exit 1; }
[[ -f $SHARED_DIR/.env && -f $SHARED_DIR/data/$database_file ]] || { echo 'Existing environment/database missing; refusing to initialize over production.' >&2; exit 1; }
current="$STATE_DIR/current.env"
[[ -f $current ]] || { echo 'Administrator must initialize current.env from the running image.' >&2; exit 1; }
release=$(mktemp -d "$STATE_DIR/releases/$revision.XXXXXX")
git --git-dir="$mirror" archive "$revision" | tar -x -C "$release"
image="$IMAGE_PREFIX:$revision"
docker build --label "org.opencontainers.image.revision=$revision" -t "$image" "$release"
bash "$CHECK_SCRIPT" "$image" "$release"
# Recheck after the build so an older run never replaces a newer push.
git --git-dir="$mirror" fetch origin '+refs/heads/main:refs/heads/main'
[[ $(git --git-dir="$mirror" rev-parse refs/heads/main) == "$revision" ]] || { echo 'main advanced during checks; skipping deployment.'; exit 0; }

backup="$STATE_DIR/backups/$(date -u +%Y%m%dT%H%M%S)-$revision"
mkdir -m 700 "$backup"
# SQLite online backup includes committed WAL data while the current app runs.
python3 - "$SHARED_DIR" "$backup" "$database_file" <<'PY'
import os, pathlib, shutil, sqlite3, sys
shared, backup = map(pathlib.Path, sys.argv[1:3])
database_file = sys.argv[3]
with sqlite3.connect(f'file:{shared}/data/{database_file}?mode=ro', uri=True) as src:
    with sqlite3.connect(backup/database_file) as dest:
        src.backup(dest)
        assert dest.execute('PRAGMA integrity_check').fetchone()[0] == 'ok'
shutil.copyfile(shared/'.env', backup/'.env')
for name in (database_file, '.env'): os.chmod(backup/name, 0o600)
PY
previous="$backup/previous.env"
cp "$current" "$previous"
# Run database initialization against a copy first; never migrate the backup.
preflight=$(mktemp -d "$STATE_DIR/preflight.XXXXXX")
chown 1001:1001 "$preflight"
install -o 1001 -g 1001 -m 600 "$backup/$database_file" "$preflight/app.db"
docker run --rm --network none --read-only --tmpfs /tmp \
  --cap-drop ALL --security-opt no-new-privileges:true \
  --env-file "$SHARED_DIR/.env" -e DB_PATH=/app/data/app.db \
  -v /etc/shipping-platform/secrets:/run/secrets:ro \
  -v "$preflight:/app/data" "$image" node -e \
  'require("./server/app"); const {db}=require("./server/db"); if(db.pragma("integrity_check",{simple:true})!=="ok") process.exit(1); db.close();'
rm -rf -- "$preflight"
switched=0
rollback() {
  code=${1:-$?}
  trap - ERR INT TERM
  if [[ $switched == 1 ]]; then
    echo 'New release failed; restoring previous application image (keeping current data).' >&2
    cp "$previous" "$current.tmp"
    mv "$current.tmp" "$current"
    docker compose --env-file "$current" -f "$COMPOSE_FILE" up -d --wait --wait-timeout 90 || echo 'CRITICAL: previous image failed to restart.' >&2
  fi
  exit "${code:-1}"
}
trap rollback ERR
trap 'rollback 130' INT
trap 'rollback 143' TERM
printf 'SHIPPING_IMAGE=%s\nSHIPPING_REVISION=%s\nSHIPPING_SHARED_DIR=%s\n' "$image" "$revision" "$SHARED_DIR" > "$current.next"
switched=1
mv "$current.next" "$current"
docker compose --env-file "$current" -f "$COMPOSE_FILE" up -d --wait --wait-timeout 90
# The public proxy must serve the exact new revision, not a stale container.
ok=0
for attempt in $(seq 1 12); do
  if curl -fsS --max-time 10 "$HEALTH_URL" | python3 -c 'import json,sys; d=json.load(sys.stdin); sys.exit(0 if d.get("ok") is True and d.get("revision")==sys.argv[1] else 1)' "$revision"; then
    ok=1; break
  fi
  sleep 2
done
[[ $ok == 1 ]]
printf '%s\n' "$revision" > "$STATE_DIR/deployed-revision"
trap - ERR INT TERM
echo "Deployed $revision. Database and .env preserved; backup: $backup"
