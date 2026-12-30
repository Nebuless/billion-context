// Entry point for `dist/antigravity-handoff.js` (`bili-agy-handoff`).
// Executed by the agent inside `run_command` (which carries ANTIGRAVITY_LS_ADDRESS
// and ANTIGRAVITY_CSRF_TOKEN — F8). Also serves as the detached `--archive-worker`
// process spawned with `detached: true, stdio: "ignore"` + `.unref()`.

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadAntigravityConfig } from "../config.js";
import { syncConversationSession } from "../engine.js";
import { agyLog, isProxyLaneActive, resolveAgyDataDir, resolveAgyDbPath, resolveBiliPackageRoot } from "../paths.js";
import { AntigravityStore, ensureAntigravitySqliteEngine } from "../store.js";
import { runArchiver } from "./archiver.js";
import {
    ConversationServiceClient,
    ConversationServiceError,
    extractConversationId,
    readLsCredentialsFromEnv,
    type ConversationRecordApi,
} from "./conversation-service.js";
import {
    acquireOrRecoverHandoff,
    findChildByHandoffTag,
    generationTag,
    handoffTag,
    lineageTag,
    resolveSurfaceHandoffPolicy,
} from "./journal.js";
import { renderHandoffSeed } from "./seed.js";

export interface HandoffCliResult {
    ok: boolean;
    mode: "auto" | "manual" | "off" | "dormant" | "ineligible" | "error";
    childConversationId?: string;
    handoffId?: string;
    manualSeedPath?: string;
    message: string;
}

export interface ExecuteHandoffOptions {
    reason: string;
    dryRun?: boolean;
    env?: NodeJS.ProcessEnv;
    cwd?: string;
    client?: ConversationServiceClient;
    /** Optional cli-server.json override for tests. */
    daemonInfoPath?: string;
    /** Bounded wait duration (ms) when another process holds an active CREATING lease. */
    inProgressWaitMs?: number;
    /** Poll interval (ms) while waiting on an active CREATING lease. */
    inProgressPollIntervalMs?: number;
    /** Custom archiver launcher (tests override to avoid spawning real child). */
    spawnArchiver?: (args: {
        dbPath: string;
        handoffId: string;
        parentConversationId: string;
        ackTimeoutMs: number;
        env?: NodeJS.ProcessEnv;
    }) => void;
}

function writeManualSeedFile(
    artifactDir: string | null,
    dataDir: string,
    conversationId: string,
    generation: number,
    seedText: string,
): string {
    const dir = artifactDir && artifactDir.trim().length > 0
        ? artifactDir
        : path.join(dataDir, "handoffs");
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const safeConv = conversationId.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 12) || "conv";
    const fileName = artifactDir ? `bili-handoff-g${generation}.md` : `bili-handoff-${safeConv}-g${generation}.md`;
    const filePath = path.join(dir, fileName);
    fs.writeFileSync(filePath, seedText, { encoding: "utf8", mode: 0o600 });
    if (process.platform !== "win32") {
        try { fs.chmodSync(filePath, 0o600); } catch {}
    }
    return filePath;
}

function defaultSpawnArchiver(args: {
    dbPath: string;
    handoffId: string;
    parentConversationId: string;
    ackTimeoutMs: number;
    env?: NodeJS.ProcessEnv;
}): void {
    const distEntry = path.join(resolveBiliPackageRoot(), "dist", "antigravity-handoff.js");
    const entryPath = fs.existsSync(distEntry) ? distEntry : fileURLToPath(import.meta.url);
    const child = spawn(
        process.execPath,
        [
            entryPath,
            "--archive-worker",
            "--db", args.dbPath,
            "--handoff-id", args.handoffId,
            "--parent-id", args.parentConversationId,
            "--ack-timeout-ms", String(args.ackTimeoutMs),
        ],
        {
            detached: true,
            stdio: "ignore",
            env: args.env ?? process.env,
        },
    );
    child.unref();
}

