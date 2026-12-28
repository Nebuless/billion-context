import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
    LAUNCH_CLIENTS,
    isLaunchClient,
    baseClientName,
    discoverRoutes,
    buildGeminiEnv,
    buildIflowEnv,
    buildQwenEnv,
    buildAntigravityEnv,
    antigravityRunModePinned,
    antigravitySupportsNoServer,
    launcherInjectMcp,
} from "../src/launcher.ts";
import {
    QWEN_DEFAULT_MODEL_HOSTS,
    readGeminiEnvConfig,
    readIflowEnvConfig,
    readAntigravityEnvConfig,
    loadClientConfig,
} from "../src/client-config.ts";

const ORIGIN = "http://127.0.0.1:8787";

const EMPTY_ROUTES = { httpsDomains: [] as string[], httpRewrites: [] as { key: string; realUpstream: string }[], httpsRewrites: [] as { key: string; realUpstream: string }[], httpEnvRoutes: [] as { key: string; realUpstream: string }[] };

test("launch client registry includes gemini/iflow/qwen (#1047)", () => {
    for (const c of ["gemini", "iflow", "qwen"] as const) {
        assert.equal(isLaunchClient(c), true);
        assert.equal(baseClientName(c), c);
        assert.ok(LAUNCH_CLIENTS.includes(c as (typeof LAUNCH_CLIENTS)[number]));
    }
});

test("launch client registry includes antigravity (#2115)", () => {
    assert.equal(isLaunchClient("antigravity"), true);
    assert.equal(baseClientName("antigravity"), "antigravity");
    assert.ok(LAUNCH_CLIENTS.includes("antigravity"));
});

test("discoverRoutes: gemini default → GOOGLE_GEMINI_BASE_URL /bili/ rewrite of generativelanguage", () => {
    assert.deepEqual(discoverRoutes("gemini", {}), {
        ...EMPTY_ROUTES,
        httpRewrites: [{ key: "GOOGLE_GEMINI_BASE_URL", realUpstream: "https://generativelanguage.googleapis.com" }],
    });
});

test("discoverRoutes: gemini relay-wrapped GOOGLE_GEMINI_BASE_URL unwraps back to the real upstream", () => {
    const wrapped = `${ORIGIN}/bili/https://generativelanguage.googleapis.com`;
    const routes = discoverRoutes("gemini", { gemini: { baseUrl: wrapped } });
    assert.deepEqual(routes.httpRewrites, [{ key: "GOOGLE_GEMINI_BASE_URL", realUpstream: "https://generativelanguage.googleapis.com" }]);
});

test("discoverRoutes: gemini custom plain upstream passes through unwrapped", () => {
    const routes = discoverRoutes("gemini", { gemini: { baseUrl: "http://llm.internal:9000/v1beta" } });
    assert.deepEqual(routes.httpRewrites, [{ key: "GOOGLE_GEMINI_BASE_URL", realUpstream: "http://llm.internal:9000/v1beta" }]);
    assert.deepEqual(routes.httpsDomains, []);
});

test("discoverRoutes: gemini unparseable GOOGLE_GEMINI_BASE_URL → empty routes (client keeps its own default)", () => {
    assert.deepEqual(discoverRoutes("gemini", { gemini: { baseUrl: "not a url" } }), EMPTY_ROUTES);
});

test("discoverRoutes: iflow default → IFLOW_BASE_URL /bili/ rewrite of apis.iflow.cn/v1", () => {
    assert.deepEqual(discoverRoutes("iflow", {}), {
        ...EMPTY_ROUTES,
        httpRewrites: [{ key: "IFLOW_BASE_URL", realUpstream: "https://apis.iflow.cn/v1" }],
    });
});

test("discoverRoutes: iflow relay-wrapped IFLOW_BASE_URL unwraps back to the real upstream", () => {
    const wrapped = `${ORIGIN}/bili/https://apis.iflow.cn/v1`;
    const routes = discoverRoutes("iflow", { iflow: { baseUrl: wrapped } });
    assert.deepEqual(routes.httpRewrites, [{ key: "IFLOW_BASE_URL", realUpstream: "https://apis.iflow.cn/v1" }]);
});

