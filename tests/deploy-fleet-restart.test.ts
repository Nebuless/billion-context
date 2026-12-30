import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { findLiveAttachableInstance } from "../src/launcher.ts";
import { sessionsDir } from "../src/paths.ts";

const SCRIPT_PATH = path.resolve("scripts/deploy-fleet.sh");
const OWN_SCRIPT = path.resolve("src/index.ts");
const OWN_FP = createHash("sha256").update(fs.readFileSync(OWN_SCRIPT)).digest("hex");

function extractRestartPython(): string {
    const src = fs.readFileSync(SCRIPT_PATH, "utf8");
    const m = src.match(/<<'PY'\n([\s\S]*?)\nPY\n/);
    assert.ok(m, "deploy-fleet.sh contains <<'PY' restart heredoc");
    return m[1];
}

function isPidAlive(pid: number): boolean {
    try {
        process.kill(pid, 0);
        return true;
    } catch {
        return false;
    }
}

function makeFakeBili(tmpDir: string, recordPath: string, stayAliveSec = 10): string {
    const binPath = path.join(tmpDir, "fake-bili.sh");
    const script = `#!/usr/bin/env python3
import json, os, sys, time
with open(${JSON.stringify(recordPath)}, "w", encoding="utf-8") as f:
    json.dump({
        "pid": os.getpid(),
        "argv": sys.argv[1:],
        "BILI_LAUNCHER_LANE": os.environ.get("BILI_LAUNCHER_LANE"),
        "BILI_PARENT_PID": os.environ.get("BILI_PARENT_PID"),
        "BILI_ENCRYPTION_KEY": os.environ.get("BILI_ENCRYPTION_KEY"),
    }, f)
if ${stayAliveSec} > 0:
    time.sleep(${stayAliveSec})
`;
    fs.writeFileSync(binPath, script, { mode: 0o755 });
    return binPath;
}

