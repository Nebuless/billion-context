// Per-conversation acp-kernel engine for the Antigravity Native Plugin.
// Executes the in-repo acp-kernel locally (zero proxy), persists state in
// AntigravityStore, and supports lineage-wide recall (g<n>:mNNNNN / g<n>:bN /
// offload refs o...) without modifying kernel/** (D10-A).

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
    createCore,
    createInitialState,
    defaultConfig,
    defaultCountTokens,
    parseCompressArgs,
    buildStatusReport,
    collectBlockContent,
    parseBlockIdArg,
    searchBlocks,
    blockDocs,
    messageDocs,
    activeBlockSpans,
    type CompressionCore,
    type CompressionState,
    type Config,
    type CoreMessage,
    type ProcessTurnResult,
} from "acp-kernel";
import { kernelWarnSink } from "../kernel-warn-channel.js";
import { estimateModelContextWindow, resolveHandoffThresholds } from "./config.js";
import type { AntigravityStore } from "./store.js";
import {
    computeAnchoredTokenCount,
    loadOffloadMap,
    mapStepsToCoreMessages,
    readTranscriptIncremental,
} from "./transcript.js";
import type { AntigravityPluginConfig, ConversationRecord } from "./types.js";

function buildAntigravityCore(opts: { inlineLane?: boolean } = { inlineLane: true }): CompressionCore {
    return createCore({
        countTokens: defaultCountTokens,
        ...kernelWarnSink(opts.inlineLane === true ? "inline" : "server"),
    });
}

const core: CompressionCore = buildAntigravityCore({ inlineLane: true });

export function buildKernelConfig(contextWindow: number, cfg: AntigravityPluginConfig): Config {
    const base = defaultConfig(contextWindow);
    const growth = cfg.nudge.growthTokens;
    return {
        ...base,
        isCompressTool: (name: string) => {
            const lower = name.toLowerCase();
            return (
                lower === "compress" ||
                /(?:^|_+)compress$/.test(lower) ||
                /(?:^|_+)bili_+compress$/.test(lower)
            );
        },
        // M-3 (#5109): mark host SYSTEM_MESSAGE injections with a virtual path
        // so acp-kernel's lastUserAnchor never mistakes a system injection for
        // the newest human USER_INPUT.
        messagePathOf: (msg: CoreMessage) => {
            if (msg.id.endsWith(":sys") || msg.id.endsWith(":bili-sys")) {
                return "injection/system";
            }
            return undefined;
        },
        isMessageProtected: (msg: CoreMessage) => msg.id.endsWith(":bili-sys"),
        ...(growth !== undefined
            ? {
                  nudge: {
                      ...base.nudge,
                      growthFloor: growth,
                      growthCap: growth,
                  },
              }
            : {}),
    };
}

export interface LoadedSession {
    conversation: ConversationRecord;
    state: CompressionState;
    messages: CoreMessage[];
    tokenCount: number;
    tokenCountSource: "usage" | "estimate";
}

function parseStoredKernelState(raw: string | null): CompressionState {
    if (!raw) return createInitialState();
    try {
        const parsed = JSON.parse(raw) as CompressionState;
        if (parsed && typeof parsed === "object" && Array.isArray(parsed.blocks) && parsed.messageRefs) {
            return parsed;
        }
    } catch {}
    return createInitialState();
}

function parseStoredMessages(raw: string | null): CoreMessage[] {
    if (!raw) return [];
    try {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) return parsed as CoreMessage[];
    } catch {}
    return [];
}

/** Incrementally ingest any new transcript rows for conversationId and return
 *  the synchronized kernel state + messages + anchored token count.
 *  Wrapped in BEGIN IMMEDIATE (store.transaction) for multi-process safety (H-2). */
