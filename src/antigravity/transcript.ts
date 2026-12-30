// Incremental transcript_full.jsonl reader and CoreMessage mapper for Antigravity.
// Uses a byte-offset cursor, skips status:"RUNNING" rows (stopping cursor before
// an in-flight row so it is ingested once complete), pairs tool calls & results
// positionally with deterministic toolCallId = `agy:${convId}:${stepIdx}:${k}`,
// and extracts PLANNER_RESPONSE provider usage + model.

import fs from "node:fs";
import type { CoreMessage } from "acp-kernel";
import { defaultCountTokens } from "acp-kernel";
import { agyLog } from "./paths.js";
import type { AntigravityStore } from "./store.js";
import type { OffloadRecord, ParsedTranscriptStep } from "./types.js";

const DEFAULT_MAX_BYTES_PER_READ = 8 * 1024 * 1024; // 8 MiB hook budget

function asRecord(v: unknown): Record<string, unknown> | null {
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

function asString(v: unknown): string | undefined {
    return typeof v === "string" ? v : undefined;
}

function asNumber(v: unknown): number | undefined {
    return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

function extractTextFromParts(parts: unknown): string | undefined {
    if (typeof parts === "string") return parts;
    if (!Array.isArray(parts)) return undefined;
    const out: string[] = [];
    for (const p of parts) {
        if (typeof p === "string") {
            out.push(p);
        } else {
            const obj = asRecord(p);
            if (!obj) continue;
            if (typeof obj.text === "string") out.push(obj.text);
            else if (typeof obj.content === "string") out.push(obj.content);
        }
    }
    return out.length > 0 ? out.join("\n") : undefined;
}

function parseTimestamp(tsRaw: unknown): number | undefined {
    if (typeof tsRaw === "number" && Number.isFinite(tsRaw)) return tsRaw;
    if (typeof tsRaw === "string") {
        const parsed = Date.parse(tsRaw);
        if (Number.isFinite(parsed)) return parsed;
    }
    return undefined;
}

function parseToolCallArgs(raw: unknown): Record<string, unknown> | undefined {
    const rec = asRecord(raw);
    if (rec) return rec;
    if (typeof raw === "string") {
        const trimmed = raw.trim();
        if (!trimmed) return undefined;
        try {
            const parsed: unknown = JSON.parse(trimmed);
            const parsedRec = asRecord(parsed);
            if (parsedRec) return parsedRec;
            return { _value: parsed };
        } catch {
            return { _raw: trimmed };
        }
    }
    return undefined;
}

/** Parse one JSONL line from Antigravity's transcript_full.jsonl into a
 *  normalized step. Returns null for empty/malformed lines. */
export function parseTranscriptLine(line: string, fallbackStepIdx: number): ParsedTranscriptStep | null {
    const trimmed = line.trim();
    if (!trimmed) return null;
    let raw: unknown;
    try {
        raw = JSON.parse(trimmed);
    } catch {
        return null;
    }
    const obj = asRecord(raw);
    if (!obj) return null;

    const stepIdx =
        asNumber(obj.step_index) ??
        asNumber(obj.stepIndex) ??
        asNumber(obj.stepIdx) ??
        asNumber(obj.index) ??
        fallbackStepIdx;
    const type = String(obj.type ?? obj.step_type ?? obj.kind ?? "UNKNOWN").toUpperCase();
    const status = asString(obj.status)?.toUpperCase();
    const timestamp = parseTimestamp(obj.timestamp ?? obj.ts ?? obj.created_at);

    if (type === "USER_INPUT" || type === "USER") {
        const payload = asRecord(obj.user_input) ?? asRecord(obj.userInput) ?? obj;
        const text =
            asString(payload.text) ??
            asString(payload.user_response) ??
            asString(payload.message) ??
            extractTextFromParts(payload.items ?? payload.parts ?? payload.content) ??
            "";
        return { stepIdx, type: "USER_INPUT", status, timestamp, text };
    }

    if (type === "PLANNER_RESPONSE" || type === "ASSISTANT") {
        const payload = asRecord(obj.planner_response) ?? asRecord(obj.plannerResponse) ?? obj;
        const text =
            asString(payload.response) ??
            asString(payload.text) ??
            asString(payload.modified_response) ??
            extractTextFromParts(payload.parts ?? payload.content) ??
            "";
        let rawCalls: unknown[] = [];
        if (Array.isArray(payload.tool_calls)) {
            rawCalls = payload.tool_calls;
        } else if (Array.isArray(payload.toolCalls)) {
            rawCalls = payload.toolCalls;
        }
        const toolCalls: Array<{ name: string; args?: Record<string, unknown> }> = [];
        for (const tc of rawCalls) {
            const tco = asRecord(tc);
            if (!tco) continue;
            const name = asString(tco.name) ?? asString(tco.tool_name) ?? asString(tco.toolName) ?? "unknown_tool";
            const args =
                parseToolCallArgs(tco.args) ??
                parseToolCallArgs(tco.arguments) ??
                parseToolCallArgs(tco.argumentsJson) ??
                parseToolCallArgs(tco.arguments_json);
            toolCalls.push({ name, ...(args ? { args } : {}) });
        }
        const usage = asRecord(payload.usage) ?? asRecord(obj.usage) ?? payload;
        const model = asString(payload.model) ?? asString(obj.model);
        const inputTokens = asNumber(usage.input_tokens) ?? asNumber(usage.inputTokens);
        const cacheReadTokens =
            asNumber(usage.cache_read_tokens) ??
            asNumber(usage.cacheReadTokens) ??
            asNumber(usage.cached_tokens) ??
            asNumber(usage.cachedTokens) ??
            0;
        const outputTokens = asNumber(usage.output_tokens) ?? asNumber(usage.outputTokens);
        return {
            stepIdx,
            type: "PLANNER_RESPONSE",
            status,
            timestamp,
            text,
            toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
            model,
            inputTokens,
            cacheReadTokens,
            outputTokens,
        };
    }

    if (type === "SYSTEM_MESSAGE" || type === "SYSTEM") {
        const payload = asRecord(obj.system_message) ?? asRecord(obj.systemMessage) ?? obj;
        const text = asString(payload.text) ?? asString(payload.message) ?? asString(payload.content) ?? "";
        const source = asString(payload.source) ?? asString(obj.source) ?? "";
        const isBiliInjected =
            source.includes("PreInvocation") ||
            text.includes("[bili]") ||
            text.includes("bili-agy-handoff") ||
            text.includes("bili-handoff:");
        return { stepIdx, type: "SYSTEM_MESSAGE", status, timestamp, text, isBiliInjected };
    }

    // GENERIC or tool-specific step (tool result)
    const payload = asRecord(obj.generic) ?? asRecord(obj.tool_result) ?? asRecord(obj.toolResult) ?? obj;
    const toolName = asString(payload.tool_name) ?? asString(payload.toolName) ?? asString(obj.tool_name) ?? asString(obj.name);
    const toolResultText =
        asString(payload.result) ??
        asString(payload.output) ??
        asString(payload.text) ??
        asString(payload.content) ??
        asString(obj.toolResult) ??
        asString(obj.tool_result) ??
        extractTextFromParts(payload.parts) ??
        "";
    return {
        stepIdx,
        type: "GENERIC",
        status,
        timestamp,
        toolName,
        toolResultText,
    };
}

interface IncrementalReadResult {
    steps: ParsedTranscriptStep[];
    nextByteOffset: number;
    lastStepIdx: number;
    stoppedAtRunning: boolean;
}

/** Incrementally read completed JSONL lines from transcriptPath starting at
 *  byteOffset. Stops before any incomplete trailing line or any row whose
 *  status is RUNNING so it will be re-read cleanly on the next invocation. */
export function readTranscriptIncremental(
    transcriptPath: string,
    startByteOffset: number,
    lastStepIdx: number,
    maxBytes: number = DEFAULT_MAX_BYTES_PER_READ,
): IncrementalReadResult {
    if (!transcriptPath || !fs.existsSync(transcriptPath)) {
        return { steps: [], nextByteOffset: startByteOffset, lastStepIdx, stoppedAtRunning: false };
    }
    const stat = fs.statSync(transcriptPath);
    let offset = startByteOffset > stat.size ? 0 : Math.max(0, startByteOffset);
    if (offset >= stat.size) {
        return { steps: [], nextByteOffset: offset, lastStepIdx, stoppedAtRunning: false };
    }

    const steps: ParsedTranscriptStep[] = [];
    let curStepIdx = lastStepIdx;
    let stoppedAtRunning = false;

    const fd = fs.openSync(transcriptPath, "r");
    try {
        // Bounded loop so we can skip oversized (> maxBytes) lines and still
        // ingest subsequent normal lines without wedging byte_offset (H-1).
        for (let pass = 0; pass < 32 && offset < stat.size && !stoppedAtRunning; pass++) {
            const toRead = Math.min(stat.size - offset, maxBytes);
            const buf = Buffer.allocUnsafe(toRead);
            const bytesRead = fs.readSync(fd, buf, 0, toRead, offset);
            if (bytesRead <= 0) break;

            const slice = buf.subarray(0, bytesRead);
            let cursor = 0;
            let skippedOversized = false;

            while (cursor < slice.length) {
                const nl = slice.indexOf(0x0a, cursor);
                if (nl === -1) {
                    if (cursor === 0 && offset + bytesRead < stat.size) {
                        // A single JSONL line exceeds maxBytes (H-1): scan forward
                        // in chunks to the next newline so the cursor never wedges.
                        const scanChunkSize = Math.min(64 * 1024, Math.max(256, maxBytes));
                        const scanBuf = Buffer.allocUnsafe(scanChunkSize);
                        let scanPos = offset + bytesRead;
                        let foundNlAbs = -1;
                        while (scanPos < stat.size) {
                            const n = fs.readSync(fd, scanBuf, 0, Math.min(scanChunkSize, stat.size - scanPos), scanPos);
                            if (n <= 0) break;
                            const idx = scanBuf.subarray(0, n).indexOf(0x0a);
                            if (idx !== -1) {
                                foundNlAbs = scanPos + idx;
                                break;
                            }
                            scanPos += n;
                        }
                        if (foundNlAbs !== -1) {
                            const skippedBytes = foundNlAbs - offset + 1;
                            agyLog(
                                "warn",
                                `[transcript] Skipped oversized JSONL line (${skippedBytes} bytes > maxBytes=${maxBytes}) at offset ${offset} in ${transcriptPath}`,
                            );
                            offset = foundNlAbs + 1;
                            curStepIdx += 1;
                            skippedOversized = true;
                        }
                    }
                    // Either incomplete trailing line (no newline yet) or oversized line handled.
                    break;
                }
                const lineStr = slice.subarray(cursor, nl).toString("utf8");
                const parsed = parseTranscriptLine(lineStr, curStepIdx + 1);
                if (parsed && parsed.status === "RUNNING") {
                    stoppedAtRunning = true;
                    break;
                }
                cursor = nl + 1;
                if (parsed) {
                    if (parsed.stepIdx > curStepIdx) curStepIdx = parsed.stepIdx;
                    steps.push(parsed);
                }
            }

            if (skippedOversized) {
                continue;
            }
            offset += cursor;
            // Normal chunk finished (single-chunk read budget preserved).
            break;
        }
    } finally {
        fs.closeSync(fd);
    }

    return {
        steps,
        nextByteOffset: offset,
        lastStepIdx: curStepIdx,
        stoppedAtRunning,
    };
}

interface StepMappingResult {
    newMessages: CoreMessage[];
    latestModel?: string;
    latestProviderTokens?: number;
    anchorMessageCount: number;
}

/** Map parsed transcript steps to CoreMessage[], pairing tool results
 *  positionally with open tool calls (F13) using deterministic
 *  toolCallId = `agy:${convId}:${stepIdx}:${k}`. */
export function mapStepsToCoreMessages(
    conversationId: string,
    steps: readonly ParsedTranscriptStep[],
    existingMessages: readonly CoreMessage[],
    offloadsByStep: ReadonlyMap<number, OffloadRecord>,
): StepMappingResult {
    // Reconstruct currently open (unpaired) tool calls from existingMessages.
    const openCalls: Array<{ toolCallId: string; toolName: string }> = [];
    const seenResultIds = new Set<string>();
    for (const m of existingMessages) {
        if (m.contentType === "tool-result" && m.toolCallId) {
            seenResultIds.add(m.toolCallId);
        }
    }
    for (const m of existingMessages) {
        if (m.contentType === "tool-call" && m.toolCallId && !seenResultIds.has(m.toolCallId)) {
            openCalls.push({ toolCallId: m.toolCallId, toolName: m.toolName ?? "unknown_tool" });
        }
    }

    const newMessages: CoreMessage[] = [];
    let latestModel: string | undefined;
    let latestProviderTokens: number | undefined;
    let anchorMessageCount = 0;

    for (const step of steps) {
        if (step.type === "USER_INPUT") {
            if (step.text !== undefined) {
                newMessages.push({
                    id: `agy:${conversationId}:s${step.stepIdx}:user`,
                    role: "user",
                    contentType: "text",
                    text: step.text,
                    ...(step.timestamp ? { ts: step.timestamp } : {}),
                });
            }
            continue;
        }

        if (step.type === "PLANNER_RESPONSE") {
            if (step.model) latestModel = step.model;
            if (step.inputTokens !== undefined) {
                latestProviderTokens = step.inputTokens + (step.cacheReadTokens ?? 0);
                anchorMessageCount = existingMessages.length + newMessages.length;
            }
            if (step.text && step.text.length > 0) {
                newMessages.push({
                    id: `agy:${conversationId}:s${step.stepIdx}:asst`,
                    role: "assistant",
                    contentType: "text",
                    text: step.text,
                    ...(step.timestamp ? { ts: step.timestamp } : {}),
                });
            }
            if (step.toolCalls && step.toolCalls.length > 0) {
                for (let k = 0; k < step.toolCalls.length; k++) {
                    const tc = step.toolCalls[k]!;
                    const toolCallId = `agy:${conversationId}:${step.stepIdx}:${k}`;
                    openCalls.push({ toolCallId, toolName: tc.name });
                    newMessages.push({
                        id: `agy:${conversationId}:s${step.stepIdx}:tc${k}`,
                        role: "assistant",
                        contentType: "tool-call",
                        toolName: tc.name,
                        toolCallId,
                        text: tc.args ? JSON.stringify(tc.args) : "{}",
                        ...(step.timestamp ? { ts: step.timestamp } : {}),
                    });
                }
            }
            continue;
        }

        if (step.type === "SYSTEM_MESSAGE") {
            // Skip bili-injected PreInvocation nudges so they never bloat
            // recommendation ranges or hijack lastUserAnchor (M-3, #5109).
            if (step.isBiliInjected) continue;
            if (step.text && step.text.length > 0) {
                newMessages.push({
                    id: `agy:${conversationId}:s${step.stepIdx}:sys`,
                    role: "user",
                    contentType: "text",
                    text: step.text,
                    ...(step.timestamp ? { ts: step.timestamp } : {}),
                });
            }
            continue;
        }

        if (step.type === "GENERIC") {
            const paired = openCalls.shift();
            const offload = offloadsByStep.get(step.stepIdx);
            const text = offload ? offload.stubText : (step.toolResultText ?? "");
            const toolName = paired?.toolName ?? step.toolName ?? "tool";
            const toolCallId = paired?.toolCallId ?? `agy:${conversationId}:${step.stepIdx}:orphan`;
            newMessages.push({
                id: `agy:${conversationId}:s${step.stepIdx}:tr`,
                role: "tool",
                contentType: "tool-result",
                toolName,
                toolCallId,
                text,
                ...(step.timestamp ? { ts: step.timestamp } : {}),
            });
        }
    }

    return {
        newMessages,
        latestModel,
        latestProviderTokens,
        anchorMessageCount,
    };
}

/** Compute live token estimate anchored to the latest provider usage reading
 *  plus defaultCountTokens() of any messages ingested after the anchor. */
export function computeAnchoredTokenCount(
    allMessages: readonly CoreMessage[],
    latestProviderTokens: number | undefined,
    anchorMessageCount: number,
    previousTokenCount: number,
): { tokenCount: number; source: "usage" | "estimate" } {
    if (latestProviderTokens !== undefined && latestProviderTokens > 0) {
        let postAnchor = 0;
        for (let i = anchorMessageCount; i < allMessages.length; i++) {
            postAnchor += defaultCountTokens(allMessages[i]!.text ?? "");
        }
        return { tokenCount: latestProviderTokens + postAnchor, source: "usage" };
    }
    let total = 0;
    for (const m of allMessages) {
        total += defaultCountTokens(m.text ?? "");
    }
    if (previousTokenCount > 0 && total === 0) {
        return { tokenCount: previousTokenCount, source: "estimate" };
    }
    return { tokenCount: total, source: "estimate" };
}

/** Load offloads for a conversation into a stepIdx -> OffloadRecord map. */
export function loadOffloadMap(store: AntigravityStore, conversationId: string): Map<number, OffloadRecord> {
    const map = new Map<number, OffloadRecord>();
    for (const o of store.listOffloads(conversationId)) {
        map.set(o.stepIdx, o);
    }
    return map;
}
