// Path resolution, dist discovery (chunk-safe per KDD #26), and proxy-lane
// dormancy detection for the Antigravity Native Plugin.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ANTIGRAVITY_PLUGIN_NAME = "billion-context";

/** Chunk-safe package root discovery (KDD #26): walks up from import.meta.url
 *  until package.json is found so both dist/chunks/*.js and src/antigravity/*.ts
 *  resolve to the billion-context package root. */
export function resolveBiliPackageRoot(fromUrl: string = import.meta.url): string {
    let dir = path.dirname(fileURLToPath(fromUrl));
    for (let hops = 0; hops < 8; hops++) {
        if (fs.existsSync(path.join(dir, "package.json"))) return dir;
        const parent = path.dirname(dir);
        if (parent === dir) break;
        dir = parent;
    }
    return path.resolve(path.dirname(fileURLToPath(fromUrl)), "../..");
}

export function resolveBiliPackageVersion(pkgRoot: string = resolveBiliPackageRoot()): string {
    try {
        const raw = JSON.parse(fs.readFileSync(path.join(pkgRoot, "package.json"), "utf8")) as { version?: unknown };
        if (typeof raw.version === "string" && raw.version.length > 0) return raw.version;
    } catch {}
    return "0.0.0";
}

/** Durable plugin data directory (D5):
 *  Uses ONE canonical shared path across hooks, MCP server, and `bili-agy-handoff`
 *  (Antigravity only sets PLUGIN_DATA on hook processes, not MCP/agent shell, so
 *  ignoring PLUGIN_DATA prevents split-brain SQLite DBs when globally installed):
 *  1. BILI_AGY_DATA_DIR (explicit override / test isolation)
 *  2. $XDG_CONFIG_HOME/billion-context/antigravity/
 *  3. ~/.config/billion-context/antigravity/ */
export function resolveAgyDataDir(env: NodeJS.ProcessEnv = process.env): string {
    const explicit = env.BILI_AGY_DATA_DIR?.trim();
    if (explicit) return explicit;
    const xdg = env.XDG_CONFIG_HOME?.trim();
    if (xdg) return path.join(xdg, "billion-context", "antigravity");
    const home = env.HOME?.trim() || os.homedir();
    return path.join(home, ".config", "billion-context", "antigravity");
}

export function resolveAgyDbPath(env: NodeJS.ProcessEnv = process.env): string {
    return path.join(resolveAgyDataDir(env), "antigravity.db");
}

function resolveAgyLogPath(env: NodeJS.ProcessEnv = process.env): string {
    return path.join(resolveAgyDataDir(env), "antigravity-plugin.log");
}

/** Antigravity user config root: ~/.gemini/config (overrideable via HOME for tests). */
function resolveGeminiConfigDir(env: NodeJS.ProcessEnv = process.env): string {
    const home = env.HOME?.trim() || os.homedir();
    return path.join(home, ".gemini", "config");
}

export function resolveAgyPluginInstallDir(env: NodeJS.ProcessEnv = process.env): string {
    return path.join(resolveGeminiConfigDir(env), "plugins", ANTIGRAVITY_PLUGIN_NAME);
}

export function resolveGeminiConfigFile(env: NodeJS.ProcessEnv = process.env): string {
    return path.join(resolveGeminiConfigDir(env), "config.json");
}

/** Single-writer dormancy check (D11, AC-12):
 *  When the `bili antigravity` launcher / proxy lane is active for this session,
 *  the native plugin MUST stay dormant so we never double-compress or conflict. */
export function isProxyLaneActive(env: NodeJS.ProcessEnv = process.env): boolean {
    if (env.BILLION_CONTEXT_PROXY?.trim()) return true;
    if (env.BILI_LAUNCHER_LANE?.trim()) return true;
    const cloudCode = env.CLOUD_CODE_URL?.trim() ?? "";
    const geminiBase = env.GOOGLE_GEMINI_BASE_URL?.trim() ?? "";
    const gateway = env.AGY_LLM_GATEWAY_URL?.trim() ?? "";
    if (/\/bili(\/|$)/.test(cloudCode) || /\/bili(\/|$)/.test(geminiBase) || /\/bili(\/|$)/.test(gateway)) {
        return true;
    }
    return false;
}

/** File-only plugin logger (KDD #4): NEVER writes to stdout (stdout is reserved
 *  for hook protojson / MCP JSON-RPC). Fails silently if disk is read-only. */
export function agyLog(level: "info" | "warn" | "error", msg: string, env: NodeJS.ProcessEnv = process.env): void {
    try {
        const logPath = resolveAgyLogPath(env);
        const dir = path.dirname(logPath);
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
        const line = `${new Date().toISOString()} [${level.toUpperCase()}] ${msg}\n`;
        fs.appendFileSync(logPath, line, { encoding: "utf8", mode: 0o600 });
        if (process.platform !== "win32") {
            try {
                fs.chmodSync(dir, 0o700);
            } catch {}
            try {
                fs.chmodSync(logPath, 0o600);
            } catch {}
        }
    } catch {
        // Fail open: logging must never crash a hook or MCP server.
    }
}