test("discoverRoutes: iflow custom plain upstream passes through unwrapped", () => {
    const routes = discoverRoutes("iflow", { iflow: { baseUrl: "http://llm.internal:9000/v1" } });
    assert.deepEqual(routes.httpRewrites, [{ key: "IFLOW_BASE_URL", realUpstream: "http://llm.internal:9000/v1" }]);
});

test("discoverRoutes: iflow unparseable IFLOW_BASE_URL → empty routes (client keeps its own default)", () => {
    assert.deepEqual(discoverRoutes("iflow", { iflow: { baseUrl: "not a url" } }), EMPTY_ROUTES);
});

test("discoverRoutes: gemini/iflow blank base URL behaves like unset (default upstream)", () => {
    assert.deepEqual(discoverRoutes("gemini", { gemini: { baseUrl: "   " } }).httpRewrites,
        [{ key: "GOOGLE_GEMINI_BASE_URL", realUpstream: "https://generativelanguage.googleapis.com" }]);
    assert.deepEqual(discoverRoutes("iflow", { iflow: { baseUrl: "" } }).httpRewrites,
        [{ key: "IFLOW_BASE_URL", realUpstream: "https://apis.iflow.cn/v1" }]);
});

test("discoverRoutes: qwen default → cert-MITM whitelist of stock Qwen/DashScope + third-party hosts", () => {
    const routes = discoverRoutes("qwen", {});
    assert.deepEqual(routes.httpsDomains, QWEN_DEFAULT_MODEL_HOSTS.map((h) => h.toLowerCase()));
    assert.deepEqual(routes.httpRewrites, []);
    assert.deepEqual(routes.httpsRewrites, []);
    assert.deepEqual(routes.httpEnvRoutes, []);
});

test("discoverRoutes: antigravity default → CLOUD_CODE_URL /bili/ rewrite of daily-cloudcode-pa.googleapis.com (#2115)", () => {
    assert.deepEqual(discoverRoutes("antigravity", {}), {
        ...EMPTY_ROUTES,
        httpRewrites: [{ key: "CLOUD_CODE_URL", realUpstream: "https://daily-cloudcode-pa.googleapis.com" }],
    });
});

test("discoverRoutes: antigravity relay-wrapped CLOUD_CODE_URL unwraps back to the real upstream", () => {
    const wrapped = `${ORIGIN}/bili/https://cloudcode-pa.googleapis.com`;
    const routes = discoverRoutes("antigravity", { antigravity: { baseUrl: wrapped } });
    assert.deepEqual(routes.httpRewrites, [{ key: "CLOUD_CODE_URL", realUpstream: "https://cloudcode-pa.googleapis.com" }]);
});

test("discoverRoutes: antigravity custom plain upstream passes through unwrapped", () => {
    const routes = discoverRoutes("antigravity", { antigravity: { baseUrl: "http://llm.internal:9000/v1beta" } });
    assert.deepEqual(routes.httpRewrites, [{ key: "CLOUD_CODE_URL", realUpstream: "http://llm.internal:9000/v1beta" }]);
    assert.deepEqual(routes.httpsDomains, []);
});

test("discoverRoutes: antigravity unparseable CLOUD_CODE_URL → empty routes (client keeps its own default)", () => {
    assert.deepEqual(discoverRoutes("antigravity", { antigravity: { baseUrl: "not a url" } }), EMPTY_ROUTES);
});

test("discoverRoutes: antigravity blank base URL behaves like unset (default upstream)", () => {
    assert.deepEqual(discoverRoutes("antigravity", { antigravity: { baseUrl: "   " } }).httpRewrites,
        [{ key: "CLOUD_CODE_URL", realUpstream: "https://daily-cloudcode-pa.googleapis.com" }]);
});

