// Entry point for `dist/antigravity-mcp.js` — stdio JSON-RPC 2.0 MCP server
// running the in-repo acp-kernel locally (zero proxy).
// Identifies the calling conversation via params._meta:
//   - antigravity.google/conversation_id
//   - antigravity.google/root_conversation_id
//   - antigravity.google/artifacts_dir

import readline from "node:readline";
import { loadAntigravityConfig, resolveHandoffThresholds } from "./config.js";
import {
    executeCompressTool,
    executeDecompressTool,
    executeSearchTool,
    executeStatusTool,
    syncConversationSession,
} from "./engine.js";
import { renderHandoffSeed } from "./handoff/seed.js";
import { formatHandoffShellCommand, isTopLevelConversation } from "./nudge.js";
import {
    agyLog,
    isProxyLaneActive,
    resolveAgyDbPath,
    resolveBiliPackageVersion,
} from "./paths.js";
import { AntigravityStore, ensureAntigravitySqliteEngine } from "./store.js";
import {
    AGY_META_ARTIFACTS_DIR,
    AGY_META_CONVERSATION_ID,
    AGY_META_ROOT_CONVERSATION_ID,
    type McpCallerIdentity,
} from "./types.js";

const SERVER_VERSION = resolveBiliPackageVersion();
const DEFAULT_PROTOCOL_VERSION = "2025-06-18";

interface JsonRpcRequest {
    jsonrpc?: string;
    id?: string | number | null;
    method?: string;
    params?: Record<string, unknown>;
}

interface JsonRpcResponse {
    jsonrpc: "2.0";
    id: string | number | null;
    result?: unknown;
    error?: { code: number; message: string };
}

export const MCP_TOOLS = [
    {
        name: "compress",
        description:
            "Fold completed conversation ranges into compact summaries stored in the local acp-kernel database. " +
            "Note: Antigravity is a host-additive environment, so compress persists summaries for lineage-wide search and seamless thread handoff seeds rather than rewriting live history in place.",
        inputSchema: {
            type: "object",
            properties: {
                content: {
                    type: "string",
                    description:
                        "One plain string holding all ranges to compress — each block starts with an 'm00001-m00020 topic' header line followed by the summary.",
                },
                conversation_id: {
                    type: "string",
                    description: "Optional conversation id fallback when host _meta is absent.",
                },
            },
            required: ["content"],
        },
    },
    {
        name: "decompress",
        description:
            "Restore a previously compressed block (e.g. 'b1'), message ref ('m00012'), offloaded tool output ('o...'), " +
            "or prior-generation ref ('g1:b1', 'g1:m00012'). Optionally writes the restored content to a file via toFile.",
        annotations: { readOnlyHint: true },
        inputSchema: {
            type: "object",
            properties: {
                blockId: { type: "string", description: "Block ID to restore (e.g. 'b1' or 'g1:b1')." },
                ref: { type: "string", description: "Offload ref ('o...'), block ID ('b1'), or lineage ref ('g1:m00012')." },
                full: { type: "boolean", description: "Restore all the way to original messages." },
                toFile: { type: "string", description: "Write restored content to this path instead of returning inline." },
                conversation: { type: "string", description: "Target conversation id or 'gen:<n>'." },
                conversation_id: { type: "string", description: "Optional caller conversation id fallback." },
            },
        },
    },
    {
        name: "search_context",
        description:
            "Search compressed block summaries, stored messages, and offloaded tool outputs by keyword. " +
            "Set scope='lineage' to search across the entire handoff lineage (parent and ancestor conversations).",
        annotations: { readOnlyHint: true },
        inputSchema: {
            type: "object",
            properties: {
                query: { type: "string", description: "Search query." },
                limit: { type: "number", description: "Max results (default 5, max 20)." },
                scope: {
                    type: "string",
                    enum: ["conversation", "lineage"],
                    description: "Search current conversation or entire handoff lineage.",
                },
                conversation_id: { type: "string", description: "Optional caller conversation id fallback." },
            },
            required: ["query"],
        },
    },
    {
        name: "acp_status",
        description:
            "Show local acp-kernel context usage, compressible ranges, active blocks, offload count, lineage generation, and handoff thresholds.",
        annotations: { readOnlyHint: true },
        inputSchema: {
            type: "object",
            properties: {
                conversation_id: { type: "string", description: "Optional caller conversation id fallback." },
            },
        },
    },
    {
        name: "bili_handoff",
        description:
            "Inspect handoff eligibility, thresholds, journal status, and dry-run continuation seed preview. " +
            "Actual handoff execution runs via the shell command `bili-agy-handoff` (MCP processes do not hold Antigravity LS credentials).",
        annotations: { readOnlyHint: true },
        inputSchema: {
            type: "object",
            properties: {
                previewSeed: { type: "boolean", description: "Include a dry-run preview of the handoff seed." },
                conversation_id: { type: "string", description: "Optional caller conversation id fallback." },
            },
        },
    },
] as const;