async function startMockHealthServer(
    onHealth: () => { status?: number; ok: boolean; watchdog?: { armed: boolean; watchers: number[] } },
    registeredWatchers: number[],
): Promise<{ server: http.Server; origin: string }> {
    const server = http.createServer((req, res) => {
        if (req.method === "GET" && req.url === "/__bili/health") {
            const payload = onHealth();
            res.writeHead(payload.status ?? 200, { "Content-Type": "application/json" });
            res.end(JSON.stringify(payload));
            return;
        }
        if (req.method === "POST" && req.url === "/__bili/watcher") {
            let body = "";
            req.on("data", (c) => { body += c; });
            req.on("end", () => {
                try {
                    const parsed = JSON.parse(body);
                    if (typeof parsed.pid === "number") registeredWatchers.push(parsed.pid);
                } catch {}
                res.writeHead(200, { "Content-Type": "application/json" });
                res.end(JSON.stringify({ ok: true }));
            });
            return;
        }
        res.writeHead(404);
        res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address();
    assert.ok(addr && typeof addr !== "string");
    return { server, origin: `http://127.0.0.1:${addr.port}` };
}

const POSIX_SKIP = process.platform === "win32"
    ? "scripts/deploy-fleet.sh restart fixtures require POSIX (shebang + SIGTERM)"
    : false;

function runRestartScript(
    pySrc: string,
    fakeBili: string,
    snapPath: string,
    stopPolls = 5,
    healthPolls = 5,
): Promise<{ status: number | null; stdout: string; stderr: string }> {
    return new Promise((resolve, reject) => {
        const child = spawn("python3", ["-", fakeBili, snapPath, String(stopPolls), String(healthPolls)], {
            env: { ...process.env },
            stdio: ["pipe", "pipe", "pipe"],
        });
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (d) => { stdout += d.toString(); });
        child.stderr.on("data", (d) => { stderr += d.toString(); });
        child.on("error", reject);
        child.on("close", (status) => resolve({ status, stdout, stderr }));
        child.stdin.end(pySrc);
    });
}

function spawnSleeper(ignoreSigterm = false): ReturnType<typeof spawn> {
    const code = ignoreSigterm
        ? "import signal, time; signal.signal(signal.SIGTERM, signal.SIG_IGN); print('ready', flush=True); time.sleep(30)"
        : "import time; print('ready', flush=True); time.sleep(30)";
    return spawn("python3", ["-c", code], { stdio: ["ignore", "pipe", "ignore"] });
}

async function waitReady(child: ReturnType<typeof spawn>): Promise<void> {
    await new Promise<void>((resolve, reject) => {
        child.stdout!.once("data", () => resolve());
        child.once("error", reject);
        child.once("exit", (c) => reject(new Error(`helper exited early: ${c}`)));
    });
}

function freshDeadPid(): number {
    const p = spawn("python3", ["-c", "pass"], { stdio: "ignore" });
    const pid = p.pid!;
    spawnSync("python3", ["-c", `import os, time\nfor _ in range(50):\n try: os.kill(${pid}, 0); time.sleep(0.01)\n except ProcessLookupError: break`]);
    return pid;
}

test("deploy-fleet.sh writes snapshot to a mode-0600 file and resolves instance-file origin/ACP_PORT", () => {
    const src = fs.readFileSync(SCRIPT_PATH, "utf8");
    assert.ok(src.includes('chmod 600 "$DAEMON_SNAP"'), "snapshot file is chmod 600");
    assert.ok(!src.includes('python3 - "$BILI_BIN" "$DAEMON_JSON"'), "secrets never passed via argv");
    assert.ok(src.includes("find_instance_for_pid"), "resolves origin/lane from instances/*.json");
    assert.ok(src.includes("ACP_PORT"), "falls back to ACP_PORT / BILI_PORT");
});

test("restart gate (non-triggering): refreshes watchers before stop, preserves lane + secret env, re-registers extra watchers, and unlinks snap", { skip: POSIX_SKIP }, async (t) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-deploy-ok-"));
    const recordPath = path.join(tmpDir, "spawned.json");
    const fakeBili = makeFakeBili(tmpDir, recordPath);
    const oldDaemon = spawnSleeper(false);
    const watcher1 = spawnSleeper(false);
    const watcher2 = spawnSleeper(false);
    t.after(() => {
        if (fs.existsSync(recordPath)) {
            try {
                const rec = JSON.parse(fs.readFileSync(recordPath, "utf8"));
                if (typeof rec.pid === "number") process.kill(rec.pid, "SIGKILL");
            } catch {}
        }
        for (const c of [oldDaemon, watcher1, watcher2]) {
            try { c.kill("SIGKILL"); } catch {}
        }
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });
    await Promise.all([waitReady(oldDaemon), waitReady(watcher1), waitReady(watcher2)]);

    const registered: number[] = [];
    // Simulate watcher2 attaching while `npm install -g` was running (absent from initial snapshot, present on pre-stop health refresh).
    const { server, origin } = await startMockHealthServer(
        () => ({ ok: true, watchdog: { armed: true, watchers: [watcher1.pid!, watcher2.pid!] } }),
        registered,
    );
    t.after(() => server.close());

    const snapPath = path.join(tmpDir, "snap.json");
    fs.writeFileSync(snapPath, JSON.stringify({
        pid: oldDaemon.pid!,
        start_args: ["--host", "127.0.0.1", "--port", "18791"],
        origin,
        env: {
            BILI_LAUNCHER_LANE: "antigravity",
            BILI_ENCRYPTION_KEY: "top-secret-key",
        },
        health_ok: true,
        watchdog_armed: true,
        watchers: [watcher1.pid!],
    }), { mode: 0o600 });

    const res = await runRestartScript(extractRestartPython(), fakeBili, snapPath);
    assert.equal(res.status, 0, `expected exit 0, stderr=${res.stderr}`);
    assert.equal(fs.existsSync(snapPath), false, "snapshot file is unlinked after reading");

    // Wait briefly for fakeBili child to flush recordPath and oldDaemon to exit
    for (let i = 0; i < 30 && !fs.existsSync(recordPath); i++) {
        await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(isPidAlive(oldDaemon.pid!), false, "old daemon was terminated");
    assert.ok(fs.existsSync(recordPath), "replacement bili was spawned");
    const spawned = JSON.parse(fs.readFileSync(recordPath, "utf8"));
    assert.deepEqual(spawned.argv, ["start", "--host", "127.0.0.1", "--port", "18791"]);
    assert.equal(spawned.BILI_LAUNCHER_LANE, "antigravity");
    assert.equal(spawned.BILI_ENCRYPTION_KEY, "top-secret-key");
    assert.equal(spawned.BILI_PARENT_PID, String(watcher1.pid!));
    assert.deepEqual(registered, [watcher2.pid!], "watcher attached during npm install was refreshed and re-registered");
});

test("restart gate (delayed startup): retains and re-registers extra watchers via detached handoff after health probe window expires", { skip: POSIX_SKIP }, async (t) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-deploy-slow-"));
    const recordPath = path.join(tmpDir, "spawned.json");
    const fakeBili = makeFakeBili(tmpDir, recordPath, 15);
    const oldDaemon = spawnSleeper(false);
    const watcher1 = spawnSleeper(false);
    const watcher2 = spawnSleeper(false);
    t.after(() => {
        if (fs.existsSync(recordPath)) {
            try {
                const rec = JSON.parse(fs.readFileSync(recordPath, "utf8"));
                if (typeof rec.pid === "number") process.kill(rec.pid, "SIGKILL");
            } catch {}
        }
        for (const c of [oldDaemon, watcher1, watcher2]) {
            try { c.kill("SIGKILL"); } catch {}
        }
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });
    await Promise.all([waitReady(oldDaemon), waitReady(watcher1), waitReady(watcher2)]);

    let phase: "pre-stop" | "starting" | "ready" = "pre-stop";
    const registered: number[] = [];
    const { server, origin } = await startMockHealthServer(
        () => {
            if (phase === "pre-stop") {
                phase = "starting";
                return { status: 200, ok: true, watchdog: { armed: true, watchers: [watcher1.pid!, watcher2.pid!] } };
            }
            if (phase === "starting") {
                return { status: 503, ok: false };
            }
            return { status: 200, ok: true, watchdog: { armed: true, watchers: [watcher1.pid!] } };
        },
        registered,
    );
    t.after(() => server.close());

    const snapPath = path.join(tmpDir, "snap.json");
    fs.writeFileSync(snapPath, JSON.stringify({
        pid: oldDaemon.pid!,
        start_args: ["--host", "127.0.0.1", "--port", "18791"],
        origin,
        env: { BILI_LAUNCHER_LANE: "antigravity" },
        health_ok: true,
        watchdog_armed: true,
        watchers: [watcher1.pid!],
    }), { mode: 0o600 });

    // health_polls=2 expires while server returns 503, spawning the detached handoff worker.
    const res = await runRestartScript(extractRestartPython(), fakeBili, snapPath, 5, 2);
    assert.equal(res.status, 0, `expected exit 0, stderr=${res.stderr}`);
    assert.match(res.stdout, /health check pending/);
    assert.deepEqual(registered, [], "watcher2 not registered while replacement is still returning 503");

    // Flip replacement health to 200 and verify the detached handoff worker delivers watcher2.
    phase = "ready";
    for (let i = 0; i < 40 && registered.length === 0; i++) {
        await new Promise((r) => setTimeout(r, 100));
    }
    assert.deepEqual(registered, [watcher2.pid!], "detached handoff worker registered watcher2 once replacement became healthy");
});

