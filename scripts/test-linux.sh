#!/usr/bin/env bash
# Run the native suite with the Dockerfile's pinned Node and Debian codec
# versions. No project image, registry login or Docker socket is needed.
set -euo pipefail
base=$(awk '$1 == "FROM" {print $2; exit}' Dockerfile)
docker run --rm --memory 3g --cpus 2 --workdir /app \
  --mount "type=bind,src=$PWD/src,dst=/app/src,readonly" \
  --mount "type=bind,src=$PWD/web,dst=/app/web,readonly" \
  --mount "type=bind,src=$PWD/test,dst=/app/test,readonly" \
  --mount "type=bind,src=$PWD/scripts,dst=/app/scripts,readonly" \
  --mount "type=bind,src=$PWD/package.json,dst=/app/package.json,readonly" \
  --mount "type=bind,src=$PWD/node_modules,dst=/app/node_modules,readonly" \
  "$base" sh -ec '
    apt-get update
    apt-get install -y --no-install-recommends imagemagick libjxl-tools
    exec runuser -u node -- node --test test/*.test.ts
  '
