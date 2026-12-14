#!/bin/bash

# Preserve generated files during build.
# Only runs on the container's first start: /temp-cosmos is removed afterwards,
# so subsequent restarts of the same container skip this step.
if [ -d /temp-cosmos ]; then
  cp -r /Cosmos-Keyboards/* /temp-cosmos
  cp -r /temp-cosmos/* /Cosmos-Keyboards
  rm -rf /temp-cosmos
fi

if [ -f ./.env ]; then set -a && . ./.env && set +a; fi
npx concurrently "venv/bin/mkdocs serve -a 0.0.0.0:8000" "npm:dev -- --host 0.0.0.0 --port 5173"
exec "$@"
