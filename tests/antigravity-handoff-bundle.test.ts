import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { AntigravityStore } from "../src/antigravity/store.js";
import { loadAntigravityConfig } from "../src/antigravity/config.js";
import { executeHandoff } from "../src/antigravity/handoff/cli.js";
import { runArchiver } from "../src/antigravity/handoff/archiver.js";
import { ConversationServiceClient } from "../src/antigravity/handoff/conversation-service.js";
import { resolveSurfaceHandoffPolicy } from "../src/antigravity/handoff/journal.js";
import { generateAntigravityPluginBundle } from "../src/antigravity/plugin-bundle.js";
import {
    installAntigravityPlugin,
    inspectAntigravityPluginStatus,
    removeAntigravityPlugin,
} from "../src/antigravity/install.js";
import { resolveBiliPackageVersion } from "../src/antigravity/paths.js";

function mkTmpDir(prefix: string): string {
    return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

interface FakeConversation {
    id: string;
    title: string;
    parentConversationId?: string;
    model?: string;
    archived: boolean;
    tags: string[];
    prompt?: string;
}

interface FakeLsServer {
    address: string;
    csrfToken: string;
    conversations: Map<string, FakeConversation>;
    createCalls: number;
    updateCalls: number;
    close: () => Promise<void>;
}

async function startFakeLs(opts: {
    rejectModel?: string;
    return404?: boolean;
    parentConv?: Partial<FakeConversation>;
} = {}): Promise<FakeLsServer> {
    const csrfToken = "test-csrf-token-1234";
    const conversations = new Map<string, FakeConversation>();
    const parentId = opts.parentConv?.id ?? "parent-conv-1";
    conversations.set(parentId, {
        id: parentId,
        title: opts.parentConv?.title ?? "Main task",
        parentConversationId: opts.parentConv?.parentConversationId,
        model: opts.parentConv?.model ?? "gemini-2.5-pro",
        archived: false,
        tags: opts.parentConv?.tags ?? [],
    });

    let seq = 1;
    const state = { createCalls: 0, updateCalls: 0 };

    const server = http.createServer((req, res) => {
        if (req.headers["x-antigravity-csrf-token"] !== csrfToken) {
            res.writeHead(403, { "content-type": "application/json" });
            res.end(JSON.stringify({ code: "permission_denied", message: "bad csrf" }));
            return;
        }
        const chunks: Buffer[] = [];
        req.on("data", (c) => chunks.push(c));
        req.on("end", () => {
            if (opts.return404) {
                res.writeHead(404, { "content-type": "application/json" });
                res.end(JSON.stringify({ code: "not_found", message: "not found" }));
                return;
            }
            const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as Record<string, unknown>;
            const url = req.url ?? "";

            if (url.endsWith("/GetConversation")) {
                const id = String(body.conversationId ?? "");
                const conv = conversations.get(id);
                if (!conv) {
                    res.writeHead(404, { "content-type": "application/json" });
                    res.end(JSON.stringify({ code: "not_found", message: `missing ${id}` }));
                    return;
                }
                res.writeHead(200, { "content-type": "application/json" });
                res.end(JSON.stringify({
                    id: conv.id,
                    metadata: {
                        rootConversationId: conv.parentConversationId ? "root-conv-0" : conv.id,
                        parentConversationId: conv.parentConversationId ?? "",
                        model: conv.model ?? "",
                        tags: conv.tags,
                    },
                    annotations: { title: conv.title, archived: conv.archived, tags: conv.tags },
                    state: { runState: conv.archived ? "RUN_STATE_IDLE" : "RUN_STATE_RUNNING" },
                }));
                return;
            }

            if (url.endsWith("/ListConversations")) {
                res.writeHead(200, { "content-type": "application/json" });
                res.end(JSON.stringify({
                    conversations: [...conversations.values()].map((c) => ({
                        id: c.id,
                        metadata: {
                            rootConversationId: c.parentConversationId ? "root-conv-0" : c.id,
                            parentConversationId: c.parentConversationId ?? "",
                            model: c.model ?? "",
                            tags: c.tags,
                        },
                        annotations: { title: c.title, archived: c.archived, tags: c.tags },
                        state: { runState: c.archived ? "RUN_STATE_IDLE" : "RUN_STATE_RUNNING" },
                    })),
                }));
                return;
            }

            if (url.endsWith("/CreateConversation")) {
                state.createCalls++;
                const requestedModel = typeof body.model === "string" ? body.model : undefined;
                if (opts.rejectModel && requestedModel === opts.rejectModel) {
                    res.writeHead(400, { "content-type": "application/json" });
                    res.end(JSON.stringify({ code: "invalid_argument", message: `model ${requestedModel} not available` }));
                    return;
                }
                const newId = `child-conv-${seq++}`;
                const annotations = (body.annotations as { tags?: string[] } | undefined) ?? {};
                const initialTags = Array.isArray(annotations.tags)
                    ? [...annotations.tags]
                    : Array.isArray(body.tags)
                        ? [...(body.tags as string[])]
                        : [];
                const promptText =
                    typeof body.prompt === "string"
                        ? body.prompt
                        : Array.isArray(body.prompt)
                            ? body.prompt.map((p: { text?: string }) => p?.text ?? "").join("\n")
                            : undefined;
                conversations.set(newId, {
                    id: newId,
                    title: String(body.title ?? "Continuation"),
                    model: requestedModel || "default-server-model",
                    archived: false,
                    tags: initialTags,
                    prompt: promptText,
                });
                res.writeHead(200, { "content-type": "application/json" });
                res.end(JSON.stringify({
                    conversation: {
                        id: newId,
                        metadata: {
                            rootConversationId: newId,
                            tags: initialTags,
                        },
                        annotations: { title: String(body.title ?? "Continuation") },
                        state: { runState: "RUN_STATE_RUNNING" },
                    },
                }));
                return;
            }

            if (url.endsWith("/UpdateConversation")) {
                state.updateCalls++;
                const id = String(body.conversationId ?? "");
                const conv = conversations.get(id);
                if (!conv) {
                    res.writeHead(404, { "content-type": "application/json" });
                    res.end(JSON.stringify({ code: "not_found" }));
                    return;
                }
                const ann = (body.annotations as { archived?: boolean; tags?: string[] } | undefined) ?? {};
                if (typeof ann.archived === "boolean") conv.archived = ann.archived;
                if (Array.isArray(ann.tags)) conv.tags = [...ann.tags];
                res.writeHead(200, { "content-type": "application/json" });
                res.end(JSON.stringify({
                    id: conv.id,
                    metadata: { tags: conv.tags },
                    annotations: { title: conv.title, archived: conv.archived, tags: conv.tags },
                    state: { runState: conv.archived ? "RUN_STATE_CANCELLING" : "RUN_STATE_RUNNING" },
                }));
                return;
            }

            res.writeHead(404);
            res.end();
        });
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");

    return {
        address: `http://127.0.0.1:${addr.port}`,
        csrfToken,
        conversations,
        get createCalls() { return state.createCalls; },
        get updateCalls() { return state.updateCalls; },
        close: () => new Promise<void>((resolve) => server.close(() => resolve())),
    };
}

describe("antigravity handoff (fake LS integration)", () => {
    it("executes full auto-handoff with model fallback, idempotent double-run, and archiver ACK wait", async () => {
        const dir = mkTmpDir("bili-agy-ho-");
        const fakeLs = await startFakeLs({
            rejectModel: "gemini-2.5-pro",
            parentConv: { id: "parent-conv-1", model: "gemini-2.5-pro" },
        });
        try {
            const dbPath = path.join(dir, "antigravity.db");
            const store = AntigravityStore.open(dbPath);
            store.ensureConversation({
                conversationId: "parent-conv-1",
                rootConversationId: "parent-conv-1",
                model: "gemini-2.5-pro",
            });
            store.close();

            const env = {
                BILI_AGY_DATA_DIR: dir,
                ANTIGRAVITY_CONVERSATION_ID: "parent-conv-1",
                ANTIGRAVITY_ROOT_CONVERSATION_ID: "parent-conv-1",
                ANTIGRAVITY_LS_ADDRESS: fakeLs.address,
                ANTIGRAVITY_CSRF_TOKEN: fakeLs.csrfToken,
                BILI_AGY_HANDOFF_ACK_TIMEOUT_MS: "5000",
            };

            let capturedAckTimeoutMs: number | undefined;
            const res1 = await executeHandoff({
                reason: "auto-handoff test",
                env,
                spawnArchiver: (args) => {
                    capturedAckTimeoutMs = args.ackTimeoutMs;
                },
            });
            assert.equal(res1.ok, true, JSON.stringify(res1));
            assert.equal(capturedAckTimeoutMs, 5000, "BILI_AGY_HANDOFF_ACK_TIMEOUT_MS must propagate to archiver");
            assert.equal(res1.mode, "auto");
            assert.ok(res1.childConversationId);
            assert.equal(fakeLs.createCalls, 2, "first attempt rejected model, second succeeded with server default");

            const childConv = fakeLs.conversations.get(res1.childConversationId!)!;
            assert.equal(childConv.model, "default-server-model");
            assert.ok(childConv.tags.some((t) => t.startsWith("bili:hid:")));
            assert.ok(childConv.prompt?.includes(`bili-handoff:${res1.handoffId}`));

            // Double-run is idempotent: returns same child without creating another
            const res2 = await executeHandoff({ reason: "double-run", env, spawnArchiver: () => {} });
            assert.equal(res2.ok, true);
            assert.equal(res2.childConversationId, res1.childConversationId);
            assert.equal(fakeLs.createCalls, 2, "must not create a duplicate child");

            // Simulate child SessionStart ACK, then run archiver
            const store2 = AntigravityStore.open(dbPath);
            store2.recordChildAck(res1.handoffId!, res1.childConversationId!);
            store2.close();

            const client = new ConversationServiceClient({
                address: fakeLs.address,
                csrfToken: fakeLs.csrfToken,
            });
            const archRes = await runArchiver({
                dbPath,
                client,
                handoffId: res1.handoffId!,
                parentConversationId: "parent-conv-1",
                ackTimeoutMs: 2000,
                pollIntervalMs: 50,
            });
            assert.equal(archRes.ok, true);
            assert.equal(archRes.state, "COMPLETE");
            assert.equal(fakeLs.conversations.get("parent-conv-1")?.archived, true);
            assert.ok(fakeLs.conversations.get("parent-conv-1")?.tags.includes("bili:handed-off"));
            const archStore = AntigravityStore.open(dbPath);
            assert.equal(archStore.getHandoffById(res1.handoffId!)?.state, "COMPLETE");
            archStore.close();
        } finally {
            await fakeLs.close();
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    it("guards subagents (root != self or non-empty parentConversationId) and degrades cleanly on 404 or ACK timeout", async () => {
        const dir = mkTmpDir("bili-agy-ho-guard-");
        const fake404 = await startFakeLs({ return404: true });
        const fakeSub = await startFakeLs({
            parentConv: { id: "sub-conv-1", parentConversationId: "root-conv-0" },
        });
        try {
            // 1. Subagent root != self
            const subRes1 = await executeHandoff({
                reason: "subagent-root-mismatch",
                env: {
                    BILI_AGY_DATA_DIR: dir,
                    ANTIGRAVITY_CONVERSATION_ID: "sub-conv-1",
                    ANTIGRAVITY_ROOT_CONVERSATION_ID: "root-conv-0",
                    ANTIGRAVITY_LS_ADDRESS: fakeSub.address,
                    ANTIGRAVITY_CSRF_TOKEN: fakeSub.csrfToken,
                },
            });
            assert.equal(subRes1.ok, false);
            assert.equal(subRes1.mode, "ineligible");

            // 2. Subagent with non-empty parentConversationId on server
            const subRes2 = await executeHandoff({
                reason: "subagent-parent-id",
                env: {
                    BILI_AGY_DATA_DIR: dir,
                    ANTIGRAVITY_CONVERSATION_ID: "sub-conv-1",
                    ANTIGRAVITY_ROOT_CONVERSATION_ID: "sub-conv-1",
                    ANTIGRAVITY_LS_ADDRESS: fakeSub.address,
                    ANTIGRAVITY_CSRF_TOKEN: fakeSub.csrfToken,
                },
            });
            assert.equal(subRes2.ok, false);
            assert.equal(subRes2.mode, "ineligible");

            // 3. agy acp 404 surface -> degrades to manual seed without archiving parent
            const res404 = await executeHandoff({
                reason: "ls-404",
                env: {
                    BILI_AGY_DATA_DIR: dir,
                    ANTIGRAVITY_CONVERSATION_ID: "parent-conv-1",
                    ANTIGRAVITY_ROOT_CONVERSATION_ID: "parent-conv-1",
                    ANTIGRAVITY_LS_ADDRESS: fake404.address,
                    ANTIGRAVITY_CSRF_TOKEN: fake404.csrfToken,
                },
            });
            assert.equal(res404.ok, true);
            assert.equal(res404.mode, "manual");
            assert.ok(res404.manualSeedPath && fs.existsSync(res404.manualSeedPath));

            // 4. Headless -p surface policy check (D8)
            const cfgDefault = loadAntigravityConfig({});
            assert.equal(
                resolveSurfaceHandoffPolicy({
                    mode: cfgDefault.handoff.mode,
                    conversationServiceAvailable: true,
                    env: { AGY_HEADLESS: "1" },
                }).policy,
                "manual",
            );
            const cfgHeadless = loadAntigravityConfig({ BILI_AGY_HANDOFF_MODE: "auto-headless" });
            assert.equal(
                resolveSurfaceHandoffPolicy({
                    mode: cfgHeadless.handoff.mode,
                    conversationServiceAvailable: true,
                    env: { AGY_HEADLESS: "1" },
                }).policy,
                "auto",
            );

            // 4b. Persistent `agy server` daemon detection via cli-server.json
            const daemonInfoPath = path.join(dir, "cli-server.json");
            fs.writeFileSync(
                daemonInfoPath,
                JSON.stringify({ pid: process.pid, port: 43210, mode: "local" }),
                "utf8",
            );
            const liveDaemonPolicy = resolveSurfaceHandoffPolicy({
                mode: "auto",
                conversationServiceAvailable: true,
                daemonInfoPath,
                env: {
                    ANTIGRAVITY_LS_VERSION: "cli-1.6.6",
                    ANTIGRAVITY_LS_ADDRESS: "http://127.0.0.1:43210",
                },
            });
            assert.equal(liveDaemonPolicy.policy, "auto");
            assert.ok(liveDaemonPolicy.reason.includes("shared agy server"));

            const wrongPortPolicy = resolveSurfaceHandoffPolicy({
                mode: "auto",
                conversationServiceAvailable: true,
                daemonInfoPath,
                env: {
                    ANTIGRAVITY_LS_VERSION: "cli-1.6.6",
                    ANTIGRAVITY_LS_ADDRESS: "http://127.0.0.1:49999",
                },
            });
            assert.equal(wrongPortPolicy.policy, "manual");

            const deadDaemonPath = path.join(dir, "cli-server-dead.json");
            fs.writeFileSync(
                deadDaemonPath,
                JSON.stringify({ pid: 99999999, port: 43210, mode: "local" }),
                "utf8",
            );
            const deadPidPolicy = resolveSurfaceHandoffPolicy({
                mode: "auto",
                conversationServiceAvailable: true,
                daemonInfoPath: deadDaemonPath,
                env: {
                    ANTIGRAVITY_LS_VERSION: "cli-1.6.6",
                    ANTIGRAVITY_LS_ADDRESS: "http://127.0.0.1:43210",
                },
            });
            assert.equal(deadPidPolicy.policy, "manual");

            // 5. Archiver timeout -> FAILED_SAFE, NEVER archives parent
            const fakeTimeout = await startFakeLs({ parentConv: { id: "parent-to-1" } });
            try {
                const dbPath = path.join(dir, "timeout.db");
                const st = AntigravityStore.open(dbPath);
                st.ensureConversation({ conversationId: "parent-to-1", rootConversationId: "parent-to-1" });
                st.acquireHandoffSlot({
                    handoffId: "hid-timeout-1",
                    lineageId: st.getConversation("parent-to-1")!.lineageId,
                    generation: 1,
                    parentConversationId: "parent-to-1",
                    leaseExpiresAt: Date.now() + 60_000,
                });
                st.updateHandoffState("hid-timeout-1", { state: "CHILD_VERIFIED", childConversationId: "child-never-acked" });

                const client = new ConversationServiceClient({
                    address: fakeTimeout.address,
                    csrfToken: fakeTimeout.csrfToken,
                });
                const arch = await runArchiver({
                    dbPath,
                    client,
                    handoffId: "hid-timeout-1",
                    parentConversationId: "parent-to-1",
                    ackTimeoutMs: 150,
                    pollIntervalMs: 30,
                });
                assert.equal(arch.ok, false);
                assert.equal(arch.state, "FAILED_SAFE");
                assert.equal(st.getHandoffById("hid-timeout-1")?.state, "FAILED_SAFE");
                assert.equal(fakeTimeout.conversations.get("parent-to-1")?.archived, false, "parent must NEVER be archived on ACK timeout");
                st.close();
            } finally {
                await fakeTimeout.close();
            }
        } finally {
            await fake404.close();
            await fakeSub.close();
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });
});

describe("antigravity stdio MCP server & plugin bundle validation", () => {
    it("serves stdio JSON-RPC initialize, tools/list (readOnlyHint), tools/call (_meta + structuredContent), and proxy dormancy", async () => {
        const mcpScript = path.resolve("dist/antigravity-mcp.js");
        if (!fs.existsSync(mcpScript)) return;

        const dir = mkTmpDir("bili-agy-mcp-");
        try {
            const child = spawn(process.execPath, [mcpScript], {
                env: {
                    PATH: process.env.PATH,
                    HOME: process.env.HOME,
                    BILI_AGY_DATA_DIR: dir,
                },
                stdio: ["pipe", "pipe", "pipe"],
            });

            const responses: Array<Record<string, unknown>> = [];
            let buf = "";
            child.stdout.on("data", (chunk: Buffer) => {
                buf += chunk.toString("utf8");
                let idx: number;
                while ((idx = buf.indexOf("\n")) !== -1) {
                    const line = buf.slice(0, idx).trim();
                    buf = buf.slice(idx + 1);
                    if (line) responses.push(JSON.parse(line) as Record<string, unknown>);
                }
            });

            const send = (msg: Record<string, unknown>) => {
                child.stdin.write(JSON.stringify(msg) + "\n");
            };

            send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "test", version: "1.0" } } });
            send({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
            send({
                jsonrpc: "2.0",
                id: 3,
                method: "tools/call",
                params: {
                    name: "acp_status",
                    arguments: {},
                    _meta: {
                        "antigravity.google/conversation_id": "mcp-conv-1",
                        "antigravity.google/root_conversation_id": "mcp-conv-1",
                    },
                },
            });
            child.stdin.end();

            await new Promise<void>((resolve) => child.on("close", () => resolve()));

            assert.equal(responses.length, 3);
            const toolsRes = responses[1]?.result as { tools: Array<{ name: string; annotations?: { readOnlyHint?: boolean } }> };
            const names = toolsRes.tools.map((t) => t.name);
            assert.deepEqual(names, ["compress", "decompress", "search_context", "acp_status", "bili_handoff"]);
            assert.equal(toolsRes.tools.find((t) => t.name === "decompress")?.annotations?.readOnlyHint, true);
            assert.equal(toolsRes.tools.find((t) => t.name === "search_context")?.annotations?.readOnlyHint, true);
            assert.equal(toolsRes.tools.find((t) => t.name === "acp_status")?.annotations?.readOnlyHint, true);

            const statusCall = responses[2]?.result as { content: Array<{ type: string; text: string }>; structuredContent?: Record<string, unknown> };
            assert.equal(statusCall.content[0]?.type, "text");
            assert.ok(statusCall.structuredContent);
            assert.equal(statusCall.structuredContent?.conversationId, "mcp-conv-1");
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    it("generates a valid plugin bundle (no PreToolUse, matching version, executable shim), passes agy plugin validate --strict if installed, and installs/uninstalls cleanly in isolated HOME", () => {
        const dir = mkTmpDir("bili-agy-bundle-");
        try {
            const bundleDir = path.join(dir, "bundle");
            const res = generateAntigravityPluginBundle({ targetDir: bundleDir });
            assert.equal(res.version, resolveBiliPackageVersion());

            const manifest = JSON.parse(fs.readFileSync(path.join(bundleDir, "plugin.json"), "utf8")) as Record<string, unknown>;
            assert.equal(manifest.name, "billion-context");
            assert.equal(manifest.version, res.version);

            const hooksDoc = JSON.parse(fs.readFileSync(path.join(bundleDir, "hooks.json"), "utf8")) as Record<string, unknown>;
            const hooks = (hooksDoc["billion-context"] ?? hooksDoc.hooks ?? hooksDoc) as Record<string, unknown>;
            assert.ok(hooks.SessionStart);
            assert.ok(hooks.PreInvocation);
            assert.ok(hooks.PostToolUse);
            assert.ok(hooks.Stop);
            assert.equal(hooks.PreToolUse, undefined, "hooks.json must NOT register PreToolUse");

            const mcpCfg = JSON.parse(fs.readFileSync(path.join(bundleDir, "mcp_config.json"), "utf8")) as {
                mcpServers: { bili: { tools: Record<string, { eager?: boolean }> } };
            };
            assert.equal(mcpCfg.mcpServers.bili.tools.compress.eager, true);
            assert.equal(mcpCfg.mcpServers.bili.tools.bili_handoff.eager, true);

            const shimStat = fs.statSync(path.join(bundleDir, "bin", "bili-agy-handoff"));
            assert.ok((shimStat.mode & 0o111) !== 0, "bin/bili-agy-handoff must be executable");
            assert.ok(fs.existsSync(path.join(bundleDir, "rules", "AGENTS.md")));
            assert.ok(fs.existsSync(path.join(bundleDir, "skills", "bili-context", "SKILL.md")));
            assert.ok(fs.existsSync(path.join(bundleDir, "assets", "logo.svg")));

            // Run `agy plugin validate --strict` if agy is installed
            const agyCheck = spawnSync("agy", ["plugin", "validate", "--strict", bundleDir], { encoding: "utf8" });
            if (!agyCheck.error) {
                assert.equal(agyCheck.status, 0, `agy plugin validate --strict failed:\n${agyCheck.stdout}\n${agyCheck.stderr}`);
            }

            // Isolated HOME install -> status -> remove (never mutates real ~/.gemini/config)
            const fakeHome = path.join(dir, "fake-home");
            fs.mkdirSync(fakeHome, { recursive: true });
            const isoEnv = { HOME: fakeHome };

            const installed = installAntigravityPlugin({ env: isoEnv, skipValidate: true });
            assert.ok(fs.existsSync(path.join(installed.pluginDir, "plugin.json")));

            const st1 = inspectAntigravityPluginStatus({ env: isoEnv });
            assert.equal(st1.installed, true);
            assert.equal(st1.enabledInConfig, true);
            assert.equal(st1.installedVersion, res.version);

            const removed = removeAntigravityPlugin({ env: isoEnv });
            assert.equal(removed.removed, true);
            const st2 = inspectAntigravityPluginStatus({ env: isoEnv });
            assert.equal(st2.installed, false);
            assert.equal(st2.enabledInConfig, false);
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });
});
