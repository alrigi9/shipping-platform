#!/usr/bin/env bash
set -Eeuo pipefail
umask 077
[[ $EUID == 0 ]] || exit 77
source /etc/shipping-platform/deploy.conf
: "${STATE_DIR:?}" "${SHARED_DIR:?}"
database_file=${DATABASE_FILE:-app.db}
[[ $database_file =~ ^[a-zA-Z0-9_-]+\.db$ ]] || exit 1
exec 9>"$STATE_DIR/backup.lock"
flock -n 9 || exit 0
backup_dir="$STATE_DIR/encrypted-backups"
install -d -m 700 "$backup_dir"
stage=$(mktemp -d "$STATE_DIR/backup-stage.XXXXXX")
trap 'rm -rf -- "$stage"' EXIT
python3 - "$SHARED_DIR" "$stage" "$database_file" <<'PY'
import pathlib,sqlite3,shutil,os,sys
src,dst=map(pathlib.Path,sys.argv[1:3])
database_file=sys.argv[3]
with sqlite3.connect(f'file:{src}/data/{database_file}?mode=ro',uri=True) as source:
 with sqlite3.connect(dst/database_file) as target:
  source.backup(target)
  assert target.execute('PRAGMA integrity_check').fetchone()[0]=='ok'
shutil.copyfile(src/'.env',dst/'.env')
shutil.copyfile('/etc/shipping-platform/secrets/shipping_master_key',dst/'shipping_master_key')
for file in dst.iterdir():os.chmod(file,0o600)
PY
tar -C "$stage" -cf "$stage/archive.tar" "$database_file" .env shipping_master_key
output="$backup_dir/$(date -u +%Y%m%dT%H%M%SZ).shpbk"
node /usr/local/lib/shipping-backup-crypto.cjs encrypt /etc/shipping-platform/backup.key "$stage/archive.tar" "$output"
# Authenticate and check the recovery copy on every run; no production writes.
node /usr/local/lib/shipping-backup-crypto.cjs decrypt /etc/shipping-platform/backup.key "$output" "$stage/verified.tar"
mkdir "$stage/restore"
tar -C "$stage/restore" -xf "$stage/verified.tar"
python3 - "$stage/restore/$database_file" <<'PY'
import sqlite3,sys
with sqlite3.connect(f'file:{sys.argv[1]}?mode=ro',uri=True) as db:assert db.execute('PRAGMA integrity_check').fetchone()[0]=='ok'
PY
date -u +%FT%TZ > "$STATE_DIR/backup-last-success"
# Keep 48 hours locally. External copies require a configured off-server destination.
find "$backup_dir" -maxdepth 1 -type f -name '*.shpbk' -mmin +2880 -delete
printf 'Encrypted backup and restore verification completed.\n'
