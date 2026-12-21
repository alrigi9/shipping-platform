#!/usr/bin/env bash
set -euo pipefail
image=${1:?image required}
source_dir=${2:?source directory required}
PYTHONDONTWRITEBYTECODE=1 python3 "$source_dir/ops/test-shop-watch.py"
[[ -f $source_dir/test/app.test.js ]] || { echo 'Application checks are missing.' >&2; exit 1; }
# Release directories are root-only. Stage the test suite for the
# unprivileged image user; the application test above is required.
test_dir=$(mktemp -d)
trap 'rm -rf -- "$test_dir"' EXIT
chmod 755 "$test_dir"
install -m 644 "$source_dir"/test/*.test.js "$test_dir/"
# The bot runs as a separate service, so its source is not in the web
# image. Stage its built-in-only tests, then select test files explicitly
# so runtime bot.js/config.js are not executed as tests by discovery.
if [[ -d $source_dir/telegram-bot ]]; then
  mkdir -p "$test_dir/telegram-bot/test"
  chmod 755 "$test_dir/telegram-bot" "$test_dir/telegram-bot/test"
  install -m 644 "$source_dir"/telegram-bot/*.js "$test_dir/telegram-bot/"
  install -m 644 "$source_dir"/telegram-bot/*.md "$test_dir/telegram-bot/"
  install -m 644 "$source_dir"/telegram-bot/test/*.test.js "$test_dir/telegram-bot/test/"
fi
docker run --rm --network none --read-only --tmpfs /tmp \
  --cap-drop ALL --security-opt no-new-privileges:true \
  --entrypoint sh "$image" -c \
  'for file in server/*.js public/*.js; do node --check "$file" || exit 1; done'
docker run --rm --network none --read-only --tmpfs /tmp \
  --cap-drop ALL --security-opt no-new-privileges:true \
  -v "$test_dir:/app/test:ro" --entrypoint sh "$image" -c \
  'if [ -d test/telegram-bot/test ]; then
     node --test test/*.test.js test/telegram-bot/test/*.test.js
   else
     node --test
   fi'
