// Detached archiver worker (D3, F11, AC-7).
// Spawned detached (setsid) by bili-agy-handoff after child creation/verification.
// Polls AntigravityStore for the child's SessionStart ACK up to ackTimeoutMs
// (default 60s), then archives the parent via UpdateConversation and verifies
// annotations.archived === true. Never archives if ACK times out.

import { agyLog } from "../paths.js";
import { AntigravityStore, ensureAntigravitySqliteEngine } from "../store.js";
import {
    ConversationServiceClient,
    extractConversationTags,
    isConversationArchived,
} from "./conversation-service.js";
import { handoffTag, lineageTag } from "./journal.js";

interface ArchiverOptions {
    dbPath: string;
    handoffId: string;
    parentConversationId: string;
    client: ConversationServiceClient;
    ackTimeoutMs: number;
    pollIntervalMs?: number;
    env?: NodeJS.ProcessEnv;
}

interface ArchiverResult {
    ok: boolean;
    state: "COMPLETE" | "FAILED_SAFE";
    message: string;
}

function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function runArchiver(opts: ArchiverOptions): Promise<ArchiverResult> {
    await ensureAntigravitySqliteEngine(opts.env);
    const pollMs = opts.pollIntervalMs ?? 250;
    const deadline = Date.now() + Math.max(100, opts.ackTimeoutMs);
    const store = AntigravityStore.open(opts.dbPath);

    try {
        // 1. Wait for child SessionStart ACK in SQLite journal.
        let journal = store.getHandoffById(opts.handoffId);
        if (!journal) {
            return { ok: false, state: "FAILED_SAFE", message: `Handoff ${opts.handoffId} not found in journal` };
        }
        if (journal.state === "COMPLETE") {
            return { ok: true, state: "COMPLETE", message: "Already archived and complete" };
        }

        while (Date.now() < deadline) {
            journal = store.getHandoffById(opts.handoffId);
            if (!journal) {
                return { ok: false, state: "FAILED_SAFE", message: `Handoff ${opts.handoffId} disappeared` };
            }
            if (journal.state === "COMPLETE") {
                return { ok: true, state: "COMPLETE", message: "Already complete" };
            }
            if (journal.childAckedAt !== null || journal.state === "CHILD_ACKED" || journal.state === "ARCHIVING") {
                break;
            }
            await sleep(pollMs);
        }

        journal = store.getHandoffById(opts.handoffId);
        if (!journal || (journal.childAckedAt === null && journal.state !== "CHILD_ACKED" && journal.state !== "ARCHIVING")) {
            const msg = `Child ACK timed out after ${opts.ackTimeoutMs}ms; parent ${opts.parentConversationId} left unarchived (FAILED_SAFE).`;
            if (journal) {
                store.updateHandoffState(opts.handoffId, {
                    state: "FAILED_SAFE",
                    errorMessage: msg,
                });
            }
            agyLog("warn", `[archiver] ${msg}`, opts.env);
            return { ok: false, state: "FAILED_SAFE", message: msg };
        }

        // 2. Verify parent is actually the journal's parent (safety invariant AC-9).
        if (journal.parentConversationId !== opts.parentConversationId) {
            const msg = `Refusing to archive ${opts.parentConversationId}: journal parent is ${journal.parentConversationId}`;
            agyLog("error", `[archiver] ${msg}`, opts.env);
            return { ok: false, state: "FAILED_SAFE", message: msg };
        }

        store.updateHandoffState(opts.handoffId, { state: "ARCHIVING" });

        // 3. Read existing parent tags (with retry) before updating so we never
        //    clobber user tags on a transient GetConversation failure.
        let existingTags: string[] | null = null;
        let lastReadErr: unknown = null;
        const maxReadAttempts = 3;
        for (let attempt = 0; attempt < maxReadAttempts; attempt++) {
            try {
                const parentInfo = await opts.client.getConversation(opts.parentConversationId);
                existingTags = extractConversationTags(parentInfo);
                break;
            } catch (err) {
                lastReadErr = err;
                if (attempt + 1 < maxReadAttempts) {
                    await sleep(Math.min(pollMs, 500));
                }
            }
        }
        if (existingTags === null) {
            const msg = `Refusing to archive parent ${opts.parentConversationId}: failed to read existing tags (${lastReadErr instanceof Error ? lastReadErr.message : String(lastReadErr)})`;
            store.updateHandoffState(opts.handoffId, {
                state: "FAILED_SAFE",
                errorMessage: msg,
            });
            agyLog("error", `[archiver] ${msg}`, opts.env);
            return { ok: false, state: "FAILED_SAFE", message: msg };
        }
        const mergedTags = Array.from(
            new Set([
                ...existingTags,
                "bili:handed-off",
                lineageTag(journal.lineageId),
                handoffTag(opts.handoffId),
            ]),
        );

        await opts.client.updateConversation(opts.parentConversationId, {
            archived: true,
            tags: mergedTags,
        });

        // 4. Verify annotations.archived === true via GetConversation.
        const verified = await opts.client.getConversation(opts.parentConversationId);
        if (!isConversationArchived(verified)) {
            const msg = `UpdateConversation succeeded but GetConversation(${opts.parentConversationId}) still reports archived=false`;
            store.updateHandoffState(opts.handoffId, {
                state: "FAILED_SAFE",
                errorMessage: msg,
            });
            agyLog("error", `[archiver] ${msg}`, opts.env);
            return { ok: false, state: "FAILED_SAFE", message: msg };
        }

        store.updateHandoffState(opts.handoffId, { state: "COMPLETE", errorMessage: null });
        agyLog("info", `[archiver] Archived parent=${opts.parentConversationId} hid=${opts.handoffId} child=${journal.childConversationId}`, opts.env);
        return { ok: true, state: "COMPLETE", message: `Archived parent ${opts.parentConversationId}` };
    } catch (err) {
        const msg = `Archiver failed: ${err instanceof Error ? err.message : String(err)}`;
        try {
            store.updateHandoffState(opts.handoffId, {
                state: "FAILED_SAFE",
                errorMessage: msg,
            });
        } catch {}
        agyLog("error", `[archiver] ${msg}`, opts.env);
        return { ok: false, state: "FAILED_SAFE", message: msg };
    } finally {
        try { store.close(); } catch {}
    }
}