export async function executeHandoff(opts: ExecuteHandoffOptions): Promise<HandoffCliResult> {
    const env = opts.env ?? process.env;
    if (isProxyLaneActive(env)) {
        return {
            ok: true,
            mode: "dormant",
            message: "Proxy lane is active for this session; native handoff is dormant.",
        };
    }

    const conversationId = env.ANTIGRAVITY_CONVERSATION_ID?.trim();
    if (!conversationId) {
        return {
            ok: false,
            mode: "error",
            message: "ANTIGRAVITY_CONVERSATION_ID is not set in environment.",
        };
    }
    const rootConversationId = env.ANTIGRAVITY_ROOT_CONVERSATION_ID?.trim() || conversationId;

    const cfg = loadAntigravityConfig(env);
    if (cfg.handoff.mode === "off") {
        return {
            ok: true,
            mode: "off",
            message: "Handoff is disabled (handoff.mode=off).",
        };
    }

    // Top-level guard (part 1: env root == self).
    if (rootConversationId !== conversationId) {
        return {
            ok: false,
            mode: "ineligible",
            message: `Refusing handoff: conversation ${conversationId} is not top-level (root=${rootConversationId}).`,
        };
    }

    const dbPath = resolveAgyDbPath(env);
    const dataDir = resolveAgyDataDir(env);
    await ensureAntigravitySqliteEngine(env);
    const store = AntigravityStore.open(dbPath);

    try {
        const session = syncConversationSession(store, conversationId, cfg, {
            rootConversationId,
        });
        const conv = session.conversation;

        // Probe ConversationService if credentials exist or injected client is provided.
        let client: ConversationServiceClient | null = opts.client ?? null;
        if (!client) {
            const creds = readLsCredentialsFromEnv(env);
            if (creds) {
                client = new ConversationServiceClient(creds);
            }
        }

        let parentMeta: ConversationRecordApi | null = null;
        let serviceAvailable = false;
        if (client) {
            try {
                parentMeta = await client.getConversation(conversationId);
                serviceAvailable = true;
            } catch (err) {
                if (err instanceof ConversationServiceError && err.isNotFound) {
                    serviceAvailable = false;
                } else {
                    agyLog("warn", `[handoff] GetConversation probe failed: ${err instanceof Error ? err.message : String(err)}`, env);
                    serviceAvailable = false;
                }
            }
        }

        // Top-level guard (part 2: server metadata parentConversationId must be empty, AC-9).
        const serverParent = parentMeta?.metadata?.parentConversationId?.trim();
        const serverRoot = parentMeta?.metadata?.rootConversationId?.trim();
        if (serverParent || (serverRoot && serverRoot !== conversationId)) {
            return {
                ok: false,
                mode: "ineligible",
                message: `Refusing handoff: conversation ${conversationId} is a subagent/child conversation (parentConversationId=${serverParent ?? ""}, root=${serverRoot ?? ""}).`,
            };
        }

        const policy = resolveSurfaceHandoffPolicy({
            mode: cfg.handoff.mode,
            conversationServiceAvailable: serviceAvailable,
            env,
            daemonInfoPath: opts.daemonInfoPath,
        });

        if (policy.policy === "off") {
            return { ok: true, mode: "off", message: `Handoff off (${policy.reason}).` };
        }

        if (opts.dryRun) {
            const preview = renderHandoffSeed({
                store,
                session,
                handoffId: "dry-run",
                budgetTokens: cfg.handoff.seedBudgetTokens,
                cwd: opts.cwd ?? process.cwd(),
                persistContent: false,
            });
            const resolvedMode = policy.policy === "manual" || !client ? "manual" : "auto";
            return {
                ok: true,
                mode: resolvedMode,
                message: `Dry-run OK (mode=${resolvedMode}, policy=${policy.reason}, seedTokens=${preview.seedTokens}).`,
            };
        }

        if (policy.policy === "manual" || !client) {
            const manualRecord = store.recordManualHandoffSeed({
                lineageId: conv.lineageId,
                generation: conv.generation,
                parentConversationId: conversationId,
                reason: opts.reason,
            });
            const seed = renderHandoffSeed({
                store,
                session,
                handoffId: manualRecord.handoffId,
                budgetTokens: cfg.handoff.seedBudgetTokens,
                cwd: opts.cwd ?? process.cwd(),
            });
            if (manualRecord.state === "MANUAL_SEED") {
                store.updateHandoffState(manualRecord.handoffId, {
                    state: "MANUAL_SEED",
                    seedContentHash: seed.seedContentHash,
                });
            }
            const seedPath = writeManualSeedFile(conv.artifactDir, dataDir, conversationId, conv.generation, seed.seedText);
            return {
                ok: true,
                mode: "manual",
                handoffId: manualRecord.handoffId,
                manualSeedPath: seedPath,
                message:
                    `Manual handoff fallback (${policy.reason}). Parent conversation was NOT archived.\n` +
                    `Seed saved to: ${seedPath}\n` +
                    `To continue in a fresh conversation, start a new Antigravity conversation and paste/attach ${seedPath}, or run:\n` +
                    `  agy -p "$(cat '${seedPath}')"`,
            };
        }

        // Auto handoff: CAS journal slot + idempotent recovery.
        const projectId = parentMeta?.metadata?.projectId ?? env.ANTIGRAVITY_PROJECT_ID?.trim() ?? undefined;
        const environmentId = parentMeta?.metadata?.environmentId ?? undefined;
        const leaseOwner = `pid:${process.pid}`;
        const slot = await acquireOrRecoverHandoff({
            store,
            client,
            lineageId: conv.lineageId,
            generation: conv.generation,
            parentConversationId: conversationId,
            projectId,
            reason: opts.reason,
            leaseOwner,
        });

        if (slot.kind === "already-complete") {
            return {
                ok: true,
                mode: "auto",
                handoffId: slot.record.handoffId,
                childConversationId: slot.record.childConversationId ?? undefined,
                message: `Handoff already complete (child=${slot.record.childConversationId ?? "unknown"}).`,
            };
        }

        if (slot.kind === "in-progress") {
            // Another live process holds the CREATING lease (C-2): never call
            // CreateConversation concurrently. Poll briefly for the peer to
            // record childConversationId; otherwise return idempotently.
            const waitMs = Math.max(0, opts.inProgressWaitMs ?? 2_000);
            const intervalMs = Math.max(10, opts.inProgressPollIntervalMs ?? 100);
            const deadline = Date.now() + waitMs;
            let latest = store.getHandoffById(slot.record.handoffId);
            while (
                latest &&
                !latest.childConversationId &&
                latest.state === "CREATING" &&
                Date.now() < deadline
            ) {
                await new Promise((r) => setTimeout(r, Math.min(intervalMs, Math.max(1, deadline - Date.now()))));
                latest = store.getHandoffById(slot.record.handoffId);
            }
            if (latest?.childConversationId) {
                if (latest.state !== "COMPLETE") {
                    const launcher = opts.spawnArchiver ?? defaultSpawnArchiver;
                    launcher({
                        dbPath,
                        handoffId: latest.handoffId,
                        parentConversationId: conversationId,
                        ackTimeoutMs: cfg.handoff.ackTimeoutMs,
                        env,
                    });
                }
                return {
                    ok: true,
                    mode: "auto",
                    handoffId: latest.handoffId,
                    childConversationId: latest.childConversationId,
                    message: `Handoff already created child conversation ${latest.childConversationId} (gen ${conv.generation + 1}).`,
                };
            }
            return {
                ok: true,
                mode: "auto",
                handoffId: slot.record.handoffId,
                message: `Handoff ${slot.record.handoffId} is already in progress by another process (leaseOwner=${slot.record.leaseOwner}); skipping duplicate creation.`,
            };
        }

        if (slot.kind === "recovery-unavailable") {
            const seed = renderHandoffSeed({
                store,
                session,
                handoffId: slot.record.handoffId,
                budgetTokens: cfg.handoff.seedBudgetTokens,
                cwd: opts.cwd ?? process.cwd(),
            });
            const seedPath = writeManualSeedFile(conv.artifactDir, dataDir, conversationId, conv.generation, seed.seedText);
            return {
                ok: false,
                mode: "manual",
                handoffId: slot.record.handoffId,
                manualSeedPath: seedPath,
                message: `${slot.error ?? "Handoff recovery verification unavailable"}. Parent untouched; manual seed written to ${seedPath}.`,
            };
        }

        if (slot.kind === "already-created" && slot.record.childConversationId) {
            // Re-run idempotency: ensure detached archiver is launched to finish archiving.
            const launcher = opts.spawnArchiver ?? defaultSpawnArchiver;
            launcher({
                dbPath,
                handoffId: slot.record.handoffId,
                parentConversationId: conversationId,
                ackTimeoutMs: cfg.handoff.ackTimeoutMs,
                env,
            });
            return {
                ok: true,
                mode: "auto",
                handoffId: slot.record.handoffId,
                childConversationId: slot.record.childConversationId,
                message: `Handoff already created child conversation ${slot.record.childConversationId} (gen ${conv.generation + 1}); archiver scheduled.`,
            };
        }

        const handoffId = slot.record.handoffId;
        const seed = renderHandoffSeed({
            store,
            session,
            handoffId,
            budgetTokens: cfg.handoff.seedBudgetTokens,
            cwd: opts.cwd ?? process.cwd(),
        });

        const parentTitle =
            parentMeta?.annotations?.title?.trim() ||
            parentMeta?.metadata?.title?.trim() ||
            "Session";
        const cleanTitle = parentTitle.replace(/\s*·\s*cont\.\s*g\d+$/i, "");
        const childTitle = `${cleanTitle} · cont. g${conv.generation + 1}`;
        const childTags = [
            lineageTag(conv.lineageId),
            generationTag(conv.generation + 1),
            handoffTag(handoffId),
        ];
        const preferredModel = conv.model ?? parentMeta?.metadata?.model ?? undefined;

        let createdId: string | undefined;
        try {
            const created = await client.createConversation({
                projectId,
                environmentId,
                title: childTitle,
                tags: childTags,
                model: preferredModel,
                prompt: [{ text: seed.seedText }],
            });
            createdId = created.conversationId;
        } catch (firstErr) {
            // Before any retry, check if the server actually created the child
            // despite a timeout or connection drop (prevents duplicate children).
            let tagRecoveryFailed = false;
            try {
                const recovered = await findChildByHandoffTag(client, handoffId, projectId);
                const recoveredId = recovered ? extractConversationId(recovered) : undefined;
                if (recoveredId) {
                    agyLog("info", `[handoff] Recovered child=${recoveredId} by tag after CreateConversation error`, env);
                    createdId = recoveredId;
                }
            } catch (recoverErr) {
                tagRecoveryFailed = true;
                agyLog("warn", `[handoff] Tag recovery lookup failed after CreateConversation error: ${recoverErr instanceof Error ? recoverErr.message : String(recoverErr)}`, env);
            }

            // D12: only retry without model on a definitive client model-validation
            // rejection when tag recovery confirmed no child was created — never
            // treat ambiguous transport/timeout/5xx failures as rejected models.
            if (!createdId && !tagRecoveryFailed && preferredModel && isDefinitiveModelRejection(firstErr)) {
                agyLog("warn", `[handoff] CreateConversation rejected model=${preferredModel}, retrying with server default: ${firstErr instanceof Error ? firstErr.message : String(firstErr)}`, env);
                try {
                    const retry = await client.createConversation({
                        projectId,
                        environmentId,
                        title: childTitle,
                        tags: childTags,
                        prompt: [{ text: seed.seedText }],
                    });
                    createdId = retry.conversationId;
                } catch (secondErr) {
                    try {
                        const recovered = await findChildByHandoffTag(client, handoffId, projectId);
                        const recoveredId = recovered ? extractConversationId(recovered) : undefined;
                        if (recoveredId) {
                            agyLog("info", `[handoff] Recovered child=${recoveredId} by tag after fallback retry error`, env);
                            createdId = recoveredId;
                        }
                    } catch {
                        // Fall through to FAILED_SAFE below.
                    }
                    if (!createdId) {
                        const msg = `CreateConversation failed: ${secondErr instanceof Error ? secondErr.message : String(secondErr)}`;
                        store.updateHandoffState(handoffId, { state: "FAILED_SAFE", errorMessage: msg });
                        const seedPath = writeManualSeedFile(conv.artifactDir, dataDir, conversationId, conv.generation, seed.seedText);
                        return {
                            ok: false,
                            mode: "manual",
                            handoffId,
                            manualSeedPath: seedPath,
                            message: `${msg}. Parent untouched; manual seed written to ${seedPath}.`,
                        };
                    }
                }
            }

            if (!createdId) {
                const msg = `CreateConversation failed: ${firstErr instanceof Error ? firstErr.message : String(firstErr)}`;
                store.updateHandoffState(handoffId, { state: "FAILED_SAFE", errorMessage: msg });
                const seedPath = writeManualSeedFile(conv.artifactDir, dataDir, conversationId, conv.generation, seed.seedText);
                return {
                    ok: false,
                    mode: "manual",
                    handoffId,
                    manualSeedPath: seedPath,
                    message: `${msg}. Parent untouched; manual seed written to ${seedPath}.`,
                };
            }
        }

        store.updateHandoffState(handoffId, {
            state: "CHILD_CREATED",
            childConversationId: createdId,
            seedContentHash: seed.seedContentHash,
        });

        // Pre-register child in store so lineage recall works immediately even
        // before child SessionStart hook fires.
        store.ensureConversation({
            conversationId: createdId,
            rootConversationId: createdId,
            lineageId: conv.lineageId,
            generation: conv.generation + 1,
            parentConversationId: conversationId,
            model: preferredModel ?? null,
            contextWindow: conv.contextWindow,
        });

        // Verify child via GetConversation.
        try {
            await client.getConversation(createdId);
            store.updateHandoffState(handoffId, { state: "CHILD_VERIFIED" });
        } catch (verifyErr) {
            const msg = `Child ${createdId} created but GetConversation verification failed: ${verifyErr instanceof Error ? verifyErr.message : String(verifyErr)}`;
            store.updateHandoffState(handoffId, { state: "FAILED_SAFE", errorMessage: msg });
            return { ok: false, mode: "error", handoffId, childConversationId: createdId, message: msg };
        }

        // Spawn detached archiver (D3: never archive inline so this step exits 0 cleanly).
        const launcher = opts.spawnArchiver ?? defaultSpawnArchiver;
        launcher({
            dbPath,
            handoffId,
            parentConversationId: conversationId,
            ackTimeoutMs: cfg.handoff.ackTimeoutMs,
            env,
        });

        agyLog("info", `[handoff] Created+verified child=${createdId} gen=${conv.generation + 1} hid=${handoffId}; archiver spawned`, env);
        return {
            ok: true,
            mode: "auto",
            handoffId,
            childConversationId: createdId,
            message:
                `Handoff complete: continuation conversation ${createdId} (gen ${conv.generation + 1}) is running.\n` +
                `Parent ${conversationId} will be archived cleanly once the child acknowledges. Stop working in this conversation now.`,
        };
    } finally {
        try { store.close(); } catch {}
    }
}

