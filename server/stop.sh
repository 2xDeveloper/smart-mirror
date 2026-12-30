#!/bin/bash
# Stops what start.sh started, and only that. Idempotent: nothing running is not an error.
# The server is matched by pid file plus its command line, Chromium by this project's own profile directory.
set -u

RUN="$HOME/smartmirror/run"
PROFILE=/tmp/chromium-mirror

wait_gone() {  # pid seconds
  local i
  for i in $(seq 1 $(( $2 * 10 ))); do
    kill -0 "$1" 2>/dev/null || return 0
    sleep 0.1
  done
  return 1
}

stop_server() {
  local pidfile="$RUN/server.pid" pid
  [ -f "$pidfile" ] || return 0
  pid="$(cat "$pidfile")"
  if [ -n "$pid" ] && [ -r "/proc/$pid/cmdline" ] && tr '\0' ' ' <"/proc/$pid/cmdline" | grep -q 'mirror_server\.py'; then
    kill -TERM "$pid" 2>/dev/null
    wait_gone "$pid" 6 || kill -KILL "$pid" 2>/dev/null
    wait_gone "$pid" 2
    echo "server stopped"
  fi
  rm -f "$pidfile"
}

stop_chromium() {
  local pids main
  # Only processes started with this project's profile. The main browser process has no --type= flag.
  pids="$(pgrep -f -- "--user-data-dir=$PROFILE" || true)"
  [ -n "$pids" ] || { rm -f "$RUN/chromium.pid"; return 0; }
  for main in $pids; do
    [ -r "/proc/$main/cmdline" ] || continue
    if ! { tr '\0' ' ' <"/proc/$main/cmdline"; } 2>/dev/null | grep -q -- '--type='; then
      kill -TERM "$main" 2>/dev/null
    fi
  done
  for _ in $(seq 1 30); do
    pgrep -f -- "--user-data-dir=$PROFILE" >/dev/null || break
    sleep 0.1
  done
  pids="$(pgrep -f -- "--user-data-dir=$PROFILE" || true)"
  [ -z "$pids" ] || kill -KILL $pids 2>/dev/null
  rm -f "$RUN/chromium.pid"
  echo "chromium stopped"
}

stop_chromium
stop_server
exit 0