export function extractMcpCallerIdentity(params?: Record<string, unknown>, args?: Record<string, unknown>): McpCallerIdentity {
    const meta = params && typeof params._meta === "object" && params._meta !== null
        ? (params._meta as Record<string, unknown>)
        : {};
    const convFromMeta = typeof meta[AGY_META_CONVERSATION_ID] === "string" ? meta[AGY_META_CONVERSATION_ID].trim() : undefined;
    const rootFromMeta = typeof meta[AGY_META_ROOT_CONVERSATION_ID] === "string" ? meta[AGY_META_ROOT_CONVERSATION_ID].trim() : undefined;
    const artFromMeta = typeof meta[AGY_META_ARTIFACTS_DIR] === "string" ? meta[AGY_META_ARTIFACTS_DIR].trim() : undefined;
    const convFromArgs = typeof args?.conversation_id === "string" ? args.conversation_id.trim() : undefined;
    return {
        conversationId: convFromMeta || convFromArgs || undefined,
        rootConversationId: rootFromMeta || undefined,
        artifactsDir: artFromMeta || undefined,
    };
}

function toolSuccess(text: string, outcome: string, extra?: Record<string, unknown>) {
    return {
        content: [{ type: "text", text }],
        structuredContent: { text, outcome, ...(extra ?? {}) },
    };
}

function toolError(text: string, outcome = "error") {
    return {
        isError: true,
        content: [{ type: "text", text }],
        structuredContent: { text, outcome },
    };
}

