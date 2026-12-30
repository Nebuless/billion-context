// Regression unit tests for Antigravity native plugin Critic Iteration 1 findings
// (C-2, C-3, H-1, H-2, H-4, M-2, M-3, M-4, L-1, L-2).

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { loadAntigravityConfig } from "../src/antigravity/config.js";
import {
    buildKernelConfig,
    executeCompressTool,
    syncConversationSession,
} from "../src/antigravity/engine.js";
import { executeHandoff } from "../src/antigravity/handoff/cli.js";
import { ConversationServiceClient } from "../src/antigravity/handoff/conversation-service.js";
import { acquireOrRecoverHandoff } from "../src/antigravity/handoff/journal.js";
import { renderHandoffSeed } from "../src/antigravity/handoff/seed.js";
import {
    inspectAntigravityPluginStatus,
    installAntigravityPlugin,
    removeAntigravityPlugin,
} from "../src/antigravity/install.js";
import { isProtectedOrOwnTool } from "../src/antigravity/offload.js";
import { generateAntigravityPluginBundle } from "../src/antigravity/plugin-bundle.js";
import { AntigravityStore } from "../src/antigravity/store.js";
import { readTranscriptIncremental } from "../src/antigravity/transcript.js";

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
});