test("restart gate (triggering): failed health probe aborts destructive restart without killing daemon or spawning replacement", { skip: POSIX_SKIP }, async (t) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-deploy-failprobe-"));
    const recordPath = path.join(tmpDir, "spawned.json");
    const fakeBili = makeFakeBili(tmpDir, recordPath);
    const oldDaemon = spawnSleeper(false);
    t.after(() => {
        try { oldDaemon.kill("SIGKILL"); } catch {}
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });
    await waitReady(oldDaemon);

    const snapPath = path.join(tmpDir, "snap.json");
    fs.writeFileSync(snapPath, JSON.stringify({
        pid: oldDaemon.pid!,
        start_args: ["--host", "127.0.0.1", "--port", "18791"],
        origin: "http://127.0.0.1:1",
        env: { BILI_LAUNCHER_LANE: "antigravity" },
        health_ok: false,
        watchdog_armed: true,
        watchers: [],
    }), { mode: 0o600 });

    const res = await runRestartScript(extractRestartPython(), fakeBili, snapPath);
    assert.equal(res.status, 0, `expected graceful skip exit 0, stderr=${res.stderr}`);
    assert.match(res.stdout, /skipping destructive restart/);
    assert.equal(isPidAlive(oldDaemon.pid!), true, "running daemon was NOT killed when health probe failed");
    assert.equal(fs.existsSync(recordPath), false, "no replacement daemon was spawned");
});

test("restart gate (triggering): ownerless launcher daemon with healthy empty watcher set is stopped and not respawned", { skip: POSIX_SKIP }, async (t) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-deploy-ownerless-"));
    const recordPath = path.join(tmpDir, "spawned.json");
    const fakeBili = makeFakeBili(tmpDir, recordPath);
    const oldDaemon = spawnSleeper(false);
    t.after(() => {
        try { oldDaemon.kill("SIGKILL"); } catch {}
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });
    await waitReady(oldDaemon);

    const registered: number[] = [];
    const { server, origin } = await startMockHealthServer(
        () => ({ ok: true, watchdog: { armed: true, watchers: [] } }),
        registered,
    );
    t.after(() => server.close());

    const deadParent = freshDeadPid();
    const snapPath = path.join(tmpDir, "snap.json");
    fs.writeFileSync(snapPath, JSON.stringify({
        pid: oldDaemon.pid!,
        start_args: ["--host", "127.0.0.1", "--port", "18791"],
        origin,
        env: { BILI_LAUNCHER_LANE: "antigravity", BILI_PARENT_PID: String(deadParent) },
        health_ok: true,
        watchdog_armed: true,
        watchers: [],
    }), { mode: 0o600 });

    const res = await runRestartScript(extractRestartPython(), fakeBili, snapPath);
    assert.equal(res.status, 0, `expected exit 0, stderr=${res.stderr}`);
    assert.match(res.stdout, /leaving stopped for next launcher spawn/);
    assert.equal(isPidAlive(oldDaemon.pid!), false, "ownerless daemon was stopped");
    assert.equal(fs.existsSync(recordPath), false, "no orphaned replacement was spawned");
});

