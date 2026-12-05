#!/usr/bin/env bash
set -euo pipefail
image=${1:?image required}
source_dir=${2:?source directory required}
[[ -f $source_dir/test/app.test.js ]] || { echo 'Application checks are missing.' >&2; exit 1; }
# Release directories are root-only. Stage a readable test file for the
# unprivileged image user and name it explicitly so zero discovered tests fails.
test_dir=$(mktemp -d)
trap 'rm -rf -- "$test_dir"' EXIT
chmod 755 "$test_dir"
install -m 644 "$source_dir/test/app.test.js" "$test_dir/app.test.js"
docker run --rm --network none --read-only --tmpfs /tmp \
  --cap-drop ALL --security-opt no-new-privileges:true \
  --entrypoint sh "$image" -c \
  'for file in server/*.js public/*.js; do node --check "$file" || exit 1; done'
docker run --rm --network none --read-only --tmpfs /tmp \
  --cap-drop ALL --security-opt no-new-privileges:true \
  -v "$test_dir:/app/test:ro" "$image" node --test test/app.test.js
