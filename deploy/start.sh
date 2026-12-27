#!/usr/bin/env bash
# Runs the version this file belongs to, and waits until it is healthy. CI runs it too.
set -euo pipefail
cd "$(dirname "$0")"

COMMIT=$(git rev-parse HEAD)
export COMMIT
compose() { docker compose --env-file /etc/tomato.env "$@"; }

# With names, only those services and what they need. Without any, everything.
up() { compose up --detach --wait --wait-timeout 180 --quiet-pull "$@"; }

# One gateway after the other, so that there is always one to answer.
up gateway
up gateway-2
up --remove-orphans
# Caddy keeps running through a release, so it needs to be told to read its settings again.
compose exec -T caddy caddy reload --config /etc/caddy/Caddyfile
