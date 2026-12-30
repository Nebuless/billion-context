// Antigravity native plugin installer, uninstaller, and status/doctor inspector (AC-12).
// Single-writer contract (KDD #6): only `bili plugin install antigravity` writes
// ~/.gemini/config/plugins/billion-context/ and toggles plugins["billion-context"]
// in ~/.gemini/config/config.json.

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
    resolveAgyDataDir,
    resolveAgyDbPath,
    resolveAgyPluginInstallDir,
    resolveBiliPackageRoot,
    resolveBiliPackageVersion,
    resolveGeminiConfigFile,
} from "./paths.js";
import { generateAntigravityPluginBundle } from "./plugin-bundle.js";

interface AntigravityInstallOptions {
    env?: NodeJS.ProcessEnv;
    packageRoot?: string;
    nodeExecPath?: string;
    /** Skip invoking `agy plugin validate --strict` (e.g. in unit tests without agy). */
    skipValidate?: boolean;
    /** Optional validator override (defaults to `agy plugin validate --strict <pluginDir>`). */
    validatePlugin?: (pluginDir: string) => string;
    /** Preserve an existing boolean `enabled` state in config.json (used by `bili plugin update`). */
    preserveEnabled?: boolean;
}

interface AntigravityInstallResult {
    ok: boolean;
    pluginDir: string;
    configPath: string;
    version: string;
    validated: boolean;
    validationOutput?: string;
    message: string;
}

export interface AntigravityPluginStatus {
    installed: boolean;
    enabledInConfig: boolean;
    pluginDir: string;
    configPath: string;
    installedVersion: string | null;
    currentVersion: string;
    outdated: boolean;
    dbPath: string;
    dbExists: boolean;
    dataDir: string;
    distReady: boolean;
    missingDistFiles: string[];
    agyBinaryFound: boolean;
    configParseError: string | null;
}

function readJsonObjectStrict(filePath: string): Record<string, unknown> {
    if (!fs.existsSync(filePath)) return {};
    const raw = fs.readFileSync(filePath, "utf8");
    if (raw.trim().length === 0) return {};
    let parsed: unknown;
    try {
        parsed = JSON.parse(raw);
    } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new Error(`Malformed JSON in ${filePath}: ${msg} — refusing to overwrite`);
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error(`Expected JSON object in ${filePath} — refusing to overwrite`);
    }
    return parsed as Record<string, unknown>;
}

function readGeminiConfigStrict(filePath: string): Record<string, unknown> {
    const cfg = readJsonObjectStrict(filePath);
    if ("plugins" in cfg && cfg.plugins !== undefined) {
        if (!cfg.plugins || typeof cfg.plugins !== "object" || Array.isArray(cfg.plugins)) {
            throw new Error(`Expected "plugins" in ${filePath} to be a JSON object — refusing to overwrite`);
        }
        const pluginsObj = cfg.plugins as Record<string, unknown>;
        if (
            "billion-context" in pluginsObj &&
            pluginsObj["billion-context"] !== undefined &&
            (!pluginsObj["billion-context"] ||
                typeof pluginsObj["billion-context"] !== "object" ||
                Array.isArray(pluginsObj["billion-context"]))
        ) {
            throw new Error(`Expected "plugins.billion-context" in ${filePath} to be a JSON object — refusing to overwrite`);
        }
    }
    return cfg;
}

function readJsonObjectSafe(filePath: string): { data: Record<string, unknown>; parseError: string | null } {
    try {
        return { data: readGeminiConfigStrict(filePath), parseError: null };
    } catch (err) {
        return { data: {}, parseError: err instanceof Error ? err.message : String(err) };
    }
}

