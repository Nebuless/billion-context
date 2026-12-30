// Handoff journal state machine, CAS + 5-min lease, idempotent tag recovery,
// and surface persistence policy detection (D8).

import type { AntigravityStore } from "../store.js";
import type { HandoffJournalRecord, HandoffMode } from "../types.js";
import {
    ConversationServiceClient,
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
 *  ListConversations so crash recovery after CreateConversation is idempotent. */
async function findChildByHandoffTag(
    client: ConversationServiceClient,
    handoffId: string,
    projectId?: string,
): Promise<ConversationRecordApi | null> {
    const tag = handoffTag(handoffId);
    const { conversations } = await client.listConversations({ includeArchived: true, projectId });
    for (const c of conversations) {
        const tags = extractConversationTags(c);
        if (tags.includes(tag)) return c;
    }
    return null;
}

type EffectiveSurfacePolicy =
    | { policy: "auto"; reason: string }
    | { policy: "manual"; reason: string }
    | { policy: "off"; reason: string };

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
    // Explicit test/user override signaling persistent LS vs headless.
    if (env.BILI_AGY_PERSISTENT_LS === "1") {
        return { policy: "auto", reason: "persistent LS (explicit)" };
    }
    if (env.BILI_AGY_HEADLESS === "1" || env.AGY_HEADLESS === "1") {
        return { policy: "manual", reason: "headless print mode (embedded LS exits with process)" };
    }

    // Antigravity CLI embedded LS in `-p --no-server` sets ANTIGRAVITY_LS_VERSION=cli-*
    // with ANTIGRAVITY_PROJECT_ID=default-cli-project and no Desktop/server marker.
    const lsVersion = (env.ANTIGRAVITY_LS_VERSION ?? "").toLowerCase();
    const isCliEmbedded = lsVersion.startsWith("cli-") && env.ANTIGRAVITY_SHARED_SERVER !== "1";
    const isDesktop =
        Boolean(env.ANTIGRAVITY_APP_VERSION) ||
        lsVersion.includes("desktop") ||
        lsVersion.includes("hub") ||
        lsVersion.includes("ide");

    if (isDesktop || env.ANTIGRAVITY_SHARED_SERVER === "1") {
        return { policy: "auto", reason: isDesktop ? "Antigravity Desktop App (persistent LS)" : "shared agy server (persistent LS)" };
    }
    if (isCliEmbedded) {
        return {
            policy: "manual",
            reason: "CLI embedded LS detected (set handoff.mode=auto-headless or attach to shared agy server for auto-handoff)",
        };
    }
    return { policy: "auto", reason: "persistent LS assumed (ConversationService 200)" };
}

interface AcquireOrRecoverResult {
    kind: "proceed" | "already-created" | "already-complete";
    record: HandoffJournalRecord;
}

/** CAS slot acquisition + crash recovery via tag lookup (AC-7). */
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
        if (rec.state === "COMPLETE") {
            return { kind: "already-complete", record: rec };
        }
        if (rec.childConversationId) {
            return { kind: "already-created", record: rec };
        }
        // Another live process is actively creating the child within its lease.
        return { kind: "already-created", record: rec };
    }

    // We acquired the slot (fresh or lease takeover). Before creating a new
    // child, check ConversationService for an already-created child carrying
    // our handoff tag (crash-recovery idempotency).
    try {
        const existingChild = await findChildByHandoffTag(params.client, rec.handoffId, params.projectId);
        const childId = existingChild?.conversationId ?? existingChild?.metadata?.conversationId;
        if (childId) {
            const updated = params.store.updateHandoffState(rec.handoffId, {
                state: "CHILD_VERIFIED",
                childConversationId: childId,
            });
            return { kind: "already-created", record: updated ?? rec };
        }
    } catch {
        // Non-fatal: proceed to create.
    }

    return { kind: "proceed", record: rec };
}
