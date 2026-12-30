// Regression unit tests for Antigravity native plugin Critic Iteration 1 findings
// (C-2, C-3, H-1, H-2, H-4, M-2, M-3, M-4, L-1, L-2).

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { loadAntigravityConfig, resolveHandoffThresholds } from "../src/antigravity/config.js";
import {
    buildKernelConfig,
    executeCompressTool,
    executeDecompressTool,
    executeSearchTool,
    syncConversationSession,
} from "../src/antigravity/engine.js";
import { runArchiver } from "../src/antigravity/handoff/archiver.js";
import { executeHandoff } from "../src/antigravity/handoff/cli.js";
import { extractHandoffMarker, handleSessionStart } from "../src/antigravity/hook-entry.js";
import { handleMcpRequest } from "../src/antigravity/mcp-entry.js";
import { ConversationServiceClient, ConversationServiceError } from "../src/antigravity/handoff/conversation-service.js";
import { acquireOrRecoverHandoff } from "../src/antigravity/handoff/journal.js";
import { renderHandoffSeed } from "../src/antigravity/handoff/seed.js";
import {
    inspectAntigravityPluginStatus,
    installAntigravityPlugin,
    removeAntigravityPlugin,
} from "../src/antigravity/install.js";
import { formatHandoffShellCommand, handlePreInvocation, resolveHandoffCommandPath } from "../src/antigravity/nudge.js";
import { handlePostToolUse, isProtectedOrOwnTool } from "../src/antigravity/offload.js";
import { agyLog } from "../src/antigravity/paths.js";
import { generateAntigravityPluginBundle } from "../src/antigravity/plugin-bundle.js";
import { AntigravityStore, ensureAntigravitySqliteEngine } from "../src/antigravity/store.js";
import { mapStepsToCoreMessages, parseTranscriptLine, readTranscriptIncremental } from "../src/antigravity/transcript.js";