export function syncConversationSession(
    store: AntigravityStore,
    conversationId: string,
    cfg: AntigravityPluginConfig,
    hints?: {
        rootConversationId?: string;
        transcriptPath?: string;
        artifactDir?: string;
        model?: string;
        skipProcessTurn?: boolean;
    },
): LoadedSession {
    return store.transaction(() => {
        const conv = store.ensureConversation({
            conversationId,
            rootConversationId: hints?.rootConversationId,
            transcriptPath: hints?.transcriptPath,
            artifactDir: hints?.artifactDir,
            model: hints?.model,
            ...(hints?.model ? { contextWindow: estimateModelContextWindow(hints.model) } : {}),
        });

        const stored = store.loadKernelState(conversationId);
        let state = parseStoredKernelState(stored?.stateJson ?? null);
        let messages = parseStoredMessages(stored?.messagesJson ?? null);

        let latestModel = conv.model ?? undefined;
        // Retain persisted provider usage anchor across non-PLANNER_RESPONSE
        // and 0-byte-delta syncs (C-3).
        let latestProviderTokens: number | undefined =
            conv.lastProviderTokens !== null && conv.lastProviderTokens > 0
                ? conv.lastProviderTokens
                : undefined;
        let anchorMessageCount = Math.min(conv.anchorMessageCount, messages.length);

        const transcriptPath = hints?.transcriptPath ?? conv.transcriptPath;
        if (transcriptPath && fs.existsSync(transcriptPath)) {
            const cursor = store.getCursor(conversationId);
            const startOffset = cursor && cursor.transcriptPath === transcriptPath ? cursor.byteOffset : 0;
            const lastStep = cursor && cursor.transcriptPath === transcriptPath ? cursor.lastStepIdx : -1;
            const inc = readTranscriptIncremental(transcriptPath, startOffset, lastStep);
            if (inc.steps.length > 0 || inc.nextByteOffset !== startOffset) {
                const offloads = loadOffloadMap(store, conversationId);
                const mapped = mapStepsToCoreMessages(conversationId, inc.steps, messages, offloads);
                if (mapped.newMessages.length > 0) {
                    messages = [...messages, ...mapped.newMessages];
                }
                if (mapped.latestModel) latestModel = mapped.latestModel;
                if (mapped.latestProviderTokens !== undefined) {
                    latestProviderTokens = mapped.latestProviderTokens;
                    anchorMessageCount = mapped.anchorMessageCount;
                }
                store.saveCursor({
                    conversationId,
                    transcriptPath,
                    byteOffset: inc.nextByteOffset,
                    lastStepIdx: inc.lastStepIdx,
                });
            }
        }

        const contextWindow = latestModel ? estimateModelContextWindow(latestModel) : conv.contextWindow;
        const { tokenCount, source } = computeAnchoredTokenCount(
            messages,
            latestProviderTokens,
            anchorMessageCount,
            conv.lastTokenCount,
        );

        // Ensure message refs are assigned even before a compress call.
        // Callers that immediately invoke runKernelProcessTurn pass skipProcessTurn
        // so processTurn runs once per invocation without advancing nudge baselines early.
        const kernelCfg = buildKernelConfig(contextWindow, cfg);
        if (!hints?.skipProcessTurn && messages.length > 0 && Object.keys(state.messageRefs.byRaw).length < messages.length) {
            const pt = core.processTurn({
                messages,
                state,
                config: kernelCfg,
                tokenCount,
                tokenCountSource: source,
                renderTags: "none",
            });
            state = pt.state;
        }

        store.saveKernelState(conversationId, JSON.stringify(state), JSON.stringify(messages));
        store.updateConversationMetrics(conversationId, {
            model: latestModel ?? null,
            contextWindow,
            lastTokenCount: tokenCount,
            lastProviderTokens: latestProviderTokens ?? null,
            anchorMessageCount,
        });

        const updatedConv = store.getConversation(conversationId) ?? conv;
        return {
            conversation: updatedConv,
            state,
            messages,
            tokenCount,
            tokenCountSource: source,
        };
    });
}

/** Run kernel processTurn for PreInvocation and persist updated state. */
export function runKernelProcessTurn(
    store: AntigravityStore,
    session: LoadedSession,
    cfg: AntigravityPluginConfig,
): ProcessTurnResult {
    const kernelCfg = buildKernelConfig(session.conversation.contextWindow, cfg);
    const result = core.processTurn({
        messages: session.messages,
        state: session.state,
        config: kernelCfg,
        tokenCount: session.tokenCount,
        tokenCountSource: session.tokenCountSource,
        renderTags: "none",
    });
    store.saveKernelState(session.conversation.conversationId, JSON.stringify(result.state), JSON.stringify(session.messages));
    return result;
}

