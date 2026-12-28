/**
 * Separate, bounded diagnostic persistence under ~/.bili/diagnostics/{errors,warnings,info}/
 * (Track 2 — Decisions A2 + B1).
 *
 * Design invariants:
 * - Acyclic with src/logger.ts: imports redaction helpers from src/log-mask.ts directly.
 * - Cross-process lockfile (<root>/.lock) with token-verified release and atomic rename-based
 *   stale-PID reclamation (never steals from a live PID; never infinite-loops on EACCES/ENOENT).
 * - Shared retention across errors/, warnings/, info/: 7-day age expiry + 1 GiB global cap,
 *   oldest-first eviction across all three directories, plus abandoned .tmp reaping under lock.
 * - Scrubbing strips URL userinfo and query strings BEFORE truncation so credentials cannot
 *   survive as truncated fragments.
 * - Atomic writes (temp file + rename, cleanup on failure) and explicit { persisted: false, reason }.
 */

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { maskIpsInText, redactSecretsInText } from "./log-mask.js";

export type DiagnosticSeverity = "error" | "warning" | "info";
type DiagnosticDeliveryState = "unknown" | "not_started" | "partial_stream" | "completed";

interface DiagnosticRecoveryDetail {
    attempted: boolean;
    outcome: "none" | "succeeded" | "rejected" | "failed";
    originalModel?: string;
    replacementModel?: string;
    reason?: string;
    attemptsUsed?: number;
}

interface DiagnosticRecordInput {
    severity: DiagnosticSeverity;
    category: string;
    provider: string;
    model: string;
    operation: string;
    stage: string;
    reason: string;
    nextAction: string;
    sessionId?: string;
    requestId?: string;
    upstreamStatus?: number;
    upstreamCode?: string;
    deliveryState?: DiagnosticDeliveryState;
    recovery?: DiagnosticRecoveryDetail;
    extra?: Record<string, string | number | boolean | null>;
}

interface DiagnosticRecord extends DiagnosticRecordInput {
    version: 1;
    id: string;
    ts: string;
    deliveryState: DiagnosticDeliveryState;
}

type DiagnosticPersistResult =
    | { persisted: true; id: string; path: string; severity: DiagnosticSeverity }
    | { persisted: false; id?: string; reason: string };

interface DiagnosticStoreOptions {
    rootDir?: string;
    maxBytes?: number;
    maxAgeMs?: number;
    lockWaitMs?: number;
    staleLockMs?: number;
    now?: () => number;
}

interface DiagnosticPruneSummary {
    acquiredLock: boolean;
    removedExpired: number;
    removedForCap: number;
    removedStaleTmp: number;
    remainingBytes: number;
    remainingFiles: number;
}

interface DiagnosticListSummary {
    rootDir: string;
    records: DiagnosticRecord[];
    totalBytes: number;
    retainedCount: number;
    bySeverity: Record<DiagnosticSeverity, number>;
}

const DEFAULT_MAX_BYTES = 1024 * 1024 * 1024; // 1 GiB shared across errors/warnings/info
const DEFAULT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
const DEFAULT_LOCK_WAIT_MS = 1500;
const DEFAULT_STALE_LOCK_MS = 30_000;
const MAX_RECORD_BYTES = 64 * 1024;
const MAX_TEXT_LEN = 2048;
const MAX_LOCK_ATTEMPTS = 200;

const SEVERITY_DIRS: Record<DiagnosticSeverity, string> = {
    error: "errors",
    warning: "warnings",
    info: "info",
};
const ALL_SEVERITIES: DiagnosticSeverity[] = ["error", "warning", "info"];

function defaultDiagnosticsDir(): string {
    const override = process.env.BILI_DIAGNOSTICS_DIR?.trim();
    if (override) return path.resolve(override);
    return path.join(os.homedir(), ".bili", "diagnostics");
}

/**
 * Strip URL credentials (userinfo + query strings) BEFORE redacting secrets/IPs and truncating.
 * Ensures `?key=...` and `https://user:pass@host` never leak even if the surrounding text is long.
 */
