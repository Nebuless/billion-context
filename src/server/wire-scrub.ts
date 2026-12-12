import { deactivateBlock, type CompressionCore, type CompressionState, type Config, type CoreMessage } from "acp-kernel";
import { anthropicToCore, coreToAnthropic, type AnthropicRequestBody, type BiliMessage } from "acp-kernel/wire";
import { dropCompatFieldsJson } from "../compat-drop.js";
import { COMPRESS_TOOL_NAME } from "../compress-tool.js";
import { recordConflict } from "../conflict-watch.js";
import { countTokensPassthrough as knobCountTokensPassthrough, renderNone as knobRenderNone } from "../knobs.js";
import { MSG_IDS_BODY_FIELD, MSG_SEQS_BODY_FIELD } from "../msgid-pin.js";
import { reapOrphanBlocks } from "../orphan-gc.js";
import { isPluginFoldCallId } from "../plugin.js";
import { subagentPromptTask } from "../session-title.js";
import type { Session } from "../session.js";
import { ccrLoopConfig, contentStoreOf } from "../store.js";
import type { WireProtocol } from "../util.js";
import { droppedOpenaiParts } from "../wire-drop-warn.js";
import { usageGradeInputBaseline } from "./outbound-budget.js";
import type { Prepared } from "./prepared-types.js";
import { googlePathKind } from "./wire-routing.js";

const ACP_TAG_MARK = "\x3cacp ";

const warnedWireDropKeys = new Set<string>();
const WARNED_WIREDROP_KEY_CAP = 4096;

export function _resetWireDropWarningsForTest(): void {
    warnedWireDropKeys.clear();
}

export function warnDroppedOpenaiParts(parsed: unknown, sessionId: string, log: (level: string, msg: string) => void): void {
    const report = droppedOpenaiParts(parsed);
    if (!report) return;
    const key = `${sessionId}:${report.types.join(",")}`;
    if (warnedWireDropKeys.has(key)) return;
    warnedWireDropKeys.add(key);
    if (warnedWireDropKeys.size > WARNED_WIREDROP_KEY_CAP) {
        warnedWireDropKeys.delete(warnedWireDropKeys.values().next().value as string);
    }
    log("warn", `[${sessionId}] wire codec will drop ${report.count} non-user content part(s) with unrecognized type(s) [${report.types.join(", ")}] (first at message #${report.firstIndex}) — kernel 0.0.85+ preserves all user-message parts (DeepSeek Files API refs included, #1205/#1188) and mid-conversation system/developer messages ride verbatim (#4166), but parts riding assistant/tool messages and the leading system/developer run still reduce to text-only`);
}

function buildCarrierIndex(messages: BiliMessage[]): { callIds: Set<string>; compressCalls: BiliMessage[]; ensureRangePairs: () => Map<string, Set<string>> } {
    const callIds = new Set<string>();
    const compressCalls: BiliMessage[] = [];
    for (const m of messages) {
        if (m.contentType !== "tool-call") continue;
        if (m.toolCallId) callIds.add(m.toolCallId);
        if (m.toolName === COMPRESS_TOOL_NAME) compressCalls.push(m);
    }
    let rangePairs: Map<string, Set<string>> | null = null;
    const ensureRangePairs = (): Map<string, Set<string>> => {
        if (!rangePairs) {
            rangePairs = new Map<string, Set<string>>();
            for (const c of compressCalls) {
                let parsed: unknown;
                try {
                    parsed = JSON.parse(c.text ?? "");
                } catch {
                    continue;
                }
                const obj = parsed as { startId?: string; endId?: string; content?: unknown };
                const ranges: Array<{ startId?: string; endId?: string }> = Array.isArray(obj?.content) ? (obj.content as Array<{ startId?: string; endId?: string }>) : [obj];
                for (const r of ranges) {
                    if (typeof r?.startId !== "string" || !r.startId || typeof r?.endId !== "string" || !r.endId) continue;
                    let ends = rangePairs.get(r.startId);
                    if (!ends) { ends = new Set<string>(); rangePairs.set(r.startId, ends); }
                    ends.add(r.endId);
                }
            }
        }
        return rangePairs;
    };
    return { callIds, compressCalls, ensureRangePairs };
}