interface CompressToolResult {
    ok: boolean;
    text: string;
    outcome: "compressed" | "partial" | "noop" | "error";
    blocksCreated: number;
    errors?: string[];
    warnings?: string[];
}

/** Execute `compress` MCP tool against the local in-repo kernel.
 *  Wrapped in BEGIN IMMEDIATE (store.transaction) so concurrent hooks never
 *  clobber newly created blocks (H-2). */
export function executeCompressTool(
    store: AntigravityStore,
    conversationId: string,
    args: unknown,
    cfg: AntigravityPluginConfig,
): CompressToolResult {
    return store.transaction(() => {
        const session = syncConversationSession(store, conversationId, cfg);
        const parsed = parseCompressArgs(args);
        if (!parsed.diagnostics.ok || parsed.ranges.length === 0) {
            return {
                ok: false,
                text: `[Compression FAILED: ${parsed.diagnostics.kind}${parsed.diagnostics.invalidReasons?.length ? ` (${parsed.diagnostics.invalidReasons.join("; ")})` : ""}]`,
                outcome: "error",
                blocksCreated: 0,
            };
        }

        const kernelCfg = buildKernelConfig(session.conversation.contextWindow, cfg);
        try {
            const applied = core.applyCompression({
                ranges: parsed.ranges,
                messages: session.messages,
                state: session.state,
                config: kernelCfg,
            });
            store.saveKernelState(conversationId, JSON.stringify(applied.state), JSON.stringify(session.messages));

            const created = applied.result.blocksCreated;
            const errors = applied.result.errors;
            const warnings = applied.result.warnings;
            if (created === 0) {
                const notes = [...errors, ...warnings];
                const skipNote = notes.length > 0 ? notes.join("; ") : "nothing to compress";
                return {
                    ok: errors.length === 0,
                    text: `[Compression no-op: ${skipNote}]`,
                    outcome: errors.length > 0 ? "error" : "noop",
                    blocksCreated: 0,
                    ...(errors.length > 0 ? { errors } : {}),
                    ...(warnings.length > 0 ? { warnings } : {}),
                };
            }
            const createdBlocks = applied.state.blocks.slice(Math.max(0, applied.state.blocks.length - created));
            const ids = createdBlocks.map((b) => `${b.blockId} (${b.startRef ?? "?"}-${b.endRef ?? "?"})`).join(", ");
            const detailParts: string[] = [];
            if (errors.length > 0) detailParts.push(`errors: ${errors.join("; ")}`);
            if (warnings.length > 0) detailParts.push(`warnings: ${warnings.join("; ")}`);
            const detailNote = detailParts.length > 0 ? ` (${detailParts.join("; ")})` : "";
            const statusLabel = errors.length > 0 ? "Partially compressed" : "Compressed";
            return {
                ok: true,
                text: `[${statusLabel} ${created} block(s): ${ids}${detailNote}. Persisted for lineage search & handoff seed.]`,
                outcome: errors.length > 0 ? "partial" : "compressed",
                blocksCreated: created,
                ...(errors.length > 0 ? { errors } : {}),
                ...(warnings.length > 0 ? { warnings } : {}),
            };
        } catch (err) {
            return {
                ok: false,
                text: `[Compression FAILED: ${err instanceof Error ? err.message : String(err)}]`,
                outcome: "error",
                blocksCreated: 0,
            };
        }
    });
}

/** Parse optional lineage prefix `g<n>:<ref>` (e.g. `g1:b1` or `g1:m00005`). */
function parseLineageRef(raw: string): { generation?: number; ref: string } {
    const trimmed = raw.trim();
    const m = /^g(\d+):(.+)$/i.exec(trimmed);
    if (m && m[1] && m[2]) {
        return { generation: Number(m[1]), ref: m[2].trim() };
    }
    return { ref: trimmed };
}

function resolveTargetConversation(
    store: AntigravityStore,
    currentConv: ConversationRecord,
    conversationArg?: string,
    generationOverride?: number,
): ConversationRecord | null {
    if (generationOverride !== undefined) {
        return store.getConversationByGeneration(currentConv.lineageId, generationOverride);
    }
    if (!conversationArg) return currentConv;
    const genMatch = /^gen:(\d+)$/i.exec(conversationArg.trim());
    if (genMatch && genMatch[1]) {
        return store.getConversationByGeneration(currentConv.lineageId, Number(genMatch[1]));
    }
    const target = store.getConversation(conversationArg.trim());
    if (!target || target.lineageId !== currentConv.lineageId) return null;
    return target;
}

