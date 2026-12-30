// Handoff journal state machine, CAS + 5-min lease, idempotent tag recovery,
// and surface persistence policy detection (D8).

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AntigravityStore } from "../store.js";
import type { HandoffJournalRecord, HandoffMode } from "../types.js";
import {
    ConversationServiceClient,
    ConversationServiceError,
    extractConversationId,
    extractConversationTags,
    type ConversationRecordApi,
} from "./conversation-service.js";

const HANDOFF_LEASE_MS = 5 * 60 * 1000; // 5 minutes

export function handoffTag(handoffId: string): string {
    return `bili:hid:${handoffId}`;
}

export function lineageTag(lineageId: string): string {
    return `bili:lineage:${lineageId}`;
}

export function generationTag(generation: number): string {
    return `bili:gen:${generation}`;
}

/** Look up an existing child conversation by `bili:hid:<handoffId>` tag via
 *  ListConversations so crash recovery after CreateConversation is idempotent.
 *  Throws if pagination hits the safety cap with more pages remaining so callers
 *  never treat an incomplete scan as proven absence. */
export async function findChildByHandoffTag(
    client: ConversationServiceClient,
    handoffId: string,
    projectId?: string,
): Promise<ConversationRecordApi | null> {
    const tag = handoffTag(handoffId);
    const maxPages = 20;
    let pageToken: string | undefined;
    for (let page = 0; page < maxPages; page++) {
        const { conversations, nextPageToken } = await client.listConversations({
            includeArchived: true,
            projectId,
            pageSize: 100,
            pageToken,
        });
        for (const c of conversations) {
            const tags = extractConversationTags(c);
            if (tags.includes(tag)) return c;
        }
        if (!nextPageToken) return null;
        pageToken = nextPageToken;
    }
    throw new Error(`ListConversations exceeded ${maxPages} pages while verifying handoff tag ${tag}; cannot confirm absence`);
}

type EffectiveSurfacePolicy =
    | { policy: "auto"; reason: string }
    | { policy: "manual"; reason: string }
    | { policy: "off"; reason: string };

function extractPortFromAddress(raw?: string): number | null {
    const trimmed = raw?.trim();
    if (!trimmed) return null;
    try {
        const normalized = /^https?:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
        const url = new URL(normalized);
        if (url.port) {
            const port = Number(url.port);
            return Number.isInteger(port) && port > 0 ? port : null;
        }
    } catch {}
    return null;
}

function isPidAlive(pid: number): boolean {
    if (!Number.isInteger(pid) || pid <= 0) return false;
    try {
        process.kill(pid, 0);
        return true;
    } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        return code === "EPERM";
    }
}

/** Detect a persistent `agy server` daemon by matching ANTIGRAVITY_LS_ADDRESS's
 *  port against ~/.gemini/antigravity-cli/daemon/cli-server.json (overridable
 *  via `daemonInfoPath` option for tests) and verifying its PID is alive. */
function isPersistentAgyServerDaemon(env: NodeJS.ProcessEnv, daemonInfoPath?: string): boolean {
    const lsPort = extractPortFromAddress(env.ANTIGRAVITY_LS_ADDRESS);
    if (lsPort === null) return false;

    const daemonPath =
        daemonInfoPath?.trim() ||
        path.join(env.HOME?.trim() || os.homedir(), ".gemini", "antigravity-cli", "daemon", "cli-server.json");

    try {
        const raw = fs.readFileSync(daemonPath, "utf8");
        const parsed = JSON.parse(raw) as { pid?: unknown; port?: unknown };
        if (typeof parsed.port !== "number" || parsed.port !== lsPort) return false;
        if (typeof parsed.pid !== "number") return false;
        return isPidAlive(parsed.pid);
    } catch {
        return false;
    }
}

/** D8 surface persistence policy:
 *  - mode === "off" -> off
 *  - mode === "manual" -> manual
 *  - conversationServiceAvailable === false (404 / missing env) -> manual
 *  - mode === "auto-headless" -> auto (explicit override for headless `-p`)
 *  - headless `-p --no-server` (detected via env/flags) -> manual (embedded LS dies with process)
 *  - persistent LS (Desktop App, shared `agy server`, or explicit persistent signal) -> auto */
