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
    NPM_BIN="$(command -v npm || true)"
    if [ -z "$NPM_BIN" ]; then
      echo "SKIP: npm not found on $(hostname)"
      exit 0
    fi

    # Detect exact bili start daemon PID & NUL-safe argv via /proc before install
    DAEMON_JSON="$(python3 -c "
import json, os, sys
me = os.getpid()
for entry in sorted(os.listdir(\"/proc\")):
    if not entry.isdigit(): continue
    pid = int(entry)
    if pid == me: continue
    try:
        raw = open(f\"/proc/{pid}/cmdline\", \"rb\").read()
    except OSError:
        continue
    argv = [a.decode(\"utf-8\", \"surrogateescape\") for a in raw.split(b\"\x00\") if a]
    if len(argv) < 2: continue
    is_bili = False
    start_idx = -1
    for i, a in enumerate(argv[:3]):
        base = os.path.basename(a)
        if base == \"bili\" or a.endswith(\"/billion-context/dist/index.js\"):
            is_bili = True
            if i + 1 < len(argv) and argv[i + 1] == \"start\":
                start_idx = i + 1
            break
    if is_bili and start_idx != -1:
        print(json.dumps({\"pid\": pid, \"start_args\": argv[start_idx + 1:]}))
        break
" 2>/dev/null || true)"

    "$NPM_BIN" install -g --no-audit --no-fund "$TAR"
    rm -f "$TAR"
    BILI_BIN="$(command -v bili || true)"
    echo "Installed: $("$BILI_BIN" --version 2>&1 | head -n 1)"

    if [ -n "$DAEMON_JSON" ]; then
      python3 - "$BILI_BIN" "$DAEMON_JSON" <<'PY'
import json, os, signal, subprocess, sys, time, urllib.request
bili_bin = sys.argv[1]
info = json.loads(sys.argv[2])
pid = info["pid"]
args = info["start_args"]
print(f"Restarting running bili daemon (pid={pid} args={args})...")
try:
    os.kill(pid, signal.SIGTERM)
except ProcessLookupError:
    pass
for _ in range(20):
    try:
        os.kill(pid, 0)
        time.sleep(0.1)
    except ProcessLookupError:
        break
with open(os.devnull, "rb") as devnull_r, open(os.devnull, "wb") as devnull_w:
    subprocess.Popen([bili_bin, "start", *args], stdin=devnull_r, stdout=devnull_w, stderr=devnull_w, start_new_session=True)
host, port = "127.0.0.1", "18790"
for i, a in enumerate(args):
    if a == "--host" and i + 1 < len(args): host = args[i + 1]
    elif a.startswith("--host="): host = a.split("=", 1)[1]
    elif a == "--port" and i + 1 < len(args): port = args[i + 1]
    elif a.startswith("--port="): port = a.split("=", 1)[1]
url = f"http://{host}:{port}/__bili/health"
for _ in range(25):
    try:
        with urllib.request.urlopen(url, timeout=1) as resp:
            print(resp.read().decode("utf-8", "replace"))
            sys.exit(0)
    except Exception:
        time.sleep(0.2)
print(f"WARN: health check pending at {url}")
PY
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
