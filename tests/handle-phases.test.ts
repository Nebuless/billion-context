import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { Readable } from "node:stream";
import { createCore, defaultConfig } from "acp-kernel";
import type { ProxyOptions } from "../src/config.js";
import { DecodedRequestAdmission } from "../src/request-body-budget.js";
import type { AdminCtx } from "../src/server/admin.js";
import {
    createHandlePhaseContext,
    dispatchHandlePhases,
    forwardVerbatimFallback,
    runAdmissionAndRouteTriagePhase,
    runLaneDivertsPhase,
    runSessionBindingPhase,
    runTurnPrepareAndForwardPhase,
    type HandlePhaseContext,
    type HandlePhaseDeps,
    type HandlePhaseResult,
} from "../src/server/handle.js";
import { createSession } from "../src/session.js";

const TEST_OPTS: ProxyOptions = {
    port: 8787,
    host: "127.0.0.1",
    upstream: "https://api.anthropic.com",
    routes: {},
    modelContextLimit: 200000,
    kernelConfig: { blocks: [], messageRefs: [], nudge: {}, stats: {}, nextBlockId: 0, nextRunId: 0 } as never,
    compress: { injectTool: true, injectNudge: true },
    promptCache: { routing: "auto" },
    sessionHeader: "",
    log: false,
    debug: false,
    passthrough: false,
    autoUpdate: false,
    compat: { roles: {} },
    streamErrorShape: "protocol",
    passthroughSource: null,
    autoRestartOnUpdate: false,
    updateTag: "latest",
    advisoryCheck: false,
    releaseNotesCheck: false,
    mitm: { enabled: false, domains: [] },
};

function makeFakeReq(method: string, url: string, headers: Record<string, string> = {}, body?: string): http.IncomingMessage {
    const stream = body === undefined ? Readable.from([]) : Readable.from([Buffer.from(body, "utf8")]);
    // SAFETY: test stub attaches only the IncomingMessage request fields read by handleRequest phases.
    const req = stream as unknown as http.IncomingMessage;
    Object.assign(req, {
        method,
        url,
        headers: { host: "127.0.0.1:8787", ...headers },
        socket: { localPort: 8787, remoteAddress: "127.0.0.1" },
    });
    return req;
}

interface CapturedRes {
    res: http.ServerResponse;
    status: number;
    headers: Record<string, unknown>;
    body: () => string;
}

function makeFakeRes(): CapturedRes {
    const chunks: Buffer[] = [];
    const state = {
        writableEnded: false,
        headersSent: false,
        destroyed: false,
        writeHead(status: number, hdrs?: Record<string, unknown>) {
            cap.status = status;
            if (hdrs) cap.headers = hdrs;
            state.headersSent = true;
            return res;
        },
        write(chunk: string | Buffer) {
            chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
            return true;
        },
        end(chunk?: string | Buffer) {
            if (chunk !== undefined) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
            state.writableEnded = true;
            return res;
        },
        setHeader(k: string, v: unknown) {
            cap.headers[k.toLowerCase()] = v;
        },
        getHeader(k: string) {
            return cap.headers[k.toLowerCase()];
        },
        on() { return res; },
        once() { return res; },
        removeListener() { return res; },
    };
    // SAFETY: test double implements the ServerResponse surface used by phase handlers.
    const res = state as unknown as http.ServerResponse;
    const cap: CapturedRes = {
        res,
        status: 0,
        headers: {},
        body: () => Buffer.concat(chunks).toString("utf8"),
    };
    return cap;
}

function makeAdminCtx(): AdminCtx {
    return {
        opts: TEST_OPTS,
        core: createCore(),
        config: defaultConfig(200000),
        log: () => {},
        instanceId: "test-inst",
        instanceStartedAt: Date.now(),
        proxyWatchers: new Set<number>(),
        initialWatcherPid: null,
        bootReady: () => true,
    };
}

function makePhaseCtx(method: string, url: string, headers: Record<string, string> = {}, body?: string): { ctx: HandlePhaseContext; cap: CapturedRes } {
    const cap = makeFakeRes();
    const ctx = createHandlePhaseContext(
        makeFakeReq(method, url, headers, body),
        cap.res,
        TEST_OPTS,
        createCore(),
        defaultConfig(200000),
        () => {},
        "test-inst",
        Date.now(),
        new Set<number>(),
        null,
        makeAdminCtx(),
        new DecodedRequestAdmission(),
        new AbortController().signal,
    );
    return { ctx, cap };
}

test("dispatchHandlePhases short-circuits when admissionPhase responds", async () => {
    const { ctx } = makePhaseCtx("GET", "/__bili/health");
    const visited: string[] = [];
    const deps: HandlePhaseDeps = {
        admissionPhase: async (): Promise<HandlePhaseResult> => {
            visited.push("admission");
            return "responded";
        },
        sessionBindingPhase: async () => {
            visited.push("session");
            return "continue";
        },
        laneDivertsPhase: async () => {
            visited.push("diverts");
            return "continue";
        },
        turnPreparePhase: async () => {
            visited.push("prepare");
        },
        verbatimFallback: async () => {
            visited.push("fallback");
        },
    };
    await dispatchHandlePhases(ctx, deps);
    assert.deepEqual(visited, ["admission"]);
});

