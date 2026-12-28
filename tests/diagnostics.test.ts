import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { listDiagnostics, pruneDiagnostics, recordDiagnostic, scrubDiagnosticText } from "../src/diagnostics.js";

function mkTempRoot(): string {
    return fs.mkdtempSync(path.join(os.tmpdir(), "bili-diag-test-"));
}

describe("diagnostics store (A2 + B1)", () => {
    it("strips URL userinfo, query strings, secrets, and IPs BEFORE truncation", () => {
        const raw =
            "POST https://alice:supersecret@api.example.com/v1/models?key=AIzaSySecretKey12345&alt=sse " +
            "Authorization: Bearer sk-ant-secret1234567890abcdef from 203.0.113.42 " +
            "x".repeat(600);
        const scrubbed = scrubDiagnosticText(raw, 256);
        assert.ok(!scrubbed.includes("supersecret"), "URL password must be stripped");
        assert.ok(!scrubbed.includes("AIzaSySecretKey12345"), "URL query key must be stripped before truncation");
        assert.ok(!scrubbed.includes("sk-ant-secret1234567890abcdef"), "bearer token must be redacted");
        assert.ok(!scrubbed.includes("203.0.113.42"), "public IP must be masked");
        assert.ok(scrubbed.length <= 256);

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
                    reason: raw,
                    nextAction: "retry later",
                },
                { rootDir },
            );
            assert.equal(res.persisted, true);
            if (!res.persisted) return;
            assert.ok(res.path.includes(`${path.sep}errors${path.sep}`));
            const disk = fs.readFileSync(res.path, "utf8");
            assert.ok(!disk.includes("supersecret"));
            assert.ok(!disk.includes("AIzaSySecretKey12345"));
            assert.ok(!disk.includes("sk-ant-secret1234567890abcdef"));
            assert.ok(!disk.includes("203.0.113.42"));

            const summary = listDiagnostics({ rootDir });
            assert.equal(summary.retainedCount, 1);
            assert.equal(summary.bySeverity.error, 1);
            assert.equal(summary.records[0]?.id, res.id);
        } finally {
            fs.rmSync(rootDir, { recursive: true, force: true });
        }
    });

    it("enforces 7-day age expiry, shared global byte cap oldest-first, and reaps abandoned .tmp files", () => {
        const rootDir = mkTempRoot();
        try {
            const dayMs = 24 * 60 * 60 * 1000;
            const t0 = Date.parse("2026-12-01T00:00:00.000Z");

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

            // Plant an abandoned .tmp file from a dead PID
            const staleTmp = path.join(rootDir, "errors", ".diag_abandoned.99999999.tmp");
            fs.writeFileSync(staleTmp, "partial write", "utf8");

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
            assert.equal(fs.existsSync(staleTmp), false, "abandoned .tmp file from dead PID must be reaped");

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
            assert.equal(list.retainedCount, 1);
            assert.equal(list.records[0]?.category, "e2");
            assert.ok(list.totalBytes <= 1200);
        } finally {
            fs.rmSync(rootDir, { recursive: true, force: true });
        }
    });

    it("never steals lock from an aged live PID, reclaims dead PID lock, and reports lock failure on prune", () => {
        const rootDir = mkTempRoot();
        try {
            fs.mkdirSync(rootDir, { recursive: true });
            const lockPath = path.join(rootDir, ".lock");

            // 1. Aged live PID lock (our own PID, created 10 minutes ago) -> MUST NOT be stolen!
            fs.writeFileSync(
                lockPath,
                JSON.stringify({ pid: process.pid, token: "live-owner", createdAt: Date.now() - 600_000 }),
                "utf8",
            );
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
                { rootDir, lockWaitMs: 50, staleLockMs: 1000 },
            );
            assert.equal(blocked.persisted, false);
            if (!blocked.persisted) assert.equal(blocked.reason, "lock_timeout");
            assert.equal(fs.existsSync(lockPath), true, "aged live lock must NOT be stolen");

            const pruneBlocked = pruneDiagnostics({ rootDir, lockWaitMs: 40, staleLockMs: 1000 });
            assert.equal(pruneBlocked.acquiredLock, false, "pruneDiagnostics must surface lock acquisition failure");

            // 2. Dead PID lock -> reclaimed atomically via quarantine rename and write succeeds.
            fs.writeFileSync(
                lockPath,
                JSON.stringify({ pid: 99999999, token: "dead-owner", createdAt: Date.now() }),
                "utf8",
            );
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
            assert.equal(pruned.acquiredLock, true);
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