export function resolveSurfaceHandoffPolicy(params: {
    mode: HandoffMode;
    conversationServiceAvailable: boolean;
    env?: NodeJS.ProcessEnv;
    daemonInfoPath?: string;
}): EffectiveSurfacePolicy {
    if (params.mode === "off") {
        return { policy: "off", reason: "handoff.mode=off" };
    }
    if (params.mode === "manual") {
        return { policy: "manual", reason: "handoff.mode=manual" };
    }
    if (!params.conversationServiceAvailable) {
        return { policy: "manual", reason: "ConversationService unavailable (404 or missing LS env)" };
    }
    if (params.mode === "auto-headless") {
        return { policy: "auto", reason: "handoff.mode=auto-headless override" };
    }

    const env = params.env ?? process.env;
    if (env.AGY_HEADLESS === "1") {
        return { policy: "manual", reason: "headless print mode (embedded LS exits with process)" };
    }

    // Antigravity CLI sets ANTIGRAVITY_LS_VERSION=cli-* for both embedded LS
    // and persistent `agy server` daemons; distinguish them via cli-server.json.
    const lsVersion = (env.ANTIGRAVITY_LS_VERSION ?? "").toLowerCase();
    const isDesktop =
        Boolean(env.ANTIGRAVITY_APP_VERSION) ||
        lsVersion.includes("desktop") ||
        lsVersion.includes("hub") ||
        lsVersion.includes("ide");

    if (isDesktop || env.ANTIGRAVITY_SHARED_SERVER === "1") {
        return { policy: "auto", reason: isDesktop ? "Antigravity Desktop App (persistent LS)" : "shared agy server (persistent LS)" };
    }
    if (lsVersion.startsWith("cli-")) {
        if (isPersistentAgyServerDaemon(env, params.daemonInfoPath)) {
            return { policy: "auto", reason: "shared agy server (persistent LS)" };
        }
        return {
            policy: "manual",
            reason: "CLI embedded LS detected (set handoff.mode=auto-headless or attach to shared agy server for auto-handoff)",
        };
    }
    return { policy: "auto", reason: "persistent LS assumed (ConversationService 200)" };
}

function isConversationNotFoundError(err: unknown): boolean {
    if (err instanceof ConversationServiceError) {
        if (err.status === 404) return true;
        if (err.connectCode && err.connectCode.toLowerCase() === "not_found") return true;
    }
    return false;
}

interface AcquireOrRecoverResult {
    kind: "proceed" | "already-created" | "already-complete" | "in-progress" | "recovery-unavailable";
    record: HandoffJournalRecord;
    error?: string;
}

/** CAS slot acquisition + crash recovery via known child id & tag lookup (AC-7). */
export async function acquireOrRecoverHandoff(params: {
    store: AntigravityStore;
    client: ConversationServiceClient;
    lineageId: string;
    generation: number;
    parentConversationId: string;
    projectId?: string;
    reason: string;
    leaseOwner: string;
    leaseMs?: number;
    now?: number;
}): Promise<AcquireOrRecoverResult> {
    const slot = params.store.acquireHandoffSlot({
        lineageId: params.lineageId,
        generation: params.generation,
        parentConversationId: params.parentConversationId,
        reason: params.reason,
        leaseOwner: params.leaseOwner,
        leaseMs: params.leaseMs ?? HANDOFF_LEASE_MS,
        now: params.now,
    });

    const rec = slot.record;
    if (!slot.acquired) {
        if (rec.state === "COMPLETE" || (rec.state === "MANUAL_SEED" && rec.childConversationId)) {
            return { kind: "already-complete", record: rec };
        }
        if (rec.childConversationId) {
            return { kind: "already-created", record: rec };
        }
        // Another live process is actively creating the child within its lease.
        return { kind: "in-progress", record: rec };
    }

    // We acquired the slot (fresh, FAILED_SAFE retry, or expired lease takeover).
    // First, if SQLite already recorded a childConversationId (e.g. FAILED_SAFE
    // after transient GetConversation timeout), probe that exact child directly
    // before falling back to tag lookup or CreateConversation (L-2).
    if (rec.childConversationId) {
        try {
            const knownChild = await params.client.getConversation(rec.childConversationId);
            if (knownChild) {
                const updated = params.store.updateHandoffState(rec.handoffId, {
                    state: "CHILD_VERIFIED",
                    childConversationId: rec.childConversationId,
                });
                return { kind: "already-created", record: updated ?? rec };
            }
        } catch (err) {
            if (!isConversationNotFoundError(err)) {
                const detail = err instanceof Error ? err.message : String(err);
                const msg = `Cannot verify existing handoff child ${rec.childConversationId}: ${detail}`;
                const updated = params.store.updateHandoffState(rec.handoffId, {
                    state: "FAILED_SAFE",
                    errorMessage: msg,
                });
                return { kind: "recovery-unavailable", record: updated ?? rec, error: msg };
            }
            // Definitive 404/not_found: fall through to tag lookup below.
        }
    }

    // Before creating a new child, check ConversationService for an already-created
    // child carrying our handoff tag (crash-recovery idempotency).
    // When re-acquiring a prior slot (FAILED_SAFE or expired CREATING lease), a prior
    // CreateConversation may have succeeded with an ambiguous outcome — if tag recovery
    // is unavailable, fail closed instead of risking a duplicate continuation child.
    try {
        const existingChild = await findChildByHandoffTag(params.client, rec.handoffId, params.projectId);
        const childId = extractConversationId(existingChild);
        if (childId) {
            const updated = params.store.updateHandoffState(rec.handoffId, {
                state: "CHILD_VERIFIED",
                childConversationId: childId,
            });
            return { kind: "already-created", record: updated ?? rec };
        }
    } catch (err) {
        if (slot.reacquired || rec.childConversationId) {
            const detail = err instanceof Error ? err.message : String(err);
            const msg = `Handoff recovery lookup failed after prior attempt; refusing duplicate CreateConversation: ${detail}`;
            const updated = params.store.updateHandoffState(rec.handoffId, {
                state: "FAILED_SAFE",
                errorMessage: msg,
            });
            return { kind: "recovery-unavailable", record: updated ?? rec, error: msg };
        }
    }

    return { kind: "proceed", record: rec };
}