test("buildGeminiEnv: wraps the rewrite target under /bili/, no proxy/CA env (GATEWAY mode goes direct)", () => {
    const base: NodeJS.ProcessEnv = { GEMINI_API_KEY: "k", PATH: "/bin" };
    const env = buildGeminiEnv(
        ORIGIN,
        "/ca/root-ca.pem",
        [{ key: "GOOGLE_GEMINI_BASE_URL", realUpstream: "https://generativelanguage.googleapis.com" }],
        [],
        base,
    );
    assert.equal(env.GOOGLE_GEMINI_BASE_URL, `${ORIGIN}/bili/https://generativelanguage.googleapis.com`);
    assert.equal(env.BILLION_CONTEXT_PROXY, ORIGIN);
    assert.equal(env.GEMINI_API_KEY, "k");
    assert.equal(env.PATH, "/bin");
    assert.equal(env.HTTPS_PROXY, undefined);
    assert.equal(env.NODE_EXTRA_CA_CERTS, undefined);
});

test("buildGeminiEnv: never double-wraps an already-bili upstream", () => {
    const env = buildGeminiEnv(
        ORIGIN,
        "/ca/root-ca.pem",
        [{ key: "GOOGLE_GEMINI_BASE_URL", realUpstream: `${ORIGIN}/bili/https://generativelanguage.googleapis.com` }],
        [],
        {},
    );
    assert.equal(env.GOOGLE_GEMINI_BASE_URL, `${ORIGIN}/bili/https://generativelanguage.googleapis.com`);
});

test("buildIflowEnv: sets BOTH documented env spellings to the /bili/ wrapped upstream", () => {
    const env = buildIflowEnv(
        ORIGIN,
        "/ca/root-ca.pem",
        [{ key: "IFLOW_BASE_URL", realUpstream: "https://apis.iflow.cn/v1" }],
        [],
        {},
    );
    assert.equal(env.IFLOW_BASE_URL, `${ORIGIN}/bili/https://apis.iflow.cn/v1`);
    assert.equal(env.IFLOW_baseUrl, env.IFLOW_BASE_URL);
    assert.equal(env.BILLION_CONTEXT_PROXY, ORIGIN);
    assert.equal(env.HTTPS_PROXY, undefined);
});

test("buildQwenEnv: HTTPS_PROXY + additive root CA + loopback NO_PROXY (undici EnvHttpProxyAgent route)", () => {
    const env = buildQwenEnv(ORIGIN, "/ca/root-ca.pem", { HOME: "/home/u" });
    assert.equal(env.HTTPS_PROXY, ORIGIN);
    assert.equal(env.NODE_EXTRA_CA_CERTS, "/ca/root-ca.pem");
    assert.equal(env.BILLION_CONTEXT_PROXY, ORIGIN);
    assert.equal(env.NO_PROXY, "localhost,127.0.0.1,::1");
    assert.equal(env.no_proxy, "localhost,127.0.0.1,::1");
    assert.equal(env.HOME, "/home/u");
});

test("buildAntigravityEnv: wraps CLOUD_CODE_URL under /bili/, sets AGY_CLI_AUTO_COMPACT_OVERRIDE=100%, no proxy/CA env (#2115)", () => {
    const base: NodeJS.ProcessEnv = { PATH: "/bin" };
    const env = buildAntigravityEnv(
        ORIGIN,
        "/ca/root-ca.pem",
        [{ key: "CLOUD_CODE_URL", realUpstream: "https://cloudcode-pa.googleapis.com" }],
        [],
        base,
    );
    assert.equal(env.CLOUD_CODE_URL, `${ORIGIN}/bili/https://cloudcode-pa.googleapis.com`);
    assert.equal(env.AGY_CLI_AUTO_COMPACT_OVERRIDE, "100%");
    assert.equal(env.GOOGLE_GEMINI_BASE_URL, undefined);
    assert.equal(env.AGY_LLM_GATEWAY_URL, undefined);
    assert.equal(env.BILLION_CONTEXT_PROXY, ORIGIN);
    assert.equal(env.PATH, "/bin");
    assert.equal(env.HTTPS_PROXY, undefined);
    assert.equal(env.NODE_EXTRA_CA_CERTS, undefined);
});