interface DecompressToolResult {
    ok: boolean;
    text: string;
    outcome: "decompressed" | "error";
}

/** Execute `decompress` MCP tool: supports offload refs (`o...`), block ids
 *  (`b1`), message refs (`m00001`), lineage-prefixed refs (`g1:b1`), and `toFile`. */
export function executeDecompressTool(
    store: AntigravityStore,
    conversationId: string,
    args: { blockId?: string; ref?: string; full?: boolean; toFile?: string; conversation?: string },
    cfg: AntigravityPluginConfig,
): DecompressToolResult {
    const rawTarget = (args.ref ?? args.blockId ?? "").trim();
    if (!rawTarget) {
        return { ok: false, text: "decompress: missing blockId or ref", outcome: "error" };
    }

    const session = syncConversationSession(store, conversationId, cfg);
    const { generation, ref } = parseLineageRef(rawTarget);

    // 1. Offload ref lookup (works across the entire lineage directly by ref id).
    if (ref.startsWith("o")) {
        const offload = store.getOffloadByRef(ref);
        if (!offload) {
            return { ok: false, text: `decompress: offload ref "${ref}" not found`, outcome: "error" };
        }
        // Verify offload belongs to the same lineage (fail closed; never leak unrelated sessions).
        const ownerConv = store.getConversation(offload.conversationId);
        if (!ownerConv || ownerConv.lineageId !== session.conversation.lineageId) {
            return { ok: false, text: `decompress: offload ref "${ref}" does not belong to this lineage`, outcome: "error" };
        }
        const original = store.getContent(offload.contentHash);
        if (original === null) {
            return { ok: false, text: `decompress: original content missing for "${ref}"`, outcome: "error" };
        }
        return formatDecompressOutput(original, args.toFile, `offload ${ref} (tool ${offload.toolName}, ${offload.originalTokens} tokens)`);
    }

    // 2. Resolve target conversation (current, explicit conversation, or g<n>: prefix).
    const targetConv = resolveTargetConversation(store, session.conversation, args.conversation, generation);
    if (!targetConv) {
        return { ok: false, text: `decompress: target conversation not found for "${rawTarget}"`, outcome: "error" };
    }
    const targetSession =
        targetConv.conversationId === conversationId
            ? session
            : syncConversationSession(store, targetConv.conversationId, cfg);

    // 3. Message ref (`m00001`).
    if (/^m\d+$/i.test(ref)) {
        const rawId = targetSession.state.messageRefs.byRef[ref.toLowerCase()];
        const msg = rawId ? targetSession.messages.find((m) => m.id === rawId) : undefined;
        if (!msg) {
            return { ok: false, text: `decompress: message ref "${rawTarget}" not found`, outcome: "error" };
        }
        return formatDecompressOutput(msg.text ?? "", args.toFile, `message ${rawTarget} (${msg.role}/${msg.contentType})`);
    }

    // 4. Compression block (`b1`).
    const blockId = parseBlockIdArg(ref);
    if (!blockId) {
        return { ok: false, text: `decompress: invalid ref or blockId "${rawTarget}"`, outcome: "error" };
    }
    const block = core.decompress(blockId, targetSession.state);
    if (!block) {
        return { ok: false, text: `decompress: block "${blockId}" not found in gen ${targetConv.generation}`, outcome: "error" };
    }

    const collected = collectBlockContent(targetSession.state, block, targetSession.messages, {
        full: args.full === true,
    });
    const body = collected.text.length > 0 ? collected.text : block.summary;
    return formatDecompressOutput(body, args.toFile, `block ${blockId} (gen ${targetConv.generation}, tier ${block.tier})`);
}