test("dispatchHandlePhases bypasses pipeline phases and runs verbatimFallback when enterPipeline is false", async () => {
    const { ctx } = makePhaseCtx("GET", "/v1/models");
    const visited: string[] = [];
    await dispatchHandlePhases(ctx, {
        admissionPhase: async (c) => {
            visited.push("admission");
            c.enterPipeline = false;
            return "continue";
        },
        sessionBindingPhase: async () => {
            visited.push("session");
            return "continue";
        },
        laneDivertsPhase: async () => {
            visited.push("diverts");
            return "continue";
        },
        turnPreparePhase: async () => {
            visited.push("prepare");
        },
        verbatimFallback: async () => {
            visited.push("fallback");
        },
    });
    assert.deepEqual(visited, ["admission", "fallback"]);
});

test("dispatchHandlePhases stops downstream phases on sessionBindingPhase or laneDivertsPhase responded", async () => {
    for (const stopAt of ["session", "diverts"] as const) {
        const { ctx } = makePhaseCtx("POST", "/v1/messages");
        const visited: string[] = [];
        await dispatchHandlePhases(ctx, {
            admissionPhase: async (c) => {
                visited.push("admission");
                c.enterPipeline = true;
                return "continue";
            },
            sessionBindingPhase: async () => {
                visited.push("session");
                return stopAt === "session" ? "responded" : "continue";
            },
            laneDivertsPhase: async () => {
                visited.push("diverts");
                return stopAt === "diverts" ? "responded" : "continue";
            },
            turnPreparePhase: async () => {
                visited.push("prepare");
            },
            verbatimFallback: async () => {
                visited.push("fallback");
            },
        });
        assert.deepEqual(visited, stopAt === "session" ? ["admission", "session"] : ["admission", "session", "diverts"]);
    }
});

test("dispatchHandlePhases suppresses verbatimFallback when turnPreparePhase marks prepared or forwarded", async () => {
    const { ctx } = makePhaseCtx("POST", "/v1/messages");
    const visited: string[] = [];
    await dispatchHandlePhases(ctx, {
        admissionPhase: async (c) => {
            visited.push("admission");
            c.enterPipeline = true;
            return "continue";
        },
        sessionBindingPhase: async () => {
            visited.push("session");
            return "continue";
        },
        laneDivertsPhase: async () => {
            visited.push("diverts");
            return "continue";
        },
        turnPreparePhase: async (c) => {
            visited.push("prepare");
            c.forwarded = true;
        },
        verbatimFallback: async () => {
            visited.push("fallback");
        },
    });
    assert.deepEqual(visited, ["admission", "session", "diverts", "prepare"]);
});

test("runAdmissionAndRouteTriagePhase serves /__bili/health locally and returns responded", async () => {
    const { ctx, cap } = makePhaseCtx("GET", "/__bili/health");
    const outcome = await runAdmissionAndRouteTriagePhase(ctx);
    assert.equal(outcome, "responded");
    assert.equal(cap.status, 200);
    assert.equal(ctx.enterPipeline, false);
});

test("runAdmissionAndRouteTriagePhase keeps enterPipeline=false for x-bili-hop loop requests", async () => {
    const body = JSON.stringify({ model: "claude-sonnet-4-5", messages: [{ role: "user", content: "hi" }] });
    const { ctx } = makePhaseCtx("POST", "/v1/messages", { "x-bili-hop": "other-inst" }, body);
    const outcome = await runAdmissionAndRouteTriagePhase(ctx);
    assert.equal(outcome, "continue");
    assert.equal(ctx.hopMarker, "other-inst");
    assert.equal(ctx.enterPipeline, false);
});

test("runLaneDivertsPhase refuses dsh declared compaction locally without reaching turn prepare", async () => {
    const body = JSON.stringify({ model: "deepseek-chat", messages: [{ role: "user", content: "compact" }] });
    const { ctx, cap } = makePhaseCtx(
        "POST",
        "/v1/chat/completions",
        { "x-bili-plugin": "dsh", "x-bili-plugin-purpose": "compaction" },
        body,
    );
    ctx.protocol = "openai";
    ctx.parsed = JSON.parse(body);
    ctx.bodyBuffer = Buffer.from(body, "utf8");
    ctx.inboundBytes = ctx.bodyBuffer.length;
    ctx.inboundMsgs = 1;
    ctx.requestModel = "deepseek-chat";
    ctx.declaredPurpose = "compaction";
    ctx.pluginAgent = "dsh";
    ctx.session = createSession("sess-dsh-compact", { protocol: "openai", upstreamOrigin: "https://api.deepseek.com" });
    ctx.sessionId = ctx.session.id;

    const outcome = await runLaneDivertsPhase(ctx);
    assert.equal(outcome, "responded");
    assert.equal(cap.status, 422);
    const errBody = JSON.parse(cap.body()) as { bili_final?: boolean; error?: { code?: string } };
    assert.equal(errBody.bili_final, true);
    assert.equal(errBody.error?.code, "dsh_compaction_refused");
});

test("exported default phase references remain bound to real phase implementations", () => {
    assert.equal(typeof runSessionBindingPhase, "function");
    assert.equal(typeof runTurnPrepareAndForwardPhase, "function");
    assert.equal(typeof forwardVerbatimFallback, "function");
});
