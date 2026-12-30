// Configuration loader for the Antigravity Native Plugin.
// Precedence: env > ~/.config/billion-context/antigravity/config.json > defaults.

import fs from "node:fs";
import path from "node:path";
import { resolveAgyDataDir } from "./paths.js";
import type { AntigravityPluginConfig, HandoffMode } from "./types.js";

const DEFAULT_OFFLOAD_MIN_TOKENS = 2_000;
const DEFAULT_OFFLOAD_HEAD_LINES = 40;
const DEFAULT_OFFLOAD_TAIL_LINES = 20;
const DEFAULT_PREPARE_TOKENS = 180_000;
const DEFAULT_TRIGGER_TOKENS = 240_000;
const DEFAULT_EMERGENCY_TOKENS = 300_000;
const DEFAULT_ACK_TIMEOUT_MS = 60_000;
const DEFAULT_SEED_BUDGET_TOKENS = 16_000;
const MIN_SEED_BUDGET_TOKENS = 64;
export const DEFAULT_CONTEXT_WINDOW = 1_000_000;

const VALID_MODES = new Set<HandoffMode>(["auto", "manual", "off", "auto-headless"]);

function parsePositiveInt(raw: unknown): number | undefined {
    if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) return Math.floor(raw);
    if (typeof raw === "string" && raw.trim().length > 0) {
        const n = Number(raw.trim());
        if (Number.isFinite(n) && n > 0) return Math.floor(n);
    }
    return undefined;
}

function parseMode(raw: unknown): HandoffMode | undefined {
    if (typeof raw !== "string") return undefined;
    const v = raw.trim().toLowerCase() as HandoffMode;
    return VALID_MODES.has(v) ? v : undefined;
}

function readFileConfig(dataDir: string): Record<string, unknown> {
    const file = path.join(dataDir, "config.json");
    try {
        const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            const obj = parsed as Record<string, unknown>;
            if (obj.antigravity && typeof obj.antigravity === "object" && !Array.isArray(obj.antigravity)) {
                return obj.antigravity as Record<string, unknown>;
            }
            return obj;
        }
    } catch {}
    return {};
}

export function loadAntigravityConfig(env: NodeJS.ProcessEnv = process.env): AntigravityPluginConfig {
    const fileCfg = readFileConfig(resolveAgyDataDir(env));
    const fileOffload = (fileCfg.offload && typeof fileCfg.offload === "object" ? fileCfg.offload : {}) as Record<string, unknown>;
    const fileHandoff = (fileCfg.handoff && typeof fileCfg.handoff === "object" ? fileCfg.handoff : {}) as Record<string, unknown>;
    const fileNudge = (fileCfg.nudge && typeof fileCfg.nudge === "object" ? fileCfg.nudge : {}) as Record<string, unknown>;

    const minTokens =
        parsePositiveInt(env.BILI_AGY_OFFLOAD_MIN_TOKENS) ??
        parsePositiveInt(fileOffload.minTokens) ??
        DEFAULT_OFFLOAD_MIN_TOKENS;
    const headLines =
        parsePositiveInt(env.BILI_AGY_OFFLOAD_HEAD_LINES) ??
        parsePositiveInt(fileOffload.headLines) ??
        DEFAULT_OFFLOAD_HEAD_LINES;
    const tailLines =
        parsePositiveInt(env.BILI_AGY_OFFLOAD_TAIL_LINES) ??
        parsePositiveInt(fileOffload.tailLines) ??
        DEFAULT_OFFLOAD_TAIL_LINES;

    const mode =
        parseMode(env.BILI_AGY_HANDOFF_MODE) ??
        parseMode(fileHandoff.mode) ??
        "auto";
    const prepareTokens =
        parsePositiveInt(env.BILI_AGY_HANDOFF_PREPARE) ??
        parsePositiveInt(fileHandoff.prepareTokens) ??
        parsePositiveInt(fileHandoff.prepare) ??
        DEFAULT_PREPARE_TOKENS;
    const triggerTokens =
        parsePositiveInt(env.BILI_AGY_HANDOFF_TRIGGER) ??
        parsePositiveInt(fileHandoff.triggerTokens) ??
        parsePositiveInt(fileHandoff.trigger) ??
        DEFAULT_TRIGGER_TOKENS;
    const emergencyTokens =
        parsePositiveInt(env.BILI_AGY_HANDOFF_EMERGENCY) ??
        parsePositiveInt(fileHandoff.emergencyTokens) ??
        parsePositiveInt(fileHandoff.emergency) ??
        DEFAULT_EMERGENCY_TOKENS;
    const ackTimeoutMs =
        parsePositiveInt(env.BILI_AGY_HANDOFF_ACK_TIMEOUT_MS) ??
        parsePositiveInt(fileHandoff.ackTimeoutMs) ??
        DEFAULT_ACK_TIMEOUT_MS;
    const rawSeedBudgetTokens =
        parsePositiveInt(env.BILI_AGY_HANDOFF_SEED_BUDGET_TOKENS) ??
        parsePositiveInt(fileHandoff.seedBudgetTokens) ??
        DEFAULT_SEED_BUDGET_TOKENS;
    const seedBudgetTokens = Math.max(rawSeedBudgetTokens, MIN_SEED_BUDGET_TOKENS);
    const growthTokens =
        parsePositiveInt(env.BILI_AGY_NUDGE_GROWTH_TOKENS) ??
        parsePositiveInt(fileNudge.growthTokens);

    return {
        offload: { minTokens, headLines, tailLines },
        handoff: { mode, prepareTokens, triggerTokens, emergencyTokens, ackTimeoutMs, seedBudgetTokens },
        nudge: growthTokens !== undefined ? { growthTokens } : {},
    };
}

/** D6: effective thresholds are min(absolute, window * ratio). */
export function resolveHandoffThresholds(
    contextWindow: number,
    cfg: AntigravityPluginConfig["handoff"],
): { prepare: number; trigger: number; emergency: number } {
    const win = contextWindow > 0 ? contextWindow : DEFAULT_CONTEXT_WINDOW;
    const prepare = Math.min(cfg.prepareTokens, Math.floor(win * 0.4));
    const trigger = Math.min(cfg.triggerTokens, Math.floor(win * 0.6));
    const emergency = Math.min(cfg.emergencyTokens, Math.floor(win * 0.8));
    const normalizedTrigger = Math.max(trigger, prepare);
    const normalizedEmergency = Math.max(emergency, normalizedTrigger);
    return {
        prepare,
        trigger: normalizedTrigger,
        emergency: normalizedEmergency,
    };
}

/** Heuristic context window for known Antigravity/Gemini/Claude model ids. */
export function estimateModelContextWindow(model?: string | null): number {
    if (!model) return DEFAULT_CONTEXT_WINDOW;
    const m = model.toLowerCase();
    if (m.includes("claude")) return 200_000;
    if (m.includes("gpt-4") || m.includes("o3") || m.includes("o4")) return 200_000;
    if (m.includes("gemini") || m.includes("helium") || m.includes("neon") || m.includes("carbon") || m.includes("hydrogen")) {
        return 1_000_000;
    }
    return DEFAULT_CONTEXT_WINDOW;
}
