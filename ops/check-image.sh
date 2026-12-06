#!/usr/bin/env bash
set -euo pipefail
image=${1:?image required}
source_dir=${2:?source directory required}
[[ -f $source_dir/test/app.test.js ]] || { echo 'Application checks are missing.' >&2; exit 1; }
# Release directories are root-only. Stage the test suite for the
# unprivileged image user; the application test above is required.
test_dir=$(mktemp -d)
trap 'rm -rf -- "$test_dir"' EXIT
chmod 755 "$test_dir"
install -m 644 "$source_dir"/test/*.test.js "$test_dir/"
docker run --rm --network none --read-only --tmpfs /tmp \
  --cap-drop ALL --security-opt no-new-privileges:true \
  --entrypoint sh "$image" -c \
  'for file in server/*.js public/*.js; do node --check "$file" || exit 1; done'
docker run --rm --network none --read-only --tmpfs /tmp \
  --cap-drop ALL --security-opt no-new-privileges:true \
  -v "$test_dir:/app/test:ro" "$image" node --test
