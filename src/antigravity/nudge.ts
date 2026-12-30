// Layer 3: PreInvocation kernel nudge (KDD #8 flat 50K cadence) + handoff
// threshold advisories + post-handoff parent termination belt-and-braces.

import path from "node:path";
import { renderNudgeText } from "acp-kernel";
import { resolveHandoffThresholds } from "./config.js";
import { runKernelProcessTurn, syncConversationSession } from "./engine.js";
import { agyLog, resolveAgyPluginInstallDir } from "./paths.js";
import type { AntigravityStore } from "./store.js";
import type { AntigravityPluginConfig, HookOutput, PreInvocationStdin } from "./types.js";

export function isTopLevelConversation(input: { conversationId?: string; rootConversationId?: string }): boolean {
    const conv = input.conversationId?.trim();
    if (!conv) return false;
    const root = input.rootConversationId?.trim();
    // If rootConversationId is omitted, treat as top-level; if present, must equal self.
    return !root || root === conv;
}

function resolveHandoffPluginDir(env: NodeJS.ProcessEnv = process.env): string {
    const pluginRoot = env.PLUGIN_ROOT?.trim();
    return pluginRoot || resolveAgyPluginInstallDir(env);
}

export function resolveHandoffCommandPath(
    env: NodeJS.ProcessEnv = process.env,
    platform: NodeJS.Platform = process.platform,
): string {
    const binName = platform === "win32" ? "bili-agy-handoff.cmd" : "bili-agy-handoff";
    return path.join(resolveHandoffPluginDir(env), "bin", binName);
}

/** Build a ready-to-run shell command string for `run_command` that works in
 *  POSIX sh/bash as well as Windows PowerShell and CMD (Codex P2). */
export function formatHandoffShellCommand(
    reason: string,
    env: NodeJS.ProcessEnv = process.env,
    platform: NodeJS.Platform = process.platform,
): string {
    if (platform === "win32") {
        const mjsPath = path.join(resolveHandoffPluginDir(env), "bin", "bili-agy-handoff.mjs");
        return `node "${mjsPath}" --reason ${reason}`;
    }
    const posixPath = resolveHandoffCommandPath(env, platform);
    return `"${posixPath}" --reason ${reason}`;
}

/** Handle PreInvocation hook.
 *  - Protojson omits invocationNum when 0, so absent => 0 (F4).
 *  - If parent already handed off (CHILD_VERIFIED | CHILD_ACKED | ARCHIVING | COMPLETE),
 *    returns terminationBehavior: "terminate" so the parent never makes another model call.
 *  - Runs kernel processTurn; injects kernel nudge at flat 50K cadence (KDD #8),
 *    debounced to at most once per invocation.
 *  - For top-level conversations only (AC-9), emits prepare / trigger / emergency
 *    handoff advisories based on resolveHandoffThresholds(). */
