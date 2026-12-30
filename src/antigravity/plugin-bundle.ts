// Antigravity native plugin bundle generator (AC-1, AC-12).
// Produces a self-contained plugin directory that passes `agy plugin validate --strict`:
// - plugin.json (version synced with package.json, logo: "assets/logo.svg")
// - hooks.json (at plugin root — NO PreToolUse; SessionStart, PreInvocation, PostToolUse, Stop)
// - mcp_config.json (stdio MCP server with eager: true on all 5 tools)
// - rules/AGENTS.md
// - skills/bili-context/SKILL.md
// - assets/logo.svg
// - bin/bili-agy-handoff (executable shim pointing to dist/antigravity-handoff.js)

import fs from "node:fs";
import path from "node:path";
import { formatHandoffShellCommand } from "./nudge.js";
import { resolveBiliPackageRoot, resolveBiliPackageVersion } from "./paths.js";

interface PluginBundleOptions {
    /** Destination directory for the generated plugin (e.g. ~/.gemini/config/plugins/billion-context or a staging dir). */
    targetDir: string;
    /** Final live plugin directory embedded in rendered guidance assets (defaults to `targetDir`). */
    installDir?: string;
    /** Override package root (defaults to resolved billion-context root). */
    packageRoot?: string;
    /** Override Node binary path (defaults to process.execPath). */
    nodeExecPath?: string;
    /** Override version string (defaults to package.json version). */
    version?: string;
    /** Target platform (defaults to process.platform; overridable in tests). */
    platform?: NodeJS.Platform;
}

interface PluginBundleManifest {
    pluginDir: string;
    version: string;
    hookEntryPath: string;
    mcpEntryPath: string;
    handoffEntryPath: string;
    handoffBinPath: string;
    files: string[];
}

function resolveAssetsDir(packageRoot: string): string {
    // Prefer bundled dist/antigravity-plugin/ (thin/global installs), fall back
    // to repo-root assets/antigravity-plugin/ (dev / tsx tests).
    const distAssets = path.join(packageRoot, "dist", "antigravity-plugin");
    if (fs.existsSync(path.join(distAssets, "logo.svg"))) return distAssets;
    const repoAssets = path.join(packageRoot, "assets", "antigravity-plugin");
    if (fs.existsSync(path.join(repoAssets, "logo.svg"))) return repoAssets;
    throw new Error(`Antigravity plugin assets not found under ${distAssets} or ${repoAssets}`);
}

function quoteCmdArg(value: string): string {
    const normalized = value.replace(/\\/g, "/");
    return `"${normalized.replace(/"/g, '\\"')}"`;
}

function shellQuote(value: string): string {
    return `'${value.replace(/'/g, "'\\''")}'`;
}

