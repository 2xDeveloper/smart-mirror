#!/bin/bash
# Starts the mirror on the Pi: the server in the background, then Chromium in kiosk mode on the Pi's display.
#   ~/smartmirror/app/start.sh                                   home screen
#   ~/smartmirror/app/start.sh "/?mode=tryon&source=clip:walk_across"
#   ~/smartmirror/app/start.sh --server-only                     no browser, for tests
# Idempotent: first stops whatever this script started earlier. Logs and pid files are in ~/smartmirror/run.
set -u

APP="$(cd "$(dirname "$(readlink -f "$0")")" && pwd)"
RUN="$HOME/smartmirror/run"
PY="$HOME/smartmirror/.venv/bin/python"
PROFILE=/tmp/chromium-mirror
mkdir -p "$RUN"

SERVER_ONLY=0
URL_PATH="/"
for arg in "$@"; do
  case "$arg" in
    --server-only) SERVER_ONLY=1 ;;
    *) URL_PATH="$arg" ;;
  esac
done
case "$URL_PATH" in /*) ;; *) URL_PATH="/$URL_PATH" ;; esac

"$APP/stop.sh" >/dev/null 2>&1

cd "$APP" || exit 1
PORT="$("$PY" server/config.py port)"
PORT="${PORT:-8080}"

setsid nohup "$PY" server/mirror_server.py >"$RUN/server.log" 2>&1 </dev/null &
echo $! >"$RUN/server.pid"

for _ in $(seq 1 100); do
  curl -fsS -m 1 "http://127.0.0.1:$PORT/api/status" >/dev/null 2>&1 && break
  if ! kill -0 "$(cat "$RUN/server.pid")" 2>/dev/null; then
    echo "server failed to start, see $RUN/server.log" >&2
    tail -n 20 "$RUN/server.log" >&2
    exit 1
  fi
  sleep 0.2
done
if ! curl -fsS -m 2 "http://127.0.0.1:$PORT/api/status" >/dev/null 2>&1; then
  echo "server did not answer, see $RUN/server.log" >&2
  exit 1
fi
echo "server running, pid $(cat "$RUN/server.pid"), port $PORT"

if [ "$SERVER_ONLY" = 1 ]; then
  exit 0
fi

# Optional CPU affinity for Chromium, e.g. "0,1" while the tracker has "2,3" (config chromiumCpus / trackerCpus, env
# MIRROR_CHROMIUM_CPUS for tests). Every process Chromium starts inherits it. Empty: any core.
CHROME_CPUS="${MIRROR_CHROMIUM_CPUS-$("$PY" server/config.py chromiumCpus)}"
PIN=()
[ -n "$CHROME_CPUS" ] && PIN=(taskset -c "$CHROME_CPUS")

TZ_NAME="$("$PY" server/config.py timezone)"
[ -n "$TZ_NAME" ] && export TZ="$TZ_NAME"
export WAYLAND_DISPLAY=wayland-0 XDG_RUNTIME_DIR="/run/user/$(id -u)"
rm -f "$PROFILE"/Singleton*

setsid nohup "${PIN[@]}" chromium --kiosk --noerrdialogs --disable-infobars --no-first-run --password-store=basic \
  --user-data-dir="$PROFILE" --remote-debugging-port=9222 --remote-debugging-address=127.0.0.1 \
  --ozone-platform=wayland --enable-features=UseOzonePlatform --ignore-gpu-blocklist \
  --enable-gpu-rasterization --disable-features=Translate \
  "http://127.0.0.1:$PORT$URL_PATH" >"$RUN/chromium.log" 2>&1 </dev/null &
echo $! >"$RUN/chromium.pid"
echo "chromium running, pid $(cat "$RUN/chromium.pid"), url http://127.0.0.1:$PORT$URL_PATH, TZ ${TZ_NAME:-system}, cpus ${CHROME_CPUS:-any}"
