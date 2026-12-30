#!/usr/bin/env bash
# Copies server/ and web/ to ~/smartmirror/app on the Pi, as a tar piped over ssh. It does not start or stop anything.
#   PI=user@host bash tools/deploy.sh [options]
#   --server-only   copy server/ only (web/ on the Pi stays as it is)
#   --release       leave out the test pages and set "devTools" to false in config.json, so the server refuses to record.
#                   The mirror's own ~/smartmirror/config.local.json is never touched.
set -euo pipefail

PI="${PI:?Set PI to the SSH login of the Pi (user@host)}"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

RELEASE=0
PARTS=(server web)
for arg in "$@"; do
  case "$arg" in
    --release) RELEASE=1 ;;
    --server-only) PARTS=(server) ;;
    *) echo "usage: bash tools/deploy.sh [--server-only] [--release]" >&2; exit 2 ;;
  esac
done

EXCLUDES=(--exclude='__pycache__' --exclude='*.pyc' --exclude='location-cache.json')
TEST_PAGES="web/tryon-dev.html web/tryon-ui-test.html"
if [ "$RELEASE" = 1 ]; then
  for f in $TEST_PAGES; do EXCLUDES+=(--exclude="$f"); done
fi

tar -czf - "${EXCLUDES[@]}" "${PARTS[@]}" | ssh -o ConnectTimeout=8 "$PI" "set -e
    mkdir -p ~/smartmirror/app ~/smartmirror/run
    cd ~/smartmirror/app
    tar -xzf -
    sed -i 's/\r\$//' server/start.sh server/stop.sh
    cp server/start.sh server/stop.sh .
    chmod +x start.sh stop.sh
    if [ $RELEASE = 1 ]; then
      rm -f $TEST_PAGES
      sed -i 's/\"devTools\": true/\"devTools\": false/' server/config.json
      grep -q '\"devTools\": false' server/config.json || { echo 'devTools switch not found in config.json' >&2; exit 1; }
      echo 'release: no test pages, devTools off'
    fi
    echo \"deployed ${PARTS[*]} to \$(pwd): \$(find server web -type f | wc -l) files, \$(du -sh . | cut -f1)\""