function resolveExportTarget(target: string): { resolved?: string; error?: string } {
    const uri = target.match(/^([a-zA-Z][a-zA-Z0-9+.\-]*):\/\//);
    if (uri && uri[1]!.length >= 2) {
        const scheme = uri[1]!.toLowerCase();
        if (scheme === "file") {
            try {
                return { resolved: fileURLToPath(new URL(target)) };
            } catch (e) {
                return { error: `decompress: malformed file:// URI "${target}" (${String(e)})` };
            }
        }
        return { error: `decompress: unsupported URI scheme "${scheme}" in toFile "${target}" — pass a local filesystem path or file:// URI` };
    }
    return { resolved: path.resolve(target) };
}

function formatDecompressOutput(content: string, toFile: string | undefined, label: string): DecompressToolResult {
    if (toFile && toFile.trim().length > 0) {
        const target = resolveExportTarget(toFile.trim());
        if (target.error || !target.resolved) {
            return {
                ok: false,
                text: target.error ?? `decompress: invalid toFile "${toFile}"`,
                outcome: "error",
            };
        }
        const dest = target.resolved;
        try {
            fs.mkdirSync(path.dirname(dest), { recursive: true });
            fs.writeFileSync(dest, content, { encoding: "utf8", mode: 0o600 });
            if (process.platform !== "win32") {
                try {
                    fs.chmodSync(dest, 0o600);
                } catch {}
            }
            return {
                ok: true,
                text: `Restored ${label} to ${dest} (${Buffer.byteLength(content, "utf8")} bytes).`,
                outcome: "decompressed",
            };
        } catch (err) {
            return {
                ok: false,
                text: `decompress: could not write export to ${dest}: ${String(err)}`,
                outcome: "error",
            };
        }
    }
    return {
        ok: true,
        text: `[Restored ${label}]\n${content}`,
        outcome: "decompressed",
    };
}

interface SearchToolResult {
    ok: boolean;
    text: string;
    outcome: "searched" | "error";
    matchCount: number;
}

/** Execute `search_context` MCP tool over current conversation or full lineage
 *  (kernel blocks, folded/original messages, and offloaded tool outputs). */
export function executeSearchTool(
    store: AntigravityStore,
    conversationId: string,
    args: { query?: string; limit?: number; scope?: "conversation" | "lineage" },
    cfg: AntigravityPluginConfig,
): SearchToolResult {
    const query = (args.query ?? "").trim();
    if (!query) {
        return { ok: false, text: "search_context: query is required", outcome: "error", matchCount: 0 };
    }
    const limit = typeof args.limit === "number" && args.limit > 0 ? Math.min(20, Math.floor(args.limit)) : 5;
    const scope = args.scope === "lineage" ? "lineage" : "conversation";

    const current = syncConversationSession(store, conversationId, cfg);
    const convs =
        scope === "lineage"
            ? store.listLineageConversations(current.conversation.lineageId)
            : [current.conversation];

    const hits: Array<{ score: number; label: string; snippet: string }> = [];
    const qLower = query.toLowerCase();
    const terms = qLower.split(/\s+/).filter(Boolean);

    for (const conv of convs) {
        const loaded =
            conv.conversationId === conversationId
                ? current
                : syncConversationSession(store, conv.conversationId, cfg);
        const genPrefix = scope === "lineage" ? `g${conv.generation}:` : "";

        // 1. Kernel searchBlocks over summaries + messages.
        const docs = [
            ...blockDocs(loaded.state),
            ...messageDocs(
                loaded.messages
                    .filter((m) => Boolean(loaded.state.messageRefs.byRaw[m.id]))
                    .map((m) => ({
                        ref: loaded.state.messageRefs.byRaw[m.id]!,
                        role: (m.role === "user" || m.role === "assistant" || m.role === "tool" ? m.role : "user") as "user" | "assistant" | "tool",
                        text: m.text ?? "",
                    })),
            ),
        ];
        const blockResults = searchBlocks(docs, query, { limit });
        for (const r of blockResults) {
            const snippet = (r.preview || r.title || "").slice(0, 320);
            const refLabel = `${genPrefix}${r.ref}${r.title ? ` (${r.title})` : ""}`;
            hits.push({ score: r.score, label: refLabel, snippet });
        }

        // 2. Direct substring/term scan over messages (catches uncompressed parent
        //    messages in lineage scope that aren't in a block yet).
        for (const m of loaded.messages) {
            const text = m.text ?? "";
            if (!text) continue;
            const lower = text.toLowerCase();
            let matched = 0;
            for (const t of terms) {
                if (lower.includes(t)) matched++;
            }
            if (matched === 0) continue;
            const score = matched / terms.length;
            const ref = loaded.state.messageRefs.byRaw[m.id] ?? m.id;
            const idx = lower.indexOf(terms[0]!);
            const start = Math.max(0, idx - 80);
            const snippet = text.slice(start, start + 280).replace(/\s+/g, " ");
            hits.push({ score: score * 0.9, label: `${genPrefix}${ref} [${m.role}]`, snippet });
        }

        // 3. Offloaded tool outputs (full originals in agy_content).
        for (const off of store.listOffloads(conv.conversationId)) {
            const content = store.getContent(off.contentHash);
            if (!content) continue;
            const lower = content.toLowerCase();
            let matched = 0;
            for (const t of terms) {
                if (lower.includes(t)) matched++;
            }
            if (matched === 0) continue;
            const score = (matched / terms.length) * 1.1;
            const idx = lower.indexOf(terms[0]!);
            const start = Math.max(0, idx - 80);
            const snippet = content.slice(start, start + 280).replace(/\s+/g, " ");
            hits.push({
                score,
                label: `${off.offloadRef} (gen ${conv.generation}, tool ${off.toolName})`,
                snippet,
            });
        }
    }

    // Deduplicate by label, keep highest score.
    const dedup = new Map<string, { score: number; label: string; snippet: string }>();
    for (const h of hits) {
        const prev = dedup.get(h.label);
        if (!prev || h.score > prev.score) dedup.set(h.label, h);
    }
    const top = [...dedup.values()].sort((a, b) => b.score - a.score).slice(0, limit);
    if (top.length === 0) {
        return {
            ok: true,
            text: `No matches for "${query}" (scope: ${scope}).`,
            outcome: "searched",
            matchCount: 0,
        };
    }

    const lines = [
        `Found ${top.length} match(es) for "${query}" (scope: ${scope}):`,
        ...top.map((h, i) => `${i + 1}. ${h.label}: ${h.snippet}`),
    ];
    return {
        ok: true,
        text: lines.join("\n"),
        outcome: "searched",
        matchCount: top.length,
    };
}

/** Execute `acp_status` MCP tool: kernel status report + plugin telemetry. */
export function executeStatusTool(
    store: AntigravityStore,
    conversationId: string,
    cfg: AntigravityPluginConfig,
): { ok: boolean; text: string; outcome: "status" } {
    const session = syncConversationSession(store, conversationId, cfg);
    const kernelReport = buildStatusReport(
        session.state,
        session.messages,
        defaultCountTokens,
        {},
    );
    const thresholds = resolveHandoffThresholds(session.conversation.contextWindow, cfg.handoff);
    const lineageConvs = store.listLineageConversations(session.conversation.lineageId);
    const offloads = store.listOffloads(conversationId);
    const spans = activeBlockSpans(session.state);
    const handoff = store.getHandoffByParent(conversationId);

    const telemetry = [
        "",
        "--- Antigravity Native Plugin Telemetry ---",
        `Mode: host-additive (zero-proxy) | Lineage: ${session.conversation.lineageId} (gen ${session.conversation.generation}/${lineageConvs.length})`,
        `Model: ${session.conversation.model ?? "unknown"} | Window: ${session.conversation.contextWindow.toLocaleString()} tokens`,
        `Live context: ~${session.tokenCount.toLocaleString()} tokens (${session.tokenCountSource})`,
        `Offloads in this conversation: ${offloads.length} | Active blocks: ${spans.length}`,
        `Handoff thresholds: prepare=${thresholds.prepare.toLocaleString()} trigger=${thresholds.trigger.toLocaleString()} emergency=${thresholds.emergency.toLocaleString()} (mode=${cfg.handoff.mode})`,
        ...(handoff ? [`Handoff journal: id=${handoff.handoffId} state=${handoff.state}${handoff.childConversationId ? ` child=${handoff.childConversationId}` : ""}`] : []),
    ].join("\n");

    return {
        ok: true,
        text: `${kernelReport}${telemetry}`,
        outcome: "status",
    };
}