test("buildAntigravityEnv: preserves user AGY_CLI_AUTO_COMPACT_OVERRIDE and wraps independent GOOGLE_GEMINI_BASE_URL / AGY_LLM_GATEWAY_URL", () => {
    const env = buildAntigravityEnv(
        ORIGIN,
        "/ca/root-ca.pem",
        [
            { key: "CLOUD_CODE_URL", realUpstream: "https://daily-cloudcode-pa.googleapis.com" },
            { key: "GOOGLE_GEMINI_BASE_URL", realUpstream: "https://generativelanguage.googleapis.com" },
            { key: "AGY_LLM_GATEWAY_URL", realUpstream: "https://gw.corp.example/v1" },
        ],
        [],
        { AGY_CLI_AUTO_COMPACT_OVERRIDE: "800K" },
    );
    assert.equal(env.CLOUD_CODE_URL, `${ORIGIN}/bili/https://daily-cloudcode-pa.googleapis.com`);
    assert.equal(env.GOOGLE_GEMINI_BASE_URL, `${ORIGIN}/bili/https://generativelanguage.googleapis.com`);
    assert.equal(env.AGY_LLM_GATEWAY_URL, `${ORIGIN}/bili/https://gw.corp.example/v1`);
    assert.equal(env.AGY_CLI_AUTO_COMPACT_OVERRIDE, "800K");
});

test("discoverRoutes(antigravity): adds GOOGLE_GEMINI_BASE_URL in Gemini API mode and AGY_LLM_GATEWAY_URL in gateway mode", () => {
    const geminiRoutes = discoverRoutes("antigravity", {
        antigravity: { geminiApiMode: true },
    });
    assert.deepEqual(geminiRoutes.httpRewrites, [
        { key: "CLOUD_CODE_URL", realUpstream: "https://daily-cloudcode-pa.googleapis.com" },
        { key: "GOOGLE_GEMINI_BASE_URL", realUpstream: "https://generativelanguage.googleapis.com" },
    ]);

    const customRoutes = discoverRoutes("antigravity", {
        antigravity: {
            geminiApiMode: true,
            geminiBaseUrl: "https://gemini-relay.internal/v1beta",
            gatewayUrl: "https://gw.corp.example",
        },
    });
    assert.deepEqual(customRoutes.httpRewrites, [
        { key: "CLOUD_CODE_URL", realUpstream: "https://daily-cloudcode-pa.googleapis.com" },
        { key: "GOOGLE_GEMINI_BASE_URL", realUpstream: "https://gemini-relay.internal/v1beta" },
        { key: "AGY_LLM_GATEWAY_URL", realUpstream: "https://gw.corp.example" },
    ]);
});

test("antigravityRunModePinned: pins management subcommands and explicit server flags, not interactive/acp/agentview/print prompts", () => {
    assert.equal(antigravityRunModePinned([]), false);
    assert.equal(antigravityRunModePinned(["acp", "--gemini-dir", ".gemini"]), false);
    assert.equal(antigravityRunModePinned(["agentview"]), false);
    assert.equal(antigravityRunModePinned(["--model", "gemini-4-neon", "fix bug"]), false);
    assert.equal(antigravityRunModePinned(["--remote-agent", "acp"]), false);
    assert.equal(antigravityRunModePinned(["-p", "help"]), false);
    assert.equal(antigravityRunModePinned(["--print", "login"]), false);
    assert.equal(antigravityRunModePinned(["--print=server"]), false);
    assert.equal(antigravityRunModePinned(["-i", "usage"]), false);
    assert.equal(antigravityRunModePinned(["-r", "sess-1", "acp"]), false);
    assert.equal(antigravityRunModePinned(["--output-format", "json", "-p", "status"]), false);
    assert.equal(antigravityRunModePinned(["--no-server", "acp"]), true);
    assert.equal(antigravityRunModePinned(["acp", "--no-server"]), true);
    assert.equal(antigravityRunModePinned(["-server"]), true);
    assert.equal(antigravityRunModePinned(["-server=http://127.0.0.1:9999"]), true);
    assert.equal(antigravityRunModePinned(["-no-server"]), true);
    assert.equal(antigravityRunModePinned(["--no-server=true"]), true);
    assert.equal(antigravityRunModePinned(["--server"]), true);
    assert.equal(antigravityRunModePinned(["server", "status"]), true);
    assert.equal(antigravityRunModePinned(["--remote-agent", "server", "status"]), true);
    assert.equal(antigravityRunModePinned(["login"]), true);
    assert.equal(antigravityRunModePinned(["mcp", "list"]), true);
    assert.equal(antigravityRunModePinned(["agent", "list"]), true);
    assert.equal(antigravityRunModePinned(["agents"]), true);
    assert.equal(antigravityRunModePinned(["changelog"]), true);
    assert.equal(antigravityRunModePinned(["conversations", "list"]), true);
    assert.equal(antigravityRunModePinned(["plugins", "list"]), true);
    assert.equal(antigravityRunModePinned(["mic-serve"]), true);
    assert.equal(antigravityRunModePinned(["remote-control", "status"]), true);
    assert.equal(antigravityRunModePinned(["--help"]), true);
    assert.equal(antigravityRunModePinned(["acp", "--help"]), true);
});

