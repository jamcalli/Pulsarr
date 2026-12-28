#!/bin/sh
set -eu

BASE_URL="${1:-http://127.0.0.1:3003}"

for _ in $(seq 60); do
  if curl -fs --max-time 5 "$BASE_URL/health"; then
    # /health never renders a page, so load one too
    curl -fsSL --max-time 5 -o /dev/null -H 'Accept: text/html' "$BASE_URL/login"
    exit 0
  fi
  sleep 1
done

echo "Pulsarr did not become healthy at $BASE_URL" >&2
exit 1
