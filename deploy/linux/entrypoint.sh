#!/usr/bin/env sh
# Fatiao Agent Linux WebUI container entrypoint.
# tini is PID 1, so `exec` below forwards SIGTERM/SIGINT straight to Node.
set -eu

DATA_ROOT="${FATIAO_DATA_ROOT:-/data}"
export FATIAO_DATA_ROOT="$DATA_ROOT"

if [ ! -d "$DATA_ROOT" ]; then
  mkdir -p "$DATA_ROOT"
fi

if [ ! -w "$DATA_ROOT" ]; then
  echo "fatiao-entrypoint: FATIAO_DATA_ROOT ($DATA_ROOT) is not writable by uid $(id -u)" >&2
  exit 1
fi

exec node /app/apps/desktop/out/web/server.cjs
