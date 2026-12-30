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
  local remote_cmd
  IFS= read -r -d '' remote_cmd <<'REMOTE_EOF' || true
    set -euo pipefail
    TAR="$1"
    export PATH="$HOME/.local/share/mise/shims:$HOME/.local/share/vite-plus/bin:$HOME/.local/bin:/usr/local/bin:$PATH"
    NPM_BIN="$(command -v npm || true)"
    if [ -z "$NPM_BIN" ]; then
      echo "SKIP: npm not found on $(hostname)"
      exit 0
    fi

    # Detect exact bili start daemon PID, NUL-safe argv, preserved BILI_*/ACP_*
    # env (BILI_LAUNCHER_LANE, BILI_PARENT_PID, BILI_PORT_ZONE, etc.), and live
    # watchdog watchers BEFORE install/restart. Write the snapshot to a mode-0600
    # temp file so secrets (e.g. BILI_ENCRYPTION_KEY) never appear in process argv.
    DAEMON_SNAP="$(mktemp /tmp/bili-deploy-snap.XXXXXX)"
    chmod 600 "$DAEMON_SNAP"
    trap 'rm -f "$TAR" "$DAEMON_SNAP"' EXIT
    python3 - "$DAEMON_SNAP" <<'PY_DETECT' 2>/dev/null || true
import glob, json, os, sys, urllib.request
snap_path = sys.argv[1]
me = os.getpid()
SKIP_ENV = {"BILI_LAUNCH_TOKEN", "BILI_SPAWN_FINGERPRINT", "BILI_UPGRADE_REPLACEMENT"}

def find_instance_for_pid(target_pid, env_map):
    dirs = []
    if env_map.get("BILI_STATE_DIR"):
        dirs.append(os.path.join(env_map["BILI_STATE_DIR"], "instances"))
    xdg_state = env_map.get("XDG_STATE_HOME") or os.environ.get("XDG_STATE_HOME") or os.path.expanduser("~/.local/state")
    dirs.append(os.path.join(xdg_state, "billion-context", "instances"))
    for d in dirs:
        for fp in glob.glob(os.path.join(d, "*.json")):
            try:
                rec = json.loads(open(fp, "r", encoding="utf-8").read())
                if rec.get("pid") == target_pid:
                    return rec
            except Exception:
                pass
    return None

def probe_origin_from(rec, start_args, env_map):
    if rec and isinstance(rec.get("origin"), str) and rec["origin"].startswith(("http://", "https://")):
        return rec["origin"].rstrip("/")
    host = env_map.get("BILI_HOST") or env_map.get("ACP_HOST") or "127.0.0.1"
    port = env_map.get("BILI_PORT") or env_map.get("ACP_PORT") or "18790"
    for i, a in enumerate(start_args):
        if a in ("--host", "-H") and i + 1 < len(start_args): host = start_args[i + 1]
        elif a.startswith("--host="): host = a.split("=", 1)[1]
        elif a in ("--port", "-p") and i + 1 < len(start_args): port = start_args[i + 1]
        elif a.startswith("--port="): port = a.split("=", 1)[1]
    if host in ("0.0.0.0", "::", "[::]"):
        host = "127.0.0.1"
    elif ":" in host and not host.startswith("["):
        host = f"[{host}]"
    return f"http://{host}:{port}"

