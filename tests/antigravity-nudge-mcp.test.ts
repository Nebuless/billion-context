import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { AntigravityStore } from "../src/antigravity/store.js";
import { loadAntigravityConfig, resolveHandoffThresholds } from "../src/antigravity/config.js";
import {
    executeCompressTool,
    executeDecompressTool,
    executeSearchTool,
    executeStatusTool,
    syncConversationSession,
} from "../src/antigravity/engine.js";
import { handleSessionStart } from "../src/antigravity/hook-entry.js";
import { handlePreInvocation } from "../src/antigravity/nudge.js";
import { handlePostToolUse } from "../src/antigravity/offload.js";

function mkTmpDir(prefix: string): string {
    return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeTranscriptSteps(transcriptPath: string, steps: unknown[]): void {
    fs.mkdirSync(path.dirname(transcriptPath), { recursive: true });
    fs.writeFileSync(transcriptPath, steps.map((s) => JSON.stringify(s)).join("\n") + "\n", "utf8");
}

describe("antigravity PreInvocation nudges & handoff thresholds", () => {
    it("computes absolute and window-relative handoff thresholds accurately", () => {
        const cfg = loadAntigravityConfig({});
        const t1M = resolveHandoffThresholds(1_000_000, cfg.handoff);
        assert.equal(t1M.prepare, 180_000);
        assert.equal(t1M.trigger, 240_000);
        assert.equal(t1M.emergency, 300_000);

        const t200K = resolveHandoffThresholds(200_000, cfg.handoff);
        assert.equal(t200K.prepare, 80_000); // 40% of 200K
        assert.equal(t200K.trigger, 120_000); // 60% of 200K
        assert.equal(t200K.emergency, 160_000); // 80% of 200K
    });

    it("emits KDD #8 50K nudge, debounces repeat invocations, emits handoff advisory, and terminates after child verified", () => {
        const dir = mkTmpDir("bili-agy-nudge-");
        try {
            const dbPath = path.join(dir, "antigravity.db");
            const store = AntigravityStore.open(dbPath);
            const cfg = loadAntigravityConfig({ BILI_AGY_DATA_DIR: dir });
            const artifactDir = path.join(dir, "brain", "conv-n1");
            const transcriptPath = path.join(artifactDir, ".system_generated", "logs", "transcript_full.jsonl");

            // Invocation 0 (protojson omits invocationNum=0): establishes baseline below 50K
            writeTranscriptSteps(transcriptPath, [
                { type: "USER_INPUT", status: "DONE", stepIdx: 0, userInput: { items: [{ text: "Start work on feature X" }] } },
                {
                    type: "PLANNER_RESPONSE",
                    status: "DONE",
                    stepIdx: 1,
                    plannerResponse: {
                        response: "Starting investigation.",
                        usage: { inputTokens: 500, outputTokens: 100 },
                        model: "gemini-2.5-pro",
                    },
                },
            ]);
            store.ensureConversation({
                conversationId: "conv-n1",
                rootConversationId: "conv-n1",
                artifactDir,
                transcriptPath,
            });

            const out0 = handlePreInvocation(
                store,
                {
                    conversationId: "conv-n1",
                    rootConversationId: "conv-n1",
                    artifactDirectoryPath: artifactDir,
                },
                cfg,
                {},
            );
            assert.deepEqual(out0, {}, "invocation 0 below 50K must not inject nudge");

            // Add >50K foldable earlier turns + protected recent tail so acp-kernel sets nudge.shouldInject = true.
            const bigWork = "detailed_analysis_finding ".repeat(3200);
            fs.appendFileSync(
                transcriptPath,
                [
                    { type: "USER_INPUT", status: "DONE", stepIdx: 2, userInput: { items: [{ text: "Check module A" }] } },
                    { type: "PLANNER_RESPONSE", status: "DONE", stepIdx: 3, plannerResponse: { response: bigWork, model: "gemini-2.5-pro" } },
                    { type: "USER_INPUT", status: "DONE", stepIdx: 4, userInput: { items: [{ text: "Check module B" }] } },
                    { type: "PLANNER_RESPONSE", status: "DONE", stepIdx: 5, plannerResponse: { response: bigWork, model: "gemini-2.5-pro" } },
                    { type: "USER_INPUT", status: "DONE", stepIdx: 6, userInput: { items: [{ text: "Check module C" }] } },
                    { type: "PLANNER_RESPONSE", status: "DONE", stepIdx: 7, plannerResponse: { response: bigWork, model: "gemini-2.5-pro" } },
                    { type: "USER_INPUT", status: "DONE", stepIdx: 8, userInput: { items: [{ text: "Check module D" }] } },
                    { type: "PLANNER_RESPONSE", status: "DONE", stepIdx: 9, plannerResponse: { response: bigWork, model: "gemini-2.5-pro" } },
                    { type: "USER_INPUT", status: "DONE", stepIdx: 10, userInput: { items: [{ text: "Now run tests." }] } },
                    { type: "PLANNER_RESPONSE", status: "DONE", stepIdx: 11, plannerResponse: { response: "Running tests.", model: "gemini-2.5-pro" } },
                    { type: "USER_INPUT", status: "DONE", stepIdx: 12, userInput: { items: [{ text: "Summarize results." }] } },
                    {
                        type: "PLANNER_RESPONSE",
                        status: "DONE",
                        stepIdx: 13,
                        plannerResponse: {
                            response: "All checks completed.",
                            usage: { inputTokens: 85_000, outputTokens: 500 },
                            model: "gemini-2.5-pro",
                        },
                    },
                ].map((s) => JSON.stringify(s)).join("\n") + "\n",
                "utf8",
            );

            // Invocation 1: crossed 50K growth -> emits nested protojson nudge
            const out1 = handlePreInvocation(
                store,
                {
                    conversationId: "conv-n1",
                    rootConversationId: "conv-n1",
                    artifactDirectoryPath: artifactDir,
                    invocationNum: 1,
                },
                cfg,
                {},
            );
            assert.equal(typeof out1.injectSteps?.[0]?.systemMessage?.systemMessage, "string", "expected nested protojson 50K nudge message");
            assert.equal("metadata" in out1, false, "must not emit unknown top-level metadata key");

            // Immediate repeat at same token count -> debounced
            const out2 = handlePreInvocation(
                store,
                {
                    conversationId: "conv-n1",
                    rootConversationId: "conv-n1",
                    artifactDirectoryPath: artifactDir,
                    invocationNum: 2,
                },
                cfg,
                {},
            );
            assert.equal(out2.injectSteps, undefined);

            // Grow past trigger threshold (240K on 1M window)
            fs.appendFileSync(
                transcriptPath,
                JSON.stringify({
                    type: "PLANNER_RESPONSE",
                    status: "DONE",
                    stepIdx: 14,
                    plannerResponse: {
                        response: "More work...",
                        usage: { inputTokens: 250_000, outputTokens: 500 },
                        model: "gemini-2.5-pro",
                    },
                }) + "\n",
                "utf8",
            );
            const outTrigger = handlePreInvocation(
                store,
                {
                    conversationId: "conv-n1",
                    rootConversationId: "conv-n1",
                    artifactDirectoryPath: artifactDir,
                    invocationNum: 3,
                },
                cfg,
                {},
            );
            assert.ok(
                (outTrigger.injectSteps?.[0]?.systemMessage?.systemMessage ?? "").includes("bili-agy-handoff"),
                "expected handoff trigger advisory referencing bili-agy-handoff",
            );
            assert.equal(
                typeof outTrigger.injectSteps?.[0]?.systemMessage?.metadata?.user_markdown,
                "string",
                "expected user_markdown nested inside injectSteps[0].systemMessage.metadata",
            );
            assert.equal("metadata" in outTrigger, false, "must not emit unknown top-level metadata key");

            // Once handoff journal reaches CHILD_VERIFIED, PreInvocation returns terminationBehavior: "terminate"
            const conv = store.getConversation("conv-n1")!;
            store.acquireHandoffSlot({
                handoffId: "hid-term-1",
                lineageId: conv.lineageId,
                generation: conv.generation,
                parentConversationId: "conv-n1",
                leaseExpiresAt: Date.now() + 60_000,
            });
            store.updateHandoffState("hid-term-1", {
                state: "CHILD_VERIFIED",
                childConversationId: "conv-child-1",
            });
            const outTerm = handlePreInvocation(
                store,
                {
                    conversationId: "conv-n1",
                    rootConversationId: "conv-n1",
                    artifactDirectoryPath: artifactDir,
                    invocationNum: 4,
                },
                cfg,
                {},
            );
            assert.equal(outTerm.terminationBehavior, "terminate");
            assert.equal(typeof outTerm.injectSteps?.[0]?.systemMessage?.systemMessage, "string");
            assert.equal(typeof outTerm.injectSteps?.[0]?.systemMessage?.metadata?.user_markdown, "string");
            assert.equal("metadata" in outTerm, false, "terminate output must not emit unknown top-level metadata key");

            store.close();
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    it("does not inject a nudge below 50K growth (AC-5) and injects nested protojson once 50K growth is crossed", () => {
        const dir = mkTmpDir("bili-agy-nudge-ac5-");
        try {
            const dbPath = path.join(dir, "antigravity.db");
            const store = AntigravityStore.open(dbPath);
            const cfg = loadAntigravityConfig({ BILI_AGY_DATA_DIR: dir });
            const artifactDir = path.join(dir, "brain", "conv-low");
            const transcriptPath = path.join(artifactDir, ".system_generated", "logs", "transcript_full.jsonl");

            writeTranscriptSteps(transcriptPath, [
                { type: "USER_INPUT", status: "DONE", stepIdx: 0, userInput: { items: [{ text: "Quick question about config" }] } },
                {
                    type: "PLANNER_RESPONSE",
                    status: "DONE",
                    stepIdx: 1,
                    plannerResponse: {
                        response: "Here is a brief answer.",
                        usage: { inputTokens: 500, outputTokens: 100 },
                        model: "gemini-helium-low",
                    },
                },
            ]);
            store.ensureConversation({
                conversationId: "conv-low",
                rootConversationId: "conv-low",
                artifactDir,
                transcriptPath,
            });

            // Invocation 0 at 500 tokens: must NOT inject any nudge, lastNudgeInvocation stays -1.
            const outLow = handlePreInvocation(
                store,
                {
                    conversationId: "conv-low",
                    rootConversationId: "conv-low",
                    artifactDirectoryPath: artifactDir,
                    modelName: "gemini-helium-low",
                },
                cfg,
                {},
            );
            assert.deepEqual(outLow, {});
            assert.equal(store.getConversation("conv-low")?.lastNudgeInvocation, -1);

            // Cross 50K growth with >50K foldable earlier turns + recent tail -> injects valid nested protojson nudge.
            const bigLogWork = "log_analysis_payload ".repeat(3200);
            fs.appendFileSync(
                transcriptPath,
                [
                    JSON.stringify({
                        type: "USER_INPUT",
                        status: "DONE",
                        stepIdx: 2,
                        userInput: { items: [{ text: "Now analyze the large logs." }] },
                    }),
                    JSON.stringify({
                        type: "PLANNER_RESPONSE",
                        status: "DONE",
                        stepIdx: 3,
                        plannerResponse: { response: bigLogWork, model: "gemini-helium-low" },
                    }),
                    JSON.stringify({
                        type: "USER_INPUT",
                        status: "DONE",
                        stepIdx: 4,
                        userInput: { items: [{ text: "Inspect worker metrics." }] },
                    }),
                    JSON.stringify({
                        type: "PLANNER_RESPONSE",
                        status: "DONE",
                        stepIdx: 5,
                        plannerResponse: { response: bigLogWork, model: "gemini-helium-low" },
                    }),
                    JSON.stringify({
                        type: "USER_INPUT",
                        status: "DONE",
                        stepIdx: 6,
                        userInput: { items: [{ text: "Inspect queue depth." }] },
                    }),
                    JSON.stringify({
                        type: "PLANNER_RESPONSE",
                        status: "DONE",
                        stepIdx: 7,
                        plannerResponse: { response: bigLogWork, model: "gemini-helium-low" },
                    }),
                    JSON.stringify({
                        type: "USER_INPUT",
                        status: "DONE",
                        stepIdx: 8,
                        userInput: { items: [{ text: "Inspect cache hit rate." }] },
                    }),
                    JSON.stringify({
                        type: "PLANNER_RESPONSE",
                        status: "DONE",
                        stepIdx: 9,
                        plannerResponse: { response: bigLogWork, model: "gemini-helium-low" },
                    }),
                    JSON.stringify({
                        type: "USER_INPUT",
                        status: "DONE",
                        stepIdx: 10,
                        userInput: { items: [{ text: "Check recent deploys." }] },
                    }),
                    JSON.stringify({
                        type: "PLANNER_RESPONSE",
                        status: "DONE",
                        stepIdx: 11,
                        plannerResponse: { response: "Deploys verified.", model: "gemini-helium-low" },
                    }),
                    JSON.stringify({
                        type: "USER_INPUT",
                        status: "DONE",
                        stepIdx: 12,
                        userInput: { items: [{ text: "Prepare rollout." }] },
                    }),
                    JSON.stringify({
                        type: "PLANNER_RESPONSE",
                        status: "DONE",
                        stepIdx: 13,
                        plannerResponse: {
                            response: "Rollout ready.",
                            usage: { inputTokens: 85_000, outputTokens: 400 },
                            model: "gemini-helium-low",
                        },
                    }),
                ].join("\n") + "\n",
                "utf8",
            );

            const outHigh = handlePreInvocation(
                store,
                {
                    conversationId: "conv-low",
                    rootConversationId: "conv-low",
                    artifactDirectoryPath: artifactDir,
                    invocationNum: 1,
                    modelName: "gemini-helium-low",
                },
                cfg,
                {},
            );
            assert.equal(typeof outHigh.injectSteps?.[0]?.systemMessage?.systemMessage, "string");
            assert.ok(outHigh.injectSteps![0]!.systemMessage!.systemMessage.includes("[bili]"));
            assert.equal("metadata" in outHigh, false);
            assert.equal(store.getConversation("conv-low")?.lastNudgeInvocation, 1);

            store.close();
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    it("populates conv.model and conv.contextWindow from hook stdin modelName", () => {
        const dir = mkTmpDir("bili-agy-modelname-");
        try {
            const dbPath = path.join(dir, "antigravity.db");
            const store = AntigravityStore.open(dbPath);
            const cfg = loadAntigravityConfig({ BILI_AGY_DATA_DIR: dir });

            handleSessionStart(store, {
                conversationId: "conv-m-helium",
                rootConversationId: "conv-m-helium",
                modelName: "gemini-helium-low",
            });
            const c1 = store.getConversation("conv-m-helium");
            assert.equal(c1?.model, "gemini-helium-low");
            assert.equal(c1?.contextWindow, 1_000_000);

            handlePreInvocation(
                store,
                {
                    conversationId: "conv-m-claude",
                    rootConversationId: "conv-m-claude",
                    modelName: "claude-3-7-sonnet",
                },
                cfg,
                {},
            );
            const c2 = store.getConversation("conv-m-claude");
            assert.equal(c2?.model, "claude-3-7-sonnet");
            assert.equal(c2?.contextWindow, 200_000);

            store.close();
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });
});

describe("antigravity engine lineage recall & compress/decompress/search/status", () => {
    it("supports compress, decompress (block + offload + toFile), and cross-generation lineage search", () => {
        const dir = mkTmpDir("bili-agy-eng-");
        try {
            const dbPath = path.join(dir, "antigravity.db");
            const store = AntigravityStore.open(dbPath);
            const cfg = loadAntigravityConfig({ BILI_AGY_DATA_DIR: dir });
            cfg.offload.minTokens = 50;

            // Gen 1 conversation
            const art1 = path.join(dir, "brain", "conv-g1");
            const tr1 = path.join(art1, ".system_generated", "logs", "transcript_full.jsonl");
            writeTranscriptSteps(tr1, [
                { type: "USER_INPUT", status: "DONE", stepIdx: 0, userInput: { items: [{ text: "Fix the ZEBRA_AUTH_TOKEN bug in auth.ts\n" + "context details ".repeat(200) }] } },
                { type: "PLANNER_RESPONSE", status: "DONE", stepIdx: 1, plannerResponse: { response: "Found ZEBRA_AUTH_TOKEN root cause: missing refresh lock.\n" + "analysis details ".repeat(350) } },
                { type: "USER_INPUT", status: "DONE", stepIdx: 2, userInput: { items: [{ text: "Great, now check database pool." }] } },
                { type: "PLANNER_RESPONSE", status: "DONE", stepIdx: 3, plannerResponse: { response: "Database pool looks healthy." } },
                { type: "USER_INPUT", status: "DONE", stepIdx: 4, userInput: { items: [{ text: "Check caching layer." }] } },
                { type: "PLANNER_RESPONSE", status: "DONE", stepIdx: 5, plannerResponse: { response: "Cache TTLs verified." } },
                { type: "USER_INPUT", status: "DONE", stepIdx: 6, userInput: { items: [{ text: "Check metrics exporter.\n" + "recent work item ".repeat(1200) }] } },
                { type: "PLANNER_RESPONSE", status: "DONE", stepIdx: 7, plannerResponse: { response: "Metrics exporter is green.\n" + "recent metrics output ".repeat(1200) } },
                { type: "USER_INPUT", status: "DONE", stepIdx: 8, userInput: { items: [{ text: "Proceed to tests.\n" + "recent test plan ".repeat(1200) }] } },
                { type: "PLANNER_RESPONSE", status: "DONE", stepIdx: 9, plannerResponse: { response: "All tests pass.\n" + "recent test output ".repeat(1200) } },
            ]);
            store.ensureConversation({
                conversationId: "conv-g1",
                rootConversationId: "conv-g1",
                artifactDir: art1,
                transcriptPath: tr1,
            });
            const offRes = handlePostToolUse(
                store,
                {
                    conversationId: "conv-g1",
                    artifactDirectoryPath: art1,
                    toolCall: { name: "run_command" },
                    stepIdx: 10,
                    result: "UNIQUE_OFFLOAD_NEEDLE\n" + "log line\n".repeat(120),
                },
                cfg,
            );
            assert.ok(offRes.overwriteResult);
            const offloadRef = store.listOffloads("conv-g1")[0]!.offloadRef;

            const session1 = syncConversationSession(store, "conv-g1", cfg);
            assert.ok(session1.messages.length >= 4);

            // Compress m00002-m00005 (m00001 is protected first user message in acp-kernel)
            const compRes = executeCompressTool(
                store,
                "conv-g1",
                {
                    content:
                        "m00002–m00005 Auth token fix\n" +
                        "Fixed ZEBRA_AUTH_TOKEN refresh race in auth.ts:42 by adding an exclusive mutex lock around token refresh.",
                },
                cfg,
            );
            assert.equal(compRes.ok, true, compRes.text);
            assert.equal(compRes.blocksCreated, 1, compRes.text);

            // Bind Gen 2 in the same lineage
            const g1Conv = store.getConversation("conv-g1")!;
            const art2 = path.join(dir, "brain", "conv-g2");
            const tr2 = path.join(art2, ".system_generated", "logs", "transcript_full.jsonl");
            writeTranscriptSteps(tr2, [
                { type: "USER_INPUT", status: "DONE", stepIdx: 0, userInput: { items: [{ text: "Continuing in generation 2" }] } },
                { type: "PLANNER_RESPONSE", status: "DONE", stepIdx: 1, plannerResponse: { response: "Ready in gen 2." } },
            ]);
            store.ensureConversation({
                conversationId: "conv-g2",
                rootConversationId: "conv-g2",
                lineageId: g1Conv.lineageId,
                generation: 2,
                parentConversationId: "conv-g1",
                artifactDir: art2,
                transcriptPath: tr2,
            });

            // Search in lineage scope from gen 2 finds gen 1 block & offload
            const searchBlock = executeSearchTool(store, "conv-g2", { query: "ZEBRA_AUTH_TOKEN", scope: "lineage" }, cfg);
            assert.equal(searchBlock.ok, true);
            assert.ok(searchBlock.text.includes("g1:"), `expected g1: ref in:\n${searchBlock.text}`);

            const searchOffload = executeSearchTool(store, "conv-g2", { query: "UNIQUE_OFFLOAD_NEEDLE", scope: "lineage" }, cfg);
            assert.equal(searchOffload.ok, true);
            assert.ok(searchOffload.text.includes(offloadRef), `expected ${offloadRef} in:\n${searchOffload.text}`);

            // Decompress g1:b1 and g1:<offloadRef> from gen 2 + toFile
            const decBlock = executeDecompressTool(store, "conv-g2", { blockId: "g1:b1" }, cfg);
            assert.equal(decBlock.ok, true, decBlock.text);
            assert.ok(decBlock.text.includes("ZEBRA_AUTH_TOKEN"));

            const outFile = path.join(dir, "recalled.txt");
            const decOffload = executeDecompressTool(store, "conv-g2", { ref: `g1:${offloadRef}`, toFile: outFile }, cfg);
            assert.equal(decOffload.ok, true, decOffload.text);
            assert.ok(fs.readFileSync(outFile, "utf8").includes("UNIQUE_OFFLOAD_NEEDLE"));

            // Status report includes lineage telemetry
            const st = executeStatusTool(store, "conv-g2", cfg);
            assert.equal(st.ok, true);
            assert.ok(st.text.includes("gen 2/2"));

            store.close();
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    it("hook-entry recognizes bili-handoff:<hid> on child SessionStart and writes ACK; stays dormant under proxy", () => {
        const dir = mkTmpDir("bili-agy-hook-");
        try {
            const hookScript = path.resolve("dist/antigravity-hook.js");
            if (!fs.existsSync(hookScript)) return; // built by npm run build

            const dbPath = path.join(dir, "antigravity.db");
            const store = AntigravityStore.open(dbPath);
            store.ensureConversation({
                conversationId: "conv-parent",
                rootConversationId: "conv-parent",
                lineageId: "lin-ack-1",
                generation: 1,
            });
            store.acquireHandoffSlot({
                handoffId: "hid-ack-99",
                lineageId: "lin-ack-1",
                generation: 1,
                parentConversationId: "conv-parent",
                leaseExpiresAt: Date.now() + 60_000,
            });
            store.updateHandoffState("hid-ack-99", {
                state: "CHILD_VERIFIED",
                childConversationId: "conv-child",
            });
            store.close();

            // Child SessionStart with seed marker
            const res = spawnSync(
                process.execPath,
                [hookScript, "--event", "SessionStart"],
                {
                    input: JSON.stringify({
                        conversationId: "conv-child",
                        rootConversationId: "conv-child",
                        prompt: "Continuation seed\n<!-- bili-handoff:hid-ack-99 -->",
                    }),
                    env: { PATH: process.env.PATH, HOME: process.env.HOME, BILI_AGY_DATA_DIR: dir },
                    encoding: "utf8",
                },
            );
            assert.equal(res.status, 0, res.stderr);
            const parsedStart = JSON.parse(res.stdout.trim()) as {
                injectSteps?: Array<{ systemMessage?: { systemMessage?: unknown } }>;
                metadata?: unknown;
            };
            assert.equal(typeof parsedStart.injectSteps?.[0]?.systemMessage?.systemMessage, "string", "SessionStart must emit nested protojson injectSteps");
            assert.equal("metadata" in parsedStart, false, "SessionStart must not emit unknown top-level metadata key");

            const verifyStore = AntigravityStore.open(dbPath);
            const h = verifyStore.getHandoffById("hid-ack-99");
            assert.equal(h?.state, "CHILD_ACKED");
            assert.ok(h?.childAckedAt);
            const childConv = verifyStore.getConversation("conv-child");
            assert.equal(childConv?.lineageId, "lin-ack-1");
            assert.equal(childConv?.generation, 2);
            verifyStore.close();

            // Proxy-lane dormancy: BILLION_CONTEXT_PROXY set -> {}
            const dormant = spawnSync(
                process.execPath,
                [hookScript, "--event", "PostToolUse"],
                {
                    input: JSON.stringify({
                        conversationId: "conv-child",
                        toolCall: { name: "run_command" },
                        stepIdx: 1,
                        result: "x".repeat(20_000),
                    }),
                    env: { ...process.env, BILI_AGY_DATA_DIR: dir, BILLION_CONTEXT_PROXY: "http://127.0.0.1:44444" },
                    encoding: "utf8",
                },
            );
            assert.equal(dormant.status, 0);
            assert.deepEqual(JSON.parse(dormant.stdout.trim()), {});
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });
});
