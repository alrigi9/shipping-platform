#!/usr/bin/env bash
set -euo pipefail
image=${1:?image required}
source_dir=${2:?source directory required}
[[ -f $source_dir/test/app.test.js ]] || { echo 'Application checks are missing.' >&2; exit 1; }
docker run --rm --network none --read-only --tmpfs /tmp \
  --cap-drop ALL --security-opt no-new-privileges:true \
  --entrypoint sh "$image" -c \
  'for file in server/*.js public/*.js; do node --check "$file" || exit 1; done'
docker run --rm --network none --read-only --tmpfs /tmp \
  --cap-drop ALL --security-opt no-new-privileges:true \
  -v "$source_dir/test:/app/test:ro" "$image" node --test
