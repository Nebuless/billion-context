// Layer 1: PostToolUse in-place offloading (D7, AC-3).
// Replaces oversized non-protected tool outputs with a deterministic head/tail
// stub and persists the lossless original in AntigravityStore (agy_content).

import fs from "node:fs";
import path from "node:path";
import { defaultCountTokens } from "acp-kernel";
import { estimateModelContextWindow } from "./config.js";
import { agyLog } from "./paths.js";
import type { AntigravityStore } from "./store.js";
import type { AntigravityPluginConfig, HookOutput, HookToolCall, PostToolUseStdin } from "./types.js";

const PROTECTED_TOOL_NAMES = new Set([
    "compress",
    "decompress",
    "search_context",
    "acp_status",
    "acp_rule",
    "acp_cache",
    "acp_read_original_image",
    "bili_handoff",
    "update_steps",
    "ask_question",
]);

const BILI_SERVER_NAMES = new Set([
    "bili",
    "billion-context",
    "billion-context_bili",
    "billion_context_bili",
]);

/** Returns true if a tool call belongs to bili's own MCP tools or is a
 *  protected metadata/planning tool that must NEVER be overwritten. */
export function isProtectedOrOwnTool(toolCall?: HookToolCall): boolean {
    if (!toolCall) return false;
    const rawName = (toolCall.name ?? "").trim();
    if (!rawName) return false;
    const lower = rawName.toLowerCase();

    if (PROTECTED_TOOL_NAMES.has(lower)) return true;
    // Antigravity namespaces plugin MCP tools as mcp_<plugin>_<server>_<tool>
    // or mcp_<server>_<tool>.
    if (
        lower.startsWith("mcp_billion-context_") ||
        lower.startsWith("mcp_billion_context_") ||
        lower.startsWith("mcp_bili_") ||
        lower.includes("_bili_compress") ||
        lower.includes("_bili_decompress") ||
        lower.includes("_bili_search_context") ||
        lower.includes("_bili_acp_status") ||
        lower.includes("_bili_bili_handoff")
    ) {
        return true;
    }

    // Lazy MCP dispatcher: call_mcp_tool({ ServerName: "bili" | "billion-context_bili", ... })
    if (lower === "call_mcp_tool" && toolCall.args && typeof toolCall.args === "object") {
        const srv = String(
            (toolCall.args as Record<string, unknown>).ServerName ??
            (toolCall.args as Record<string, unknown>).serverName ??
            (toolCall.args as Record<string, unknown>).server ??
            "",
        ).trim().toLowerCase();
        if (BILI_SERVER_NAMES.has(srv) || srv.includes("billion-context")) return true;
        const tn = String(
            (toolCall.args as Record<string, unknown>).ToolName ??
            (toolCall.args as Record<string, unknown>).toolName ??
            "",
        ).trim().toLowerCase();
        if (PROTECTED_TOOL_NAMES.has(tn)) return true;
    }

    return false;
}

/** Look for Antigravity's full step output file:
 *  <artifactDir>/.system_generated/steps/<stepIdx>/output.txt
 *  or relative to transcriptPath (<brain>/<conv>/.system_generated/logs/transcript_full.jsonl). */
export function resolveStepOutputFile(input: PostToolUseStdin): string | null {
    if (typeof input.stepIdx !== "number" || !Number.isFinite(input.stepIdx)) return null;
    const candidates: string[] = [];
    if (input.artifactDirectoryPath) {
        candidates.push(path.join(input.artifactDirectoryPath, ".system_generated", "steps", String(input.stepIdx), "output.txt"));
        candidates.push(path.join(input.artifactDirectoryPath, "steps", String(input.stepIdx), "output.txt"));
    }
    if (input.transcriptPath) {
        // transcript_full.jsonl lives in <brain>/<conv>/.system_generated/logs/transcript_full.jsonl
        const logsDir = path.dirname(input.transcriptPath);
        const sysGenDir = path.dirname(logsDir);
        candidates.push(path.join(sysGenDir, "steps", String(input.stepIdx), "output.txt"));
    }
    for (const c of candidates) {
        try {
            if (fs.existsSync(c) && fs.statSync(c).isFile()) return c;
        } catch {}
    }
    return null;
}