export function handlePreInvocation(
    store: AntigravityStore,
    input: PreInvocationStdin,
    cfg: AntigravityPluginConfig,
    env: NodeJS.ProcessEnv = process.env,
): HookOutput {
    try {
        const conversationId = input.conversationId?.trim();
        if (!conversationId) return {};

        const invocationNum = typeof input.invocationNum === "number" && Number.isFinite(input.invocationNum)
            ? input.invocationNum
            : 0;

        // Atomically check parent stop-state, sync transcript, run kernel
        // processTurn, and update metrics inside one BEGIN IMMEDIATE transaction
        // so concurrent SessionStart/archiver updates cannot race past the
        // termination check and sibling MCP compress calls cannot be clobbered.
        return store.transaction(() => {
            // 1. Parent stop belt-and-braces (AC-7): never allow another model call
            //    once a child conversation has been verified/acked for this parent.
            const existingHandoff = store.getHandoffByParent(conversationId);
            if (
                existingHandoff &&
                (existingHandoff.state === "CHILD_VERIFIED" ||
                    existingHandoff.state === "CHILD_ACKED" ||
                    existingHandoff.state === "ARCHIVING" ||
                    existingHandoff.state === "COMPLETE")
            ) {
                const childId = existingHandoff.childConversationId ?? "unknown";
                const notice = `**billion-context:** Thread handed off cleanly to continuation conversation \`${childId}\` (gen ${existingHandoff.generation + 1}). Stopping parent run.`;
                return {
                    terminationBehavior: "terminate",
                    injectSteps: [
                        {
                            systemMessage: {
                                systemMessage: `[bili] Thread handed off cleanly to continuation conversation ${childId} (gen ${existingHandoff.generation + 1}). Stopping parent run.`,
                                metadata: {
                                    user_markdown: notice,
                                },
                            },
                        },
                    ],
                };
            }

            const prevTokenCount = store.getConversation(conversationId)?.lastTokenCount ?? 0;
            const session = syncConversationSession(store, conversationId, cfg, {
                rootConversationId: input.rootConversationId || conversationId,
                transcriptPath: input.transcriptPath,
                artifactDir: input.artifactDirectoryPath,
                model: input.modelName ?? input.model,
                skipProcessTurn: true,
            });

            const conv = session.conversation;
            const turnResult = runKernelProcessTurn(store, session, cfg);

            const messagesToInject: string[] = [];
            let userMarkdown: string | undefined;
            let nextNudgeInv = conv.lastNudgeInvocation;
            let nextPrepareInv = conv.lastPrepareInvocation;
            let nextTriggerInv = conv.lastTriggerInvocation;

            // 3. Kernel nudge (KDD #8: flat 50K growth cadence), debounced across consecutive invocations.
            const nudgeDebounced =
                conv.lastNudgeInvocation >= 0 &&
                (invocationNum <= conv.lastNudgeInvocation ||
                    (invocationNum - conv.lastNudgeInvocation < 3 &&
                        session.tokenCount < prevTokenCount + 25_000));
            if (turnResult.nudge?.shouldInject && !nudgeDebounced) {
                const rendered = renderNudgeText(turnResult.nudge);
                if (rendered.text.trim().length > 0) {
                    messagesToInject.push(
                        `[bili] ${rendered.text}\n(Note: Antigravity is a host-additive environment; \`compress\` persists summaries for lineage search and thread handoff.)`,
                    );
                    nextNudgeInv = invocationNum;
                }
            }

            // 4. Handoff threshold advisories (top-level conversations only, AC-9).
            const topLevel = isTopLevelConversation(input);
            if (topLevel && cfg.handoff.mode !== "off") {
                const thresholds = resolveHandoffThresholds(conv.contextWindow, cfg.handoff);
                const tok = session.tokenCount;

                if (tok >= thresholds.emergency) {
                    const emergencyCmd = formatHandoffShellCommand("emergency", env);
                    messagesToInject.push(
                        `[bili] URGENT HANDOFF REQUIRED: Live context is ~${tok.toLocaleString()} tokens (emergency threshold ${thresholds.emergency.toLocaleString()}). ` +
                        `Run \`compress\` for any unfolded completed work, then immediately run in the shell:\n` +
                        `  ${emergencyCmd}\n` +
                        `Do nothing else after running that command.`,
                    );
                    userMarkdown = `**billion-context:** Context reached ~${tok.toLocaleString()} tokens (emergency handoff threshold). Initiating seamless thread handoff.`;
                    nextTriggerInv = invocationNum;
                } else if (tok >= thresholds.trigger) {
                    const shouldRemind =
                        conv.lastTriggerInvocation < 0 ||
                        (invocationNum > conv.lastTriggerInvocation && invocationNum - conv.lastTriggerInvocation >= 2);
                    if (shouldRemind) {
                        const thresholdCmd = formatHandoffShellCommand("threshold", env);
                        messagesToInject.push(
                            `[bili] Context is ~${tok.toLocaleString()} tokens (handoff trigger ${thresholds.trigger.toLocaleString()}). ` +
                            `Run \`compress\` for any unfolded completed work, then run exactly:\n` +
                            `  ${thresholdCmd}\n` +
                            `Do nothing else after it.`,
                        );
                        userMarkdown = `**billion-context:** Context reached ~${tok.toLocaleString()} tokens. Preparing seamless continuation handoff.`;
                        nextTriggerInv = invocationNum;
                    }
                } else if (tok >= thresholds.prepare && conv.lastPrepareInvocation < 0) {
                    messagesToInject.push(
                        `[bili] Context is ~${tok.toLocaleString()} tokens (prepare threshold ${thresholds.prepare.toLocaleString()}). ` +
                        `Please fold completed work ranges with \`compress\` now so the upcoming thread handoff seed is compact and accurate.`,
                    );
                    nextPrepareInv = invocationNum;
                }
            }

            store.updateConversationMetrics(conversationId, {
                lastInvocationNum: invocationNum,
                lastNudgeInvocation: nextNudgeInv,
                lastPrepareInvocation: nextPrepareInv,
                lastTriggerInvocation: nextTriggerInv,
            });

            if (messagesToInject.length === 0) return {};

            const output: HookOutput = {
                injectSteps: [
                    {
                        systemMessage: {
                            systemMessage: messagesToInject.join("\n\n"),
                            ...(userMarkdown ? { metadata: { user_markdown: userMarkdown } } : {}),
                        },
                    },
                ],
            };
            return output;
        });
    } catch (err) {
        agyLog("error", `PreInvocation failed (fail-open): ${err instanceof Error ? err.message : String(err)}`);
        return {};
    }
}