function isDefinitiveModelRejection(err: unknown): boolean {
    if (!(err instanceof ConversationServiceError)) return false;
    if (err.status === 0 || err.status >= 500 || err.status === 408 || err.status === 429) {
        return false;
    }
    const isClientValidation =
        err.status === 400 ||
        err.status === 422 ||
        err.connectCode === "invalid_argument" ||
        err.connectCode === "failed_precondition";
    if (!isClientValidation && err.connectCode !== "not_found") return false;
    return /\bmodel\b/i.test(err.message);
}

function getArg(argv: string[], flag: string): string | undefined {
    const idx = argv.indexOf(flag);
    return idx >= 0 ? argv[idx + 1] : undefined;
}

function isMainModule(): boolean {
    const invoked = process.argv[1];
    if (!invoked) return false;
    try {
        if (path.resolve(invoked) === path.resolve(fileURLToPath(import.meta.url))) {
            return true;
        }
    } catch {
        // Fallback for bundled/symlinked invocation paths below.
    }
    const normalized = invoked.replace(/\\/g, "/");
    return normalized.endsWith("/antigravity-handoff.js") || normalized === "antigravity-handoff.js";
}

if (isMainModule()) {
    const argv = process.argv.slice(2);
    if (argv.includes("--archive-worker")) {
        const dbPath = getArg(argv, "--db") ?? resolveAgyDbPath(process.env);
        const handoffId = getArg(argv, "--handoff-id") ?? "";
        const parentConversationId = getArg(argv, "--parent-id") ?? "";
        const ackTimeoutMs = Number(getArg(argv, "--ack-timeout-ms") ?? "60000") || 60_000;
        const creds = readLsCredentialsFromEnv(process.env);
        if (!creds || !handoffId || !parentConversationId) {
            agyLog("error", "[archiver] Missing credentials or required arguments");
            process.exit(1);
        }
        const client = new ConversationServiceClient(creds);
        runArchiver({ dbPath, handoffId, parentConversationId, client, ackTimeoutMs })
            .then((res) => process.exit(res.ok ? 0 : 1))
            .catch(() => process.exit(1));
    } else {
        const reason = getArg(argv, "--reason") ?? "manual";
        const dryRun = argv.includes("--dry-run");
        executeHandoff({ reason, dryRun })
            .then((res) => {
                process.stdout.write(res.message + "\n");
                process.exit(res.ok ? 0 : 1);
            })
            .catch((err) => {
                process.stderr.write(`bili-agy-handoff failed: ${err instanceof Error ? err.message : String(err)}\n`);
                process.exit(1);
            });
    }
}
