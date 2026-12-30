#!/usr/bin/env bash
# Downloads the character models the simulator uses from the three.js examples into sim/assets (about 8 MB).
# They belong to their makers and are not part of this repository. Use them for local testing only.
set -euo pipefail
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/assets"
BASE=https://raw.githubusercontent.com/mrdoob/three.js/dev/examples/models/gltf
mkdir -p "$DIR"
for f in readyplayer.me.glb Xbot.glb Michelle.glb; do
  curl -sS -L -f -o "$DIR/$f" "$BASE/$f"
  echo "$f $(wc -c < "$DIR/$f") bytes"
done
