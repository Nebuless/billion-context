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

    # Detect exact bili start daemon PID, NUL-safe argv, preserved BILI_*/ACP_*
    # env (BILI_LAUNCHER_LANE, BILI_PARENT_PID, BILI_PORT_ZONE, etc.), and live
    # watchdog watchers BEFORE install/restart so launcher-owned daemons never
    # come back un-laned/unarmed and block new sessions (#13 follow-up).
    DAEMON_JSON="$(python3 -c "
import json, os, sys, urllib.request
me = os.getpid()
SKIP_ENV = {\"BILI_LAUNCH_TOKEN\", \"BILI_SPAWN_FINGERPRINT\", \"BILI_UPGRADE_REPLACEMENT\"}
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
        start_args = argv[start_idx + 1:]
        preserved_env = {}
        try:
            eraw = open(f\"/proc/{pid}/environ\", \"rb\").read()
            for item in eraw.split(b\"\x00\"):
                if b\"=\" not in item: continue
                k, v = item.split(b\"=\", 1)
                ks = k.decode(\"utf-8\", \"surrogateescape\")
                if ks in SKIP_ENV: continue
                if ks.startswith(\"BILI_\") or ks.startswith(\"ACP_\"):
                    preserved_env[ks] = v.decode(\"utf-8\", \"surrogateescape\")
        except OSError:
            pass
        host, port = \"127.0.0.1\", \"18790\"
        for i, a in enumerate(start_args):
            if a == \"--host\" and i + 1 < len(start_args): host = start_args[i + 1]
            elif a.startswith(\"--host=\"): host = a.split(\"=\", 1)[1]
            elif a == \"--port\" and i + 1 < len(start_args): port = start_args[i + 1]
            elif a.startswith(\"--port=\"): port = a.split(\"=\", 1)[1]
        watchdog_armed = False
        watchers = []
        try:
            with urllib.request.urlopen(f\"http://{host}:{port}/__bili/health\", timeout=2) as resp:
                hdata = json.loads(resp.read().decode(\"utf-8\", \"replace\"))
                wd = hdata.get(\"watchdog\") or {}
                watchdog_armed = bool(wd.get(\"armed\"))
                for w in wd.get(\"watchers\") or []:
                    if isinstance(w, int) and w > 0 and w != pid:
                        try:
                            os.kill(w, 0)
                            watchers.append(w)
                        except OSError:
                            pass
        except Exception:
            pass
        print(json.dumps({
            \"pid\": pid,
            \"start_args\": start_args,
            \"env\": preserved_env,
            \"watchdog_armed\": watchdog_armed,
            \"watchers\": watchers,
        }))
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
saved_env = dict(info.get("env") or {})
watchdog_armed = bool(info.get("watchdog_armed"))
watchers = [w for w in (info.get("watchers") or []) if isinstance(w, int) and w > 0]
live_watchers = []
for w in watchers:
    try:
        os.kill(w, 0)
        live_watchers.append(w)
    except OSError:
        pass
lane = saved_env.get("BILI_LAUNCHER_LANE")
launcher_owned = bool(lane) or watchdog_armed
print(f"Stopping running bili daemon (pid={pid} args={args} lane={lane!r} watchers={live_watchers})...")
try:
    os.kill(pid, signal.SIGTERM)
except ProcessLookupError:
    pass
for _ in range(30):
    try:
        os.kill(pid, 0)
        time.sleep(0.1)
    except ProcessLookupError:
        break
if launcher_owned and not live_watchers:
    print("Launcher-owned daemon had no remaining live watchers; leaving stopped for next launcher spawn.")
    sys.exit(0)
spawn_env = os.environ.copy()
spawn_env.update(saved_env)
if live_watchers:
    spawn_env["BILI_PARENT_PID"] = str(live_watchers[0])
elif not launcher_owned:
    spawn_env.pop("BILI_PARENT_PID", None)
with open(os.devnull, "rb") as devnull_r, open(os.devnull, "wb") as devnull_w:
    subprocess.Popen([bili_bin, "start", *args], env=spawn_env, stdin=devnull_r, stdout=devnull_w, stderr=devnull_w, start_new_session=True)
host, port = "127.0.0.1", "18790"
for i, a in enumerate(args):
    if a == "--host" and i + 1 < len(args): host = args[i + 1]
    elif a.startswith("--host="): host = a.split("=", 1)[1]
    elif a == "--port" and i + 1 < len(args): port = args[i + 1]
    elif a.startswith("--port="): port = a.split("=", 1)[1]
url = f"http://{host}:{port}/__bili/health"
healthy = False
for _ in range(25):
    try:
        with urllib.request.urlopen(url, timeout=1) as resp:
            print(resp.read().decode("utf-8", "replace"))
            healthy = True
            break
    except Exception:
        time.sleep(0.2)
if not healthy:
    print(f"WARN: health check pending at {url}")
    sys.exit(0)
for wpid in live_watchers[1:]:
    try:
        req = urllib.request.Request(
            f"http://{host}:{port}/__bili/watcher",
            data=json.dumps({"pid": wpid}).encode("utf-8"),
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        with urllib.request.urlopen(req, timeout=2) as r:
            r.read()
    except Exception as e:
        print(f"WARN: failed to re-register watcher pid={wpid}: {e}")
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