export function handleMcpRequest(
    req: JsonRpcRequest,
    env: NodeJS.ProcessEnv = process.env,
): JsonRpcResponse | null {
    const id = req.id === undefined ? null : req.id;
    const method = req.method ?? "";

    // Notifications (no id) get no response.
    if (method === "notifications/initialized" || method.startsWith("notifications/")) {
        return null;
    }

    if (method === "initialize") {
        const clientProto = typeof req.params?.protocolVersion === "string"
            ? req.params.protocolVersion
            : DEFAULT_PROTOCOL_VERSION;
        return {
            jsonrpc: "2.0",
            id,
            result: {
                protocolVersion: clientProto,
                capabilities: { tools: {} },
                serverInfo: { name: "billion-context-antigravity", version: SERVER_VERSION },
            },
        };
    }

    if (method === "ping") {
        return { jsonrpc: "2.0", id, result: {} };
    }

    if (method === "tools/list") {
        return { jsonrpc: "2.0", id, result: { tools: MCP_TOOLS } };
    }

    if (method === "tools/call") {
        const params = (req.params ?? {}) as Record<string, unknown>;
        const toolName = typeof params.name === "string" ? params.name : "";
        const args = (params.arguments && typeof params.arguments === "object" && !Array.isArray(params.arguments)
            ? params.arguments
            : {}) as Record<string, unknown>;

        if (isProxyLaneActive(env)) {
            return {
                jsonrpc: "2.0",
                id,
                result: toolSuccess(
                    "Proxy lane is active for this session; Antigravity native plugin is dormant (single-writer).",
                    "dormant",
                ),
            };
        }

        const identity = extractMcpCallerIdentity(params, args);
        if (!identity.conversationId) {
            return {
                jsonrpc: "2.0",
                id,
                result: toolError(
                    `${toolName}: could not identify conversation (missing _meta["${AGY_META_CONVERSATION_ID}"] and conversation_id arg).`,
                ),
            };
        }

        const cfg = loadAntigravityConfig(env);
        let store: AntigravityStore | null = null;
        try {
            store = AntigravityStore.open(resolveAgyDbPath(env));
            store.ensureConversation({
                conversationId: identity.conversationId,
                rootConversationId: identity.rootConversationId || identity.conversationId,
                artifactDir: identity.artifactsDir,
            });

            if (toolName === "compress") {
                const res = executeCompressTool(store, identity.conversationId, args, cfg);
                return {
                    jsonrpc: "2.0",
                    id,
                    result: res.ok
                        ? toolSuccess(res.text, res.outcome, { blocksCreated: res.blocksCreated })
                        : toolError(res.text, res.outcome),
                };
            }

            if (toolName === "decompress") {
                const res = executeDecompressTool(
                    store,
                    identity.conversationId,
                    {
                        blockId: typeof args.blockId === "string" ? args.blockId : undefined,
                        ref: typeof args.ref === "string" ? args.ref : undefined,
                        full: args.full === true,
                        toFile: typeof args.toFile === "string" ? args.toFile : undefined,
                        conversation: typeof args.conversation === "string" ? args.conversation : undefined,
                    },
                    cfg,
                );
                return {
                    jsonrpc: "2.0",
                    id,
                    result: res.ok ? toolSuccess(res.text, res.outcome) : toolError(res.text, res.outcome),
                };
            }

            if (toolName === "search_context") {
                const res = executeSearchTool(
                    store,
                    identity.conversationId,
                    {
                        query: typeof args.query === "string" ? args.query : undefined,
                        limit: typeof args.limit === "number" ? args.limit : undefined,
                        scope: args.scope === "lineage" ? "lineage" : "conversation",
                    },
                    cfg,
                );
                return {
                    jsonrpc: "2.0",
                    id,
                    result: res.ok
                        ? toolSuccess(res.text, res.outcome, { matchCount: res.matchCount })
                        : toolError(res.text, res.outcome),
                };
            }

            if (toolName === "acp_status") {
                const res = executeStatusTool(store, identity.conversationId, cfg);
                return {
                    jsonrpc: "2.0",
                    id,
                    result: toolSuccess(res.text, res.outcome, { conversationId: identity.conversationId }),
                };
            }

            if (toolName === "bili_handoff") {
                const session = syncConversationSession(store, identity.conversationId, cfg, {
                    rootConversationId: identity.rootConversationId || identity.conversationId,
                    artifactDir: identity.artifactsDir,
                });
                const topLevel = isTopLevelConversation(identity);
                const thresholds = resolveHandoffThresholds(session.conversation.contextWindow, cfg.handoff);
                const journal = store.getHandoffByParent(identity.conversationId);
                const handoffShellCmd = formatHandoffShellCommand("manual", env);
                let journalSummary = "none";
                if (journal) {
                    const childSuffix = journal.childConversationId ? `, child=${journal.childConversationId}` : "";
                    journalSummary = `${journal.state} (id=${journal.handoffId}${childSuffix})`;
                }
                const lines = [
                    `Handoff eligibility: ${topLevel && cfg.handoff.mode !== "off" ? "eligible" : "ineligible"} (topLevel=${topLevel}, mode=${cfg.handoff.mode})`,
                    `Lineage: ${session.conversation.lineageId} | Generation: ${session.conversation.generation}`,
                    `Live context: ~${session.tokenCount.toLocaleString()} tokens (prepare=${thresholds.prepare.toLocaleString()}, trigger=${thresholds.trigger.toLocaleString()}, emergency=${thresholds.emergency.toLocaleString()})`,
                    `Journal: ${journalSummary}`,
                    `Execute via shell: ${handoffShellCmd}`,
                ];
                if (args.previewSeed === true) {
                    const preview = renderHandoffSeed({
                        store,
                        session,
                        handoffId: "dry-run-preview",
                        budgetTokens: cfg.handoff.seedBudgetTokens,
                        persistContent: false,
                    });
                    lines.push("", "--- Dry-Run Seed Preview ---", preview.seedText);
                }
                return {
                    jsonrpc: "2.0",
                    id,
                    result: toolSuccess(lines.join("\n"), "plan", {
                        eligible: topLevel && cfg.handoff.mode !== "off",
                        tokenCount: session.tokenCount,
                        triggerTokens: thresholds.trigger,
                    }),
                };
            }

            return { jsonrpc: "2.0", id, result: toolError(`Unknown tool: ${toolName}`) };
        } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            agyLog("error", `MCP tools/call ${toolName} failed: ${msg}`, env);
            return { jsonrpc: "2.0", id, result: toolError(`${toolName} failed: ${msg}`) };
        } finally {
            try { store?.close(); } catch {}
        }
    }

    return {
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: `Method not found: ${method}` },
    };
}

function isMainModule(): boolean {
    const invoked = process.argv[1];
    if (!invoked) return false;
    return invoked.endsWith("antigravity-mcp.js") || invoked.endsWith("mcp-entry.ts");
}

if (isMainModule()) {
    const sqliteReady = ensureAntigravitySqliteEngine(process.env);
    let queue: Promise<void> = sqliteReady;
    const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
    rl.on("line", (line) => {
        queue = queue.then(() => {
            const trimmed = line.trim();
            if (!trimmed) return;
            let req: JsonRpcRequest;
            try {
                req = JSON.parse(trimmed) as JsonRpcRequest;
            } catch {
                process.stdout.write(
                    JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }) + "\n",
                );
                return;
            }
            const resp = handleMcpRequest(req, process.env);
            if (resp) {
                process.stdout.write(JSON.stringify(resp) + "\n");
            }
        });
    });
}
