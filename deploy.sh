#!/usr/bin/env bash
set -euo pipefail
printf '%s\n' 'Deployment is managed by .github/workflows/deploy.yml (GitHub Actions).' 'Do not install PM2 or replace the existing VPS proxy, .env or database.' >&2
exit 64