for entry in sorted(os.listdir("/proc")):
    if not entry.isdigit(): continue
    pid = int(entry)
    if pid == me: continue
    try:
        raw = open(f"/proc/{pid}/cmdline", "rb").read()
    except OSError:
        continue
    argv = [a.decode("utf-8", "surrogateescape") for a in raw.split(b"\x00") if a]
    if len(argv) < 2: continue
    is_bili = False
    start_idx = -1
    for i, a in enumerate(argv[:3]):
        base = os.path.basename(a)
        if base == "bili" or a.endswith("/billion-context/dist/index.js"):
            is_bili = True
            if i + 1 < len(argv) and argv[i + 1] == "start":
                start_idx = i + 1
            break
    if is_bili and start_idx != -1:
        start_args = argv[start_idx + 1:]
        preserved_env = {}
        try:
            eraw = open(f"/proc/{pid}/environ", "rb").read()
            for item in eraw.split(b"\x00"):
                if b"=" not in item: continue
                k, v = item.split(b"=", 1)
                ks = k.decode("utf-8", "surrogateescape")
                if ks in SKIP_ENV: continue
                if ks.startswith("BILI_") or ks.startswith("ACP_"):
                    preserved_env[ks] = v.decode("utf-8", "surrogateescape")
        except OSError:
            pass
        rec = find_instance_for_pid(pid, preserved_env)
        if rec and rec.get("lane") and "BILI_LAUNCHER_LANE" not in preserved_env:
            preserved_env["BILI_LAUNCHER_LANE"] = str(rec["lane"])
        origin = probe_origin_from(rec, start_args, preserved_env)
        health_ok = False
        watchdog_armed = False
        watchers = []
        try:
            with urllib.request.urlopen(f"{origin}/__bili/health", timeout=2) as resp:
                hdata = json.loads(resp.read().decode("utf-8", "replace"))
                health_ok = bool(hdata.get("ok"))
                wd = hdata.get("watchdog") or {}
                watchdog_armed = bool(wd.get("armed"))
                for w in wd.get("watchers") or []:
                    if isinstance(w, int) and w > 0 and w != pid:
                        try:
                            os.kill(w, 0)
                            if w not in watchers:
                                watchers.append(w)
                        except OSError:
                            pass
        except Exception:
            health_ok = False
        with open(snap_path, "w", encoding="utf-8") as sf:
            json.dump({
                "pid": pid,
                "start_args": start_args,
                "origin": origin,
                "env": preserved_env,
                "health_ok": health_ok,
                "watchdog_armed": watchdog_armed,
                "watchers": watchers,
            }, sf)
        break
PY_DETECT

    "$NPM_BIN" install -g --no-audit --no-fund "$TAR"
    rm -f "$TAR"
    BILI_BIN="$(command -v bili || true)"
    echo "Installed: $("$BILI_BIN" --version 2>&1 | head -n 1)"

    if [ -s "$DAEMON_SNAP" ]; then
      python3 - "$BILI_BIN" "$DAEMON_SNAP" <<'PY'
import json, os, signal, subprocess, sys, time, urllib.request
bili_bin = sys.argv[1]
snap_path = sys.argv[2]
with open(snap_path, "r", encoding="utf-8") as sf:
    info = json.load(sf)
try:
    os.unlink(snap_path)
except OSError:
    pass
pid = info["pid"]
args = info["start_args"]
origin = info.get("origin") or "http://127.0.0.1:18790"
saved_env = dict(info.get("env") or {})
health_ok = bool(info.get("health_ok"))
watchdog_armed = bool(info.get("watchdog_armed"))
candidate_watchers = [w for w in (info.get("watchers") or []) if isinstance(w, int) and w > 0]
parent_env = saved_env.get("BILI_PARENT_PID")
if parent_env and parent_env.isdigit():
    ppid = int(parent_env)
    if ppid > 0 and ppid != pid and ppid not in candidate_watchers:
        candidate_watchers.append(ppid)

# Refresh live watcher ownership immediately before stopping the daemon so any
# launcher that attached while `npm install -g` was running is not dropped.
pre_stop_health_ok = False
try:
    with urllib.request.urlopen(f"{origin}/__bili/health", timeout=2) as resp:
        hdata = json.loads(resp.read().decode("utf-8", "replace"))
        pre_stop_health_ok = bool(hdata.get("ok"))
        wd = hdata.get("watchdog") or {}
        if wd.get("armed"):
            watchdog_armed = True
        for w in wd.get("watchers") or []:
            if isinstance(w, int) and w > 0 and w != pid and w not in candidate_watchers:
                candidate_watchers.append(w)
except Exception:
    pre_stop_health_ok = False

health_ok = health_ok and pre_stop_health_ok
live_watchers = []
for w in candidate_watchers:
    try:
        os.kill(w, 0)
        live_watchers.append(w)
    except OSError:
        pass
lane = saved_env.get("BILI_LAUNCHER_LANE")
launcher_owned = bool(lane) or watchdog_armed
if launcher_owned and not health_ok:
    print(f"WARN: health probe failed for launcher-owned daemon (pid={pid} origin={origin} lane={lane!r}); skipping destructive restart to avoid dropping unknown watchers.")
    sys.exit(0)
print(f"Stopping running bili daemon (pid={pid} args={args} lane={lane!r} watchers={live_watchers})...")
try:
    os.kill(pid, signal.SIGTERM)
