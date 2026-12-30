import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { findLiveAttachableInstance } from "../src/launcher.ts";
import { sessionsDir } from "../src/paths.ts";

const SCRIPT_PATH = path.resolve("scripts/deploy-fleet.sh");
const OWN_SCRIPT = path.resolve("src/index.ts");
const OWN_FP = createHash("sha256").update(fs.readFileSync(OWN_SCRIPT)).digest("hex");

test("deploy-fleet.sh preserves launcher lane, BILI_PARENT_PID, and live watchdog watchers across restarts", () => {
    const src = fs.readFileSync(SCRIPT_PATH, "utf8");
    assert.ok(src.includes("/proc/{pid}/environ"), "reads running daemon environ before stopping it");
    assert.ok(src.includes("chmod 600 \"$DAEMON_SNAP\""), "writes env snapshot to a mode-0600 file rather than passing secrets via argv");
    assert.ok(src.includes("os.unlink(snap_path)"), "unlinks snapshot file immediately after reading");
    assert.ok(src.includes("find_instance_for_pid"), "resolves daemon origin and lane from instance files before falling back to env/argv");
    assert.ok(src.includes("ACP_PORT"), "honors ACP_PORT / BILI_PORT when instance file is absent");
    assert.ok(src.includes("if launcher_owned and not health_ok:"), "refuses destructive restart when pre-install health probe fails");
    assert.ok(src.includes("refusing to spawn a second writer"), "refuses to spawn if previous daemon did not exit after SIGTERM");
    assert.ok(src.includes("BILI_LAUNCHER_LANE"), "preserves BILI_LAUNCHER_LANE on restart");
    assert.ok(src.includes("BILI_PARENT_PID"), "re-arms watchdog via BILI_PARENT_PID from live watchers");
    assert.ok(src.includes("/__bili/watcher"), "re-registers additional live watchers after restart");
    assert.ok(src.includes("BILI_SPAWN_FINGERPRINT"), "strips stale spawn fingerprint so restarted build stamps its own");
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

    // Positive: restarted daemon with preserved lane + armed watchdog is attachable by new antigravity sessions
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

    // Negative: un-laned, unarmed daemon (pre-fix deploy-fleet.sh restart) is skipped by own-lane attach policy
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
