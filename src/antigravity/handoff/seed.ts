// Handoff continuation seed renderer.
// Produces a compact, self-contained continuation prompt containing:
//   - lineage header + recall instructions
//   - open user objectives
//   - kernel block summaries (newest first, budgeted within seedBudgetTokens)
//   - recent uncompressed tail digest (offload refs instead of raw payloads)
//   - workspace facts
//   - seed marker `bili-handoff:<handoffId>` recognized by child SessionStart hook.

import { defaultCountTokens } from "acp-kernel";
import { safePrefix } from "../../text-safe.js";
import type { LoadedSession } from "../engine.js";
import type { AntigravityStore } from "../store.js";

interface RenderSeedInput {
    store: AntigravityStore;
    session: LoadedSession;
    handoffId: string;
    budgetTokens: number;
    cwd?: string;
    workspacePaths?: string[];
    /** When false (e.g. --dry-run), renders without persisting to agy_content. Defaults to true. */
    persistContent?: boolean;
}

interface RenderedSeed {
    seedText: string;
    seedContentHash: string;
    seedTokens: number;
}

/** Strip harness XML wrapper boilerplate from USER_INPUT messages so handoff
 *  seeds capture the actual human objective instead of wrapper instructions (C-3). */
function stripObjectiveBoilerplate(raw: string): string {
    let cleaned = raw
        .replace(/\x3ct3_code_instructions\x3e[\s\S]*?\x3c\/t3_code_instructions\x3e/gi, "")
        .replace(/\x3cruntime_info\x3e[\s\S]*?\x3c\/runtime_info\x3e/gi, "")
        .replace(/\x3cADDITIONAL_METADATA\x3e[\s\S]*?\x3c\/ADDITIONAL_METADATA\x3e/gi, "")
        .replace(/\x3cUSER_SETTINGS_CHANGE\x3e[\s\S]*?\x3c\/USER_SETTINGS_CHANGE\x3e/gi, "")
        .replace(/\x3c\/?(?:USER_REQUEST|user_request)\x3e/g, "");
    cleaned = cleaned.replace(/\n{3,}/g, "\n\n").trim();
    return cleaned;
}

/** Fit text within a strict token ceiling, returning null if even the truncation
 *  suffix does not fit. Uses surrogate-safe prefix cuts (safePrefix). */
function fitTextToTokenBudget(text: string, maxTokens: number, suffix: string): string | null {
    if (maxTokens <= 0) return null;
    if (defaultCountTokens(text) <= maxTokens) return text;
    if (defaultCountTokens(suffix) > maxTokens) return null;

    let lo = 0;
    let hi = text.length;
    while (lo < hi) {
        const mid = Math.ceil((lo + hi) / 2);
        const candidate = safePrefix(text, mid) + suffix;
        if (defaultCountTokens(candidate) <= maxTokens) {
            lo = mid;
        } else {
            hi = mid - 1;
        }
    }
    return safePrefix(text, lo) + suffix;
}