function stripUrlCredentials(text: string): string {
    return text.replace(/https?:\/\/[^\s"'<>)\]]+/gi, (rawUrl) => {
        try {
            const u = new URL(rawUrl);
            const hasUserinfo = u.username.length > 0 || u.password.length > 0;
            const hasQuery = u.search.length > 0;
            if (!hasUserinfo && !hasQuery) return rawUrl;
            if (hasUserinfo) {
                u.username = "redacted";
                u.password = "";
            }
            if (hasQuery) {
                u.search = "?[redacted]";
            }
            return u.toString();
        } catch {
            // Fallback for malformed URLs: strip userinfo and query substring
            return rawUrl
                .replace(/(https?:\/\/)[^/@\s]+@/i, "$1redacted@")
                .replace(/\?[^\s"'<>)\]]*/, "?[redacted]");
        }
    });
}

export function scrubDiagnosticText(value: string, maxLen = MAX_TEXT_LEN): string {
    const withoutUrlCreds = stripUrlCredentials(value);
    const scrubbed = maskIpsInText(redactSecretsInText(withoutUrlCreds));
    if (scrubbed.length <= maxLen) return scrubbed;
    return `${scrubbed.slice(0, maxLen - 14)}...[truncated]`;
}

function sanitizeExtra(
    extra: Record<string, string | number | boolean | null> | undefined,
): Record<string, string | number | boolean | null> | undefined {
    if (!extra) return undefined;
    const out: Record<string, string | number | boolean | null> = {};
    let count = 0;
    for (const [k, v] of Object.entries(extra)) {
        if (count >= 24) break;
        const safeKey = scrubDiagnosticText(k, 64);
        if (typeof v === "string") {
            out[safeKey] = scrubDiagnosticText(v, 512);
        } else if (typeof v === "number" || typeof v === "boolean" || v === null) {
            out[safeKey] = v;
        }
        count++;
    }
    return count > 0 ? out : undefined;
}

function isPidAlive(pid: number): boolean {
    if (!Number.isInteger(pid) || pid <= 0) return false;
    try {
        process.kill(pid, 0);
        return true;
    } catch (err: unknown) {
        const code = (err as NodeJS.ErrnoException | undefined)?.code;
        return code === "EPERM";
    }
}

function sleepSync(ms: number): void {
    const end = Date.now() + ms;
    const arr = new Int32Array(new SharedArrayBuffer(4));
    while (Date.now() < end) {
        const rem = end - Date.now();
        if (rem <= 0) break;
        Atomics.wait(arr, 0, 0, Math.min(rem, 25));
    }
}

function ensureLayout(rootDir: string): void {
    fs.mkdirSync(rootDir, { recursive: true, mode: 0o700 });
    for (const sev of ALL_SEVERITIES) {
        fs.mkdirSync(path.join(rootDir, SEVERITY_DIRS[sev]), { recursive: true, mode: 0o700 });
    }
}

interface LockGuard {
    release: () => void;
}

interface LockPayload {
    pid: number;
    token: string;
    createdAt: number;
}

function acquireLock(rootDir: string, nowFn: () => number, waitMs: number, staleLockMs: number): LockGuard | null {
    const lockPath = path.join(rootDir, ".lock");
    const deadline = nowFn() + Math.max(0, waitMs);
    const token = crypto.randomBytes(8).toString("hex");
    let attempts = 0;

    while (attempts < MAX_LOCK_ATTEMPTS) {
        attempts++;
        try {
            const fd = fs.openSync(lockPath, "wx", 0o600);
            const payload: LockPayload = { pid: process.pid, token, createdAt: nowFn() };
            try {
                fs.writeFileSync(fd, JSON.stringify(payload), "utf8");
            } finally {
                fs.closeSync(fd);
            }
            return {
                release: () => {
                    // Token-verified release: never unlink a lock owned by another process.
                    try {
                        const raw = fs.readFileSync(lockPath, "utf8");
                        const current = JSON.parse(raw) as Partial<LockPayload>;
                        if (current.token === token && current.pid === process.pid) {
                            fs.unlinkSync(lockPath);
                        }
                    } catch {
                        // Lock already gone or unreadable
                    }
                },
            };
        } catch (err: unknown) {
            const code = (err as NodeJS.ErrnoException | undefined)?.code;
            if (code !== "EEXIST") return null;

            // Inspect lock owner. Never steal from a live PID regardless of age.
            let stale = false;
            try {
                const raw = fs.readFileSync(lockPath, "utf8");
                const parsed = JSON.parse(raw) as Partial<LockPayload>;
                if (typeof parsed.pid === "number") {
                    if (!isPidAlive(parsed.pid)) {
                        stale = true;
                    }
                } else {
                    const st = fs.statSync(lockPath);
                    if (nowFn() - st.mtimeMs >= staleLockMs) stale = true;
                }
            } catch {
                // Unreadable/corrupt lock: reclaim only after staleLockMs.
                try {
                    const st = fs.statSync(lockPath);
                    if (nowFn() - st.mtimeMs >= staleLockMs) stale = true;
                } catch {
                    // Lock vanished; retry bounded by deadline/attempts.
                }
            }

            if (stale) {
                // Atomic rename-before-unlink prevents two concurrent reclaimers from
                // unlinking a successor's freshly created lock file.
                const quarantine = path.join(rootDir, `.lock.stale.${process.pid}.${crypto.randomBytes(4).toString("hex")}`);
                try {
                    fs.renameSync(lockPath, quarantine);
                    // Double-check quarantined lock is still dead/corrupt before deleting.
                    let safeToDelete = true;
                    try {
                        const q = JSON.parse(fs.readFileSync(quarantine, "utf8")) as Partial<LockPayload>;
                        if (typeof q.pid === "number" && isPidAlive(q.pid)) {
                            // A live process replaced .lock right before rename — restore best-effort.
                            safeToDelete = false;
                            try { fs.renameSync(quarantine, lockPath); } catch { /* ignore */ }
                        }
                    } catch {
                        // Corrupt stale lock -> delete
                    }
                    if (safeToDelete) {
                        try { fs.unlinkSync(quarantine); } catch { /* ignore */ }
                    }
                } catch {
                    // Another process reclaimed it or unlink/rename failed; fall through to deadline check.
                }
            }

            if (nowFn() >= deadline) return null;
            sleepSync(15);
        }
    }
    return null;
}

interface StoredFile {
    filePath: string;
    severity: DiagnosticSeverity;
    mtimeMs: number;
    size: number;
    name: string;
}

function reapAbandonedTmpLocked(rootDir: string, nowMs: number, staleLockMs: number): number {
    let removed = 0;
    for (const severity of ALL_SEVERITIES) {
        const dir = path.join(rootDir, SEVERITY_DIRS[severity]);
        let entries: string[];
        try {
            entries = fs.readdirSync(dir);
        } catch {
            continue;
        }
        for (const name of entries) {
            if (!name.startsWith(".") || !name.endsWith(".tmp")) continue;
            const filePath = path.join(dir, name);
            try {
                const st = fs.statSync(filePath);
                if (!st.isFile()) continue;
                const pidMatch = /\.(\d+)\.tmp$/.exec(name);
                const ownerPid = pidMatch ? Number(pidMatch[1]) : NaN;
                const ownerDead = Number.isInteger(ownerPid) && !isPidAlive(ownerPid);
                if (ownerDead || nowMs - st.mtimeMs >= staleLockMs) {
                    fs.unlinkSync(filePath);
                    removed++;
                }
            } catch {
                // Ignore races
            }
        }
    }
    return removed;
}

function scanStoredFiles(rootDir: string): StoredFile[] {
    const files: StoredFile[] = [];
    for (const severity of ALL_SEVERITIES) {
        const dir = path.join(rootDir, SEVERITY_DIRS[severity]);
        let entries: string[];
        try {
            entries = fs.readdirSync(dir);
        } catch {
            continue;
        }
        for (const name of entries) {
            if (!name.endsWith(".json")) continue;
            const filePath = path.join(dir, name);
            try {
                const st = fs.statSync(filePath);
                if (!st.isFile()) continue;
                files.push({ filePath, severity, mtimeMs: st.mtimeMs, size: st.size, name });
            } catch {
                // Skip concurrently deleted files
            }
        }
    }
    files.sort((a, b) => (a.mtimeMs !== b.mtimeMs ? a.mtimeMs - b.mtimeMs : a.name.localeCompare(b.name)));
    return files;
}

function enforceRetentionLocked(
    rootDir: string,
    nowMs: number,
    maxAgeMs: number,
    maxBytes: number,
    incomingBytes: number,
    staleLockMs: number,
): Omit<DiagnosticPruneSummary, "acquiredLock"> & { fits: boolean } {
    const removedStaleTmp = reapAbandonedTmpLocked(rootDir, nowMs, staleLockMs);
    const files = scanStoredFiles(rootDir);
    let removedExpired = 0;
    let removedForCap = 0;
    const kept: StoredFile[] = [];
    let totalBytes = 0;

    for (const f of files) {
        if (nowMs - f.mtimeMs > maxAgeMs) {
            try {
                fs.unlinkSync(f.filePath);
                removedExpired++;
                continue;
            } catch {
                // Failed deletion does NOT free space.
            }
        }
        kept.push(f);
        totalBytes += f.size;
    }

    const surviving: StoredFile[] = [];
    for (const f of kept) {
        if (totalBytes + incomingBytes > maxBytes) {
            try {
                fs.unlinkSync(f.filePath);
                totalBytes -= f.size;
                removedForCap++;
                continue;
            } catch {
                // Deletion failure does not count as freed space.
            }
        }
        surviving.push(f);
    }

    return {
        removedExpired,
        removedForCap,
        removedStaleTmp,
        remainingBytes: totalBytes,
        remainingFiles: surviving.length,
        fits: totalBytes + incomingBytes <= maxBytes,
    };
}

export function recordDiagnostic(
    input: DiagnosticRecordInput,
    opts: DiagnosticStoreOptions = {},
): DiagnosticPersistResult {
    const rootDir = opts.rootDir ?? defaultDiagnosticsDir();
    const maxBytes = opts.maxBytes ?? DEFAULT_MAX_BYTES;
    const maxAgeMs = opts.maxAgeMs ?? DEFAULT_MAX_AGE_MS;
    const lockWaitMs = opts.lockWaitMs ?? DEFAULT_LOCK_WAIT_MS;
    const staleLockMs = opts.staleLockMs ?? DEFAULT_STALE_LOCK_MS;
    const nowFn = opts.now ?? (() => Date.now());

    const nowMs = nowFn();
    const id = `diag_${nowMs.toString(36)}_${crypto.randomBytes(4).toString("hex")}`;
    const record: DiagnosticRecord = {
        version: 1,
        id,
        ts: new Date(nowMs).toISOString(),
        severity: input.severity,
        category: scrubDiagnosticText(input.category, 64),
        provider: scrubDiagnosticText(input.provider, 128),
        model: scrubDiagnosticText(input.model, 128),
        operation: scrubDiagnosticText(input.operation, 64),
        stage: scrubDiagnosticText(input.stage, 64),
        reason: scrubDiagnosticText(input.reason),
        nextAction: scrubDiagnosticText(input.nextAction, 512),
        deliveryState: input.deliveryState ?? "unknown",
        ...(input.sessionId ? { sessionId: scrubDiagnosticText(input.sessionId, 128) } : {}),
        ...(input.requestId ? { requestId: scrubDiagnosticText(input.requestId, 128) } : {}),
        ...(input.upstreamStatus !== undefined ? { upstreamStatus: input.upstreamStatus } : {}),
        ...(input.upstreamCode ? { upstreamCode: scrubDiagnosticText(input.upstreamCode, 128) } : {}),
        ...(input.recovery
            ? {
                  recovery: {
                      ...input.recovery,
                      ...(input.recovery.originalModel ? { originalModel: scrubDiagnosticText(input.recovery.originalModel, 128) } : {}),
                      ...(input.recovery.replacementModel ? { replacementModel: scrubDiagnosticText(input.recovery.replacementModel, 128) } : {}),
                      ...(input.recovery.reason ? { reason: scrubDiagnosticText(input.recovery.reason, 512) } : {}),
                  },
              }
            : {}),
        ...(input.extra ? { extra: sanitizeExtra(input.extra) } : {}),
    };

    const payload = `${JSON.stringify(record, null, 2)}\n`;
    const payloadBytes = Buffer.byteLength(payload, "utf8");
    if (payloadBytes > MAX_RECORD_BYTES || payloadBytes > maxBytes) {
        return { persisted: false, id, reason: "record_exceeds_capacity" };
    }

    try {
        ensureLayout(rootDir);
    } catch (err: unknown) {
        return { persisted: false, id, reason: `layout_error: ${(err as Error)?.message ?? String(err)}` };
    }

    const lock = acquireLock(rootDir, nowFn, lockWaitMs, staleLockMs);
    if (!lock) {
        return { persisted: false, id, reason: "lock_timeout" };
    }

    let tmpPath: string | undefined;
    try {
        const retention = enforceRetentionLocked(rootDir, nowMs, maxAgeMs, maxBytes, payloadBytes, staleLockMs);
        if (!retention.fits) {
            return { persisted: false, id, reason: "capacity_exceeded" };
        }

        const dir = path.join(rootDir, SEVERITY_DIRS[record.severity]);
        const stamp = record.ts.replace(/[:.]/g, "-");
        const finalPath = path.join(dir, `${stamp}-${id}.json`);
        tmpPath = path.join(dir, `.${id}.${process.pid}.tmp`);

        fs.writeFileSync(tmpPath, payload, { encoding: "utf8", mode: 0o600 });
        try {
            const mtime = new Date(nowMs);
            fs.utimesSync(tmpPath, mtime, mtime);
        } catch {
            // Non-fatal
        }
        fs.renameSync(tmpPath, finalPath);
        tmpPath = undefined;
        return { persisted: true, id, path: finalPath, severity: record.severity };
    } catch (err: unknown) {
        return { persisted: false, id, reason: `write_error: ${(err as Error)?.message ?? String(err)}` };
    } finally {
        if (tmpPath) {
            try { fs.unlinkSync(tmpPath); } catch { /* ignore */ }
        }
        lock.release();
    }
}

export function pruneDiagnostics(opts: DiagnosticStoreOptions = {}): DiagnosticPruneSummary {
    const rootDir = opts.rootDir ?? defaultDiagnosticsDir();
    const maxBytes = opts.maxBytes ?? DEFAULT_MAX_BYTES;
    const maxAgeMs = opts.maxAgeMs ?? DEFAULT_MAX_AGE_MS;
    const lockWaitMs = opts.lockWaitMs ?? DEFAULT_LOCK_WAIT_MS;
    const staleLockMs = opts.staleLockMs ?? DEFAULT_STALE_LOCK_MS;
    const nowFn = opts.now ?? (() => Date.now());

    if (!fs.existsSync(rootDir)) {
        return { acquiredLock: true, removedExpired: 0, removedForCap: 0, removedStaleTmp: 0, remainingBytes: 0, remainingFiles: 0 };
    }

    const lock = acquireLock(rootDir, nowFn, lockWaitMs, staleLockMs);
    if (!lock) {
        const files = scanStoredFiles(rootDir);
        const total = files.reduce((acc, f) => acc + f.size, 0);
        return { acquiredLock: false, removedExpired: 0, removedForCap: 0, removedStaleTmp: 0, remainingBytes: total, remainingFiles: files.length };
    }
    try {
        const res = enforceRetentionLocked(rootDir, nowFn(), maxAgeMs, maxBytes, 0, staleLockMs);
        return {
            acquiredLock: true,
            removedExpired: res.removedExpired,
            removedForCap: res.removedForCap,
            removedStaleTmp: res.removedStaleTmp,
            remainingBytes: res.remainingBytes,
            remainingFiles: res.remainingFiles,
        };
    } finally {
        lock.release();
    }
}

export function listDiagnostics(
    opts: DiagnosticStoreOptions & { limit?: number; severity?: DiagnosticSeverity } = {},
): DiagnosticListSummary {
    const rootDir = opts.rootDir ?? defaultDiagnosticsDir();
    const maxAgeMs = opts.maxAgeMs ?? DEFAULT_MAX_AGE_MS;
    const nowFn = opts.now ?? (() => Date.now());
    const limit = opts.limit ?? 50;

    const bySeverity: Record<DiagnosticSeverity, number> = { error: 0, warning: 0, info: 0 };
    if (!fs.existsSync(rootDir)) {
        return { rootDir, records: [], totalBytes: 0, retainedCount: 0, bySeverity };
    }

    const nowMs = nowFn();
    const files = scanStoredFiles(rootDir).filter((f) => nowMs - f.mtimeMs <= maxAgeMs);
    let totalBytes = 0;
    for (const f of files) {
        totalBytes += f.size;
        bySeverity[f.severity]++;
    }

    const filtered = opts.severity ? files.filter((f) => f.severity === opts.severity) : files;
    const newestFirst = [...filtered].reverse().slice(0, Math.max(0, limit));
    const records: DiagnosticRecord[] = [];
    for (const f of newestFirst) {
        try {
            const parsed = JSON.parse(fs.readFileSync(f.filePath, "utf8")) as DiagnosticRecord;
            if (parsed && parsed.version === 1 && typeof parsed.id === "string") {
                records.push(parsed);
            }
        } catch {
            // Skip corrupted file
        }
    }

    return {
        rootDir,
        records,
        totalBytes,
        retainedCount: files.length,
        bySeverity,
    };
}
