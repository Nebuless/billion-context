#!/usr/bin/env bash
set -euo pipefail

# Build billion-context with BILI_DATA_CHANNEL=main and roll out the packed
# tarball to one or more target hosts (use "local" for the current host).
# Usage: scripts/deploy-fleet.sh [host1 host2 ...]

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

TARGETS=("$@")
if [ "${#TARGETS[@]}" -eq 0 ]; then
  TARGETS=("local")
fi

echo "==> Building billion-context (BILI_DATA_CHANNEL=main)..."
BILI_DATA_CHANNEL=main npm run build
TARBALL="$(npm pack --silent | tail -n 1)"
TARBALL_PATH="$ROOT/$TARBALL"
trap 'rm -f "$TARBALL_PATH"' EXIT
echo "==> Packed $TARBALL"

deploy_one() {
  local host="$1"
  echo ""
  echo "=== Deploying $TARBALL to $host ==="
  local remote_cmd='set -euo pipefail
    TAR="$1"
    export PATH="$HOME/.local/share/mise/shims:$HOME/.local/share/vite-plus/bin:$HOME/.local/bin:/usr/local/bin:$PATH"
    NODE_BIN="$(command -v node || true)"
    NPM_BIN="$(command -v npm || true)"
    if [ -z "$NPM_BIN" ]; then
      echo "SKIP: npm not found on $(hostname)"
      exit 0
    fi
    # Capture running bili daemon args before install
    DAEMON_LINE="$(ps -eo pid=,args= | grep -E "bili.* start( |$)" | grep -v grep | head -n 1 || true)"
    DAEMON_PID=""
    DAEMON_ARGS=""
    if [ -n "$DAEMON_LINE" ]; then
      DAEMON_PID="$(echo "$DAEMON_LINE" | awk "{print \$1}")"
      DAEMON_ARGS="$(echo "$DAEMON_LINE" | sed -E "s/^[[:space:]]*[0-9]+[[:space:]]+//; s/^.*start//")"
    fi
    "$NPM_BIN" install -g --no-audit --no-fund "$TAR"
    rm -f "$TAR"
    BILI_BIN="$(command -v bili || true)"
    echo "Installed: $("$BILI_BIN" --version 2>&1 | head -n 1)"
    if [ -n "$DAEMON_PID" ]; then
      echo "Restarting running bili daemon (pid=$DAEMON_PID args=$DAEMON_ARGS)..."
      kill "$DAEMON_PID" 2>/dev/null || true
      sleep 1
      # shellcheck disable=SC2086
      nohup "$BILI_BIN" start $DAEMON_ARGS >/dev/null 2>&1 </dev/null &
      sleep 1
      PORT="$(echo "$DAEMON_ARGS" | grep -oE -- "--port[= ]+[0-9]+" | grep -oE "[0-9]+" || echo 18790)"
      HOST="$(echo "$DAEMON_ARGS" | grep -oE -- "--host[= ]+[^ ]+" | awk "{print \$NF}" || echo 127.0.0.1)"
      curl -fsS "http://${HOST}:${PORT}/__bili/health" && echo "" || echo "WARN: health check pending"
    fi
  '

  if [ "$host" = "local" ] || [ "$host" = "$(hostname)" ]; then
    cp "$TARBALL_PATH" "/tmp/$TARBALL"
    bash -c "$remote_cmd" _ "/tmp/$TARBALL"
  else
    scp -q "$TARBALL_PATH" "${host}:/tmp/$TARBALL"
    ssh -o ConnectTimeout=8 "$host" "bash -s -- /tmp/$TARBALL" <<< "$remote_cmd"
  fi
}

for target in "${TARGETS[@]}"; do
  deploy_one "$target"
done