test("antigravitySupportsNoServer: detects --no-server on stderr (real agy behavior) as well as stdout", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-agy-help-"));
    try {
        const stderrScript = path.join(tmpDir, "help-stderr.mjs");
        const stdoutScript = path.join(tmpDir, "help-stdout.mjs");
        const noFlagScript = path.join(tmpDir, "help-none.mjs");
        fs.writeFileSync(stderrScript, "process.stderr.write('Usage:\\n  --no-server  Embedded\\n');");
        fs.writeFileSync(stdoutScript, "process.stdout.write('Usage:\\n  --no-server  Embedded\\n');");
        fs.writeFileSync(noFlagScript, "process.stderr.write('Usage:\\n  --model  Model\\n');");
        assert.equal(antigravitySupportsNoServer(process.execPath, [stderrScript]), true);
        assert.equal(antigravitySupportsNoServer(process.execPath, [stdoutScript]), true);
        assert.equal(antigravitySupportsNoServer(process.execPath, [noFlagScript]), false);
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test("readAntigravityEnvConfig: detects Gemini API mode & gateway from env, settings.json, --gemini-dir/--app-data-dir/--settings, and config.json", () => {
    assert.equal(readAntigravityEnvConfig({ GEMINI_API_KEY: "test-key" }).geminiApiMode, true);
    assert.equal(readAntigravityEnvConfig({ GOOGLE_GEMINI_BASE_URL: "https://relay.example" }).geminiBaseUrl, "https://relay.example");
    assert.equal(readAntigravityEnvConfig({ AGY_LLM_GATEWAY_URL: "https://gw.example" }).gatewayUrl, "https://gw.example");
    assert.equal(readAntigravityEnvConfig({ AGY_CLI_AUTO_COMPACT_OVERRIDE: "80%" }).autoCompactOverride, "80%");

    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "bili-agy-settings-"));
    try {
        const settingsDir = path.join(tmpHome, ".gemini", "antigravity-cli");
        fs.mkdirSync(settingsDir, { recursive: true });
        fs.writeFileSync(path.join(settingsDir, "settings.json"), JSON.stringify({ modelProvider: "gemini" }));
        assert.equal(readAntigravityEnvConfig({}, tmpHome).geminiApiMode, true);

        // --settings inline override can flip modelProvider off or on
        assert.equal(readAntigravityEnvConfig({}, tmpHome, ["--settings", JSON.stringify({ modelProvider: "cloudcode" })]).geminiApiMode, undefined);

        // --gemini-dir + --app-data-dir (as agy acp uses) + config/config.json gateway.url
        const customGemini = path.join(tmpHome, "custom-gemini");
        const acpAppDir = path.join(customGemini, "antigravity-acp");
        fs.mkdirSync(acpAppDir, { recursive: true });
        fs.writeFileSync(path.join(acpAppDir, "settings.json"), JSON.stringify({ modelProvider: "gemini" }));
        fs.mkdirSync(path.join(customGemini, "config"), { recursive: true });
        fs.writeFileSync(path.join(customGemini, "config", "config.json"), JSON.stringify({ gateway: { url: "https://gw.config.example" } }));

        const cliCfg = readAntigravityEnvConfig({}, tmpHome, ["acp", "--gemini-dir", customGemini, "--app-data-dir", "antigravity-acp"]);
        assert.equal(cliCfg.geminiApiMode, true);
        assert.equal(cliCfg.gatewayUrl, "https://gw.config.example");

        // --settings file path override
        const settingsFile = path.join(tmpHome, "session-settings.json");
        fs.writeFileSync(settingsFile, JSON.stringify({ modelProvider: "gemini" }));
        assert.equal(readAntigravityEnvConfig({}, undefined, ["--settings", settingsFile]).geminiApiMode, true);
    } finally {
        fs.rmSync(tmpHome, { recursive: true, force: true });
    }
});