export function stripKernelSummaries(messages: BiliMessage[], state: CompressionState): BiliMessage[] {
    const { callIds, compressCalls, ensureRangePairs } = buildCarrierIndex(messages);
    const carried = new Set<string>();
    for (const b of state.blocks) {
        if (!b.active || !b.compressCallId) continue;
        const present = isPluginFoldCallId(b.compressCallId)
            ? (!b.startRef || !b.endRef ? compressCalls.length > 0 : ensureRangePairs().get(b.startRef)?.has(b.endRef) ?? false)
            : callIds.has(b.compressCallId);
        if (present) {
            carried.add(`acp_summary_${b.blockId}`);
        }
    }
    return messages.filter((m) => !(m.id ?? "").startsWith("acp_summary_") || !carried.has(m.id));
}

export function diagTagSummary(messages: CoreMessage[], sessionId: string, strategy: string): string {
    let textTagged = 0;
    let toolTagged = 0;
    for (const m of messages) {
        const hasTag = (m.text ?? "").includes(ACP_TAG_MARK);
        if (!hasTag) continue;
        if (m.contentType === "tool-call" || m.contentType === "tool-result") toolTagged++;
        else textTagged++;
    }
    return `[${sessionId}] processTurn: ${messages.length} msgs, renderTags=${strategy}, ${textTagged} text tagged, ${toolTagged} tool tagged (should be 0 with text-only)`;
}