/** Render a deterministic head/tail stub referencing offloadRef. */
export function renderOffloadStub(params: {
    offloadRef: string;
    toolName: string;
    originalText: string;
    originalTokens: number;
    headLines: number;
    tailLines: number;
}): string {
    const lines = params.originalText.split("\n");
    const totalLines = lines.length;
    const header = `[bili offload ${params.offloadRef} · ${params.originalTokens.toLocaleString()} tokens · ${totalLines} lines · tool ${params.toolName}]`;
    const footer = `[Full output saved losslessly. Recall with decompress({ ref: "${params.offloadRef}" }) or search_context({ query: "...", scope: "conversation" }).]`;

    if (totalLines <= params.headLines + params.tailLines + 4) {
        // Single-line or few very long lines: take character head/tail.
        const maxHeadChars = 1600;
        const maxTailChars = 800;
        const head = params.originalText.slice(0, maxHeadChars);
        const tail = params.originalText.length > maxHeadChars + maxTailChars
            ? params.originalText.slice(-maxTailChars)
            : "";
        const omittedChars = Math.max(0, params.originalText.length - head.length - tail.length);
        return [
            header,
            head,
            `... (${omittedChars.toLocaleString()} chars omitted) ...`,
            ...(tail ? [tail] : []),
            footer,
        ].join("\n");
    }

    const head = lines.slice(0, params.headLines).join("\n");
    const tail = lines.slice(-params.tailLines).join("\n");
    const omitted = totalLines - params.headLines - params.tailLines;
    return [
        header,
        head,
        `... (${omitted.toLocaleString()} lines omitted) ...`,
        tail,
        footer,
    ].join("\n");
}

/** Handle PostToolUse hook input. Returns `{ overwriteResult }` if offloaded,
 *  or `{}` otherwise. Always fail-open. */
export function handlePostToolUse(
    store: AntigravityStore,
    input: PostToolUseStdin,
    cfg: AntigravityPluginConfig,
): HookOutput {
    try {
        const conversationId = input.conversationId?.trim();
        if (!conversationId) return {};
        if (input.error && input.error.trim().length > 0) return {};
        if (isProtectedOrOwnTool(input.toolCall)) return {};

        const resultText = typeof input.result === "string" ? input.result : "";
        const stepIdx = typeof input.stepIdx === "number" && Number.isFinite(input.stepIdx) ? input.stepIdx : -1;

        // Idempotency: if we already offloaded (conversationId, stepIdx), reuse the exact stub.
        if (stepIdx >= 0) {
            const existing = store.getOffloadByStep(conversationId, stepIdx);
            if (existing) {
                return { overwriteResult: existing.stubText };
            }
        }

        // Prefer full output from steps/<n>/output.txt when present (F3/F14).
        const stepOutputPath = resolveStepOutputFile(input);
        let originalText = resultText;
        let sourcePath: string | null = null;
        if (stepOutputPath) {
            try {
                const fileContent = fs.readFileSync(stepOutputPath, "utf8");
                if (fileContent.length >= resultText.length) {
                    originalText = fileContent;
                    sourcePath = stepOutputPath;
                }
            } catch {}
        }

        if (!originalText) return {};

        // Decide based on the model-visible result tokens (or original if step file was read).
        const visibleTokens = defaultCountTokens(resultText || originalText);
        const originalTokens = originalText === resultText ? visibleTokens : defaultCountTokens(originalText);
        if (Math.max(visibleTokens, originalTokens) <= cfg.offload.minTokens) {
            return {};
        }

        const model = input.modelName ?? input.model;
        store.ensureConversation({
            conversationId,
            rootConversationId: input.rootConversationId || conversationId,
            transcriptPath: input.transcriptPath,
            artifactDir: input.artifactDirectoryPath,
            model,
            ...(model ? { contextWindow: estimateModelContextWindow(model) } : {}),
        });

        const toolName = input.toolCall?.name?.trim() || "tool";
        const effectiveStepIdx = stepIdx >= 0 ? stepIdx : Math.floor(Date.now() % 1_000_000_000);
        const convPrefix = conversationId.replace(/[^a-zA-Z0-9]/g, "").slice(0, 8) || "conv";
        const offloadRef = `o${convPrefix}-${effectiveStepIdx}`;

        const stubText = renderOffloadStub({
            offloadRef,
            toolName,
            originalText,
            originalTokens,
            headLines: cfg.offload.headLines,
            tailLines: cfg.offload.tailLines,
        });
        const stubTokens = defaultCountTokens(stubText);

        // Only overwrite if the stub saves tokens over stdin (or we captured a larger steps/<n>/output.txt).
        if (!sourcePath && stubTokens >= visibleTokens) {
            return {};
        }

        const saved = store.saveOffload({
            conversationId,
            stepIdx: effectiveStepIdx,
            toolName,
            originalText,
            originalTokens,
            stubTokens,
            stubText,
            sourcePath,
        });

        agyLog("info", `offload conv=${conversationId} step=${effectiveStepIdx} tool=${toolName} ${originalTokens}->${stubTokens} ref=${saved.offloadRef}`);
        return { overwriteResult: saved.stubText };
    } catch (err) {
        agyLog("error", `PostToolUse offload failed (fail-open): ${err instanceof Error ? err.message : String(err)}`);
        return {};
    }
}
