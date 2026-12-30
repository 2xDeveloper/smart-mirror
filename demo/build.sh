#!/usr/bin/env bash
# Puts the live demo together in site/: the mirror's own page, the demo page around it, the clip, and two files that answer
# in place of the server.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
rm -rf site
cp -r web site
mkdir site/demo site/api
cp demo/index.html site/demo/
cp docs/share.jpg site/demo/
cp -r demo/clips site/clips
echo '{"timezone": null}' > site/api/status
echo '{"ok": false, "reason": "no-location"}' > site/api/weather
