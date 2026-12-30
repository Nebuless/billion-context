// Entry point for `dist/antigravity-hook.js`.
// Invoked by Antigravity hooks.json:
//   node "<abs dist>/antigravity-hook.js" --event SessionStart|PreInvocation|PostToolUse|Stop
//
// Invariants:
// - Strict stdout hygiene: ONLY a single JSON object line on stdout.
// - Fail-open: any error emits `{}` and exits 0 (AC-11).
// - Proxy-lane dormancy: if BILLION_CONTEXT_PROXY or launcher marker is set,
//   immediately emits `{}` and exits 0 (AC-12).

import fs from "node:fs";
import { estimateModelContextWindow, loadAntigravityConfig } from "./config.js";
import { syncConversationSession } from "./engine.js";
import { handlePreInvocation } from "./nudge.js";
import { handlePostToolUse } from "./offload.js";
import { agyLog, isProxyLaneActive, resolveAgyDbPath } from "./paths.js";
import { AntigravityStore, ensureAntigravitySqliteEngine } from "./store.js";
import type {
    HookEventName,
    HookOutput,
    PostToolUseStdin,
    PreInvocationStdin,
    SessionStartStdin,
    StopStdin,
} from "./types.js";

const HANDOFF_MARKER_RE = /\bbili-handoff:([0-9a-zA-Z_-]{8,64})\b/;

export function extractHandoffMarker(text?: string): string | null {
    if (!text) return null;
    const m = HANDOFF_MARKER_RE.exec(text);
    return m && m[1] ? m[1] : null;
}

export function handleSessionStart(
    store: AntigravityStore,
    input: SessionStartStdin,
): HookOutput {
    const conversationId = input.conversationId?.trim();
    if (!conversationId) return {};

    const seedText = input.lastUserInput ?? input.prompt ?? "";
    const handoffId = extractHandoffMarker(seedText);
    const model = input.modelName ?? input.model;

    if (handoffId) {
        // Commit lineage binding and child ACK inside a single SQLite
        // transaction so the archiver can never observe an ACK before the
        // child conversation is bound to the lineage (Codex P2).
        const bound = store.transaction(() => {
            const journal = store.getHandoffById(handoffId);
            if (!journal) return null;
            // Verify ACK eligibility before binding (rejects parent or mismatched child).
            if (journal.parentConversationId === conversationId) return null;
            if (journal.childConversationId && journal.childConversationId !== conversationId) return null;

            const nextGen = journal.generation + 1;
            store.ensureConversation({
                conversationId,
                rootConversationId: input.rootConversationId || conversationId,
                lineageId: journal.lineageId,
                generation: nextGen,
                parentConversationId: journal.parentConversationId,
                transcriptPath: input.transcriptPath,
                artifactDir: input.artifactDirectoryPath,
                model,
                ...(model ? { contextWindow: estimateModelContextWindow(model) } : {}),
            });
            const acked = store.recordChildAck(handoffId, conversationId);
            if (!acked) {
                throw new Error(`Unexpected child ACK rejection for handoff ${handoffId}`);
            }
            return { journal, nextGen };
        });

        if (bound) {
            const { journal, nextGen } = bound;
            agyLog("info", `SessionStart bound child=${conversationId} to lineage=${journal.lineageId} gen=${nextGen} hid=${handoffId}`);
            return {
                injectSteps: [
                    {
                        systemMessage: {
                            systemMessage:
                                `[bili] Continuation conversation bound to lineage ${journal.lineageId} (generation ${nextGen}, parent ${journal.parentConversationId}). ` +
                                `Full prior history is searchable via \`search_context({ query: "...", scope: "lineage" })\` and restorable via \`decompress({ ref: "g${journal.generation}:b1" })\` or offload refs \`o...\`.`,
                        },
                    },
                ],
            };
        }
    }

    store.ensureConversation({
        conversationId,
        rootConversationId: input.rootConversationId || conversationId,
        transcriptPath: input.transcriptPath,
        artifactDir: input.artifactDirectoryPath,
        model,
        ...(model ? { contextWindow: estimateModelContextWindow(model) } : {}),
    });
    return {};
}

export function dispatchHookEvent(
    event: HookEventName,
    rawInput: Record<string, unknown>,
    env: NodeJS.ProcessEnv = process.env,
): HookOutput {
    if (isProxyLaneActive(env)) {
        return {};
    }
    const cfg = loadAntigravityConfig(env);
    let store: AntigravityStore | null = null;
    try {
        store = AntigravityStore.open(resolveAgyDbPath(env));
        switch (event) {
            case "SessionStart":
                return handleSessionStart(store, rawInput as SessionStartStdin);
            case "PreInvocation":
                return handlePreInvocation(store, rawInput as PreInvocationStdin, cfg, env);
            case "PostToolUse":
                return handlePostToolUse(store, rawInput as PostToolUseStdin, cfg);
            case "Stop": {
                const stop = rawInput as StopStdin;
                if (stop.conversationId?.trim()) {
                    syncConversationSession(store, stop.conversationId.trim(), cfg, {
                        rootConversationId: stop.rootConversationId || stop.conversationId.trim(),
                        transcriptPath: stop.transcriptPath,
                        artifactDir: stop.artifactDirectoryPath,
                        model: stop.modelName ?? stop.model,
                    });
                }
                return {};
            }
            default:
                return {};
        }
    } catch (err) {
        agyLog("error", `Hook ${event} failed (fail-open): ${err instanceof Error ? err.message : String(err)}`, env);
        return {};
    } finally {
        try { store?.close(); } catch {}
    }
}

function parseEventArg(argv: string[]): HookEventName | null {
    const idx = argv.indexOf("--event");
    const raw = idx >= 0 ? argv[idx + 1] : undefined;
    if (raw === "SessionStart" || raw === "PreInvocation" || raw === "PostToolUse" || raw === "Stop") {
        return raw;
    }
    return null;
}

function readStdinJson(): Record<string, unknown> {
    try {
        const text = fs.readFileSync(0, "utf8").trim();
        if (!text) return {};
        const parsed = JSON.parse(text) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            return parsed as Record<string, unknown>;
        }
    } catch {}
    return {};
}

function isMainModule(): boolean {
    const invoked = process.argv[1];
    if (!invoked) return false;
    return invoked.endsWith("antigravity-hook.js") || invoked.endsWith("hook-entry.ts");
}

if (isMainModule()) {
    void (async () => {
        let out: HookOutput = {};
        try {
            const event = parseEventArg(process.argv.slice(2));
            if (event && !isProxyLaneActive(process.env)) {
                const payload = readStdinJson();
                await ensureAntigravitySqliteEngine(process.env);
                out = dispatchHookEvent(event, payload, process.env);
            }
        } catch (err) {
            agyLog("error", `Hook top-level failure (fail-open): ${err instanceof Error ? err.message : String(err)}`);
            out = {};
        }
        process.stdout.write(JSON.stringify(out) + "\n");
    })();
}