function writeJsonAtomicWithBackup(filePath: string, obj: Record<string, unknown>): void {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    if (fs.existsSync(filePath)) {
        const backupPath = `${filePath}.bili.bak`;
        try {
            fs.copyFileSync(filePath, backupPath);
        } catch {
            // Best-effort backup.
        }
    }
    const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}`;
    fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + "\n", "utf8");
    fs.renameSync(tmp, filePath);
}

function enablePluginInGeminiConfig(configPath: string, preserveEnabled = false): boolean {
    const cfg = readGeminiConfigStrict(configPath);
    const plugins = cfg.plugins
        ? { ...(cfg.plugins as Record<string, unknown>) }
        : {};
    const existing = plugins["billion-context"]
        ? { ...(plugins["billion-context"] as Record<string, unknown>) }
        : {};

    const nextEnabled =
        preserveEnabled && typeof existing.enabled === "boolean"
            ? existing.enabled
            : true;

    // Keep config.json strictly minimal (matching Antigravity's protojson schema
    // used by tokeneconomizer: `{ enabled: true }`, no unknown custom keys).
    plugins["billion-context"] = {
        ...existing,
        enabled: nextEnabled,
    };
    delete (plugins["billion-context"] as Record<string, unknown>).installProvenance;
    delete (plugins["billion-context"] as Record<string, unknown>).installedFrom;
    cfg.plugins = plugins;
    writeJsonAtomicWithBackup(configPath, cfg);
    return nextEnabled;
}

function disableAndRemovePluginFromGeminiConfig(configPath: string): boolean {
    if (!fs.existsSync(configPath)) return false;
    const cfg = readGeminiConfigStrict(configPath);
    if (!cfg.plugins) {
        return false;
    }
    const plugins = { ...(cfg.plugins as Record<string, unknown>) };
    if (!("billion-context" in plugins)) return false;
    delete plugins["billion-context"];
    cfg.plugins = plugins;
    writeJsonAtomicWithBackup(configPath, cfg);
    return true;
}

function findAgyBinary(env: NodeJS.ProcessEnv = process.env): string | null {
    const home = env.HOME ?? env.USERPROFILE ?? "";
    const candidates = [
        ...(home ? [path.join(home, ".local", "bin", "agy")] : []),
        "agy",
    ];
    for (const candidate of candidates) {
        try {
            execFileSync(candidate, ["--version"], { stdio: "ignore", timeout: 3000, env });
            return candidate;
        } catch {
            // Try next.
        }
    }
    return null;
}

export function installAntigravityPlugin(opts: AntigravityInstallOptions = {}): AntigravityInstallResult {
    const env = opts.env ?? process.env;
    const pluginDir = resolveAgyPluginInstallDir(env);
    const configPath = resolveGeminiConfigFile(env);

    // Validate config.json BEFORE writing any plugin files so malformed user
    // config aborts cleanly without leaving partial state (M-2).
    readGeminiConfigStrict(configPath);

    // Stage the new bundle in a sibling temp directory under the plugins root,
    // validate the staged bundle BEFORE replacing the live pluginDir, and only
    // swap + update config.json once validation succeeds. This guarantees that
    // a rejected bundle never clobbers an already-enabled live installation
    // and never leaves a freshly failed bundle enabled in config.json.
    const pluginsParentDir = path.dirname(pluginDir);
    fs.mkdirSync(pluginsParentDir, { recursive: true });
    const stagingDir = fs.mkdtempSync(path.join(pluginsParentDir, ".billion-context-staging-"));

    try {
        const manifest = generateAntigravityPluginBundle({
            targetDir: stagingDir,
            installDir: pluginDir,
            packageRoot: opts.packageRoot,
            nodeExecPath: opts.nodeExecPath,
        });

        let validated = false;
        let validationOutput: string | undefined;
        if (!opts.skipValidate) {
            const validator = opts.validatePlugin;
            if (validator) {
                try {
                    validationOutput = validator(stagingDir).trim();
                    validated = true;
                } catch (err) {
                    const detail = err instanceof Error ? err.message : String(err);
                    return {
                        ok: false,
                        pluginDir,
                        configPath,
                        version: manifest.version,
                        validated: false,
                        validationOutput: detail,
                        message: `Staged Antigravity plugin bundle failed validation (live ${pluginDir} and ${configPath} were left unchanged): ${detail}`,
                    };
                }
            } else {
                const agyBin = findAgyBinary(env);
                if (agyBin) {
                    try {
                        validationOutput = execFileSync(agyBin, ["plugin", "validate", "--strict", stagingDir], {
                            encoding: "utf8",
                            timeout: 10_000,
                            env,
                        }).trim();
                        validated = true;
                    } catch (err) {
                        const detail = err instanceof Error ? err.message : String(err);
                        return {
                            ok: false,
                            pluginDir,
                            configPath,
                            version: manifest.version,
                            validated: false,
                            validationOutput: detail,
                            message: `Staged Antigravity plugin bundle failed 'agy plugin validate --strict' (live ${pluginDir} and ${configPath} were left unchanged): ${detail}`,
                        };
                    }
                }
            }
        }

        // Atomically promote stagingDir -> pluginDir (preserving rollback if live exists).
        let backupDir: string | null = null;
        if (fs.existsSync(pluginDir)) {
            backupDir = `${pluginDir}.old.${process.pid}.${Date.now()}`;
            fs.renameSync(pluginDir, backupDir);
        }
        try {
            fs.renameSync(stagingDir, pluginDir);
        } catch (err) {
            if (backupDir && fs.existsSync(backupDir) && !fs.existsSync(pluginDir)) {
                try {
                    fs.renameSync(backupDir, pluginDir);
                } catch {
                    // Best-effort rollback; surface original error below.
                }
            }
            throw err;
        }
        if (backupDir) {
            try {
                fs.rmSync(backupDir, { recursive: true, force: true });
            } catch {
                // Non-fatal cleanup of old backup.
            }
        }

        const enabledAfter = enablePluginInGeminiConfig(configPath, opts.preserveEnabled === true);

        return {
            ok: true,
            pluginDir,
            configPath,
            version: manifest.version,
            validated,
            validationOutput,
            message:
                `Installed Antigravity native plugin v${manifest.version} at ${pluginDir}` +
                (validated ? " (validated with agy plugin validate --strict)" : "") +
                (enabledAfter ? ` and enabled in ${configPath}.` : ` (preserved disabled state in ${configPath}).`),
        };
    } finally {
        if (fs.existsSync(stagingDir)) {
            try {
                fs.rmSync(stagingDir, { recursive: true, force: true });
            } catch {
                // Best-effort cleanup of staging directory.
            }
        }
    }
}

export function removeAntigravityPlugin(opts: { env?: NodeJS.ProcessEnv } = {}): {
    removed: boolean;
    pluginDir: string;
    configPath: string;
    message: string;
} {
    const env = opts.env ?? process.env;
    const pluginDir = resolveAgyPluginInstallDir(env);
    const configPath = resolveGeminiConfigFile(env);

    // Validate config.json (including nested plugins shape) BEFORE removing
    // plugin files so malformed user config aborts all-or-nothing (M-2, Codex P2).
    if (fs.existsSync(configPath)) {
        readGeminiConfigStrict(configPath);
    }

    let dirRemoved = false;
    if (fs.existsSync(pluginDir)) {
        fs.rmSync(pluginDir, { recursive: true, force: true });
        dirRemoved = true;
    }
    const cfgRemoved = disableAndRemovePluginFromGeminiConfig(configPath);
    const removed = dirRemoved || cfgRemoved;
    return {
        removed,
        pluginDir,
        configPath,
        message: removed
            ? `Removed Antigravity native plugin from ${pluginDir} and updated ${configPath}.`
            : `Antigravity native plugin was not installed at ${pluginDir}.`,
    };
}

export function inspectAntigravityPluginStatus(opts: {
    env?: NodeJS.ProcessEnv;
    packageRoot?: string;
} = {}): AntigravityPluginStatus {
    const env = opts.env ?? process.env;
    const packageRoot = opts.packageRoot ?? resolveBiliPackageRoot();
    const currentVersion = resolveBiliPackageVersion(packageRoot);
    const pluginDir = resolveAgyPluginInstallDir(env);
    const configPath = resolveGeminiConfigFile(env);
    const dataDir = resolveAgyDataDir(env);
    const dbPath = resolveAgyDbPath(env);

    const manifestPath = path.join(pluginDir, "plugin.json");
    const installed = fs.existsSync(manifestPath);
    let installedVersion: string | null = null;
    if (installed) {
        const parsed = readJsonObjectSafe(manifestPath).data;
        if (typeof parsed.version === "string") {
            installedVersion = parsed.version;
        }
    }

    const cfgRead = readJsonObjectSafe(configPath);
    const cfg = cfgRead.data;
    const plugins =
        cfg.plugins && typeof cfg.plugins === "object" && !Array.isArray(cfg.plugins)
            ? (cfg.plugins as Record<string, unknown>)
            : {};
    const entry = plugins["billion-context"] as Record<string, unknown> | undefined;
    const enabledInConfig = Boolean(entry && entry.enabled === true);

    const requiredDist = [
        path.join(packageRoot, "dist", "antigravity-hook.js"),
        path.join(packageRoot, "dist", "antigravity-mcp.js"),
        path.join(packageRoot, "dist", "antigravity-handoff.js"),
    ];
    const missingDistFiles = requiredDist.filter((p) => !fs.existsSync(p));

    return {
        installed,
        enabledInConfig,
        pluginDir,
        configPath,
        installedVersion,
        currentVersion,
        outdated: Boolean(installed && installedVersion && installedVersion !== currentVersion),
        dbPath,
        dbExists: fs.existsSync(dbPath),
        dataDir,
        distReady: missingDistFiles.length === 0,
        missingDistFiles,
        agyBinaryFound: findAgyBinary() !== null,
        configParseError: cfgRead.parseError,
    };
}