function escapeWindowsCmdQuoted(value: string): string {
    // In CMD double-quoted strings, `%` expands env vars unless doubled and `"` closes the quote.
    return value.replace(/"/g, '""').replace(/%/g, "%%");
}

/** Generate the complete Antigravity native plugin bundle at `opts.targetDir`. */
export function generateAntigravityPluginBundle(opts: PluginBundleOptions): PluginBundleManifest {
    const packageRoot = opts.packageRoot ?? resolveBiliPackageRoot();
    const version = opts.version ?? resolveBiliPackageVersion(packageRoot);
    const nodeExec = opts.nodeExecPath ?? process.execPath;
    const platform = opts.platform ?? process.platform;
    const assetsDir = resolveAssetsDir(packageRoot);

    const hookEntryPath = path.join(packageRoot, "dist", "antigravity-hook.js");
    const mcpEntryPath = path.join(packageRoot, "dist", "antigravity-mcp.js");
    const handoffEntryPath = path.join(packageRoot, "dist", "antigravity-handoff.js");

    const targetDir = path.resolve(opts.targetDir);
    const installDir = path.resolve(opts.installDir ?? opts.targetDir);
    fs.mkdirSync(path.join(targetDir, "rules"), { recursive: true });
    fs.mkdirSync(path.join(targetDir, "skills", "bili-context"), { recursive: true });
    fs.mkdirSync(path.join(targetDir, "assets"), { recursive: true });
    fs.mkdirSync(path.join(targetDir, "bin"), { recursive: true });

    // 1. plugin.json (root manifest; logo present so `--strict` emits zero warnings).
    const pluginJson = {
        name: "billion-context",
        displayName: "Billion Context",
        version,
        description: "Zero-proxy context compression (acp-kernel), tool-output offloading, and automatic thread handoff for Antigravity.",
        logo: "assets/logo.svg",
        author: {
            name: "billion-context",
            url: "https://github.com/ranxianglei/billion-context",
        },
        homepage: "https://github.com/ranxianglei/billion-context",
        repository: "https://github.com/ranxianglei/billion-context",
    };

    // 2. Root hooks.json — Antigravity ONLY loads root hooks.json (F3).
    //    NEVER register PreToolUse (AC-1 / historical F12 guard).
    //    Use Windows-safe portable hook commands (bare `node` + double-quoted
    //    forward-slash path, avoiding POSIX-only single quotes; M-4).
    //    PostToolUse uses `matcher: "*"` because Antigravity's Go host uses
    //    RE2 regexes which lack negative lookahead (?!...); bili's own tools
    //    and protected orchestration tools are filtered in `isProtectedOrOwnTool`
    //    inside `dist/antigravity-hook.js` (H-4).
    const hookNodeBin = opts.nodeExecPath ? quoteCmdArg(opts.nodeExecPath) : "node";
    const hookCmd = (event: string) =>
        `${hookNodeBin} ${quoteCmdArg(hookEntryPath)} --event ${event}`;

    const hooksJson = {
        "billion-context": {
            SessionStart: [
                { type: "command", command: hookCmd("SessionStart"), timeout: 15 },
            ],
            PreInvocation: [
                { type: "command", command: hookCmd("PreInvocation"), timeout: 10 },
            ],
            PostToolUse: [
                {
                    matcher: "*",
                    hooks: [
                        { type: "command", command: hookCmd("PostToolUse"), timeout: 15 },
                    ],
                },
            ],
            Stop: [
                { type: "command", command: hookCmd("Stop"), timeout: 10 },
            ],
        },
    };

    // 3. mcp_config.json — eager: true on all 5 tools so schemas are visible upfront.
    const mcpConfigJson = {
        mcpServers: {
            bili: {
                command: nodeExec,
                args: [mcpEntryPath],
                timeoutSeconds: 60,
                tools: {
                    compress: { eager: true },
                    decompress: { eager: true },
                    search_context: { eager: true },
                    acp_status: { eager: true },
                    bili_handoff: { eager: true },
                },
            },
        },
    };

    // 4. Cross-platform handoff shims:
    // - bin/bili-agy-handoff (POSIX sh, chmod 0755)
    // - bin/bili-agy-handoff.cmd (Windows CMD / PowerShell batch shim)
    // - bin/bili-agy-handoff.mjs (cross-shell Node launcher so `node "<path>"`
    //   works identically in PowerShell, CMD, bash, and sh without `&` quoting issues)
    const handoffPosixPath = path.join(targetDir, "bin", "bili-agy-handoff");
    const handoffCmdPath = path.join(targetDir, "bin", "bili-agy-handoff.cmd");
    const handoffBinPath = platform === "win32" ? handoffCmdPath : handoffPosixPath;
    const handoffShim = `#!/usr/bin/env sh\nexec ${shellQuote(nodeExec)} ${shellQuote(handoffEntryPath)} "$@"\n`;
    const handoffCmdShim = `@echo off\r\n"${escapeWindowsCmdQuoted(nodeExec)}" "${escapeWindowsCmdQuoted(handoffEntryPath)}" %*\r\n`;
    const handoffMjsShim =
        `import { spawnSync } from "node:child_process";\n` +
        `const res = spawnSync(${JSON.stringify(nodeExec)}, [${JSON.stringify(handoffEntryPath)}, ...process.argv.slice(2)], { stdio: "inherit" });\n` +
        `process.exit(res.status ?? 1);\n`;

    const filesWritten: string[] = [];
    const writeFile = (relPath: string, content: string, mode?: number) => {
        const abs = path.join(targetDir, relPath);
        fs.writeFileSync(abs, content, "utf8");
        if (mode !== undefined) {
            fs.chmodSync(abs, mode);
        }
        filesWritten.push(relPath);
    };

    writeFile("plugin.json", JSON.stringify(pluginJson, null, 2) + "\n");
    writeFile("hooks.json", JSON.stringify(hooksJson, null, 2) + "\n");
    writeFile("mcp_config.json", JSON.stringify(mcpConfigJson, null, 2) + "\n");
    writeFile("bin/bili-agy-handoff", handoffShim, 0o755);
    writeFile("bin/bili-agy-handoff.cmd", handoffCmdShim);
    writeFile("bin/bili-agy-handoff.mjs", handoffMjsShim);

    // 5. Static assets: rules/AGENTS.md, skills/bili-context/SKILL.md, assets/logo.svg.
    // Render the platform-safe rooted handoff command directly into rules and
    // skill docs so both POSIX and Windows agents can run manual handoffs
    // before receiving a PreInvocation advisory.
    const resolvedHandoffCmd = formatHandoffShellCommand("threshold", { PLUGIN_ROOT: installDir }, platform);
    const renderGuidanceAsset = (srcRel: string, dstRel: string) => {
        const src = path.join(assetsDir, srcRel);
        const raw = fs.readFileSync(src, "utf8");
        const rendered = raw.replaceAll(
            'node "<pluginDir>/bin/bili-agy-handoff.mjs" --reason threshold',
            resolvedHandoffCmd,
        );
        writeFile(dstRel, rendered);
    };

    renderGuidanceAsset(path.join("rules", "AGENTS.md"), path.join("rules", "AGENTS.md"));
    renderGuidanceAsset(path.join("skills", "bili-context", "SKILL.md"), path.join("skills", "bili-context", "SKILL.md"));

    const copyAsset = (srcRel: string, dstRel: string) => {
        const src = path.join(assetsDir, srcRel);
        const dst = path.join(targetDir, dstRel);
        fs.copyFileSync(src, dst);
        filesWritten.push(dstRel);
    };
    copyAsset("logo.svg", path.join("assets", "logo.svg"));

    return {
        pluginDir: targetDir,
        version,
        hookEntryPath,
        mcpEntryPath,
        handoffEntryPath,
        handoffBinPath,
        files: filesWritten,
    };
}
