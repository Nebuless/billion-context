import type { BiliMessage } from "acp-kernel/wire";
import { dropCompressReasoningIds, type CompressReasoningConfig } from "../reasoning-drop.js";

function hasSignedThinkingBlock(m: BiliMessage): boolean {
    if (m.contentType === "reasoning") return typeof m.thinkingSignature === "string" && m.thinkingSignature.length > 0;
    const raw = m.rawAnthropicBlock as { type?: unknown } | undefined;
    return raw?.type === "redacted_thinking";
}

export function planReasoningDrop(
    msgs: BiliMessage[],
    reasoning: CompressReasoningConfig | undefined,
    strictEcho: boolean,
): Set<string> {
    if (strictEcho) return new Set();
    if (msgs.some(hasSignedThinkingBlock)) return new Set();
    return dropCompressReasoningIds(msgs, reasoning);
}

export function applyReasoningDrop(
    msgs: BiliMessage[],
    plan: Set<string>,
    log: (level: string, msg: string) => void,
    sessionId: string,
): BiliMessage[] {
    if (plan.size === 0) return msgs;
    const out = msgs.filter((m) => !plan.has(m.id));
    if (out.length !== msgs.length) {
        log("info", `[${sessionId}] compress-reasoning: dropped ${msgs.length - out.length} reasoning message(s) from closed compress turns (#651)`);
    }
    return out;
}

export function withReasoningDrop(
    msgs: BiliMessage[],
    reasoning: CompressReasoningConfig | undefined,
    log: (level: string, msg: string) => void,
    sessionId: string,
    strictEcho: boolean,
): BiliMessage[] {
    return applyReasoningDrop(msgs, planReasoningDrop(msgs, reasoning, strictEcho), log, sessionId);
}

const reasoningViolationState = new Map<string, { seq: number; entries: Map<string, { count: number; lastSeen: number }> }>();
const REASONING_VIOLATION_KEY_CAP = 512;
const REASONING_VIOLATION_ENTRY_CAP = 4096;

export function _resetReasoningViolationReportsForTest(): void {
    reasoningViolationState.clear();
}

function fnv1aHex(text: string): string {
    let h = 0x811c9dc5;
    for (let i = 0; i < text.length; i++) {
        h ^= text.charCodeAt(i);
        h = Math.imul(h, 0x01000193);
    }
    return (h >>> 0).toString(16).padStart(8, "0");
}

function violationIdentity(wire: string, ids: string[], fallback: unknown): { key: string; display: string } {
    const clean = [...new Set(ids.filter((i) => i.length > 0))].sort();
    if (clean.length > 0) {
        const shown = clean.slice(0, 3).join(", ") + (clean.length > 3 ? ` (+${clean.length - 3})` : "");
        return { key: `${wire}|${clean.join("|")}`, display: shown };
    }
    const digest = fnv1aHex(JSON.stringify(fallback ?? null).slice(0, 8192));
    return { key: `${wire}|~${digest}`, display: `~${digest}` };
}

function trackViolationEpisode(sessionKey: string, current: Array<{ key: string; display: string }>): { fresh: Array<{ display: string; revived: boolean }>; ongoing: number; maxRepeat: number } {
    let state = reasoningViolationState.get(sessionKey);
    if (!state) {
        state = { seq: 0, entries: new Map() };
        reasoningViolationState.set(sessionKey, state);
        if (reasoningViolationState.size > REASONING_VIOLATION_KEY_CAP) {
            const oldest = reasoningViolationState.keys().next().value;
            if (oldest !== undefined) reasoningViolationState.delete(oldest);
        }
    }
    state.seq += 1;
    const fresh: Array<{ display: string; revived: boolean }> = [];
    let ongoing = 0;
    let maxRepeat = 0;
    for (const c of current) {
        const e = state.entries.get(c.key);
        if (e && e.lastSeen === state.seq - 1) {
            e.count += 1;
            e.lastSeen = state.seq;
            ongoing += 1;
            if (e.count > maxRepeat) maxRepeat = e.count;
            continue;
        }
        const revived = e !== undefined;
        if (revived) {
            e!.count = 1;
            e!.lastSeen = state.seq;
        } else {
            state.entries.set(c.key, { count: 1, lastSeen: state.seq });
            if (state.entries.size > REASONING_VIOLATION_ENTRY_CAP) {
                const oldestEntry = state.entries.keys().next().value;
                if (oldestEntry !== undefined) state.entries.delete(oldestEntry);
            }
        }
        fresh.push({ display: c.display, revived });
    }
    return { fresh, ongoing, maxRepeat };
}

function violationTail(ongoing: number, maxRepeat: number): string {
    return ongoing > 0
        ? `; ${ongoing} already reported (up to ×${maxRepeat} repeats)`
        : "";
}

function violationNamed(fresh: Array<{ display: string; revived: boolean }>, ongoing: number, maxRepeat: number): string {
    const named = fresh.slice(0, 3).map((f) => f.display).join(", ") + (fresh.length > 3 ? `, …+${fresh.length - 3}` : "");
    return `${named}${fresh.some((f) => f.revived) ? " (re-violating after recovery)" : ""}${violationTail(ongoing, maxRepeat)} (window: since this proxy started)`;
}