test("buildAntigravityEnv: never double-wraps an already-bili upstream", () => {
    const env = buildAntigravityEnv(
        ORIGIN,
        "/ca/root-ca.pem",
        [{ key: "CLOUD_CODE_URL", realUpstream: `${ORIGIN}/bili/https://cloudcode-pa.googleapis.com` }],
        [],
        {},
    );
    assert.equal(env.CLOUD_CODE_URL, `${ORIGIN}/bili/https://cloudcode-pa.googleapis.com`);
});

test("launcherInjectMcp: gemini/iflow/qwen/antigravity stay wire-only (closed/unverified MCP surfaces, v1 pure wire)", () => {
    for (const base of ["gemini", "iflow", "qwen", "antigravity"]) {
        assert.equal(launcherInjectMcp({}, base), false);
    }
    assert.equal(launcherInjectMcp({}, "claude"), true);
    assert.equal(launcherInjectMcp({ BILI_LAUNCHER_PLUGIN: "0" }, "claude"), false);
});

test("readGeminiEnvConfig: captures user-exported GOOGLE_GEMINI_BASE_URL as relay source", () => {
    assert.equal(readGeminiEnvConfig({ GOOGLE_GEMINI_BASE_URL: "http://llm.internal:9000/v1beta" }).baseUrl, "http://llm.internal:9000/v1beta");
    assert.equal(readGeminiEnvConfig({}).baseUrl, undefined);
    assert.equal(readGeminiEnvConfig({ GOOGLE_GEMINI_BASE_URL: "   " }).baseUrl, undefined);
});

test("readIflowEnvConfig: IFLOW_BASE_URL wins over IFLOW_baseUrl", () => {
    assert.equal(readIflowEnvConfig({ IFLOW_BASE_URL: "https://a.example/v1", IFLOW_baseUrl: "https://b.example/v1" }).baseUrl, "https://a.example/v1");
    assert.equal(readIflowEnvConfig({ IFLOW_baseUrl: "https://b.example/v1" }).baseUrl, "https://b.example/v1");
    assert.equal(readIflowEnvConfig({}).baseUrl, undefined);
});

test("readAntigravityEnvConfig: captures user-exported CLOUD_CODE_URL as relay source (#2115)", () => {
    assert.equal(readAntigravityEnvConfig({ CLOUD_CODE_URL: "http://llm.internal:9000/v1beta" }).baseUrl, "http://llm.internal:9000/v1beta");
    assert.equal(readAntigravityEnvConfig({}).baseUrl, undefined);
    assert.equal(readAntigravityEnvConfig({ CLOUD_CODE_URL: "   " }).baseUrl, undefined);
});

test("loadClientConfig: exposes gemini/iflow/antigravity sections from env", () => {
    const env: NodeJS.ProcessEnv = {
        ...process.env,
        GOOGLE_GEMINI_BASE_URL: "http://x.example:9000/v1beta",
        IFLOW_BASE_URL: "https://y.example/v1",
        CLOUD_CODE_URL: "https://z.example",
    };
    const cfg = loadClientConfig(env, process.cwd());
    assert.equal(cfg.gemini?.baseUrl, "http://x.example:9000/v1beta");
    assert.equal(cfg.iflow?.baseUrl, "https://y.example/v1");
    assert.equal(cfg.antigravity?.baseUrl, "https://z.example");
});
