// Durable SQLite WAL store for the Antigravity Native Plugin (D5).
// Uses the repo's zero-dependency SQLite driver ladder (node:sqlite / bun:sqlite /
// better-sqlite3) with WAL mode and BEGIN IMMEDIATE transactions for multi-process
// safety across concurrent hook invocations, MCP server, handoff CLI, and archiver.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
    openSqliteDatabase,
    probeBuiltinSqlite,
    probeBunSqlite,
    probeHostBetterSqlite3,
    type SqliteDatabase,
} from "../storage/driver.js";
import type {
    ConversationRecord,
    HandoffJournalRecord,
    HandoffState,
    LineageRecord,
    OffloadRecord,
    TranscriptCursorRecord,
} from "./types.js";
import { DEFAULT_CONTEXT_WINDOW } from "./config.js";

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS agy_lineage (
    lineage_id TEXT PRIMARY KEY,
    root_conversation_id TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS agy_conversation (
    conversation_id TEXT PRIMARY KEY,
    lineage_id TEXT NOT NULL,
    generation INTEGER NOT NULL,
    root_conversation_id TEXT NOT NULL,
    parent_conversation_id TEXT,
    transcript_path TEXT,
    artifact_dir TEXT,
    model TEXT,
    context_window INTEGER NOT NULL DEFAULT 1000000,
    last_token_count INTEGER NOT NULL DEFAULT 0,
    last_provider_tokens INTEGER,
    anchor_message_count INTEGER NOT NULL DEFAULT 0,
    last_invocation_num INTEGER NOT NULL DEFAULT -1,
    last_nudge_invocation INTEGER NOT NULL DEFAULT -1,
    last_prepare_invocation INTEGER NOT NULL DEFAULT -1,
    last_trigger_invocation INTEGER NOT NULL DEFAULT -1,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_agy_conv_lineage ON agy_conversation(lineage_id, generation);

CREATE TABLE IF NOT EXISTS agy_kernel_state (
    conversation_id TEXT PRIMARY KEY,
    state_json TEXT NOT NULL,
    messages_json TEXT NOT NULL,
    updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS agy_content (
    content_hash TEXT PRIMARY KEY,
    content_text TEXT NOT NULL,
    byte_length INTEGER NOT NULL,
    token_count INTEGER NOT NULL,
    created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS agy_offload (
    offload_ref TEXT PRIMARY KEY,
    conversation_id TEXT NOT NULL,
    step_idx INTEGER NOT NULL,
    tool_name TEXT NOT NULL,
    content_hash TEXT NOT NULL,
    original_tokens INTEGER NOT NULL,
    stub_tokens INTEGER NOT NULL,
    stub_text TEXT NOT NULL,
    source_path TEXT,
    created_at INTEGER NOT NULL,
    UNIQUE(conversation_id, step_idx)
);
CREATE INDEX IF NOT EXISTS idx_agy_offload_conv ON agy_offload(conversation_id, step_idx);

CREATE TABLE IF NOT EXISTS agy_handoff_journal (
    handoff_id TEXT PRIMARY KEY,
    lineage_id TEXT NOT NULL,
    generation INTEGER NOT NULL,
    parent_conversation_id TEXT NOT NULL,
    child_conversation_id TEXT,
    state TEXT NOT NULL,
    reason TEXT NOT NULL,
    lease_owner TEXT NOT NULL,
    lease_expires_at INTEGER NOT NULL,
    seed_content_hash TEXT,
    child_acked_at INTEGER,
    error_message TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    UNIQUE(lineage_id, generation)
);
CREATE INDEX IF NOT EXISTS idx_agy_handoff_parent ON agy_handoff_journal(parent_conversation_id);
CREATE INDEX IF NOT EXISTS idx_agy_handoff_child ON agy_handoff_journal(child_conversation_id);

CREATE TABLE IF NOT EXISTS agy_cursor (
    conversation_id TEXT PRIMARY KEY,
    transcript_path TEXT NOT NULL,
    byte_offset INTEGER NOT NULL,
    last_step_idx INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);
`;

export function sha256Hex(text: string): string {
    return crypto.createHash("sha256").update(text, "utf8").digest("hex");
}

function rowToConversation(r: Record<string, unknown>): ConversationRecord {
    return {
        conversationId: String(r.conversation_id),
        lineageId: String(r.lineage_id),
        generation: Number(r.generation),
        rootConversationId: String(r.root_conversation_id),
        parentConversationId: r.parent_conversation_id === null || r.parent_conversation_id === undefined ? null : String(r.parent_conversation_id),
        transcriptPath: r.transcript_path === null || r.transcript_path === undefined ? null : String(r.transcript_path),
        artifactDir: r.artifact_dir === null || r.artifact_dir === undefined ? null : String(r.artifact_dir),
        model: r.model === null || r.model === undefined ? null : String(r.model),
        contextWindow: Number(r.context_window ?? DEFAULT_CONTEXT_WINDOW),
        lastTokenCount: Number(r.last_token_count ?? 0),
        lastProviderTokens: r.last_provider_tokens === null || r.last_provider_tokens === undefined ? null : Number(r.last_provider_tokens),
        anchorMessageCount: Number(r.anchor_message_count ?? 0),
        lastInvocationNum: Number(r.last_invocation_num ?? -1),
        lastNudgeInvocation: Number(r.last_nudge_invocation ?? -1),
        lastPrepareInvocation: Number(r.last_prepare_invocation ?? -1),
        lastTriggerInvocation: Number(r.last_trigger_invocation ?? -1),
        createdAt: Number(r.created_at),
        updatedAt: Number(r.updated_at),
    };
}

function rowToOffload(r: Record<string, unknown>): OffloadRecord {
    return {
        offloadRef: String(r.offload_ref),
        conversationId: String(r.conversation_id),
        stepIdx: Number(r.step_idx),
        toolName: String(r.tool_name),
        contentHash: String(r.content_hash),
        originalTokens: Number(r.original_tokens),
        stubTokens: Number(r.stub_tokens),
        stubText: String(r.stub_text),
        sourcePath: r.source_path === null || r.source_path === undefined ? null : String(r.source_path),
        createdAt: Number(r.created_at),
    };
}

function rowToJournal(r: Record<string, unknown>): HandoffJournalRecord {
    return {
        handoffId: String(r.handoff_id),
        lineageId: String(r.lineage_id),
        generation: Number(r.generation),
        parentConversationId: String(r.parent_conversation_id),
        childConversationId: r.child_conversation_id === null || r.child_conversation_id === undefined ? null : String(r.child_conversation_id),
        state: String(r.state) as HandoffState,
        reason: String(r.reason),
        leaseOwner: String(r.lease_owner),
        leaseExpiresAt: Number(r.lease_expires_at),
        seedContentHash: r.seed_content_hash === null || r.seed_content_hash === undefined ? null : String(r.seed_content_hash),
        childAckedAt: r.child_acked_at === null || r.child_acked_at === undefined ? null : Number(r.child_acked_at),
        errorMessage: r.error_message === null || r.error_message === undefined ? null : String(r.error_message),
        createdAt: Number(r.created_at),
        updatedAt: Number(r.updated_at),
    };
}

let sqliteBootstrapPromise: Promise<void> | null = null;

/** Ensure a SQLite engine is registered for standalone plugin processes
 *  (hooks, MCP server, handoff CLI, detached archiver) before opening
 *  AntigravityStore. On Bun, Node 22.13+ (builtin node:sqlite), or hosts with
 *  better-sqlite3 this returns immediately with zero I/O; on Node 20/21 or
 *  early Node 22 it loads the repo's verified self-bootstrap (`ensureSqliteEngine`). */
export async function ensureAntigravitySqliteEngine(env: NodeJS.ProcessEnv = process.env): Promise<void> {
    if (probeBunSqlite() || probeBuiltinSqlite() || probeHostBetterSqlite3()) {
        return;
    }
    if (!sqliteBootstrapPromise) {
        sqliteBootstrapPromise = (async () => {
            const { ensureSqliteEngine } = await import("../storage/engine-bootstrap.js");
            // AntigravityStore is SQLite-only (D5), so pass BILI_STORAGE_UNIFIED=full
            // to avoid skipping cache registration if the proxy lane uses legacy mode.
            await ensureSqliteEngine({ env: { ...env, BILI_STORAGE_UNIFIED: "full" } });
        })().catch(() => {
            sqliteBootstrapPromise = null;
        });
    }
    await sqliteBootstrapPromise;
}

/** Compute a deterministic offload ref derived from the full conversation ID
 *  so conversations sharing an 8-character prefix never collide on PK (Codex P2). */
export function formatOffloadRef(conversationId: string, stepIdx: number): string {
    const hash = crypto.createHash("sha256").update(conversationId).digest("hex").slice(0, 12);
    return `o${hash}-${stepIdx}`;
}

function chmodIfExists(filePath: string, mode: number): void {
    if (process.platform === "win32") return;
    try {
        fs.chmodSync(filePath, mode);
    } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code !== "ENOENT") {
            throw err;
        }
    }
}

function tightenSqlitePermissions(dbPath: string): void {
    if (process.platform === "win32" || dbPath === ":memory:") return;
    chmodIfExists(dbPath, 0o600);
    chmodIfExists(`${dbPath}-wal`, 0o600);
    chmodIfExists(`${dbPath}-shm`, 0o600);
}

export class AntigravityStore {
    private readonly db: SqliteDatabase;

    private constructor(db: SqliteDatabase, readonly dbPath: string) {
        this.db = db;
    }

    static open(dbPath: string, opts?: { readOnly?: boolean }): AntigravityStore {
        const readOnly = opts?.readOnly === true;
        if (!readOnly && dbPath !== ":memory:") {
            const dir = path.dirname(dbPath);
            fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
            if (process.platform !== "win32") {
                fs.chmodSync(dir, 0o700);
                // Pre-create DB file with 0o600 before SQLite opens/writes it,
                // and tighten any pre-existing DB / WAL / SHM files so raw
                // transcript history is never readable by other local users.
                if (!fs.existsSync(dbPath)) {
                    const fd = fs.openSync(dbPath, "a", 0o600);
                    fs.closeSync(fd);
                }
                tightenSqlitePermissions(dbPath);
            }
        }
        const { db } = openSqliteDatabase(dbPath, undefined, { readOnly });
        try {
            db.exec("PRAGMA busy_timeout = 5000;");
            if (!readOnly) {
                db.exec("PRAGMA journal_mode = WAL;");
                db.exec("PRAGMA synchronous = NORMAL;");
                db.exec(SCHEMA_SQL);
                // Tighten newly created WAL/SHM sidecar files after WAL init.
                tightenSqlitePermissions(dbPath);
                // Idempotent schema migration for existing DBs (C-3).
                const cols = db.prepare("PRAGMA table_info(agy_conversation)").all() as Array<{ name?: string }>;
                const colNames = new Set(cols.map((c) => c.name));
                if (!colNames.has("last_provider_tokens")) {
                    db.exec("ALTER TABLE agy_conversation ADD COLUMN last_provider_tokens INTEGER;");
                }
                if (!colNames.has("anchor_message_count")) {
                    db.exec("ALTER TABLE agy_conversation ADD COLUMN anchor_message_count INTEGER NOT NULL DEFAULT 0;");
                }
            }
        } catch (err) {
            try { db.close(); } catch {}
            throw err;
        }
        return new AntigravityStore(db, dbPath);
    }

    close(): void {
        if (this.db.open) this.db.close();
    }

    transaction<T>(fn: () => T): T {
        return this.db.transaction(fn);
    }

    // --- Lineage & Conversation ---

    ensureConversation(params: {
        conversationId: string;
        rootConversationId?: string;
        lineageId?: string;
        generation?: number;
        parentConversationId?: string | null;
        transcriptPath?: string | null;
        artifactDir?: string | null;
        model?: string | null;
        contextWindow?: number;
    }): ConversationRecord {
        return this.db.transaction(() => {
            const now = Date.now();
            const existing = this.getConversation(params.conversationId);
            if (existing) {
                const nextTranscript = params.transcriptPath ?? existing.transcriptPath;
                const nextArtifact = params.artifactDir ?? existing.artifactDir;
                const nextModel = params.model ?? existing.model;
                const nextWindow = params.contextWindow ?? existing.contextWindow;
                const nextRoot = params.rootConversationId ?? existing.rootConversationId;
                const nextLineage = params.lineageId ?? existing.lineageId;
                const nextGen = params.generation ?? existing.generation;
                const nextParent = params.parentConversationId !== undefined ? params.parentConversationId : existing.parentConversationId;
                this.db.prepare(
                    `UPDATE agy_conversation
                     SET lineage_id = ?, generation = ?, root_conversation_id = ?, parent_conversation_id = ?,
                         transcript_path = ?, artifact_dir = ?, model = ?, context_window = ?, updated_at = ?
                     WHERE conversation_id = ?`,
                ).run(
                    nextLineage,
                    nextGen,
                    nextRoot,
                    nextParent,
                    nextTranscript,
                    nextArtifact,
                    nextModel,
                    nextWindow,
                    now,
                    params.conversationId,
                );
                return this.getConversation(params.conversationId)!;
            }

            const rootId = params.rootConversationId || params.conversationId;
            const lineageId = params.lineageId || crypto.randomUUID();
            const generation = params.generation ?? 1;
            const existingLineage = this.getLineage(lineageId);
            if (!existingLineage) {
                this.db.prepare(
                    `INSERT INTO agy_lineage (lineage_id, root_conversation_id, created_at, updated_at)
                     VALUES (?, ?, ?, ?)`,
                ).run(lineageId, rootId, now, now);
            }
            this.db.prepare(
                `INSERT INTO agy_conversation (
                    conversation_id, lineage_id, generation, root_conversation_id, parent_conversation_id,
                    transcript_path, artifact_dir, model, context_window,
                    last_token_count, last_provider_tokens, anchor_message_count,
                    last_invocation_num, last_nudge_invocation,
                    last_prepare_invocation, last_trigger_invocation, created_at, updated_at
                 ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, 0, -1, -1, -1, -1, ?, ?)`,
            ).run(
                params.conversationId,
                lineageId,
                generation,
                rootId,
                params.parentConversationId ?? null,
                params.transcriptPath ?? null,
                params.artifactDir ?? null,
                params.model ?? null,
                params.contextWindow ?? DEFAULT_CONTEXT_WINDOW,
                now,
                now,
            );
            return this.getConversation(params.conversationId)!;
        });
    }

    getLineage(lineageId: string): LineageRecord | null {
        const row = this.db.prepare("SELECT * FROM agy_lineage WHERE lineage_id = ?").get(lineageId) as Record<string, unknown> | undefined;
        if (!row) return null;
        return {
            lineageId: String(row.lineage_id),
            rootConversationId: String(row.root_conversation_id),
            createdAt: Number(row.created_at),
            updatedAt: Number(row.updated_at),
        };
    }

    getConversation(conversationId: string): ConversationRecord | null {
        const row = this.db.prepare("SELECT * FROM agy_conversation WHERE conversation_id = ?").get(conversationId) as Record<string, unknown> | undefined;
        return row ? rowToConversation(row) : null;
    }

    listLineageConversations(lineageId: string): ConversationRecord[] {
        const rows = this.db.prepare(
            "SELECT * FROM agy_conversation WHERE lineage_id = ? ORDER BY generation ASC, created_at ASC",
        ).all(lineageId) as Record<string, unknown>[];
        return rows.map(rowToConversation);
    }

    getConversationByGeneration(lineageId: string, generation: number): ConversationRecord | null {
        const row = this.db.prepare(
            "SELECT * FROM agy_conversation WHERE lineage_id = ? AND generation = ? ORDER BY created_at DESC LIMIT 1",
        ).get(lineageId, generation) as Record<string, unknown> | undefined;
        return row ? rowToConversation(row) : null;
    }

    updateConversationMetrics(
        conversationId: string,
        patch: {
            model?: string | null;
            contextWindow?: number;
            lastTokenCount?: number;
            lastProviderTokens?: number | null;
            anchorMessageCount?: number;
            lastInvocationNum?: number;
            lastNudgeInvocation?: number;
            lastPrepareInvocation?: number;
            lastTriggerInvocation?: number;
        },
    ): void {
        const cur = this.getConversation(conversationId);
        if (!cur) return;
        this.db.prepare(
            `UPDATE agy_conversation
             SET model = ?, context_window = ?, last_token_count = ?,
                 last_provider_tokens = ?, anchor_message_count = ?,
                 last_invocation_num = ?,
                 last_nudge_invocation = ?, last_prepare_invocation = ?, last_trigger_invocation = ?, updated_at = ?
             WHERE conversation_id = ?`,
        ).run(
            patch.model !== undefined ? patch.model : cur.model,
            patch.contextWindow ?? cur.contextWindow,
            patch.lastTokenCount ?? cur.lastTokenCount,
            patch.lastProviderTokens !== undefined ? patch.lastProviderTokens : cur.lastProviderTokens,
            patch.anchorMessageCount !== undefined ? patch.anchorMessageCount : cur.anchorMessageCount,
            patch.lastInvocationNum ?? cur.lastInvocationNum,
            patch.lastNudgeInvocation ?? cur.lastNudgeInvocation,
            patch.lastPrepareInvocation ?? cur.lastPrepareInvocation,
            patch.lastTriggerInvocation ?? cur.lastTriggerInvocation,
            Date.now(),
            conversationId,
        );
    }

    // --- Kernel State ---

    loadKernelState(conversationId: string): { stateJson: string; messagesJson: string; updatedAt: number } | null {
        const row = this.db.prepare(
            "SELECT state_json, messages_json, updated_at FROM agy_kernel_state WHERE conversation_id = ?",
        ).get(conversationId) as Record<string, unknown> | undefined;
        if (!row) return null;
        return {
            stateJson: String(row.state_json),
            messagesJson: String(row.messages_json),
            updatedAt: Number(row.updated_at),
        };
    }

    saveKernelState(conversationId: string, stateJson: string, messagesJson: string): void {
        this.db.prepare(
            `INSERT INTO agy_kernel_state (conversation_id, state_json, messages_json, updated_at)
             VALUES (?, ?, ?, ?)
             ON CONFLICT(conversation_id) DO UPDATE SET
                 state_json = excluded.state_json,
                 messages_json = excluded.messages_json,
                 updated_at = excluded.updated_at`,
        ).run(conversationId, stateJson, messagesJson, Date.now());
    }

    // --- Content Store ---

    putContent(text: string, tokenCount: number): string {
        const hash = sha256Hex(text);
        const byteLength = Buffer.byteLength(text, "utf8");
        this.db.prepare(
            `INSERT OR IGNORE INTO agy_content (content_hash, content_text, byte_length, token_count, created_at)
             VALUES (?, ?, ?, ?, ?)`,
        ).run(hash, text, byteLength, tokenCount, Date.now());
        return hash;
    }

    getContent(contentHash: string): string | null {
        const row = this.db.prepare("SELECT content_text FROM agy_content WHERE content_hash = ?").get(contentHash) as Record<string, unknown> | undefined;
        return row ? String(row.content_text) : null;
    }

    // --- Offloads ---

    getOffloadByStep(conversationId: string, stepIdx: number): OffloadRecord | null {
        const row = this.db.prepare(
            "SELECT * FROM agy_offload WHERE conversation_id = ? AND step_idx = ?",
        ).get(conversationId, stepIdx) as Record<string, unknown> | undefined;
        return row ? rowToOffload(row) : null;
    }

    getOffloadByRef(offloadRef: string): OffloadRecord | null {
        const row = this.db.prepare("SELECT * FROM agy_offload WHERE offload_ref = ?").get(offloadRef) as Record<string, unknown> | undefined;
        return row ? rowToOffload(row) : null;
    }

    listOffloads(conversationId: string): OffloadRecord[] {
        const rows = this.db.prepare(
            "SELECT * FROM agy_offload WHERE conversation_id = ? ORDER BY step_idx ASC",
        ).all(conversationId) as Record<string, unknown>[];
        return rows.map(rowToOffload);
    }

    listLineageOffloads(lineageId: string): OffloadRecord[] {
        const rows = this.db.prepare(
            `SELECT o.* FROM agy_offload o
             JOIN agy_conversation c ON c.conversation_id = o.conversation_id
             WHERE c.lineage_id = ?
             ORDER BY c.generation ASC, o.step_idx ASC`,
        ).all(lineageId) as Record<string, unknown>[];
        return rows.map(rowToOffload);
    }

    saveOffload(params: {
        conversationId: string;
        stepIdx: number;
        toolName: string;
        originalText: string;
        originalTokens: number;
        stubTokens: number;
        stubText: string;
        sourcePath?: string | null;
    }): OffloadRecord {
        return this.db.transaction(() => {
            const existing = this.getOffloadByStep(params.conversationId, params.stepIdx);
            if (existing) return existing;
            const contentHash = this.putContent(params.originalText, params.originalTokens);
            const baseRef = formatOffloadRef(params.conversationId, params.stepIdx);
            let offloadRef = baseRef;
            let suffix = 1;
            while (this.getOffloadByRef(offloadRef)) {
                offloadRef = `${baseRef}_${suffix++}`;
            }
            const stubText = offloadRef === baseRef
                ? params.stubText
                : params.stubText.replaceAll(baseRef, offloadRef);
            this.db.prepare(
                `INSERT INTO agy_offload (
                    offload_ref, conversation_id, step_idx, tool_name, content_hash,
                    original_tokens, stub_tokens, stub_text, source_path, created_at
                 ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            ).run(
                offloadRef,
                params.conversationId,
                params.stepIdx,
                params.toolName,
                contentHash,
                params.originalTokens,
                params.stubTokens,
                stubText,
                params.sourcePath ?? null,
                Date.now(),
            );
            return this.getOffloadByRef(offloadRef)!;
        });
    }

    // --- Transcript Cursor ---

    getCursor(conversationId: string): TranscriptCursorRecord | null {
        const row = this.db.prepare("SELECT * FROM agy_cursor WHERE conversation_id = ?").get(conversationId) as Record<string, unknown> | undefined;
        if (!row) return null;
        return {
            conversationId: String(row.conversation_id),
            transcriptPath: String(row.transcript_path),
            byteOffset: Number(row.byte_offset),
            lastStepIdx: Number(row.last_step_idx),
            updatedAt: Number(row.updated_at),
        };
    }

    saveCursor(cursor: Omit<TranscriptCursorRecord, "updatedAt">): void {
        this.db.prepare(
            `INSERT INTO agy_cursor (conversation_id, transcript_path, byte_offset, last_step_idx, updated_at)
             VALUES (?, ?, ?, ?, ?)
             ON CONFLICT(conversation_id) DO UPDATE SET
                 transcript_path = excluded.transcript_path,
                 byte_offset = excluded.byte_offset,
                 last_step_idx = excluded.last_step_idx,
                 updated_at = excluded.updated_at`,
        ).run(cursor.conversationId, cursor.transcriptPath, cursor.byteOffset, cursor.lastStepIdx, Date.now());
    }

    // --- Handoff Journal (CAS + Lease) ---

    getHandoffById(handoffId: string): HandoffJournalRecord | null {
        const row = this.db.prepare("SELECT * FROM agy_handoff_journal WHERE handoff_id = ?").get(handoffId) as Record<string, unknown> | undefined;
        return row ? rowToJournal(row) : null;
    }

    getHandoffByLineageGen(lineageId: string, generation: number): HandoffJournalRecord | null {
        const row = this.db.prepare(
            "SELECT * FROM agy_handoff_journal WHERE lineage_id = ? AND generation = ?",
        ).get(lineageId, generation) as Record<string, unknown> | undefined;
        return row ? rowToJournal(row) : null;
    }

    getHandoffByParent(parentConversationId: string): HandoffJournalRecord | null {
        const row = this.db.prepare(
            "SELECT * FROM agy_handoff_journal WHERE parent_conversation_id = ? ORDER BY created_at DESC LIMIT 1",
        ).get(parentConversationId) as Record<string, unknown> | undefined;
        return row ? rowToJournal(row) : null;
    }

    /** Atomically acquire or inspect the handoff slot for (lineageId, generation).
     *  - If no row exists → inserts CREATING with lease and returns { acquired: true, record }.
     *  - If row exists in FAILED_SAFE or expired CREATING lease → takes over lease in CREATING.
     *  - Otherwise → returns { acquired: false, record } so caller can reuse or resume. */
    acquireHandoffSlot(params: {
        handoffId?: string;
        lineageId: string;
        generation: number;
        parentConversationId: string;
        reason?: string;
        leaseOwner?: string;
        leaseMs?: number;
        leaseExpiresAt?: number;
        now?: number;
    }): { acquired: boolean; reacquired: boolean; record: HandoffJournalRecord } {
        return this.db.transaction(() => {
            const now = params.now ?? Date.now();
            const reason = params.reason ?? "";
            const leaseOwner = params.leaseOwner ?? `pid:${process.pid}`;
            const leaseExpiresAt = params.leaseExpiresAt ?? (now + (params.leaseMs ?? 300_000));
            const existing = this.getHandoffByLineageGen(params.lineageId, params.generation);
            if (!existing) {
                const handoffId = params.handoffId ?? crypto.randomUUID();
                this.db.prepare(
                    `INSERT INTO agy_handoff_journal (
                        handoff_id, lineage_id, generation, parent_conversation_id, child_conversation_id,
                        state, reason, lease_owner, lease_expires_at, seed_content_hash, child_acked_at,
                        error_message, created_at, updated_at
                     ) VALUES (?, ?, ?, ?, NULL, 'CREATING', ?, ?, ?, NULL, NULL, NULL, ?, ?)`,
                ).run(
                    handoffId,
                    params.lineageId,
                    params.generation,
                    params.parentConversationId,
                    reason,
                    leaseOwner,
                    leaseExpiresAt,
                    now,
                    now,
                );
                return { acquired: true, reacquired: false, record: this.getHandoffById(handoffId)! };
            }

            const isUnboundManual =
                existing.state === "MANUAL_SEED" && existing.childConversationId === null;
            const canTakeover =
                existing.state === "FAILED_SAFE" ||
                isUnboundManual ||
                (existing.state === "CREATING" && existing.leaseExpiresAt <= now);

            if (canTakeover) {
                this.db.prepare(
                    `UPDATE agy_handoff_journal
                     SET state = 'CREATING', reason = ?, lease_owner = ?, lease_expires_at = ?,
                         error_message = NULL, updated_at = ?
                     WHERE handoff_id = ?`,
                ).run(reason, leaseOwner, leaseExpiresAt, now, existing.handoffId);
                return {
                    acquired: true,
                    reacquired: !isUnboundManual,
                    record: this.getHandoffById(existing.handoffId)!,
                };
            }

            return { acquired: false, reacquired: false, record: existing };
        });
    }

    /** Persist a bindable journal row for a manual continuation seed so that
     *  starting a fresh conversation with the seed binds it to the parent
     *  lineage via `SessionStart` without archiving or terminating the parent. */
    recordManualHandoffSeed(params: {
        handoffId?: string;
        lineageId: string;
        generation: number;
        parentConversationId: string;
        reason?: string;
        now?: number;
    }): HandoffJournalRecord {
        return this.db.transaction(() => {
            const now = params.now ?? Date.now();
            const reason = params.reason ?? "manual";
            const existing = this.getHandoffByLineageGen(params.lineageId, params.generation);
            if (!existing) {
                const handoffId = params.handoffId ?? crypto.randomUUID();
                this.db.prepare(
                    `INSERT INTO agy_handoff_journal (
                        handoff_id, lineage_id, generation, parent_conversation_id, child_conversation_id,
                        state, reason, lease_owner, lease_expires_at, seed_content_hash, child_acked_at,
                        error_message, created_at, updated_at
                     ) VALUES (?, ?, ?, ?, NULL, 'MANUAL_SEED', ?, 'manual', ?, NULL, NULL, NULL, ?, ?)`,
                ).run(
                    handoffId,
                    params.lineageId,
                    params.generation,
                    params.parentConversationId,
                    reason,
                    now,
                    now,
                    now,
                );
                return this.getHandoffById(handoffId)!;
            }
            if (existing.state === "MANUAL_SEED" && existing.childConversationId === null) {
                this.db.prepare(
                    `UPDATE agy_handoff_journal
                     SET reason = ?, updated_at = ?
                     WHERE handoff_id = ?`,
                ).run(reason, now, existing.handoffId);
                return this.getHandoffById(existing.handoffId)!;
            }
            return existing;
        });
    }

    updateHandoffState(
        handoffId: string,
        patch: {
            state: HandoffState;
            childConversationId?: string | null;
            seedContentHash?: string | null;
            childAckedAt?: number | null;
            errorMessage?: string | null;
            leaseExpiresAt?: number;
        },
    ): HandoffJournalRecord | null {
        return this.db.transaction(() => {
            const cur = this.getHandoffById(handoffId);
            if (!cur) return null;
            const nextChildId =
                patch.childConversationId !== undefined ? patch.childConversationId : cur.childConversationId;
            // Reconcile early ACKs against the authoritative created child ID:
            // if a different conversation wrote an early ACK before CreateConversation
            // returned, clear childAckedAt so the archiver waits for the real child.
            const childMismatch =
                patch.childConversationId !== undefined &&
                patch.childConversationId !== null &&
                cur.childConversationId !== null &&
                cur.childConversationId !== patch.childConversationId;
            const nextChildAckedAt = childMismatch
                ? null
                : patch.childAckedAt !== undefined
                    ? patch.childAckedAt
                    : cur.childAckedAt;
            // Never regress an already-authenticated CHILD_ACKED/ARCHIVING/COMPLETE state
            // back to CHILD_CREATED or CHILD_VERIFIED when the real child ACKed early.
            const keepAdvancedState =
                !childMismatch &&
                (patch.state === "CHILD_CREATED" || patch.state === "CHILD_VERIFIED") &&
                nextChildAckedAt !== null &&
                (cur.state === "CHILD_ACKED" || cur.state === "ARCHIVING" || cur.state === "COMPLETE");
            const nextState: HandoffState = keepAdvancedState ? cur.state : patch.state;
            this.db.prepare(
                `UPDATE agy_handoff_journal
                 SET state = ?, child_conversation_id = ?, seed_content_hash = ?,
                     child_acked_at = ?, error_message = ?, lease_expires_at = ?, updated_at = ?
                 WHERE handoff_id = ?`,
            ).run(
                nextState,
                nextChildId,
                patch.seedContentHash !== undefined ? patch.seedContentHash : cur.seedContentHash,
                nextChildAckedAt,
                patch.errorMessage !== undefined ? patch.errorMessage : cur.errorMessage,
                patch.leaseExpiresAt ?? cur.leaseExpiresAt,
                Date.now(),
                handoffId,
            );
            return this.getHandoffById(handoffId);
        });
    }

    recordChildAck(handoffId: string, childConversationId: string): HandoffJournalRecord | null {
        return this.db.transaction(() => {
            const cur = this.getHandoffById(handoffId);
            if (!cur) return null;
            // Never let the parent or a mismatched/replayed conversation satisfy the ACK gate.
            if (childConversationId === cur.parentConversationId) return null;
            if (cur.childConversationId !== null && cur.childConversationId !== childConversationId) {
                return null;
            }
            const now = Date.now();
            // Only active auto-handoff states transition to CHILD_ACKED (which wakes
            // the detached archiver and stops the parent). Manual seeds and FAILED_SAFE
            // records bind the child to the lineage while leaving the parent active.
            const keepState =
                cur.state === "COMPLETE" ||
                cur.state === "ARCHIVING" ||
                cur.state === "MANUAL_SEED" ||
                cur.state === "FAILED_SAFE";
            const nextState: HandoffState = keepState ? cur.state : "CHILD_ACKED";
            this.db.prepare(
                `UPDATE agy_handoff_journal
                 SET state = ?, child_conversation_id = COALESCE(child_conversation_id, ?),
                     child_acked_at = COALESCE(child_acked_at, ?), updated_at = ?
                 WHERE handoff_id = ?`,
            ).run(nextState, childConversationId, now, now, handoffId);
            return this.getHandoffById(handoffId);
        });
    }
}
