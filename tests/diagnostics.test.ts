import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { listDiagnostics, pruneDiagnostics, recordDiagnostic } from "../src/diagnostics.js";

function mkTempRoot(): string {
    return fs.mkdtempSync(path.join(os.tmpdir(), "bili-diag-test-"));
}

describe("diagnostics store (A2 + B1)", () => {
    it("persists redacted records into severity subdirectories and lists them", () => {
        const rootDir = mkTempRoot();
        try {
            const res = recordDiagnostic(
                {
                    severity: "error",
                    category: "upstream_http_error",
                    provider: "generativelanguage.googleapis.com",
                    model: "gemini-3-pro",
                    operation: "google",
                    stage: "upstream_relay",
                    sessionId: "sess-1",
                    upstreamStatus: 503,
                    deliveryState: "not_started",
                    reason: "Authorization: Bearer sk-ant-secret1234567890abcdef from 203.0.113.42 failed",
                    nextAction: "retry later",
                },
                { rootDir },
            );
            assert.equal(res.persisted, true);
            if (!res.persisted) return;
            assert.ok(res.path.includes(`${path.sep}errors${path.sep}`));

            const disk = fs.readFileSync(res.path, "utf8");
            assert.ok(!disk.includes("sk-ant-secret1234567890abcdef"), "secret token must be redacted");
            assert.ok(!disk.includes("203.0.113.42"), "public IP must be masked");

            const summary = listDiagnostics({ rootDir });
            assert.equal(summary.retainedCount, 1);
            assert.equal(summary.bySeverity.error, 1);
            assert.equal(summary.records[0]?.id, res.id);
        } finally {
            fs.rmSync(rootDir, { recursive: true, force: true });
        }
    });

    it("enforces 7-day age expiry and shared global byte cap oldest-first across all severities", () => {
        const rootDir = mkTempRoot();
        try {
            const dayMs = 24 * 60 * 60 * 1000;
            const t0 = Date.parse("2026-12-01T00:00:00.000Z");

            // Write an old record (8 days before tNow)
            const oldRec = recordDiagnostic(
                {
                    severity: "info",
                    category: "old_info",
                    provider: "p",
                    model: "m",
                    operation: "op",
                    stage: "s",
                    reason: "expired record",
                    nextAction: "none",
                },
                { rootDir, now: () => t0 },
            );
            assert.equal(oldRec.persisted, true);

            // Write 2 recent records (error + warning) and then enforce a tight shared cap
            const tNow = t0 + 8 * dayMs;
            const r1 = recordDiagnostic(
                {
                    severity: "warning",
                    category: "w1",
                    provider: "p",
                    model: "m",
                    operation: "op",
                    stage: "s",
                    reason: "A".repeat(400),
                    nextAction: "none",
                },
                { rootDir, now: () => tNow },
            );
            assert.equal(r1.persisted, true);

            const r2 = recordDiagnostic(
                {
                    severity: "error",
                    category: "e2",
                    provider: "p",
                    model: "m",
                    operation: "op",
                    stage: "s",
                    reason: "B".repeat(400),
                    nextAction: "none",
                },
                { rootDir, now: () => tNow + 1000, maxBytes: 1200 },
            );
            assert.equal(r2.persisted, true);

            const list = listDiagnostics({ rootDir, now: () => tNow + 1000 });
            // Expired info record and older warning record must both be gone; newest error survives.
            assert.equal(list.retainedCount, 1);
            assert.equal(list.records[0]?.category, "e2");
            assert.ok(list.totalBytes <= 1200);
        } finally {
            fs.rmSync(rootDir, { recursive: true, force: true });
        }
    });

    it("reclaims stale lock from dead PID but does NOT steal lock held by live PID", () => {
        const rootDir = mkTempRoot();
        try {
            fs.mkdirSync(rootDir, { recursive: true });
            const lockPath = path.join(rootDir, ".lock");

            // 1. Live PID lock (our own PID) with fresh timestamp -> must timeout cleanly without stealing.
            fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, createdAt: Date.now() }), "utf8");
            const blocked = recordDiagnostic(
                {
                    severity: "error",
                    category: "locked",
                    provider: "p",
                    model: "m",
                    operation: "op",
                    stage: "s",
                    reason: "should fail with lock_timeout",
                    nextAction: "none",
                },
                { rootDir, lockWaitMs: 60, staleLockMs: 60_000 },
            );
            assert.equal(blocked.persisted, false);
            if (!blocked.persisted) assert.equal(blocked.reason, "lock_timeout");
            assert.equal(fs.existsSync(lockPath), true, "live lock must not be deleted");

            // 2. Dead PID lock -> must be reclaimed and write succeeds.
            fs.writeFileSync(lockPath, JSON.stringify({ pid: 99999999, createdAt: Date.now() }), "utf8");
            const recovered = recordDiagnostic(
                {
                    severity: "info",
                    category: "recovered",
                    provider: "p",
                    model: "m",
                    operation: "op",
                    stage: "s",
                    reason: "stale dead pid reclaimed",
                    nextAction: "none",
                },
                { rootDir, lockWaitMs: 200, staleLockMs: 60_000 },
            );
            assert.equal(recovered.persisted, true);
            assert.equal(fs.existsSync(lockPath), false, "lock must be released after write");

            const pruned = pruneDiagnostics({ rootDir });
            assert.equal(pruned.remainingFiles, 1);
        } finally {
            fs.rmSync(rootDir, { recursive: true, force: true });
        }
    });

    it("refuses write with explicit reason when single record exceeds capacity", () => {
        const rootDir = mkTempRoot();
        try {
            const res = recordDiagnostic(
                {
                    severity: "error",
                    category: "tiny_cap",
                    provider: "p",
                    model: "m",
                    operation: "op",
                    stage: "s",
                    reason: "too big for 100 byte cap",
                    nextAction: "none",
                },
                { rootDir, maxBytes: 100 },
            );
            assert.equal(res.persisted, false);
            if (!res.persisted) assert.equal(res.reason, "record_exceeds_capacity");
        } finally {
            fs.rmSync(rootDir, { recursive: true, force: true });
        }
    });
});