export function warnReasoningPairs(
    wireMessages: unknown[],
    log: (level: string, msg: string) => void,
    sessionId: string,
): void {
    let withRc = 0;
    const violators: Array<{ key: string; display: string }> = [];
    for (const m of wireMessages) {
        const msg = m as { role?: string; tool_calls?: unknown; reasoning_content?: unknown };
        if (msg?.role !== "assistant") continue;
        if (typeof msg.reasoning_content === "string") {
            withRc++;
            continue;
        }
        const tcs = Array.isArray(msg.tool_calls) ? (msg.tool_calls as Array<{ id?: unknown }>) : undefined;
        if (!tcs || tcs.length === 0) continue;
        violators.push(violationIdentity("openai", tcs.map((t) => (typeof t?.id === "string" ? t.id : "")), tcs));
    }
    if (withRc === 0) return;
    const tracked = trackViolationEpisode(`${sessionId}|openai`, violators);
    if (tracked.fresh.length === 0) return;
    log("warn", `[${sessionId}] reasoning-pair-violated: ${violators.length} assistant tool-call message(s) lack reasoning_content while ${withRc} carry it — strict-echo upstreams (DeepSeek thinking mode) will reject the request; first seen: ${violationNamed(tracked.fresh, tracked.ongoing, tracked.maxRepeat)} (#684/#762/#2864)`);
}

export function warnAnthropicThinkingPairs(
    inboundMessages: unknown[],
    outboundMessages: unknown[],
    log: (level: string, msg: string) => void,
    sessionId: string,
): void {
    const signedThinking = (b: { type?: string; signature?: unknown }) =>
        b?.type === "thinking" && typeof b.signature === "string" && b.signature.length > 0;
    const thinkingIds = new Set<string>();
    for (const m of inboundMessages) {
        const msg = m as { role?: string; content?: Array<{ type?: string; id?: string; signature?: unknown }> };
        if (msg?.role !== "assistant" || !Array.isArray(msg.content)) continue;
        if (!msg.content.some(signedThinking)) continue;
        for (const b of msg.content) {
            if (b?.type === "tool_use" && typeof b.id === "string") thinkingIds.add(b.id);
        }
    }
    if (thinkingIds.size === 0) return;
    const lost: Array<{ key: string; display: string }> = [];
    for (const m of outboundMessages) {
        const msg = m as { role?: string; content?: Array<{ type?: string; id?: string }> };
        if (msg?.role !== "assistant" || !Array.isArray(msg.content)) continue;
        if (msg.content.some((b) => b?.type === "thinking")) continue;
        for (const b of msg.content) {
            if (b?.type === "tool_use" && typeof b.id === "string" && thinkingIds.has(b.id)) {
                lost.push(violationIdentity("anthropic", [b.id], b));
            }
        }
    }
    const tracked = trackViolationEpisode(`${sessionId}|anthropic`, lost);
    if (tracked.fresh.length === 0) return;
    log("warn", `[${sessionId}] thinking-pair-violated: ${lost.length} tool_use block(s) lost their inbound thinking block in the outbound rebuild — a stripped signature pair is rejected by the API; first seen: ${violationNamed(tracked.fresh, tracked.ongoing, tracked.maxRepeat)} (#684/#1327/#2864)`);
}

export function warnResponsesReasoningPairs(
    input: unknown[],
    log: (level: string, msg: string) => void,
    sessionId: string,
): void {
    let withReasoning = 0;
    let split = 0;
    let runs = 0;
    const orphans: Array<{ key: string; display: string }> = [];
    let runCalls = 0;
    let runReasoning = 0;
    let runIdents: Array<{ key: string; display: string }> = [];
    const closeRun = (): void => {
        if (runCalls > 0 && runReasoning === 0) {
            split += runCalls;
            runs++;
            orphans.push(...runIdents);
        }
        runCalls = 0;
        runReasoning = 0;
        runIdents = [];
    };
    for (const item of input) {
        const it = item as { type?: string; role?: string; call_id?: string };
        const t = it?.type;
        if (t === "reasoning") {
            withReasoning++;
            runReasoning++;
            continue;
        }
        if (t === "function_call" || t === "custom_tool_call") {
            runCalls++;
            runIdents.push(violationIdentity("responses", typeof it.call_id === "string" ? [it.call_id] : [], it));
            continue;
        }
        if (t === "function_call_output" || t === "custom_tool_call_output") continue;
        if (t === "message" && it.role === "assistant") continue;
        closeRun();
    }
    closeRun();
    if (withReasoning === 0) return;
    const tracked = trackViolationEpisode(`${sessionId}|responses`, orphans);
    if (tracked.fresh.length === 0) return;
    log("warn", `[${sessionId}] reasoning-pair-violated: ${split} tool-call item(s) in ${runs} assistant run(s) lack any reasoning item while ${withReasoning} exist — strict-echo upstreams will reject the request; first seen: ${violationNamed(tracked.fresh, tracked.ongoing, tracked.maxRepeat)} (#684/#1479/#2864)`);
}