export function scrubAnthropicPck(protocol: WireProtocol | null, bodyBuffer: Buffer, log: (level: string, msg: string) => void): Buffer {
    if (protocol !== "anthropic" || bodyBuffer.length === 0) return bodyBuffer;
    let parsed: unknown;
    try {
        parsed = JSON.parse(bodyBuffer.toString("utf8"));
    } catch {
        return bodyBuffer;
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return bodyBuffer;
    const p = parsed as Record<string, unknown>;
    if (!Object.prototype.hasOwnProperty.call(p, "prompt_cache_key")) return bodyBuffer;
    delete p.prompt_cache_key;
    log("debug", `stripped prompt_cache_key from verbatim anthropic forward (#1403)`);
    return Buffer.from(JSON.stringify(p), "utf8");
}

export function scrubMsgIdFields(bodyBuffer: Buffer, log: (level: string, msg: string) => void): Buffer {
    if (bodyBuffer.length === 0) return bodyBuffer;
    let parsed: unknown;
    try {
        parsed = JSON.parse(bodyBuffer.toString("utf8"));
    } catch {
        return bodyBuffer;
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return bodyBuffer;
    const p = parsed as Record<string, unknown>;
    const hasIds = Object.prototype.hasOwnProperty.call(p, MSG_IDS_BODY_FIELD);
    const hasSeqs = Object.prototype.hasOwnProperty.call(p, MSG_SEQS_BODY_FIELD);
    if (!hasIds && !hasSeqs) return bodyBuffer;
    if (hasIds) delete p[MSG_IDS_BODY_FIELD];
    if (hasSeqs) delete p[MSG_SEQS_BODY_FIELD];
    log("debug", "stripped biliMsgIds/biliLedgerSeqs from verbatim forward (#6539)");
    return Buffer.from(JSON.stringify(p), "utf8");
}

export function scrubCompatDrop(bodyBuffer: Buffer, dropPaths: readonly string[], log: (level: string, msg: string) => void): Buffer {
    if (dropPaths.length === 0 || bodyBuffer.length === 0) return bodyBuffer;
    let parsed: unknown;
    try {
        parsed = JSON.parse(bodyBuffer.toString("utf8"));
    } catch {
        return bodyBuffer;
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return bodyBuffer;
    const dropped = dropCompatFieldsJson(parsed as Record<string, unknown>, dropPaths);
    if (dropped === 0) return bodyBuffer;
    log("info", `stripped ${dropped} field(s) per compat.dropFields (${dropPaths.join(", ")}) from verbatim forward (#1757)`);
    return Buffer.from(JSON.stringify(parsed), "utf8");
}

export function isCountTokensRequest(method: string, urlPath: string, hasBody: boolean): boolean {
    return (
        method === "POST" &&
        hasBody &&
        !knobCountTokensPassthrough() &&
        (urlPath.endsWith("/messages/count_tokens") || googlePathKind(urlPath) === "count-tokens")
    );
}

export function prepareCountTokens(
    parsed: AnthropicRequestBody,
    core: CompressionCore,
    config: Config,
    log: (level: string, msg: string) => void,
    session: Session,
): Prepared {
    const sessionId = session.id;
    try {
        const { msgs, cacheControls } = anthropicToCore(parsed);
        const turn = core.processTurn({ messages: msgs, state: session.state, config: ccrLoopConfig(session, config), tokenCount: usageGradeInputBaseline(session), renderTags: knobRenderNone() ? "none" : "text-only", contentStore: contentStoreOf(session) });
        const stripped = stripKernelSummaries(turn.messages as BiliMessage[], turn.state);
        const rebuiltMessages = coreToAnthropic(stripped, cacheControls);
        log("info", `[${sessionId}] count_tokens pruned: ${msgs.length} → ${stripped.length} msgs`);
        const rebuilt: AnthropicRequestBody = { ...parsed, messages: rebuiltMessages };
        delete (rebuilt as Record<string, unknown>).prompt_cache_key;
        delete (rebuilt as Record<string, unknown>)[MSG_IDS_BODY_FIELD];
        delete (rebuilt as Record<string, unknown>)[MSG_SEQS_BODY_FIELD];
        return {
            body: JSON.stringify(rebuilt),
            session,
            processedMessages: [],
            originalMessages: msgs,
            protocol: "anthropic",
            stream: false,
            compressInjected: false,
        };
    } catch (err) {
        log("warn", `[${sessionId}] count_tokens prune failed, forwarding unchanged: ${String(err)}`);
        const fallback: AnthropicRequestBody = { ...parsed };
        delete (fallback as Record<string, unknown>).prompt_cache_key;
        delete (fallback as Record<string, unknown>)[MSG_IDS_BODY_FIELD];
        delete (fallback as Record<string, unknown>)[MSG_SEQS_BODY_FIELD];
        return {
            body: JSON.stringify(fallback),
            session,
            processedMessages: [],
            originalMessages: [],
            protocol: "anthropic",
            stream: false,
            compressInjected: false,
        };
    }
}

const CONTEXTUAL_USER_FRAGMENT_MARKERS: ReadonlyArray<readonly [string, string]> = [
    ["# AGENTS.md instructions", "</INSTRUCTIONS>"],
    ["<environment_context>", "</environment_context>"],
];

function asciiCI(hay: string, needle: string): boolean {
    if (hay.length !== needle.length) return false;
    for (let i = 0; i < hay.length; i++) {
        const h = hay.charCodeAt(i);
        const n = needle.charCodeAt(i);
        if (h === n) continue;
        const hl = h >= 65 && h <= 90 ? h + 32 : h;
        const nl = n >= 65 && n <= 90 ? n + 32 : n;
        if (hl !== nl) return false;
    }
    return true;
}

export function isContextualUserFragment(text: string): boolean {
    const t = text.trim();
    if (!t) return false;
    return CONTEXTUAL_USER_FRAGMENT_MARKERS.some(([open, close]) =>
        asciiCI(t.slice(0, open.length), open) && asciiCI(t.slice(t.length - close.length), close));
}

const AUTO_INJECTED_NOTIFICATION_PREFIXES: ReadonlyArray<string> = [
    "The approval policy changed from",
    "Current runtime context",
    "Time sampled while preparing turn",
    "\x3csystem-reminder\x3e",
];

export function isAutoInjectedNotification(text: string): boolean {
    const t = text.trim();
    if (!t) return false;
    return AUTO_INJECTED_NOTIFICATION_PREFIXES.some((p) => asciiCI(t.slice(0, p.length), p));
}

export function deriveTitle(messages: CoreMessage[]): string | undefined {
    for (const m of messages) {
        if (m.role !== "user" || m.contentType !== "text") continue;
        const raw = m.text ?? "";
        if (!raw.trim()) continue;
        if (isContextualUserFragment(raw)) continue;
        if (isAutoInjectedNotification(raw)) continue;
        const task = subagentPromptTask(raw);
        const clean = (task === undefined ? raw : task).replace(/\s+/g, " ").trim();
        if (!clean) continue;
        return clean.length > 60 ? clean.slice(0, 57) + "\u2026" : clean;
    }
    return undefined;
}

export function reapOrphansLogged(session: Session, msgs: CoreMessage[], log: (level: string, msg: string) => void, sessionId: string): void {
    const { reaped } = reapOrphanBlocks(session, msgs, deactivateBlock);
    if (reaped.length === 0) return;
    log("warn", `[${sessionId}] orphan-gc deactivated ${reaped.length} block(s) whose source messages left the client history (${reaped.join(", ")}) — the client or another compression plugin deleted summarized content; those summaries can no longer be decompressed (#1206)`);
    recordConflict(session, "orphan-reap", `${reaped.length} block(s) deactivated: ${reaped.join(", ")}`);
}