test("restart gate (triggering): daemon that ignores SIGTERM fails loudly without spawning a second writer", { skip: POSIX_SKIP }, async (t) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-deploy-stubborn-"));
    const recordPath = path.join(tmpDir, "spawned.json");
    const fakeBili = makeFakeBili(tmpDir, recordPath);
    const stubbornDaemon = spawnSleeper(true);
    const watcher = spawnSleeper(false);
    t.after(() => {
        for (const c of [stubbornDaemon, watcher]) {
            try { c.kill("SIGKILL"); } catch {}
        }
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });
    await Promise.all([waitReady(stubbornDaemon), waitReady(watcher)]);

    const registered: number[] = [];
    const { server, origin } = await startMockHealthServer(
        () => ({ ok: true, watchdog: { armed: true, watchers: [watcher.pid!] } }),
        registered,
    );
    t.after(() => server.close());

    const snapPath = path.join(tmpDir, "snap.json");
    fs.writeFileSync(snapPath, JSON.stringify({
        pid: stubbornDaemon.pid!,
        start_args: ["--host", "127.0.0.1", "--port", "18791"],
        origin,
        env: { BILI_LAUNCHER_LANE: "antigravity" },
        health_ok: true,
        watchdog_armed: true,
        watchers: [watcher.pid!],
    }), { mode: 0o600 });

    const res = await runRestartScript(extractRestartPython(), fakeBili, snapPath);
    assert.equal(res.status, 1, "exits non-zero when old daemon refuses SIGTERM");
    assert.match(res.stderr, /refusing to spawn a second writer/);
    assert.equal(isPidAlive(stubbornDaemon.pid!), true, "stubborn daemon still alive");
    assert.equal(fs.existsSync(recordPath), false, "did NOT spawn a duplicate writer");
});

test("antigravity lane attach succeeds when daemon preserves lane + armed watchdog, and rejects un-laned unarmed daemon", async () => {
    const sharedRecord = {
        origin: "http://127.0.0.1:18791",
        instanceId: "inst-agy-1",
        pid: process.pid,
        startedAt: Date.now(),
        host: "127.0.0.1",
        port: 18791,
        passthrough: false,
        mitmDomains: [] as string[],
        modelWindows: {},
        codeFingerprint: OWN_FP,
        sessionsDir: sessionsDir(),
    };

    const attached = await findLiveAttachableInstance(
        { host: "127.0.0.1", port: 0, passthrough: false, debug: false, lane: "antigravity" },
        {
            fetchHealthInfo: async () => ({
                ok: true,
                instanceId: "inst-agy-1",
                pid: process.pid,
                watchdog: { armed: true, watchers: [process.pid] },
            }),
            readInstanceFile: () => ({ ...sharedRecord, lane: "antigravity" }),
            scriptPath: OWN_SCRIPT,
            resolveAttachPolicy: () => "own-lane",
            resolveAttachExternal: () => false,
        },
    );
    assert.ok(attached, "antigravity launcher attaches to restarted daemon with lane=antigravity and armed watchdog");
    assert.equal(attached.origin, "http://127.0.0.1:18791");

    const diags: string[] = [];
    const skipped = await findLiveAttachableInstance(
        { host: "127.0.0.1", port: 0, passthrough: false, debug: false, lane: "antigravity" },
        {
            fetchHealthInfo: async () => ({
                ok: true,
                instanceId: "inst-agy-1",
                pid: process.pid,
                watchdog: { armed: false, watchers: [] },
            }),
            readInstanceFile: () => sharedRecord,
            scriptPath: OWN_SCRIPT,
            resolveAttachPolicy: () => "own-lane",
            resolveAttachExternal: () => false,
            attachDiag: (m) => diags.push(m),
        },
    );
    assert.equal(skipped, undefined, "un-laned unarmed daemon is skipped");
    assert.ok(
        diags.some((d) => d.includes("not own lane and not an armed shared daemon")),
        `expected own-lane skip diagnostic, got: ${JSON.stringify(diags)}`,
    );
});