function tmpDir(prefix: string): string {
    return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe("Antigravity Critic Iter 1 Regressions", () => {
    it("C-2: concurrent CREATING contention returns in-progress without calling createConversation twice", async () => {
        const dir = tmpDir("bili-agy-c2-");
        try {
            const dbPath = path.join(dir, "antigravity.db");
            const store = AntigravityStore.open(dbPath);
            const conv = store.ensureConversation({
                conversationId: "parent-c2",
                rootConversationId: "parent-c2",
                model: "gemini-2.5-pro",
            });
            // Pre-acquire an active CREATING lease with childConversationId=null
            // (simulating another process mid-CreateConversation).
            const pre = store.acquireHandoffSlot({
                handoffId: "hid-active-1",
                lineageId: conv.lineageId,
                generation: conv.generation,
                parentConversationId: "parent-c2",
                leaseExpiresAt: Date.now() + 60_000,
            });
            assert.equal(pre.acquired, true);
            store.close();

            let createCalls = 0;
            const fakeClient = {
                async getConversation() {
                    return { id: "parent-c2", model: "gemini-2.5-pro", parentConversationId: "" };
                },
                async listConversations() {
                    return [];
                },
                async createConversation() {
                    createCalls += 1;
                    return { id: "duplicate-child-should-never-happen" };
                },
                async archiveConversation() {},
            } as unknown as ConversationServiceClient;

            const res = await executeHandoff({
                reason: "concurrent-test",
                env: {
                    BILI_AGY_DATA_DIR: dir,
                    ANTIGRAVITY_CONVERSATION_ID: "parent-c2",
                    ANTIGRAVITY_ROOT_CONVERSATION_ID: "parent-c2",
                    ANTIGRAVITY_LS_ADDRESS: "http://127.0.0.1:43210",
                    ANTIGRAVITY_CSRF_TOKEN: "tok",
                },
                client: fakeClient,
                spawnArchiver: () => {},
                inProgressWaitMs: 60,
                inProgressPollIntervalMs: 15,
            });

            assert.equal(createCalls, 0, "must NEVER call createConversation when another CREATING lease is live");
            assert.equal(res.ok, true);
            assert.equal(res.mode, "auto");
            assert.equal(res.handoffId, "hid-active-1");
            assert.ok(res.message.includes("already in progress"));
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    it("L-2: FAILED_SAFE retry with known childConversationId probes getConversation before createConversation", async () => {
        const dir = tmpDir("bili-agy-l2-");
        try {
            const dbPath = path.join(dir, "antigravity.db");
            const store = AntigravityStore.open(dbPath);
            const conv = store.ensureConversation({
                conversationId: "parent-l2",
                rootConversationId: "parent-l2",
            });
            store.acquireHandoffSlot({
                handoffId: "hid-l2-1",
                lineageId: conv.lineageId,
                generation: conv.generation,
                parentConversationId: "parent-l2",
                leaseExpiresAt: Date.now() + 60_000,
            });
            store.updateHandoffState("hid-l2-1", {
                state: "FAILED_SAFE",
                childConversationId: "known-child-l2",
                errorMessage: "transient timeout",
            });

            let probedId: string | null = null;
            let listCalls = 0;
            const fakeClient = {
                async getConversation(id: string) {
                    probedId = id;
                    return { id };
                },
                async listConversations() {
                    listCalls += 1;
                    return [];
                },
            } as unknown as ConversationServiceClient;

            const recovered = await acquireOrRecoverHandoff({
                store,
                client: fakeClient,
                lineageId: conv.lineageId,
                generation: conv.generation,
                parentConversationId: "parent-l2",
                reason: "retry-after-failed-safe",
                leaseOwner: "test-owner",
            });
            assert.equal(recovered.kind, "already-created");
            if (recovered.kind === "already-created") {
                assert.equal(recovered.record.childConversationId, "known-child-l2");
            }
            assert.equal(probedId, "known-child-l2");
            assert.equal(listCalls, 0, "should recover via direct getConversation without listing");
            store.close();
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    it("C-3: retains usage token anchor across PLANNER_RESPONSE -> GENERIC -> 0-byte sync and strips XML boilerplate in seed", () => {
        const dir = tmpDir("bili-agy-c3-");
        try {
            const dbPath = path.join(dir, "antigravity.db");
            const transcriptPath = path.join(dir, "transcript_full.jsonl");
            const cfg = loadAntigravityConfig({ BILI_AGY_DATA_DIR: dir });

            const wrappedUserPrompt = [
                "<USER_REQUEST>",
                "<user_request>",
                "Implement the payment webhook retry queue.",
                "</user_request>",
                "<t3_code_instructions>Boilerplate instructions that must not pollute seed.</t3_code_instructions>",
                "<runtime_info>Running on linux.</runtime_info>",
                "<ADDITIONAL_METADATA>time=2026</ADDITIONAL_METADATA>",
                "</USER_REQUEST>",
            ].join("\n");

            const step0 = JSON.stringify({ type: "USER_INPUT", status: "DONE", stepIdx: 0, text: wrappedUserPrompt });
            const step1 = JSON.stringify({
                type: "PLANNER_RESPONSE",
                status: "DONE",
                stepIdx: 1,
                plannerResponse: {
                    response: "Checking webhook handler.",
                    toolCalls: [{ name: "read_file", argumentsJson: '{"Path":"a.ts"}' }],
                    usage: { inputTokens: 85000, outputTokens: 300, cached_tokens: 12000 },
                    model: "gemini-2.5-pro",
                },
            });
            fs.writeFileSync(transcriptPath, `${step0}\n${step1}\n`, "utf8");

            const store = AntigravityStore.open(dbPath);
            const s1 = syncConversationSession(store, "conv-c3", cfg, { transcriptPath });
            assert.equal(s1.tokenCountSource, "usage");
            // inputTokens (85000) + cached_tokens (12000) = 97000 provider anchor (+ assistant text)
            assert.equal(s1.conversation.lastProviderTokens, 97000);
            assert.ok(s1.tokenCount >= 97000, `expected >= 97000, got ${s1.tokenCount}`);

            // Append GENERIC tool result (no usage field) -> must retain "usage" anchor + post-anchor delta
            const step2 = JSON.stringify({
                type: "GENERIC",
                status: "DONE",
                stepIdx: 2,
                toolResult: "webhook handler content ".repeat(100),
            });
            fs.appendFileSync(transcriptPath, `${step2}\n`, "utf8");

            const s2 = syncConversationSession(store, "conv-c3", cfg, { transcriptPath });
            assert.equal(s2.tokenCountSource, "usage", "GENERIC step must keep provider usage anchor");
            assert.ok(s2.tokenCount > s1.tokenCount, `expected > ${s1.tokenCount} with post-anchor tool result, got ${s2.tokenCount}`);

            // 0-byte-delta sync (e.g. acp_status / bili_handoff MCP call) -> must still keep "usage"
            const s3 = syncConversationSession(store, "conv-c3", cfg, { transcriptPath });
            assert.equal(s3.tokenCountSource, "usage", "0-byte MCP sync must keep provider usage anchor");
            assert.equal(s3.tokenCount, s2.tokenCount);

            // Handoff seed objective extraction must strip XML wrapper boilerplate
            const seed = renderHandoffSeed({
                store,
                session: s3,
                handoffId: "hid-c3",
                budgetTokens: 4000,
            });
            assert.ok(seed.seedText.includes("Implement the payment webhook retry queue."));
            assert.ok(!seed.seedText.includes("Boilerplate instructions that must not pollute seed."));
            assert.ok(!seed.seedText.includes("<t3_code_instructions>"));
            store.close();
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    it("H-1: readTranscriptIncremental skips oversized single JSONL line (> maxBytes) without wedging", () => {
        const dir = tmpDir("bili-agy-h1-");
        try {
            const transcriptPath = path.join(dir, "transcript_full.jsonl");
            const line1 = JSON.stringify({ type: "USER_INPUT", status: "DONE", stepIdx: 0, text: "first line" });
            const oversized = JSON.stringify({
                type: "GENERIC",
                status: "DONE",
                stepIdx: 1,
                toolResult: "X".repeat(600),
            });
            const line3 = JSON.stringify({ type: "USER_INPUT", status: "DONE", stepIdx: 2, text: "after oversized" });
            fs.writeFileSync(transcriptPath, `${line1}\n${oversized}\n${line3}\n`, "utf8");

            // Read with maxBytes=256: pass 1 reads line1, then next call hits oversized (600B > 256B), skips it, and reads line3.
            const r1 = readTranscriptIncremental(transcriptPath, 0, -1, 256);
            assert.equal(r1.steps.length, 1);
            assert.equal(r1.steps[0]?.text, "first line");

            const r2 = readTranscriptIncremental(transcriptPath, r1.nextByteOffset, r1.lastStepIdx, 256);
            assert.equal(r2.steps.length, 1, "must advance past oversized line and ingest following line");
            assert.equal(r2.steps[0]?.text, "after oversized");
            assert.equal(r2.nextByteOffset, fs.statSync(transcriptPath).size);
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    it("H-2: multi-connection SQLite transactions preserve blocks and avoid duplicate messages", () => {
        const dir = tmpDir("bili-agy-h2-");
        try {
            const dbPath = path.join(dir, "antigravity.db");
            const transcriptPath = path.join(dir, "transcript_full.jsonl");
            const cfg = loadAntigravityConfig({ BILI_AGY_DATA_DIR: dir });

            const lines = [
                JSON.stringify({ type: "USER_INPUT", status: "DONE", stepIdx: 0, text: "task start" }),
                JSON.stringify({
                    type: "PLANNER_RESPONSE",
                    status: "DONE",
                    stepIdx: 1,
                    plannerResponse: { response: "working on step 1 " + "detailed analysis paragraph ".repeat(120) },
                }),
                JSON.stringify({
                    type: "PLANNER_RESPONSE",
                    status: "DONE",
                    stepIdx: 2,
                    plannerResponse: { response: "working on step 2 " + "more detailed analysis paragraph ".repeat(120) },
                }),
                JSON.stringify({ type: "USER_INPUT", status: "DONE", stepIdx: 3, text: "middle question 1" }),
                JSON.stringify({
                    type: "PLANNER_RESPONSE",
                    status: "DONE",
                    stepIdx: 4,
                    plannerResponse: { response: "middle answer 1 " + "details ".repeat(80) },
                }),
                JSON.stringify({ type: "USER_INPUT", status: "DONE", stepIdx: 5, text: "middle question 2" }),
                JSON.stringify({
                    type: "PLANNER_RESPONSE",
                    status: "DONE",
                    stepIdx: 6,
                    plannerResponse: { response: "middle answer 2 " + "recent work item ".repeat(1200) },
                }),
                JSON.stringify({ type: "USER_INPUT", status: "DONE", stepIdx: 7, text: "middle question 3 " + "recent work item ".repeat(1200) }),
                JSON.stringify({
                    type: "PLANNER_RESPONSE",
                    status: "DONE",
                    stepIdx: 8,
                    plannerResponse: { response: "middle answer 3 " + "recent work item ".repeat(1200) },
                }),
                JSON.stringify({ type: "USER_INPUT", status: "DONE", stepIdx: 9, text: "latest question " + "recent work item ".repeat(1200) }),
            ];
            fs.writeFileSync(transcriptPath, lines.join("\n") + "\n", "utf8");

            const storeA = AntigravityStore.open(dbPath);
            const storeB = AntigravityStore.open(dbPath);

            const synced = syncConversationSession(storeA, "conv-h2", cfg, { transcriptPath });
            assert.equal(synced.messages.length, 10);

            // Compress messages 1..4, well outside firstUser (0) and recent window.
            const r1 = synced.state.messageRefs.byRaw[synced.messages[1]!.id];
            const r4 = synced.state.messageRefs.byRaw[synced.messages[4]!.id];
            assert.ok(r1 && r4);

            const comp = executeCompressTool(
                storeB,
                "conv-h2",
                {
                    content: `${r1}–${r4} Initial phase\n- Completed steps 1 through 4 with full detailed analysis and verified all intermediate findings.`,
                },
                cfg,
            );
            assert.equal(comp.ok, true, comp.text);
            assert.equal(comp.blocksCreated, 1, comp.text);

            // Sync again on storeA with a new transcript line -> must preserve block from storeB and not duplicate messages.
            fs.appendFileSync(
                transcriptPath,
                JSON.stringify({
                    type: "PLANNER_RESPONSE",
                    status: "DONE",
                    stepIdx: 10,
                    plannerResponse: { response: "done" },
                }) + "\n",
                "utf8",
            );
            const synced2 = syncConversationSession(storeA, "conv-h2", cfg, { transcriptPath });
            assert.equal(synced2.messages.length, 11);
            assert.equal(synced2.state.blocks.length, 1, "block created on connection B must survive sync on connection A");

            storeA.close();
            storeB.close();
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    it("H-4: protects double-underscore MCP names, call_mcp_tool, and orchestration control tools", () => {
        assert.equal(isProtectedOrOwnTool({ name: "mcp__bili__decompress" }), true);
        assert.equal(isProtectedOrOwnTool({ name: "mcp__billion-context__bili__compress" }), true);
        assert.equal(isProtectedOrOwnTool({ name: "mcp_billion-context_bili_decompress" }), true);
        assert.equal(isProtectedOrOwnTool({ name: "mcp_custom_server_bili_search_context" }), true);
        assert.equal(
            isProtectedOrOwnTool({ name: "call_mcp_tool", args: { ServerName: "bili", ToolName: "decompress" } }),
            true,
        );
        assert.equal(isProtectedOrOwnTool({ name: "manage_task" }), true);
        assert.equal(isProtectedOrOwnTool({ name: "invoke_subagent" }), true);
        assert.equal(isProtectedOrOwnTool({ name: "manage_subagents" }), true);
        assert.equal(isProtectedOrOwnTool({ name: "task_status" }), true);
        assert.equal(isProtectedOrOwnTool({ name: "mcp_t3-code_task_status" }), true);
        assert.equal(isProtectedOrOwnTool({ name: "mcp_t3-code_t3_submit_output" }), true);
        assert.equal(isProtectedOrOwnTool({ name: "run_command" }), false);

        const cfg = loadAntigravityConfig({});
        const kcfg = buildKernelConfig(200_000, cfg);
        assert.equal(kcfg.isCompressTool?.("compress"), true);
        assert.equal(kcfg.isCompressTool?.("mcp__bili__compress"), true);
        assert.equal(kcfg.isCompressTool?.("mcp_billion-context_bili_compress"), true);
        assert.equal(kcfg.isCompressTool?.("read_file"), false);
    });

    it("M-2: refuses to clobber malformed ~/.gemini/config/config.json on install and remove", () => {
        const dir = tmpDir("bili-agy-m2-");
        try {
            const cfgDir = path.join(dir, ".gemini", "config");
            fs.mkdirSync(cfgDir, { recursive: true });
            const configPath = path.join(cfgDir, "config.json");
            const brokenContent = "{ invalid json,,, ";
            fs.writeFileSync(configPath, brokenContent, "utf8");

            const env = { HOME: dir };
            assert.throws(
                () => installAntigravityPlugin({ env, skipValidate: true }),
                /Malformed JSON/,
            );
            assert.equal(fs.readFileSync(configPath, "utf8"), brokenContent, "install must leave malformed config.json untouched");

            assert.throws(
                () => removeAntigravityPlugin({ env }),
                /Malformed JSON/,
            );
            assert.equal(fs.readFileSync(configPath, "utf8"), brokenContent, "remove must leave malformed config.json untouched");

            const st = inspectAntigravityPluginStatus({ env });
            assert.ok(st.configParseError && st.configParseError.includes("Malformed JSON"));

            // Codex P2: valid JSON with non-object `plugins` or `plugins["billion-context"]` must also abort
            // all-or-nothing on BOTH install and remove (leaving existing pluginDir intact on remove).
            for (const badPayload of [
                JSON.stringify({ plugins: ["tokeneconomizer"] }),
                JSON.stringify({ plugins: "invalid" }),
                JSON.stringify({ plugins: null }),
                JSON.stringify({ plugins: { "billion-context": true } }),
            ]) {
                fs.writeFileSync(configPath, badPayload, "utf8");
                assert.throws(
                    () => installAntigravityPlugin({ env, skipValidate: true }),
                    /to be a JSON object/,
                );
                assert.equal(fs.readFileSync(configPath, "utf8"), badPayload, "install must leave non-object plugins untouched");
                assert.equal(
                    fs.existsSync(path.join(cfgDir, "plugins", "billion-context")),
                    false,
                    "install must not write plugin files when config.plugins is malformed",
                );
                const installedDir = path.join(cfgDir, "plugins", "billion-context");
                fs.mkdirSync(installedDir, { recursive: true });
                fs.writeFileSync(path.join(installedDir, "plugin.json"), '{"name":"billion-context"}', "utf8");
                assert.throws(
                    () => removeAntigravityPlugin({ env }),
                    /to be a JSON object/,
                );
                assert.equal(fs.readFileSync(configPath, "utf8"), badPayload, "remove must leave non-object plugins untouched");
                assert.equal(
                    fs.existsSync(path.join(installedDir, "plugin.json")),
                    true,
                    "remove must NOT delete pluginDir when config.plugins is malformed",
                );
                fs.rmSync(installedDir, { recursive: true, force: true });
                const badStatus = inspectAntigravityPluginStatus({ env });
                assert.ok(badStatus.configParseError?.includes("to be a JSON object"));
            }
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    it("M-3: trailing [bili] or host SYSTEM_MESSAGE does not hijack lastUserAnchor", () => {
        const dir = tmpDir("bili-agy-m3-");
        try {
            const dbPath = path.join(dir, "antigravity.db");
            const transcriptPath = path.join(dir, "transcript_full.jsonl");
            const cfg = loadAntigravityConfig({ BILI_AGY_DATA_DIR: dir });

            const lines = [
                JSON.stringify({ type: "USER_INPUT", status: "DONE", stepIdx: 0, text: "Real human request" }),
                JSON.stringify({
                    type: "PLANNER_RESPONSE",
                    status: "DONE",
                    stepIdx: 1,
                    plannerResponse: { response: "Working on it." },
                }),
                JSON.stringify({
                    type: "SYSTEM_MESSAGE",
                    status: "DONE",
                    stepIdx: 2,
                    text: "[bili] Context growth nudge: compress consumed ranges.",
                }),
                JSON.stringify({
                    type: "SYSTEM_MESSAGE",
                    status: "DONE",
                    stepIdx: 3,
                    text: "Host ambient system reminder",
                }),
            ];
            fs.writeFileSync(transcriptPath, lines.join("\n") + "\n", "utf8");

            const store = AntigravityStore.open(dbPath);
            const session = syncConversationSession(store, "conv-m3", cfg, { transcriptPath });
            // Step 2 ([bili]) is skipped entirely; step 3 (:sys) is marked via messagePathOf.
            assert.equal(session.messages.some((m) => m.text?.includes("[bili]")), false);

            // Attempt to compress the real human USER_INPUT (step 0) + step 1:
            // If step 3 SYSTEM_MESSAGE had hijacked lastUserAnchor, step 0 would be compressible.
            // Because step 3 is protected via messagePathOf, step 0 remains lastUserAnchor and is protected!
            const r0 = session.state.messageRefs.byRaw[session.messages[0]!.id];
            const r1 = session.state.messageRefs.byRaw[session.messages[1]!.id];
            assert.ok(r0 && r1);
            const compAttempt = executeCompressTool(
                store,
                "conv-m3",
                { content: `${r0}–${r1} Attempt\n- should be blocked by lastUserAnchor` },
                cfg,
            );
            assert.equal(
                compAttempt.ok,
                false,
                "compressing the real human USER_INPUT must be blocked because SYSTEM_MESSAGE did not hijack lastUserAnchor",
            );
            store.close();
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    it("M-4: plugin-bundle emits Windows-safe double-quoted hook commands without POSIX single quotes", () => {
        const dir = tmpDir("bili-agy-m4-");
        try {
            const targetDir = path.join(dir, "plugin");
            generateAntigravityPluginBundle({ targetDir });
            const hooks = JSON.parse(fs.readFileSync(path.join(targetDir, "hooks.json"), "utf8"));
            const cmd: string = hooks["billion-context"].SessionStart[0].command;
            assert.ok(cmd.startsWith('node "'), `expected portable node "..." command, got: ${cmd}`);
            assert.ok(!cmd.includes("'"), `must not contain POSIX-only single quotes: ${cmd}`);
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    it("L-1: loadAntigravityConfig accepts prepareTokens/triggerTokens/emergencyTokens aliases from config file", () => {
        const dir = tmpDir("bili-agy-l1-");
        try {
            const cfgDir = path.join(dir, "billion-context", "antigravity");
            fs.mkdirSync(cfgDir, { recursive: true });
            fs.writeFileSync(
                path.join(cfgDir, "config.json"),
                JSON.stringify({
                    antigravity: {
                        handoff: {
                            prepareTokens: 111000,
                            triggerTokens: 222000,
                            emergencyTokens: 333000,
                        },
                    },
                }),
                "utf8",
            );
            const cfg = loadAntigravityConfig({ XDG_CONFIG_HOME: dir });
            assert.equal(cfg.handoff.prepareTokens, 111000);
            assert.equal(cfg.handoff.triggerTokens, 222000);
            assert.equal(cfg.handoff.emergencyTokens, 333000);
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    it("OCR-1 (HIGH): decompress rejects cross-lineage conversation IDs and orphan offloads", () => {
        const dir = tmpDir("bili-agy-ocr1-");
        try {
            const dbPath = path.join(dir, "antigravity.db");
            const tA = path.join(dir, "a.jsonl");
            const tB = path.join(dir, "b.jsonl");
            const cfg = loadAntigravityConfig({ BILI_AGY_DATA_DIR: dir });

            const filler = "detailed_analysis_token ".repeat(200);
            const recentTail = "recent work item ".repeat(1200);
            const linesA = [
                JSON.stringify({ type: "USER_INPUT", status: "DONE", stepIdx: 0, text: "Start lineage A" }),
                JSON.stringify({ type: "PLANNER_RESPONSE", status: "DONE", stepIdx: 1, plannerResponse: { response: `SECRET_LINEAGE_A_PAYLOAD ${filler}` } }),
                JSON.stringify({ type: "USER_INPUT", status: "DONE", stepIdx: 2, text: "Continue A step 2" }),
                JSON.stringify({ type: "PLANNER_RESPONSE", status: "DONE", stepIdx: 3, plannerResponse: { response: `Step 2 details ${filler}` } }),
                JSON.stringify({ type: "USER_INPUT", status: "DONE", stepIdx: 4, text: "Continue A step 4" }),
                JSON.stringify({ type: "PLANNER_RESPONSE", status: "DONE", stepIdx: 5, plannerResponse: { response: `Step 4 details ${filler}` } }),
                JSON.stringify({ type: "USER_INPUT", status: "DONE", stepIdx: 6, text: `Continue A step 6 ${recentTail}` }),
                JSON.stringify({ type: "PLANNER_RESPONSE", status: "DONE", stepIdx: 7, plannerResponse: { response: `Step 6 details ${recentTail}` } }),
                JSON.stringify({ type: "USER_INPUT", status: "DONE", stepIdx: 8, text: `Latest user message A ${recentTail}` }),
                JSON.stringify({ type: "PLANNER_RESPONSE", status: "DONE", stepIdx: 9, plannerResponse: { response: `Final reply A ${recentTail}` } }),
            ];
            const linesB = [
                JSON.stringify({ type: "USER_INPUT", status: "DONE", stepIdx: 0, text: "Unrelated session B" }),
            ];
            fs.writeFileSync(tA, linesA.join("\n") + "\n", "utf8");
            fs.writeFileSync(tB, linesB.join("\n") + "\n", "utf8");

            const store = AntigravityStore.open(dbPath);
            const sessA = syncConversationSession(store, "conv-secret-A", cfg, { transcriptPath: tA });
            syncConversationSession(store, "conv-other-B", cfg, { transcriptPath: tB });

            const r1 = sessA.state.messageRefs.byRaw[sessA.messages[1]!.id];
            const r3 = sessA.state.messageRefs.byRaw[sessA.messages[3]!.id];
            assert.ok(r1 && r3);
            const comp = executeCompressTool(
                store,
                "conv-secret-A",
                {
                    content:
                        `${r1}–${r3} Secret\n` +
                        "- Contains SECRET_LINEAGE_A_PAYLOAD from lineage A step 1 and step 2 details for regression testing.",
                },
                cfg,
            );
            assert.equal(comp.ok, true, comp.text);
            assert.equal(comp.blocksCreated, 1, comp.text);

            // Cross-lineage message ref and blockId attempts MUST fail closed
            const leakMsg = executeDecompressTool(store, "conv-other-B", { ref: r1, conversation: "conv-secret-A" }, cfg);
            assert.equal(leakMsg.ok, false);
            assert.equal(leakMsg.text.includes("SECRET_LINEAGE_A_PAYLOAD"), false);

            const leakBlk = executeDecompressTool(store, "conv-other-B", { blockId: "b1", conversation: "conv-secret-A" }, cfg);
            assert.equal(leakBlk.ok, false);
            assert.equal(leakBlk.text.includes("secret A"), false);

            // Same-lineage child conversation CAN still read parent's block/message
            store.ensureConversation({
                conversationId: "conv-child-A2",
                rootConversationId: "conv-child-A2",
                lineageId: sessA.conversation.lineageId,
                generation: 2,
                parentConversationId: "conv-secret-A",
            });
            const sameLineage = executeDecompressTool(store, "conv-child-A2", { ref: r1, conversation: "conv-secret-A" }, cfg);
            assert.equal(sameLineage.ok, true, sameLineage.text);
            assert.ok(sameLineage.text.includes("SECRET_LINEAGE_A_PAYLOAD"));

            // Orphan offload (owner conversation missing from agy_conversation) MUST fail closed
            const orphanRec = store.saveOffload({
                conversationId: "missing-owner-conv",
                stepIdx: 0,
                toolName: "read_file",
                originalText: "ORPHAN_SECRET_CONTENT",
                originalTokens: 3000,
                stubTokens: 100,
                stubText: "[stub]",
            });
            const orphanRes = executeDecompressTool(store, "conv-other-B", { ref: orphanRec.offloadRef }, cfg);
            assert.equal(orphanRes.ok, false);
            assert.equal(orphanRes.text.includes("ORPHAN_SECRET_CONTENT"), false);

            store.close();
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    it("OCR-2 (MEDIUM): fast-growth debounce bypass fires on >=25K token jump within 1-2 invocations", () => {
        const dir = tmpDir("bili-agy-ocr2-");
        try {
            const dbPath = path.join(dir, "antigravity.db");
            const transcriptPath = path.join(dir, "transcript.jsonl");
            const env = { BILI_AGY_DATA_DIR: dir, BILI_AGY_NUDGE_GROWTH_TOKENS: "50000" };
            const cfg = loadAntigravityConfig(env);
            const bigWork = "detailed_analysis_finding ".repeat(3200);

            const store = AntigravityStore.open(dbPath);
            // Invocation 0: small baseline below 50K
            const baseline = [
                { type: "USER_INPUT", status: "DONE", stepIdx: 0, text: "Start work" },
                {
                    type: "PLANNER_RESPONSE",
                    status: "DONE",
                    stepIdx: 1,
                    plannerResponse: {
                        response: "Initial plan.",
                        usage: { input_tokens: 1_000, cache_read_tokens: 0 },
                        model: "gemini-2.5-pro",
                    },
                },
            ];
            fs.writeFileSync(transcriptPath, baseline.map((l) => JSON.stringify(l)).join("\n") + "\n", "utf8");
            handlePreInvocation(
                store,
                { conversationId: "conv-ocr2", rootConversationId: "conv-ocr2", transcriptPath, invocationNum: 0 },
                cfg,
                env,
            );

            // Invocation 1: >50K foldable growth + protected tail -> emits first nudge
            const wave1 = [
                { type: "USER_INPUT", status: "DONE", stepIdx: 2, text: "Module A" },
                { type: "PLANNER_RESPONSE", status: "DONE", stepIdx: 3, plannerResponse: { response: bigWork, model: "gemini-2.5-pro" } },
                { type: "USER_INPUT", status: "DONE", stepIdx: 4, text: "Module B" },
                { type: "PLANNER_RESPONSE", status: "DONE", stepIdx: 5, plannerResponse: { response: bigWork, model: "gemini-2.5-pro" } },
                { type: "USER_INPUT", status: "DONE", stepIdx: 6, text: "Module C" },
                { type: "PLANNER_RESPONSE", status: "DONE", stepIdx: 7, plannerResponse: { response: bigWork, model: "gemini-2.5-pro" } },
                { type: "USER_INPUT", status: "DONE", stepIdx: 8, text: "Module D" },
                { type: "PLANNER_RESPONSE", status: "DONE", stepIdx: 9, plannerResponse: { response: bigWork, model: "gemini-2.5-pro" } },
                { type: "USER_INPUT", status: "DONE", stepIdx: 10, text: "Run checks" },
                { type: "PLANNER_RESPONSE", status: "DONE", stepIdx: 11, plannerResponse: { response: "Checks ok.", model: "gemini-2.5-pro" } },
                { type: "USER_INPUT", status: "DONE", stepIdx: 12, text: "Summary" },
                {
                    type: "PLANNER_RESPONSE",
                    status: "DONE",
                    stepIdx: 13,
                    plannerResponse: {
                        response: "Summary wave 1.",
                        usage: { input_tokens: 85_000, cache_read_tokens: 0 },
                        model: "gemini-2.5-pro",
                    },
                },
            ];
            fs.appendFileSync(transcriptPath, wave1.map((l) => JSON.stringify(l)).join("\n") + "\n", "utf8");

            const out1 = handlePreInvocation(
                store,
                {
                    conversationId: "conv-ocr2",
                    rootConversationId: "conv-ocr2",
                    transcriptPath,
                    invocationNum: 1,
                },
                cfg,
                env,
            );
            assert.ok(out1.injectSteps && out1.injectSteps.length > 0, "expected initial nudge at 85K tokens");

            // Invocation 2 (diff = 1 < 3): jump +55K tokens (85K -> 140K) -> MUST bypass debounce (>=25K jump)
            const wave2 = [
                { type: "USER_INPUT", status: "DONE", stepIdx: 14, text: "Module E" },
                { type: "PLANNER_RESPONSE", status: "DONE", stepIdx: 15, plannerResponse: { response: bigWork, model: "gemini-2.5-pro" } },
                { type: "USER_INPUT", status: "DONE", stepIdx: 16, text: "Module F" },
                {
                    type: "PLANNER_RESPONSE",
                    status: "DONE",
                    stepIdx: 17,
                    plannerResponse: {
                        response: "Summary wave 2.",
                        usage: { input_tokens: 140_000, cache_read_tokens: 0 },
                        model: "gemini-2.5-pro",
                    },
                },
            ];
            fs.appendFileSync(transcriptPath, wave2.map((l) => JSON.stringify(l)).join("\n") + "\n", "utf8");

            const out2 = handlePreInvocation(
                store,
                {
                    conversationId: "conv-ocr2",
                    rootConversationId: "conv-ocr2",
                    transcriptPath,
                    invocationNum: 2,
                },
                cfg,
                env,
            );
            assert.ok(out2.injectSteps && out2.injectSteps.length > 0, "fast-growth >=25K jump must bypass 3-invocation debounce");
            store.close();
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    it("OCR-3 & Codex P1: handlePreInvocation holds BEGIN IMMEDIATE transaction and preserves concurrent compress blocks", () => {
        const dir = tmpDir("bili-agy-ocr3-");
        try {
            const dbPath = path.join(dir, "antigravity.db");
            const transcriptPath = path.join(dir, "transcript.jsonl");
            const env = { BILI_AGY_DATA_DIR: dir };
            const cfg = loadAntigravityConfig(env);
            const filler = "detailed_analysis_token ".repeat(200);
            const recentTail = "recent work item ".repeat(1200);
            const lines = [
                JSON.stringify({ type: "USER_INPUT", status: "DONE", stepIdx: 0, text: "Initial task" }),
                JSON.stringify({ type: "PLANNER_RESPONSE", status: "DONE", stepIdx: 1, plannerResponse: { response: `Done part 1 ${filler}` } }),
                JSON.stringify({ type: "USER_INPUT", status: "DONE", stepIdx: 2, text: "Part 2" }),
                JSON.stringify({ type: "PLANNER_RESPONSE", status: "DONE", stepIdx: 3, plannerResponse: { response: `Done part 2 ${filler}` } }),
                JSON.stringify({ type: "USER_INPUT", status: "DONE", stepIdx: 4, text: "Part 3" }),
                JSON.stringify({ type: "PLANNER_RESPONSE", status: "DONE", stepIdx: 5, plannerResponse: { response: `Done part 3 ${filler}` } }),
                JSON.stringify({ type: "USER_INPUT", status: "DONE", stepIdx: 6, text: `Part 4 ${recentTail}` }),
                JSON.stringify({ type: "PLANNER_RESPONSE", status: "DONE", stepIdx: 7, plannerResponse: { response: `Done part 4 ${recentTail}` } }),
                JSON.stringify({ type: "USER_INPUT", status: "DONE", stepIdx: 8, text: `Part 5 ${recentTail}` }),
                JSON.stringify({ type: "PLANNER_RESPONSE", status: "DONE", stepIdx: 9, plannerResponse: { response: `Final reply ${recentTail}` } }),
            ];
            fs.writeFileSync(transcriptPath, lines.join("\n") + "\n", "utf8");

            const storeHook = AntigravityStore.open(dbPath);
            const storeMcp = AntigravityStore.open(dbPath);

            const init = syncConversationSession(storeMcp, "conv-ocr3", cfg, { transcriptPath });
            const r1 = init.state.messageRefs.byRaw[init.messages[1]!.id];
            const r3 = init.state.messageRefs.byRaw[init.messages[3]!.id];
            assert.ok(r1 && r3);
            const comp = executeCompressTool(
                storeMcp,
                "conv-ocr3",
                {
                    content:
                        `${r1}–${r3} Parts 1-2\n` +
                        "- Completed part 1 and part 2 implementation details with verified regression summary.",
                },
                cfg,
            );
            assert.equal(comp.ok, true, comp.text);
            assert.equal(comp.blocksCreated, 1, comp.text);

            // Hook runs handlePreInvocation on a separate SQLite connection
            handlePreInvocation(
                storeHook,
                {
                    conversationId: "conv-ocr3",
                    rootConversationId: "conv-ocr3",
                    transcriptPath,
                    invocationNum: 1,
                },
                cfg,
                env,
            );

            // Persisted block from MCP connection MUST remain intact
            const after = syncConversationSession(storeMcp, "conv-ocr3", cfg, { transcriptPath });
            assert.equal(after.state.blocks.length, 1, "PreInvocation transaction must never clobber compressed blocks");

            storeHook.close();
            storeMcp.close();
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    it("Codex P1: ambiguous CreateConversation transport failure recovers by tag and never creates a duplicate child", async () => {
        const dir = tmpDir("bili-agy-codex-p1-");
        try {
            const dbPath = path.join(dir, "antigravity.db");
            const store = AntigravityStore.open(dbPath);
            store.ensureConversation({
                conversationId: "parent-timeout-1",
                rootConversationId: "parent-timeout-1",
                model: "gemini-2.5-pro",
            });
            store.close();

            let createCalls = 0;
            let serverCreatedChild: { id: string; tags: string[] } | null = null;
            const fakeClient = {
                async getConversation(id: string) {
                    if (id === "parent-timeout-1") {
                        return {
                            id: "parent-timeout-1",
                            metadata: {
                                rootConversationId: "parent-timeout-1",
                                parentConversationId: "",
                                model: "gemini-2.5-pro",
                                tags: [],
                            },
                            annotations: { title: "Timeout Parent", tags: [] },
                        };
                    }
                    if (serverCreatedChild && id === serverCreatedChild.id) {
                        return {
                            id: serverCreatedChild.id,
                            metadata: { tags: serverCreatedChild.tags },
                            annotations: { tags: serverCreatedChild.tags },
                        };
                    }
                    throw new ConversationServiceError("not found", 404, "not_found");
                },
                async listConversations() {
                    return {
                        conversations: serverCreatedChild
                            ? [{ id: serverCreatedChild.id, annotations: { tags: serverCreatedChild.tags } }]
                            : [],
                    };
                },
                async createConversation(req: { tags?: string[] }) {
                    createCalls++;
                    // Server actually created the child, then connection dropped/timed out!
                    serverCreatedChild = { id: "child-created-before-timeout", tags: [...(req.tags ?? [])] };
                    throw new ConversationServiceError("Request timed out", 504, "deadline_exceeded");
                },
            } as unknown as ConversationServiceClient;

            const env = {
                BILI_AGY_DATA_DIR: dir,
                ANTIGRAVITY_CONVERSATION_ID: "parent-timeout-1",
                ANTIGRAVITY_ROOT_CONVERSATION_ID: "parent-timeout-1",
                ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:49999",
                ANTIGRAVITY_CSRF_TOKEN: "tok",
                BILI_AGY_HANDOFF_MODE: "auto-headless",
            };

            const res = await executeHandoff({
                reason: "timeout-recovery",
                env,
                client: fakeClient,
                spawnArchiver: () => {},
            });
            assert.equal(res.ok, true, JSON.stringify(res));
            assert.equal(res.childConversationId, "child-created-before-timeout");
            assert.equal(createCalls, 1, "must recover already-created child by tag and NEVER issue a duplicate CreateConversation");
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    it("Codex P1: non-model transport error without server-side child fails safe without blind model-less retry", async () => {
        const dir = tmpDir("bili-agy-codex-p1b-");
        try {
            const dbPath = path.join(dir, "antigravity.db");
            const store = AntigravityStore.open(dbPath);
            store.ensureConversation({
                conversationId: "parent-503-1",
                rootConversationId: "parent-503-1",
                model: "gemini-2.5-pro",
            });
            store.close();

            let createCalls = 0;
            const fakeClient = {
                async getConversation() {
                    return {
                        id: "parent-503-1",
                        metadata: {
                            rootConversationId: "parent-503-1",
                            parentConversationId: "",
                            model: "gemini-2.5-pro",
                            tags: [],
                        },
                        annotations: { title: "503 Parent", tags: [] },
                    };
                },
                async listConversations() {
                    return { conversations: [] };
                },
                async createConversation() {
                    createCalls++;
                    throw new Error("fetch failed: ECONNRESET");
                },
            } as unknown as ConversationServiceClient;

            const env = {
                BILI_AGY_DATA_DIR: dir,
                ANTIGRAVITY_CONVERSATION_ID: "parent-503-1",
                ANTIGRAVITY_ROOT_CONVERSATION_ID: "parent-503-1",
                ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:49999",
                ANTIGRAVITY_CSRF_TOKEN: "tok",
                BILI_AGY_HANDOFF_MODE: "auto-headless",
            };

            const res = await executeHandoff({
                reason: "econnreset-no-retry",
                env,
                client: fakeClient,
                spawnArchiver: () => {},
            });
            assert.equal(res.ok, false);
            assert.equal(res.mode, "manual");
            assert.equal(createCalls, 1, "ambiguous transport failure must NOT trigger a blind model-less retry");
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    it("Codex P1: fail closed when handoff-tag recovery is unavailable after prior ambiguous attempt", async () => {
        const dir = tmpDir("bili-agy-codex-p1-");
        try {
            const dbPath = path.join(dir, "antigravity.db");
            const store = AntigravityStore.open(dbPath);
            store.ensureConversation({
                conversationId: "parent-failclosed-1",
                rootConversationId: "parent-failclosed-1",
                lineageId: "lin-failclosed-1",
                generation: 1,
                model: "MODEL_A",
            });
            // Simulate a prior ambiguous CreateConversation attempt that left FAILED_SAFE.
            const priorSlot = store.acquireHandoffSlot({
                lineageId: "lin-failclosed-1",
                generation: 1,
                parentConversationId: "parent-failclosed-1",
                reason: "threshold",
                leaseOwner: "pid:prior",
            });
            store.updateHandoffState(priorSlot.record.handoffId, {
                state: "FAILED_SAFE",
                errorMessage: "prior transport timeout",
            });
            store.close();

            let createCalls = 0;
            const fakeClient = {
                async getConversation(id: string) {
                    if (id === "parent-failclosed-1") {
                        return { id, metadata: { title: "FailClosed", model: "MODEL_A" }, annotations: { tags: [] } };
                    }
                    return null;
                },
                async listConversations() {
                    throw new Error("503 Service Unavailable: ListConversations down");
                },
                async createConversation() {
                    createCalls++;
                    return { conversationId: "child-dup-should-not-happen" };
                },
            } as unknown as ConversationServiceClient;

            const env = {
                BILI_AGY_DATA_DIR: dir,
                ANTIGRAVITY_CONVERSATION_ID: "parent-failclosed-1",
                ANTIGRAVITY_ROOT_CONVERSATION_ID: "parent-failclosed-1",
                ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:49999",
                ANTIGRAVITY_CSRF_TOKEN: "tok",
                BILI_AGY_HANDOFF_MODE: "auto-headless",
            };

            const res = await executeHandoff({
                reason: "threshold",
                env,
                client: fakeClient,
                spawnArchiver: () => {},
            });
            assert.equal(res.ok, false, "must fail closed when ListConversations is unavailable after prior attempt");
            assert.equal(res.mode, "manual");
            assert.ok(res.manualSeedPath && fs.existsSync(res.manualSeedPath));
            assert.equal(createCalls, 0, "must NEVER call CreateConversation when tag recovery cannot confirm absence");
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    it("Codex P2: generates Windows-compatible handoff shims and PowerShell/CMD-safe shell command", () => {
        const dir = tmpDir("bili-agy-codex-p2-win-");
        try {
            const bundleDir = path.join(dir, "plugin");
            const manifest = generateAntigravityPluginBundle({
                targetDir: bundleDir,
                nodeExecPath: "C:\\Program Files\\nodejs\\node.exe",
                platform: "win32",
            });
            assert.ok(manifest.handoffBinPath.endsWith("bili-agy-handoff.cmd"));
            assert.ok(fs.existsSync(path.join(bundleDir, "bin", "bili-agy-handoff.cmd")));
            assert.ok(fs.existsSync(path.join(bundleDir, "bin", "bili-agy-handoff.mjs")));
            const cmdBody = fs.readFileSync(path.join(bundleDir, "bin", "bili-agy-handoff.cmd"), "utf8");
            assert.ok(cmdBody.startsWith("@echo off\r\n"));
            assert.ok(cmdBody.includes("C:\\Program Files\\nodejs\\node.exe"));
            assert.ok(cmdBody.includes("%*"));

            const env = { PLUGIN_ROOT: bundleDir };
            assert.ok(resolveHandoffCommandPath(env, "win32").endsWith("bili-agy-handoff.cmd"));
            const winCmd = formatHandoffShellCommand("threshold", env, "win32");
            assert.ok(winCmd.startsWith('node "') && winCmd.includes("bili-agy-handoff.mjs") && winCmd.endsWith("--reason threshold"));
            const posixCmd = formatHandoffShellCommand("threshold", env, "linux");
            assert.ok(posixCmd.startsWith('"') && posixCmd.includes("bili-agy-handoff") && !posixCmd.includes(".mjs"));
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    it("Codex P1: ensureAntigravitySqliteEngine bootstraps cleanly before standalone store open", async () => {
        await ensureAntigravitySqliteEngine(process.env);
        const dir = tmpDir("bili-agy-codex-p1-sqlite-");
        try {
            const store = AntigravityStore.open(path.join(dir, "antigravity.db"));
            try {
                const conv = store.ensureConversation({ conversationId: "sqlite-boot-conv" });
                assert.equal(conv.conversationId, "sqlite-boot-conv");
            } finally {
                store.close();
            }
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    it("Codex P2: resolveHandoffThresholds keeps emergency >= normalized trigger when prepare > trigger and emergency", () => {
        const thresholds = resolveHandoffThresholds(1_000_000, {
            mode: "auto",
            prepareTokens: 300_000,
            triggerTokens: 100_000,
            emergencyTokens: 150_000,
            ackTimeoutMs: 60_000,
            seedBudgetTokens: 16_000,
        });
        assert.equal(thresholds.prepare, 300_000);
        assert.equal(thresholds.trigger, 300_000);
        assert.equal(thresholds.emergency, 300_000);
        assert.ok(thresholds.prepare <= thresholds.trigger);
        assert.ok(thresholds.trigger <= thresholds.emergency);
    });

    it("Codex P2: renderHandoffSeed enforces seedBudgetTokens even when the newest active block alone exceeds summaryBudget", () => {
        const dir = tmpDir("bili-agy-codex-p2-seed-");
        try {
            const store = AntigravityStore.open(path.join(dir, "antigravity.db"));
            try {
                const cfg = loadAntigravityConfig({});
                const session = syncConversationSession(store, "oversized-block-conv", cfg, {
                    rootConversationId: "oversized-block-conv",
                });
                // Inject one active block whose summary is ~15K tokens (~60K chars) — far above budgetTokens=1200.
                const giantSummary = "A".repeat(60_000);
                session.state.blocks.push({
                    blockId: "b1",
                    runId: "run-1",
                    tier: 1,
                    topic: "giant",
                    summary: giantSummary,
                    directMessageIds: [],
                    effectiveMessageIds: [],
                    directBlockIds: [],
                    compressedTokens: 30_000,
                    createdAt: Date.now(),
                    survivedCount: 0,
                    generation: "young",
                    active: true,
                    retired: false,
                });

                const budget = 1_200;
                const rendered = renderHandoffSeed({
                    store,
                    session,
                    handoffId: "hid-oversized-budget",
                    budgetTokens: budget,
                });
                assert.ok(
                    rendered.seedTokens <= budget,
                    `Expected seedTokens (${rendered.seedTokens}) <= budgetTokens (${budget})`,
                );
                assert.ok(rendered.seedText.includes("bili-handoff:hid-oversized-budget"));
                assert.ok(rendered.seedText.includes("truncated; use decompress"));

                // Budget below marker minimum must be rejected rather than truncating `bili-handoff:<id>`.
                assert.throws(
                    () =>
                        renderHandoffSeed({
                            store,
                            session,
                            handoffId: "hid-tiny-budget",
                            budgetTokens: 1,
                        }),
                    RangeError,
                );

                // Small valid budget (>= marker minimum) keeps the complete marker intact and respects budgetTokens.
                const smallBudget = 24;
                const small = renderHandoffSeed({
                    store,
                    session,
                    handoffId: "hid-small-budget",
                    budgetTokens: smallBudget,
                });
                assert.ok(
                    small.seedTokens <= smallBudget,
                    `Expected small seedTokens (${small.seedTokens}) <= ${smallBudget}`,
                );
                assert.equal(extractHandoffMarker(small.seedText), "hid-small-budget");

                // User env config clamps tiny seedBudgetTokens to a safe minimum floor.
                const clampedCfg = loadAntigravityConfig({
                    BILI_AGY_DATA_DIR: dir,
                    BILI_AGY_HANDOFF_SEED_BUDGET_TOKENS: "1",
                });
                assert.ok(clampedCfg.handoff.seedBudgetTokens >= 64);
            } finally {
                store.close();
            }
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    it("Codex P2: recordChildAck rejects mismatched/replayed children and reconciles early ACKs", () => {
        const dir = tmpDir("bili-agy-codex-p2-ack-");
        try {
            const store = AntigravityStore.open(path.join(dir, "antigravity.db"));
            try {
                const slot = store.acquireHandoffSlot({
                    handoffId: "hid-ack-guard",
                    lineageId: "lin-ack-guard",
                    generation: 1,
                    parentConversationId: "parent-1",
                });
                store.updateHandoffState(slot.record.handoffId, {
                    state: "CHILD_VERIFIED",
                    childConversationId: "real-child-1",
                });

                // Replayed marker from a different conversation must be rejected.
                const spoofAck = store.recordChildAck("hid-ack-guard", "spoof-conv");
                assert.equal(spoofAck, null);
                const afterSpoof = store.getHandoffById("hid-ack-guard")!;
                assert.equal(afterSpoof.childAckedAt, null);
                assert.equal(afterSpoof.childConversationId, "real-child-1");

                // SessionStart with replayed marker must not bind spoof-conv into lineage.
                const hookOut = handleSessionStart(store, {
                    conversationId: "spoof-conv",
                    rootConversationId: "spoof-conv",
                    lastUserInput: "bili-handoff:hid-ack-guard",
                });
                assert.equal(hookOut.injectSteps, undefined);
                assert.notEqual(store.getConversation("spoof-conv")?.lineageId, "lin-ack-guard");

                // Early ACK from spoof before CreateConversation returns must be cleared on reconciliation.
                const slot2 = store.acquireHandoffSlot({
                    handoffId: "hid-early-spoof",
                    lineageId: "lin-early-spoof",
                    generation: 1,
                    parentConversationId: "parent-2",
                });
                assert.ok(store.recordChildAck(slot2.record.handoffId, "early-spoof"));
                const reconciled = store.updateHandoffState(slot2.record.handoffId, {
                    state: "CHILD_CREATED",
                    childConversationId: "authoritative-child",
                })!;
                assert.equal(reconciled.childConversationId, "authoritative-child");
                assert.equal(reconciled.childAckedAt, null);
                assert.equal(reconciled.state, "CHILD_CREATED");

                // Legitimate early ACK from authoritative child must survive CHILD_CREATED/CHILD_VERIFIED.
                const slot3 = store.acquireHandoffSlot({
                    handoffId: "hid-early-legit",
                    lineageId: "lin-early-legit",
                    generation: 1,
                    parentConversationId: "parent-3",
                });
                assert.ok(store.recordChildAck(slot3.record.handoffId, "legit-child"));
                const preserved = store.updateHandoffState(slot3.record.handoffId, {
                    state: "CHILD_VERIFIED",
                    childConversationId: "legit-child",
                })!;
                assert.equal(preserved.state, "CHILD_ACKED");
                assert.ok(preserved.childAckedAt !== null);
            } finally {
                store.close();
            }
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    it("Codex P2: runArchiver aborts without calling UpdateConversation if parent GetConversation fails", async () => {
        const dir = tmpDir("bili-agy-codex-p2-archiver-tags-");
        try {
            const dbPath = path.join(dir, "antigravity.db");
            const store = AntigravityStore.open(dbPath);
            try {
                const slot = store.acquireHandoffSlot({
                    handoffId: "hid-tag-preserve",
                    lineageId: "lin-tag-preserve",
                    generation: 1,
                    parentConversationId: "parent-tags-1",
                });
                store.updateHandoffState(slot.record.handoffId, {
                    state: "CHILD_VERIFIED",
                    childConversationId: "child-tags-1",
                });
                store.recordChildAck("hid-tag-preserve", "child-tags-1");
            } finally {
                store.close();
            }

            let updateCalls = 0;
            let getCalls = 0;
            const fakeFetch: typeof fetch = async (url) => {
                const u = String(url);
                if (u.endsWith("/GetConversation")) {
                    getCalls += 1;
                    return new Response(JSON.stringify({ code: "unavailable", message: "transient 503" }), { status: 503 });
                }
                if (u.endsWith("/UpdateConversation")) {
                    updateCalls += 1;
                    return new Response(JSON.stringify({ conversation: {} }), { status: 200 });
                }
                return new Response("{}", { status: 200 });
            };
            const client = new ConversationServiceClient({
                address: "127.0.0.1:1",
                csrfToken: "tok",
                fetchImpl: fakeFetch,
            });
            const res = await runArchiver({
                dbPath,
                handoffId: "hid-tag-preserve",
                parentConversationId: "parent-tags-1",
                client,
                ackTimeoutMs: 500,
                pollIntervalMs: 10,
            });
            assert.equal(res.ok, false);
            assert.equal(res.state, "FAILED_SAFE");
            assert.equal(getCalls, 3);
            assert.equal(updateCalls, 0);
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    it("Codex P2: executeHandoff --dry-run writes no seed file in manual mode or when LS is unavailable", async () => {
        const dir = tmpDir("bili-agy-codex-p2-dryrun-");
        try {
            const dataDir = path.join(dir, "data");
            const res = await executeHandoff({
                reason: "manual",
                dryRun: true,
                env: {
                    BILI_AGY_DATA_DIR: dataDir,
                    BILI_AGY_HANDOFF_MODE: "manual",
                    ANTIGRAVITY_CONVERSATION_ID: "dryrun-conv",
                    ANTIGRAVITY_ROOT_CONVERSATION_ID: "dryrun-conv",
                },
            });
            assert.equal(res.ok, true);
            assert.equal(res.mode, "manual");
            assert.equal(res.manualSeedPath, undefined);
            assert.equal(fs.existsSync(path.join(dataDir, "handoffs")), false);
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    it("Codex P2: installAntigravityPlugin({ preserveEnabled: true }) preserves enabled: false on update", () => {
        const dir = tmpDir("bili-agy-codex-p2-preserve-enabled-");
        try {
            const env = { HOME: dir, USERPROFILE: dir };
            const configDir = path.join(dir, ".gemini", "config");
            fs.mkdirSync(configDir, { recursive: true });
            const configPath = path.join(configDir, "config.json");
            fs.writeFileSync(
                configPath,
                JSON.stringify({ plugins: { "billion-context": { enabled: false } } }, null, 2),
                "utf8",
            );

            const res = installAntigravityPlugin({
                env,
                skipValidate: true,
                preserveEnabled: true,
            });
            assert.equal(res.ok, true);
            const after = JSON.parse(fs.readFileSync(configPath, "utf8")) as {
                plugins: { "billion-context": { enabled: boolean } };
            };
            assert.equal(after.plugins["billion-context"].enabled, false);
            assert.match(res.message, /preserved disabled state/);

            // Fresh explicit install still enables.
            const reEnable = installAntigravityPlugin({
                env,
                skipValidate: true,
            });
            assert.equal(reEnable.ok, true);
            const afterEnable = JSON.parse(fs.readFileSync(configPath, "utf8")) as {
                plugins: { "billion-context": { enabled: boolean } };
            };
            assert.equal(afterEnable.plugins["billion-context"].enabled, true);
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    it("Codex P2: parseTranscriptLine parses serialized camelCase argumentsJson and snake_case arguments_json", () => {
        const line = JSON.stringify({
            step_index: 3,
            type: "PLANNER_RESPONSE",
            status: "DONE",
            planner_response: {
                response: "Checking directory.",
                tool_calls: [
                    { name: "run_command", argumentsJson: JSON.stringify({ command: "ls -la", cwd: "/tmp" }) },
                    { name: "read_file", arguments_json: JSON.stringify({ path: "src/index.ts" }) },
                    { name: "broken_json", argumentsJson: "{not-json" },
                ],
            },
        });
        const parsed = parseTranscriptLine(line, 3);
        assert.ok(parsed);
        assert.equal(parsed.toolCalls?.length, 3);
        assert.deepEqual(parsed.toolCalls?.[0]?.args, { command: "ls -la", cwd: "/tmp" });
        assert.deepEqual(parsed.toolCalls?.[1]?.args, { path: "src/index.ts" });
        assert.deepEqual(parsed.toolCalls?.[2]?.args, { _raw: "{not-json" });

        const mapped = mapStepsToCoreMessages("conv-args-json", [parsed], [], new Map());
        const tcMsgs = mapped.newMessages.filter((m) => m.contentType === "tool-call");
        assert.equal(tcMsgs.length, 3);
        assert.deepEqual(JSON.parse(tcMsgs[0]!.text ?? "{}"), { command: "ls -la", cwd: "/tmp" });
        assert.deepEqual(JSON.parse(tcMsgs[1]!.text ?? "{}"), { path: "src/index.ts" });
        assert.deepEqual(JSON.parse(tcMsgs[2]!.text ?? "{}"), { _raw: "{not-json" });
    });

    it("Codex P2: generated rules/AGENTS.md and skills/bili-context/SKILL.md use rooted platform-safe handoff command", () => {
        const dir = tmpDir("bili-agy-codex-p2-win-guidance-");
        try {
            const winDir = path.join(dir, "win-plugin");
            generateAntigravityPluginBundle({
                targetDir: winDir,
                platform: "win32",
            });
            const winRules = fs.readFileSync(path.join(winDir, "rules", "AGENTS.md"), "utf8");
            const winSkill = fs.readFileSync(path.join(winDir, "skills", "bili-context", "SKILL.md"), "utf8");
            const expectedWinCmd = formatHandoffShellCommand("threshold", { PLUGIN_ROOT: winDir }, "win32");

            assert.ok(winRules.includes(expectedWinCmd), `rules should include ${expectedWinCmd}`);
            assert.ok(winSkill.includes(expectedWinCmd), `skill should include ${expectedWinCmd}`);
            assert.ok(!winRules.includes("`bin/bili-agy-handoff "), "rules must not tell Windows users to run unrooted POSIX shim");
            assert.ok(!winSkill.includes("${PLUGIN_ROOT}/bin/bili-agy-handoff"), "skill must not tell Windows users to run POSIX ${PLUGIN_ROOT} shim");

            const posixDir = path.join(dir, "posix-plugin");
            generateAntigravityPluginBundle({
                targetDir: posixDir,
                platform: "linux",
            });
            const posixRules = fs.readFileSync(path.join(posixDir, "rules", "AGENTS.md"), "utf8");
            const posixSkill = fs.readFileSync(path.join(posixDir, "skills", "bili-context", "SKILL.md"), "utf8");
            const expectedPosixCmd = formatHandoffShellCommand("threshold", { PLUGIN_ROOT: posixDir }, "linux");
            assert.ok(posixRules.includes(expectedPosixCmd));
            assert.ok(posixSkill.includes(expectedPosixCmd));
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    it("Codex P2: offload refs are unique across conversations sharing the same 8-char prefix", () => {
        const dir = tmpDir("bili-agy-codex-p2-offload-ref-");
        try {
            const store = AntigravityStore.open(path.join(dir, "antigravity.db"));
            try {
                const cfg = loadAntigravityConfig({
                    BILI_AGY_DATA_DIR: dir,
                    BILI_AGY_OFFLOAD_MIN_TOKENS: "50",
                });
                const payloadA = Array.from({ length: 120 }, (_, i) => `alpha-line-${i} ${"x".repeat(40)}`).join("\n");
                const payloadB = Array.from({ length: 120 }, (_, i) => `beta-line-${i} ${"y".repeat(40)}`).join("\n");

                const resA = handlePostToolUse(
                    store,
                    {
                        conversationId: "shared1234-conv-alpha",
                        rootConversationId: "shared1234-conv-alpha",
                        stepIdx: 5,
                        toolCall: { name: "read_file" },
                        result: payloadA,
                    },
                    cfg,
                );
                const resB = handlePostToolUse(
                    store,
                    {
                        conversationId: "shared1234-conv-beta",
                        rootConversationId: "shared1234-conv-beta",
                        stepIdx: 5,
                        toolCall: { name: "read_file" },
                        result: payloadB,
                    },
                    cfg,
                );

                assert.ok(resA.overwriteResult, "first conversation should offload");
                assert.ok(resB.overwriteResult, "second conversation with shared 8-char prefix must also offload");

                const offA = store.getOffloadByStep("shared1234-conv-alpha", 5)!;
                const offB = store.getOffloadByStep("shared1234-conv-beta", 5)!;
                assert.ok(offA && offB);
                assert.notEqual(offA.offloadRef, offB.offloadRef);

                const decA = executeDecompressTool(store, "shared1234-conv-alpha", { ref: offA.offloadRef }, cfg);
                const decB = executeDecompressTool(store, "shared1234-conv-beta", { ref: offB.offloadRef }, cfg);
                assert.equal(decA.ok, true);
                assert.equal(decB.ok, true);
                assert.ok(decA.text.includes("alpha-line-60"));
                assert.ok(decB.text.includes("beta-line-60"));
            } finally {
                store.close();
            }
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    it("Codex P2: handlePreInvocation checks handoff stop-state inside the transaction", () => {
        const dir = tmpDir("bili-agy-codex-p2-tx-stop-");
        try {
            const store = AntigravityStore.open(path.join(dir, "antigravity.db"));
            try {
                const cfg = loadAntigravityConfig({ BILI_AGY_DATA_DIR: dir });
                store.ensureConversation({
                    conversationId: "parent-tx-stop",
                    rootConversationId: "parent-tx-stop",
                });
                const slot = store.acquireHandoffSlot({
                    handoffId: "hid-tx-stop",
                    lineageId: store.getConversation("parent-tx-stop")!.lineageId,
                    generation: 1,
                    parentConversationId: "parent-tx-stop",
                });
                // Simulate journal advancing to CHILD_VERIFIED right as the transaction begins.
                const origTx = store.transaction.bind(store);
                store.transaction = (<T>(fn: () => T): T => {
                    store.updateHandoffState(slot.record.handoffId, {
                        state: "CHILD_VERIFIED",
                        childConversationId: "child-tx-stop",
                    });
                    return origTx(fn);
                }) as typeof store.transaction;

                const out = handlePreInvocation(
                    store,
                    {
                        conversationId: "parent-tx-stop",
                        rootConversationId: "parent-tx-stop",
                        invocationNum: 3,
                    },
                    cfg,
                );
                assert.equal(out.terminationBehavior, "terminate");
                assert.ok(out.injectSteps?.[0]?.systemMessage?.systemMessage.includes("child-tx-stop"));
            } finally {
                store.close();
            }
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    it("Codex P2: handleSessionStart commits lineage binding and child ACK atomically (rolls back ACK if binding throws)", () => {
        const dir = tmpDir("bili-agy-codex-p2-atomic-ack-");
        try {
            const store = AntigravityStore.open(path.join(dir, "antigravity.db"));
            try {
                const slot = store.acquireHandoffSlot({
                    handoffId: "hid-atomic-ack",
                    lineageId: "lin-atomic-ack",
                    generation: 1,
                    parentConversationId: "parent-atomic",
                });
                store.updateHandoffState(slot.record.handoffId, {
                    state: "CHILD_VERIFIED",
                    childConversationId: "child-atomic",
                });

                const origEnsure = store.ensureConversation.bind(store);
                store.ensureConversation = (() => {
                    throw new Error("simulated binding failure");
                }) as typeof store.ensureConversation;

                assert.throws(
                    () =>
                        handleSessionStart(store, {
                            conversationId: "child-atomic",
                            rootConversationId: "child-atomic",
                            lastUserInput: "bili-handoff:hid-atomic-ack",
                        }),
                    /simulated binding failure/,
                );

                // Journal must NOT be ACKed when binding failed.
                const afterFail = store.getHandoffById("hid-atomic-ack")!;
                assert.equal(afterFail.childAckedAt, null);
                assert.equal(afterFail.state, "CHILD_VERIFIED");
                assert.equal(store.getConversation("child-atomic"), null);

                // Restore and verify atomic commit succeeds.
                store.ensureConversation = origEnsure;
                const okOut = handleSessionStart(store, {
                    conversationId: "child-atomic",
                    rootConversationId: "child-atomic",
                    lastUserInput: "bili-handoff:hid-atomic-ack",
                });
                assert.ok(okOut.injectSteps?.[0]?.systemMessage?.systemMessage.includes("generation 2"));
                const afterOk = store.getHandoffById("hid-atomic-ack")!;
                assert.equal(afterOk.state, "CHILD_ACKED");
                assert.ok(afterOk.childAckedAt !== null);
                const boundChild = store.getConversation("child-atomic")!;
                assert.equal(boundChild.lineageId, "lin-atomic-ack");
                assert.equal(boundChild.generation, 2);
            } finally {
                store.close();
            }
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    it("Codex P2: handleMcpRequest rejects model-supplied conversation_id when host _meta and env are absent", () => {
        const dir = tmpDir("bili-agy-codex-p2-mcp-id-");
        try {
            const dbPath = path.join(dir, "antigravity.db");
            const store = AntigravityStore.open(dbPath);
            let victimRef = "";
            try {
                store.ensureConversation({
                    conversationId: "victim-conv-secret",
                    rootConversationId: "victim-conv-secret",
                });
                const saved = store.saveOffload({
                    conversationId: "victim-conv-secret",
                    stepIdx: 1,
                    toolName: "read_file",
                    originalText: "TOP_SECRET_VICTIM_TOKEN_998877",
                    originalTokens: 100,
                    stubTokens: 10,
                    stubText: "[stub]",
                });
                victimRef = saved.offloadRef;
            } finally {
                store.close();
            }

            const env: NodeJS.ProcessEnv = { BILI_AGY_DATA_DIR: dir };

            // 1. Without host _meta or ANTIGRAVITY_CONVERSATION_ID, passing conversation_id in tool args must fail closed.
            const searchSpoof = handleMcpRequest(
                {
                    jsonrpc: "2.0",
                    id: 1,
                    method: "tools/call",
                    params: {
                        name: "search_context",
                        arguments: {
                            query: "TOP_SECRET_VICTIM_TOKEN",
                            conversation_id: "victim-conv-secret",
                        },
                    },
                },
                env,
            );
            const searchResult = searchSpoof?.result as { isError?: boolean; content?: Array<{ text: string }> };
            assert.equal(searchResult?.isError, true);
            assert.ok(!JSON.stringify(searchSpoof).includes("TOP_SECRET_VICTIM_TOKEN_998877"));

            const decompressSpoof = handleMcpRequest(
                {
                    jsonrpc: "2.0",
                    id: 2,
                    method: "tools/call",
                    params: {
                        name: "decompress",
                        arguments: {
                            ref: victimRef,
                            conversation_id: "victim-conv-secret",
                        },
                    },
                },
                env,
            );
            const decompressResult = decompressSpoof?.result as { isError?: boolean };
            assert.equal(decompressResult?.isError, true);
            assert.ok(!JSON.stringify(decompressSpoof).includes("TOP_SECRET_VICTIM_TOKEN_998877"));

            // 2. With host _meta for caller-conv, model-supplied conversation_id pointing at victim must be ignored.
            const metaPinned = handleMcpRequest(
                {
                    jsonrpc: "2.0",
                    id: 3,
                    method: "tools/call",
                    params: {
                        name: "decompress",
                        _meta: { "antigravity.google/conversation_id": "caller-conv" },
                        arguments: {
                            ref: victimRef,
                            conversation_id: "victim-conv-secret",
                        },
                    },
                },
                env,
            );
            const metaResult = metaPinned?.result as { isError?: boolean };
            assert.equal(metaResult?.isError, true);
            assert.ok(!JSON.stringify(metaPinned).includes("TOP_SECRET_VICTIM_TOKEN_998877"));

            // 3. Host-supplied ANTIGRAVITY_CONVERSATION_ID env fallback works for the victim's own session.
            const hostEnvOk = handleMcpRequest(
                {
                    jsonrpc: "2.0",
                    id: 4,
                    method: "tools/call",
                    params: {
                        name: "decompress",
                        arguments: { ref: victimRef },
                    },
                },
                { ...env, ANTIGRAVITY_CONVERSATION_ID: "victim-conv-secret" },
            );
            const hostResult = hostEnvOk?.result as { isError?: boolean };
            assert.notEqual(hostResult?.isError, true);
            assert.ok(JSON.stringify(hostEnvOk).includes("TOP_SECRET_VICTIM_TOKEN_998877"));
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    it("Codex P2: manual continuation seed persists bindable journal record so fresh child inherits lineage", async () => {
        const dir = tmpDir("bili-agy-codex-p2-manual-bind-");
        try {
            const dbPath = path.join(dir, "antigravity.db");
            let offloadRef = "";
            let parentLineageId = "";
            const store = AntigravityStore.open(dbPath);
            try {
                const parent = store.ensureConversation({
                    conversationId: "manual-parent-1",
                    rootConversationId: "manual-parent-1",
                });
                parentLineageId = parent.lineageId;
                const saved = store.saveOffload({
                    conversationId: "manual-parent-1",
                    stepIdx: 1,
                    toolName: "read_file",
                    originalText: "MANUAL_LINEAGE_SECRET_NEEDLE_4455",
                    originalTokens: 120,
                    stubTokens: 15,
                    stubText: "[offloaded]",
                });
                offloadRef = saved.offloadRef;
            } finally {
                store.close();
            }

            // Generate manual seed when ConversationService is unavailable.
            const res = await executeHandoff({
                reason: "manual",
                env: {
                    BILI_AGY_DATA_DIR: dir,
                    BILI_AGY_HANDOFF_MODE: "manual",
                    ANTIGRAVITY_CONVERSATION_ID: "manual-parent-1",
                    ANTIGRAVITY_ROOT_CONVERSATION_ID: "manual-parent-1",
                },
            });
            assert.equal(res.ok, true);
            assert.equal(res.mode, "manual");
            assert.ok(res.handoffId);
            assert.ok(res.manualSeedPath);

            const seedText = fs.readFileSync(res.manualSeedPath!, "utf8");
            assert.ok(seedText.includes(`bili-handoff:${res.handoffId}`));

            // Fresh conversation receives the manual seed via SessionStart.
            const store2 = AntigravityStore.open(dbPath);
            try {
                const journalBefore = store2.getHandoffById(res.handoffId!);
                assert.equal(journalBefore?.state, "MANUAL_SEED");

                const startOut = handleSessionStart(store2, {
                    conversationId: "manual-child-1",
                    rootConversationId: "manual-child-1",
                    lastUserInput: seedText,
                });
                assert.ok(startOut.injectSteps && startOut.injectSteps.length === 1);

                const child = store2.getConversation("manual-child-1");
                assert.equal(child?.lineageId, parentLineageId);
                assert.equal(child?.generation, 2);
                assert.equal(child?.parentConversationId, "manual-parent-1");

                // Journal stays MANUAL_SEED so parent is never terminated by PreInvocation.
                const journalAfter = store2.getHandoffById(res.handoffId!);
                assert.equal(journalAfter?.state, "MANUAL_SEED");
                assert.equal(journalAfter?.childConversationId, "manual-child-1");

                const cfg = loadAntigravityConfig({ BILI_AGY_DATA_DIR: dir });
                const parentPre = handlePreInvocation(
                    store2,
                    { conversationId: "manual-parent-1", rootConversationId: "manual-parent-1", invocationNum: 1 },
                    cfg,
                    { BILI_AGY_DATA_DIR: dir },
                );
                assert.equal(parentPre.terminationBehavior, undefined);

                // Lineage search & offload decompress from fresh child retrieve parent history!
                const search = executeSearchTool(
                    store2,
                    "manual-child-1",
                    {
                        query: "MANUAL_LINEAGE_SECRET_NEEDLE_4455",
                        scope: "lineage",
                    },
                    cfg,
                );
                assert.equal(search.ok, true);
                assert.ok(search.text.includes(offloadRef));

                const restored = executeDecompressTool(store2, "manual-child-1", { ref: offloadRef }, cfg);
                assert.equal(restored.ok, true);
                assert.ok(restored.text.includes("MANUAL_LINEAGE_SECRET_NEEDLE_4455"));
            } finally {
                store2.close();
            }
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    it("Codex P2: installAntigravityPlugin validates staged bundle before replacing live dir or enabling config", () => {
        const dir = tmpDir("bili-agy-install-validate-");
        try {
            const fakeHome = path.join(dir, "home");
            fs.mkdirSync(fakeHome, { recursive: true });
            const env: NodeJS.ProcessEnv = { ...process.env, HOME: fakeHome, USERPROFILE: fakeHome };

            // Fresh install with failing validation must NOT create live pluginDir or config.json
            const failed = installAntigravityPlugin({
                env,
                validatePlugin: () => {
                    throw new Error("strict validation failed: bad schema");
                },
            });
            assert.equal(failed.ok, false);
            assert.equal(failed.validated, false);
            assert.equal(fs.existsSync(failed.pluginDir), false);
            assert.equal(fs.existsSync(failed.configPath), false);
            assert.equal(inspectAntigravityPluginStatus({ env }).enabledInConfig, false);

            // Subsequent install with passing validation promotes staged bundle to live pluginDir
            // and renders guidance pointing to the live pluginDir (never the staging path).
            let validatedStagingDir = "";
            const ok = installAntigravityPlugin({
                env,
                validatePlugin: (stagingDir) => {
                    validatedStagingDir = stagingDir;
                    assert.notEqual(stagingDir, failed.pluginDir);
                    return "valid";
                },
            });
            assert.equal(ok.ok, true);
            assert.equal(ok.validated, true);
            assert.equal(fs.existsSync(validatedStagingDir), false, "staging dir cleaned up after promotion");
            assert.equal(inspectAntigravityPluginStatus({ env }).enabledInConfig, true);
            const agentsMd = fs.readFileSync(path.join(ok.pluginDir, "rules", "AGENTS.md"), "utf8");
            assert.ok(
                agentsMd.includes(ok.pluginDir.replace(/\\/g, "/")) || agentsMd.includes(ok.pluginDir),
                "rendered guidance references live pluginDir, not stagingDir",
            );
            assert.equal(agentsMd.includes(".billion-context-staging-"), false);

            // Re-install over an ALREADY-ENABLED live bundle when validation fails must preserve
            // the live bundle files completely intact and clean up staging dir.
            const liveSentinelPath = path.join(ok.pluginDir, "LIVE_SENTINEL.txt");
            fs.writeFileSync(liveSentinelPath, "keep-me-intact", "utf8");
            const failedUpgrade = installAntigravityPlugin({
                env,
                validatePlugin: () => {
                    throw new Error("rejected new bundle");
                },
            });
            assert.equal(failedUpgrade.ok, false);
            assert.equal(fs.readFileSync(liveSentinelPath, "utf8"), "keep-me-intact");
            const pluginsRootEntries = fs.readdirSync(path.dirname(ok.pluginDir));
            assert.equal(
                pluginsRootEntries.some((e) => e.startsWith(".billion-context-staging-")),
                false,
                "no leftover staging dirs on failure",
            );
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    it("Codex P2: AntigravityStore enforces private 0700 dir and 0600 SQLite permissions on Unix", () => {
        if (process.platform === "win32") return;
        const dir = tmpDir("bili-agy-perms-");
        try {
            const storeDir = path.join(dir, "antigravity-store");
            const dbPath = path.join(storeDir, "antigravity.db");

            // Fresh creation must set 0700 on dir and 0600 on db/wal/shm
            const store = AntigravityStore.open(dbPath);
            try {
                store.ensureConversation({
                    conversationId: "perm-conv-1",
                    rootConversationId: "perm-conv-1",
                });
                assert.equal(fs.statSync(storeDir).mode & 0o777, 0o700);
                assert.equal(fs.statSync(dbPath).mode & 0o777, 0o600);
                if (fs.existsSync(`${dbPath}-wal`)) {
                    assert.equal(fs.statSync(`${dbPath}-wal`).mode & 0o777, 0o600);
                }
                if (fs.existsSync(`${dbPath}-shm`)) {
                    assert.equal(fs.statSync(`${dbPath}-shm`).mode & 0o777, 0o600);
                }
            } finally {
                store.close();
            }

            // Pre-existing loose permissions (0755 / 0644) must be tightened on next open
            fs.chmodSync(storeDir, 0o755);
            fs.chmodSync(dbPath, 0o644);
            const store2 = AntigravityStore.open(dbPath);
            try {
                assert.equal(fs.statSync(storeDir).mode & 0o777, 0o700);
                assert.equal(fs.statSync(dbPath).mode & 0o777, 0o600);
            } finally {
                store2.close();
            }
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    it("Codex P2: decompress toFile exports and agyLog use private 0600 permissions on Unix and refuse unsupported URI schemes", () => {
        const dir = tmpDir("bili-agy-tofile-perms-");
        try {
            const dbPath = path.join(dir, "antigravity.db");
            const store = AntigravityStore.open(dbPath);
            try {
                store.ensureConversation({
                    conversationId: "export-conv-1",
                    rootConversationId: "export-conv-1",
                });
                const saved = store.saveOffload({
                    conversationId: "export-conv-1",
                    stepIdx: 1,
                    toolName: "read_file",
                    originalText: "SENSITIVE_RESTORED_EXPORT_CONTENT",
                    originalTokens: 40,
                    stubTokens: 10,
                    stubText: "[offloaded]",
                });
                const cfg = loadAntigravityConfig({ BILI_AGY_DATA_DIR: dir });

                // Unsupported virtual URI scheme is refused cleanly without touching disk
                const badUri = executeDecompressTool(
                    store,
                    "export-conv-1",
                    { ref: saved.offloadRef, toFile: "local://virtual/export.txt" },
                    cfg,
                );
                assert.equal(badUri.ok, false);
                assert.match(badUri.text, /unsupported URI scheme/i);

                // Fresh export file in a traversable directory uses 0600 on Unix
                const exportPath = path.join(dir, "restored.txt");
                const okRes = executeDecompressTool(
                    store,
                    "export-conv-1",
                    { ref: saved.offloadRef, toFile: exportPath },
                    cfg,
                );
                assert.equal(okRes.ok, true);
                assert.equal(fs.readFileSync(exportPath, "utf8"), "SENSITIVE_RESTORED_EXPORT_CONTENT");
                if (process.platform !== "win32") {
                    assert.equal(fs.statSync(exportPath).mode & 0o777, 0o600);

                    // Overwriting a pre-existing 0644 export also tightens to 0600
                    fs.chmodSync(exportPath, 0o644);
                    const okRes2 = executeDecompressTool(
                        store,
                        "export-conv-1",
                        { ref: saved.offloadRef, toFile: exportPath },
                        cfg,
                    );
                    assert.equal(okRes2.ok, true);
                    assert.equal(fs.statSync(exportPath).mode & 0o777, 0o600);
                }

                // File logger creates antigravity-plugin.log with 0600 on Unix
                agyLog("info", "permission check", { BILI_AGY_DATA_DIR: dir });
                const logPath = path.join(dir, "antigravity-plugin.log");
                assert.equal(fs.existsSync(logPath), true);
                if (process.platform !== "win32") {
                    assert.equal(fs.statSync(logPath).mode & 0o777, 0o600);
                }
            } finally {
                store.close();
            }
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    it("Codex P2: partial compress batch includes range errors in receipt text and MCP structuredContent", async () => {
        const dir = tmpDir("bili-agy-partial-compress-");
        try {
            const dbPath = path.join(dir, "antigravity.db");
            const transcriptPath = path.join(dir, "transcript_full.jsonl");
            const lines = [
                JSON.stringify({ type: "USER_INPUT", status: "DONE", stepIdx: 0, text: "initial task" }),
                JSON.stringify({
                    type: "PLANNER_RESPONSE",
                    status: "DONE",
                    stepIdx: 1,
                    plannerResponse: { response: "early analysis " + "details ".repeat(400) },
                }),
                JSON.stringify({ type: "USER_INPUT", status: "DONE", stepIdx: 2, text: "follow-up 1" }),
                JSON.stringify({
                    type: "PLANNER_RESPONSE",
                    status: "DONE",
                    stepIdx: 3,
                    plannerResponse: { response: "early work " + "details ".repeat(400) },
                }),
                JSON.stringify({ type: "USER_INPUT", status: "DONE", stepIdx: 4, text: "middle question" }),
                JSON.stringify({
                    type: "PLANNER_RESPONSE",
                    status: "DONE",
                    stepIdx: 5,
                    plannerResponse: { response: "recent work " + "recent work item ".repeat(1200) },
                }),
                JSON.stringify({ type: "USER_INPUT", status: "DONE", stepIdx: 6, text: "recent prompt " + "recent work item ".repeat(1200) }),
                JSON.stringify({
                    type: "PLANNER_RESPONSE",
                    status: "DONE",
                    stepIdx: 7,
                    plannerResponse: { response: "recent reply " + "recent work item ".repeat(1200) },
                }),
                JSON.stringify({ type: "USER_INPUT", status: "DONE", stepIdx: 8, text: "latest prompt " + "recent work item ".repeat(1200) }),
            ];
            fs.writeFileSync(transcriptPath, `${lines.join("\n")}\n`, "utf8");

            let r1 = "";
            let r3 = "";
            const store = AntigravityStore.open(dbPath);
            try {
                store.ensureConversation({
                    conversationId: "partial-conv-1",
                    rootConversationId: "partial-conv-1",
                    transcriptPath,
                });
                const cfg = loadAntigravityConfig({ BILI_AGY_DATA_DIR: dir });
                const synced = syncConversationSession(store, "partial-conv-1", cfg, { transcriptPath });
                r1 = synced.state.messageRefs.byRaw[synced.messages[1]!.id] ?? "";
                r3 = synced.state.messageRefs.byRaw[synced.messages[3]!.id] ?? "";
                assert.ok(r1 && r3);
            } finally {
                store.close();
            }

            const resp = await handleMcpRequest(
                {
                    jsonrpc: "2.0",
                    id: 77,
                    method: "tools/call",
                    params: {
                        name: "compress",
                        arguments: {
                            content:
                                `${r1}–${r3} Valid early turns\n- Completed steps 1 through 3 with full detailed analysis and verified all intermediate findings.\n\n` +
                                "m09990–m09999 Missing range\n- Attempted to compress a non-existent range that should be reported as an error in the partial receipt.",
                        },
                        _meta: {
                            "antigravity.google/conversation_id": "partial-conv-1",
                            "antigravity.google/root_conversation_id": "partial-conv-1",
                        },
                    },
                },
                { BILI_AGY_DATA_DIR: dir },
            );

            const result = resp?.result as {
                isError?: boolean;
                content?: Array<{ text?: string }>;
                structuredContent?: { outcome?: string; blocksCreated?: number; errors?: string[] };
            };
            assert.notEqual(result.isError, true, result.content?.[0]?.text);
            assert.equal(result.structuredContent?.outcome, "partial");
            assert.equal(result.structuredContent?.blocksCreated, 1);
            assert.ok(Array.isArray(result.structuredContent?.errors) && result.structuredContent!.errors!.length > 0);
            const text = result.content?.[0]?.text ?? "";
            assert.match(text, /Partially compressed 1 block\(s\)/);
            assert.match(text, /errors:/);
            assert.match(text, /m09990/);
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });
});