export function renderHandoffSeed(input: RenderSeedInput): RenderedSeed {
    const { store, session, handoffId, budgetTokens } = input;
    const conv = session.conversation;
    const nextGen = conv.generation + 1;
    const markerLine = `bili-handoff:${handoffId}\n`;
    const minMarkerTokens = defaultCountTokens(markerLine);
    if (!Number.isFinite(budgetTokens) || budgetTokens < minMarkerTokens) {
        throw new RangeError(
            `seedBudgetTokens (${budgetTokens}) is smaller than the minimum (${minMarkerTokens}) required to preserve the handoff marker`,
        );
    }

    const header = [
        `# Continuation Handoff (billion-context · gen ${conv.generation} -> gen ${nextGen})`,
        ``,
        `bili-handoff:${handoffId}`,
        `Lineage: ${conv.lineageId}`,
        `Parent conversation: ${conv.conversationId}`,
        `Recall prior context at any time with:`,
        `- \`search_context({ query: "...", scope: "lineage" })\` — search all blocks, messages & offloads across generations`,
        `- \`decompress({ ref: "g${conv.generation}:b1" })\` or \`decompress({ ref: "o..." })\` — restore lossless originals`,
    ].join("\n");

    const workspaceLines: string[] = [];
    if (input.cwd) workspaceLines.push(`- cwd: \`${input.cwd}\``);
    if (input.workspacePaths && input.workspacePaths.length > 0) {
        workspaceLines.push(`- workspaces: ${input.workspacePaths.map((p) => `\`${p}\``).join(", ")}`);
    }
    const workspaceSection =
        workspaceLines.length > 0 ? `\n## Workspace\n${workspaceLines.join("\n")}` : "";

    // Extract recent user objectives (last 3 non-bili user messages, stripped of wrapper XML).
    const userMsgs = session.messages
        .filter(
            (m) =>
                m.role === "user" &&
                m.contentType === "text" &&
                typeof m.text === "string" &&
                !m.id.endsWith(":sys") &&
                !m.id.endsWith(":bili-sys") &&
                !m.text.startsWith("[bili]"),
        )
        .map((m) => ({ msg: m, text: stripObjectiveBoilerplate(m.text ?? "") }))
        .filter((x) => x.text.length > 0);
    const recentObjectives = userMsgs.slice(Math.max(0, userMsgs.length - 3)).map(({ msg: m, text }) => {
        const ref = session.state.messageRefs.byRaw[m.id] ?? m.id;
        const snippet = text.slice(0, 600);
        return `- (g${conv.generation}:${ref}) ${snippet}`;
    });
    const objectivesSection =
        recentObjectives.length > 0
            ? `\n## Open Objectives (from parent gen ${conv.generation})\n${recentObjectives.join("\n")}`
            : "";

    const footer = `\n---\nContinue the task seamlessly from the state above. Do not ask the user to re-explain completed work; use \`search_context({ scope: "lineage" })\` or \`decompress\` if you need exact prior details.`;

    // Budget remaining tokens for block summaries + tail digest, strictly respecting budgetTokens.
    const fixedText = `${header}${workspaceSection}${objectivesSection}`;
    const fixedTokens = defaultCountTokens(`${fixedText}${footer}\n`);
    const remainingBudget = Math.max(0, budgetTokens - fixedTokens);
    const sectionHeaderReserve = 24;
    const rawSummaryBudget = Math.floor(remainingBudget * 0.65);
    const rawTailBudget = remainingBudget - rawSummaryBudget;
    const summaryBudget = Math.max(0, rawSummaryBudget - sectionHeaderReserve);
    const tailBudget = Math.max(0, rawTailBudget - sectionHeaderReserve);

    // Active kernel block summaries (newest first, then re-ordered chronologically).
    const activeBlocks = session.state.blocks
        .filter((b) => b.active && !b.retired)
        .sort((a, b) => b.createdAt - a.createdAt);

    const pickedBlocks: string[] = [];
    let usedSummaryTokens = 0;
    for (const b of activeBlocks) {
        const entry = `### g${conv.generation}:${b.blockId} (T${b.tier}${b.topic ? ` · ${b.topic}` : ""})\n${b.summary.trim()}`;
        const t = defaultCountTokens(entry);
        if (usedSummaryTokens + t <= summaryBudget) {
            pickedBlocks.push(entry);
            usedSummaryTokens += t;
            continue;
        }
        if (pickedBlocks.length === 0) {
            const fitted = fitTextToTokenBudget(
                entry,
                summaryBudget,
                `\n... [truncated; use decompress({ ref: "g${conv.generation}:${b.blockId}" })]`,
            );
            if (fitted) {
                pickedBlocks.push(fitted);
                usedSummaryTokens += defaultCountTokens(fitted);
            }
        }
        break;
    }
    pickedBlocks.reverse();
    const summariesSection =
        pickedBlocks.length > 0
            ? `\n## Compressed Memory Blocks (${pickedBlocks.length} of ${activeBlocks.length})\n${pickedBlocks.join("\n\n")}`
            : "";

    // Recent uncompressed tail digest (last messages not covered by active blocks).
    const coveredIds = new Set<string>();
    for (const b of activeBlocks) {
        for (const id of b.effectiveMessageIds) coveredIds.add(id);
    }
    const uncovered = session.messages.filter((m) => !coveredIds.has(m.id));
    const tailEntries: string[] = [];
    let usedTailTokens = 0;
    for (let i = uncovered.length - 1; i >= 0; i--) {
        const m = uncovered[i]!;
        const ref = session.state.messageRefs.byRaw[m.id] ?? m.id;
        const rawBody = m.text ?? "";
        const body = (m.role === "user" ? stripObjectiveBoilerplate(rawBody) : rawBody).trim();
        if (!body) continue;
        const clipped = body.length > 800 ? `${body.slice(0, 600)}\n... [truncated; use decompress({ ref: "g${conv.generation}:${ref}" })]` : body;
        const entry = `- [g${conv.generation}:${ref} ${m.role}/${m.contentType}${m.toolName ? `:${m.toolName}` : ""}] ${clipped}`;
        const t = defaultCountTokens(entry);
        if (usedTailTokens + t <= tailBudget) {
            tailEntries.push(entry);
            usedTailTokens += t;
            continue;
        }
        if (tailEntries.length === 0) {
            const fitted = fitTextToTokenBudget(
                entry,
                tailBudget,
                `\n... [truncated; use decompress({ ref: "g${conv.generation}:${ref}" })]`,
            );
            if (fitted) {
                tailEntries.push(fitted);
                usedTailTokens += defaultCountTokens(fitted);
            }
        }
        break;
    }
    tailEntries.reverse();
    const tailSection =
        tailEntries.length > 0
            ? `\n## Recent Uncompressed Tail (${tailEntries.length} messages)\n${tailEntries.join("\n")}`
            : "";

    let seedText = `${fixedText}${summariesSection}${tailSection}${footer}\n`;
    let seedTokens = defaultCountTokens(seedText);
    if (seedTokens > budgetTokens) {
        // Fixed sections themselves exceeded a small budgetTokens: progressively
        // shed optional fixed sections while ALWAYS preserving the complete
        // `bili-handoff:<id>` marker line intact (Codex P2).
        const candidates = [
            `${header}${objectivesSection}${footer}\n`,
            `${header}${footer}\n`,
            `${header}\n`,
            markerLine,
        ];
        let matched: string | null = null;
        for (const candidate of candidates) {
            if (defaultCountTokens(candidate) <= budgetTokens) {
                matched = candidate;
                break;
            }
        }
        seedText = matched ?? markerLine;
        seedTokens = defaultCountTokens(seedText);
    }
    const seedContentHash =
        input.persistContent === false
            ? ""
            : store.putContent(seedText, seedTokens);

    return { seedText, seedContentHash, seedTokens };
}
