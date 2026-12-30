import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AntigravityStore } from "../src/antigravity/store.js";
import { loadAntigravityConfig } from "../src/antigravity/config.js";
import {
    computeAnchoredTokenCount,
    mapStepsToCoreMessages,
    parseTranscriptLine,
    readTranscriptIncremental,
} from "../src/antigravity/transcript.js";
import {
    handlePostToolUse,
    isProtectedOrOwnTool,
    renderOffloadStub,
    resolveStepOutputFile,
} from "../src/antigravity/offload.js";
import { isProxyLaneActive, resolveAgyDbPath } from "../src/antigravity/paths.js";

function mkTmpDir(prefix: string): string {
    return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe("antigravity transcript ingestion", () => {
    it("parses protojson lines, skips RUNNING rows, and advances byte cursor incrementally", () => {
        const dir = mkTmpDir("bili-agy-tr-");
        try {
            const transcriptPath = path.join(dir, "transcript_full.jsonl");

            const line1 = JSON.stringify({
                type: "USER_INPUT",
                status: "DONE",
                stepIdx: 0,
                userInput: { items: [{ text: "Hello Antigravity" }] },
            });
            const line2 = JSON.stringify({
                type: "PLANNER_RESPONSE",
                status: "DONE",
                stepIdx: 1,
                plannerResponse: {
                    response: "Running a command.",
                    toolCalls: [{ name: "run_command", argumentsJson: '{"CommandLine":"ls"}' }],
                    usage: { inputTokens: 12000, outputTokens: 250, cachedTokens: 8000 },
                    model: "gemini-2.5-pro",
                },
            });
            const line3Running = JSON.stringify({
                type: "GENERIC",
                status: "RUNNING",
                stepIdx: 2,
                toolResult: "partial...",
            });

            fs.writeFileSync(transcriptPath, `${line1}\n${line2}\n${line3Running}\n`, "utf8");

            const first = readTranscriptIncremental(transcriptPath, 0, -1);
            assert.equal(first.steps.length, 2, "must stop before RUNNING row");
            assert.equal(first.stoppedAtRunning, true);
            assert.equal(first.steps[1]?.inputTokens, 12000);
            assert.equal(first.steps[1]?.cacheReadTokens, 8000);
            assert.equal(first.steps[1]?.model, "gemini-2.5-pro");

            // Now mark line3 DONE and add a partial trailing line without newline
            const line3Done = JSON.stringify({
                type: "GENERIC",
                status: "DONE",
                stepIdx: 2,
                toolResult: "file1.ts\nfile2.ts",
            });
            fs.writeFileSync(transcriptPath, `${line1}\n${line2}\n${line3Done}\n{"type":"USER_IN`, "utf8");

            const second = readTranscriptIncremental(transcriptPath, first.nextByteOffset, first.lastStepIdx);
            assert.equal(second.steps.length, 1, "must read newly DONE row and stop before incomplete trailing line");
            assert.equal(second.steps[0]?.stepIdx, 2);
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    it("pairs tool calls and tool results positionally with deterministic agy:<conv>:<step>:<k> ids", () => {
        const steps = [
            parseTranscriptLine(
                JSON.stringify({
                    type: "USER_INPUT",
                    status: "DONE",
                    stepIdx: 0,
                    userInput: { items: [{ text: "Inspect two files" }] },
                }),
                0,
            )!,
            parseTranscriptLine(
                JSON.stringify({
                    type: "PLANNER_RESPONSE",
                    status: "DONE",
                    stepIdx: 1,
                    plannerResponse: {
                        response: "Reading both.",
                        toolCalls: [
                            { name: "read_file", argumentsJson: '{"Path":"a.ts"}' },
                            { name: "read_file", argumentsJson: '{"Path":"b.ts"}' },
                        ],
                    },
                }),
                1,
            )!,
            parseTranscriptLine(
                JSON.stringify({
                    type: "GENERIC",
                    status: "DONE",
                    stepIdx: 2,
                    toolResult: "contents of a.ts",
                }),
                2,
            )!,
            parseTranscriptLine(
                JSON.stringify({
                    type: "GENERIC",
                    status: "DONE",
                    stepIdx: 3,
                    toolResult: "contents of b.ts",
                }),
                3,
            )!,
        ];

        const mapped = mapStepsToCoreMessages("conv-pair", steps, [], new Map());
        const toolResults = mapped.newMessages.filter((m) => m.contentType === "tool-result");
        assert.equal(toolResults.length, 2);
        assert.equal(toolResults[0]?.toolCallId, "agy:conv-pair:1:0");
        assert.equal(toolResults[1]?.toolCallId, "agy:conv-pair:1:1");

        const anchored = computeAnchoredTokenCount(mapped.newMessages, 45000, 2, 0);
        assert.equal(anchored.source, "usage");
        assert.ok(anchored.tokenCount >= 45000);
    });
});

describe("antigravity PostToolUse offloading", () => {
    it("offloads large non-protected tool outputs, prefers steps/<n>/output.txt, is idempotent, and skips protected/own tools", () => {
        const dir = mkTmpDir("bili-agy-offload-");
        try {
            const dbPath = path.join(dir, "state.db");
            const store = AntigravityStore.open(dbPath);
            const cfg = loadAntigravityConfig({ BILI_AGY_DATA_DIR: dir });
            cfg.offload.minTokens = 100; // low threshold for fast test

            assert.equal(isProtectedOrOwnTool({ name: "compress" }), true);
            assert.equal(isProtectedOrOwnTool({ name: "mcp_bili_decompress" }), true);
            assert.equal(isProtectedOrOwnTool({ name: "bili_handoff" }), true);
            assert.equal(isProtectedOrOwnTool({ name: "run_command" }), false);

            // Below threshold -> no-op
            const smallRes = handlePostToolUse(
                store,
                {
                    conversationId: "conv-o1",
                    toolCall: { name: "run_command" },
                    stepIdx: 3,
                    result: "tiny output",
                },
                cfg,
            );
            assert.deepEqual(smallRes, {});

            // Own tool with huge output -> no-op
            const ownRes = handlePostToolUse(
                store,
                {
                    conversationId: "conv-o1",
                    toolCall: { name: "decompress" },
                    stepIdx: 4,
                    result: "x".repeat(10000),
                },
                cfg,
            );
            assert.deepEqual(ownRes, {});

            // Large output with steps/<n>/output.txt present -> prefers output.txt
            const artifactDir = path.join(dir, "brain", "conv-o1");
            const stepDir = path.join(artifactDir, ".system_generated", "steps", "5");
            fs.mkdirSync(stepDir, { recursive: true });
            const outputTxtPath = path.join(stepDir, "output.txt");
            const hugeDiskBody = Array.from({ length: 200 }, (_, i) => `line-${i}: ${"payload".repeat(10)}`).join("\n");
            fs.writeFileSync(outputTxtPath, hugeDiskBody, "utf8");

            assert.equal(
                resolveStepOutputFile({
                    conversationId: "conv-o1",
                    artifactDirectoryPath: artifactDir,
                    stepIdx: 5,
                }),
                outputTxtPath,
            );

            const offRes1 = handlePostToolUse(
                store,
                {
                    conversationId: "conv-o1",
                    artifactDirectoryPath: artifactDir,
                    toolCall: { name: "run_command" },
                    stepIdx: 5,
                    result: "truncated preview only",
                },
                cfg,
            );
            assert.ok(offRes1.overwriteResult, "expected overwriteResult stub");
            assert.ok(offRes1.overwriteResult!.includes("bili offload"));
            assert.ok(offRes1.overwriteResult!.includes("line-0:"));
            assert.ok(offRes1.overwriteResult!.includes("line-199:"));

            // Idempotent on repeat call for same (conversationId, stepIdx)
            const offRes2 = handlePostToolUse(
                store,
                {
                    conversationId: "conv-o1",
                    artifactDirectoryPath: artifactDir,
                    toolCall: { name: "run_command" },
                    stepIdx: 5,
                    result: "truncated preview only",
                },
                cfg,
            );
            assert.equal(offRes2.overwriteResult, offRes1.overwriteResult);
            assert.equal(store.listOffloads("conv-o1").length, 1);

            // Deterministic stub rendering
            const stub = renderOffloadStub({
                offloadRef: "o00001",
                toolName: "run_command",
                originalText: "head line\n" + "middle\n".repeat(100) + "tail line",
                originalTokens: 3000,
                headLines: 2,
                tailLines: 2,
            });
            assert.ok(stub.includes("o00001"));
            assert.ok(stub.includes("head line"));
            assert.ok(stub.includes("tail line"));

            store.close();
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    it("detects proxy-lane dormancy when BILLION_CONTEXT_PROXY or launcher marker is set", () => {
        assert.equal(isProxyLaneActive({}), false);
        assert.equal(isProxyLaneActive({ BILLION_CONTEXT_PROXY: "http://127.0.0.1:41234" }), true);
        assert.equal(isProxyLaneActive({ BILI_LAUNCHER_LANE: "antigravity" }), true);
        assert.equal(isProxyLaneActive({ CLOUD_CODE_URL: "http://127.0.0.1:41234/bili/https://daily-cloudcode-pa.googleapis.com" }), true);
    });

    it("resolves identical shared SQLite DB path across hooks (with PLUGIN_DATA) and MCP/handoff (without PLUGIN_DATA)", () => {
        const fakeHome = "/tmp/bili-test-home";
        const hookEnv = { HOME: fakeHome, PLUGIN_DATA: "/tmp/hook-only-plugin-data" };
        const mcpEnv = { HOME: fakeHome };
        const expectedDefault = path.join(fakeHome, ".config", "billion-context", "antigravity", "antigravity.db");
        assert.equal(resolveAgyDbPath(hookEnv), expectedDefault);
        assert.equal(resolveAgyDbPath(mcpEnv), expectedDefault);
        assert.equal(resolveAgyDbPath(hookEnv), resolveAgyDbPath(mcpEnv));

        const xdgHook = { HOME: fakeHome, XDG_CONFIG_HOME: "/tmp/xdg-cfg", PLUGIN_DATA: "/tmp/hook-only-plugin-data" };
        const xdgMcp = { HOME: fakeHome, XDG_CONFIG_HOME: "/tmp/xdg-cfg" };
        assert.equal(resolveAgyDbPath(xdgHook), "/tmp/xdg-cfg/billion-context/antigravity/antigravity.db");
        assert.equal(resolveAgyDbPath(xdgHook), resolveAgyDbPath(xdgMcp));

        const explicitEnv = { HOME: fakeHome, BILI_AGY_DATA_DIR: "/tmp/explicit-dir", PLUGIN_DATA: "/tmp/hook-only-plugin-data" };
        assert.equal(resolveAgyDbPath(explicitEnv), "/tmp/explicit-dir/antigravity.db");
    });
});