except ProcessLookupError:
    pass
stop_polls = max(1, int(sys.argv[3])) if len(sys.argv) > 3 else 1150
still_alive = False
for _ in range(stop_polls):
    try:
        os.kill(pid, 0)
        still_alive = True
        time.sleep(0.1)
    except ProcessLookupError:
        still_alive = False
        break
if still_alive:
    print(f"ERROR: running bili daemon pid={pid} did not exit after SIGTERM; refusing to spawn a second writer.", file=sys.stderr)
    sys.exit(1)
if launcher_owned and health_ok and not live_watchers:
    print("Launcher-owned daemon had no remaining live watchers; leaving stopped for next launcher spawn.")
    sys.exit(0)
spawn_env = os.environ.copy()
spawn_env.update(saved_env)
if live_watchers:
    spawn_env["BILI_PARENT_PID"] = str(live_watchers[0])
elif not launcher_owned:
    spawn_env.pop("BILI_PARENT_PID", None)
with open(os.devnull, "rb") as devnull_r, open(os.devnull, "wb") as devnull_w:
    proc = subprocess.Popen([bili_bin, "start", *args], env=spawn_env, stdin=devnull_r, stdout=devnull_w, stderr=devnull_w, start_new_session=True)
url = f"{origin}/__bili/health"
health_polls = max(1, int(sys.argv[4])) if len(sys.argv) > 4 else 100
healthy = False
for _ in range(health_polls):
    if proc.poll() is not None:
        print(f"ERROR: replacement bili daemon exited early with code {proc.returncode}.", file=sys.stderr)
        sys.exit(1)
    try:
        with urllib.request.urlopen(url, timeout=1) as resp:
            hdata = json.loads(resp.read().decode("utf-8", "replace"))
            if hdata.get("ok"):
                print(json.dumps(hdata))
                healthy = True
                break
    except Exception:
        pass
    time.sleep(0.2)
extra_watchers = live_watchers[1:]
if not healthy:
    print(f"WARN: health check pending at {url}")
    if extra_watchers and proc.poll() is None:
        handoff_code = (
            "import json, os, sys, time, urllib.request\n"
            "origin, child_pid = sys.argv[1], int(sys.argv[2])\n"
            "pending = [int(x) for x in sys.argv[3:]]\n"
            "deadline = time.monotonic() + 120.0\n"
            "while pending and time.monotonic() < deadline:\n"
            "    try:\n"
            "        os.kill(child_pid, 0)\n"
            "    except ProcessLookupError:\n"
            "        sys.exit(0)\n"
            "    except OSError:\n"
            "        pass\n"
            "    try:\n"
            "        with urllib.request.urlopen(f'{origin}/__bili/health', timeout=2) as r:\n"
            "            if json.loads(r.read().decode('utf-8', 'replace')).get('ok'):\n"
            "                remaining = []\n"
            "                for w in pending:\n"
            "                    try:\n"
            "                        os.kill(w, 0)\n"
            "                    except ProcessLookupError:\n"
            "                        continue\n"
            "                    except OSError:\n"
            "                        pass\n"
            "                    try:\n"
            "                        req = urllib.request.Request(\n"
            "                            f'{origin}/__bili/watcher',\n"
            "                            data=json.dumps({'pid': w}).encode('utf-8'),\n"
            "                            headers={'Content-Type': 'application/json'},\n"
            "                            method='POST',\n"
            "                        )\n"
            "                        with urllib.request.urlopen(req, timeout=2) as wr:\n"
            "                            wr.read()\n"
            "                    except Exception:\n"
            "                        remaining.append(w)\n"
            "                pending = remaining\n"
            "                if not pending:\n"
            "                    sys.exit(0)\n"
            "    except Exception:\n"
            "        pass\n"
            "    time.sleep(0.25)\n"
        )
        with open(os.devnull, "rb") as devnull_r, open(os.devnull, "wb") as devnull_w:
            subprocess.Popen(
                [sys.executable, "-c", handoff_code, origin, str(proc.pid), *[str(w) for w in extra_watchers]],
                stdin=devnull_r,
                stdout=devnull_w,
                stderr=devnull_w,
                start_new_session=True,
            )
    sys.exit(0)
for wpid in extra_watchers:
    try:
        req = urllib.request.Request(
            f"{origin}/__bili/watcher",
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
REMOTE_EOF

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
