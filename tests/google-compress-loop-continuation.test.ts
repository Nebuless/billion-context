import { test } from "node:test";
import assert from "node:assert/strict";
import { createCore, defaultConfig, type CoreMessage } from "acp-kernel";
import { googleToCore, type GoogleContent, type GooglePart } from "acp-kernel/wire";
import { buildVisibilityMarker } from "../src/loop/core.ts";
import { createGoogleAdapter, runCompressLoop } from "../src/loop/index.ts";
import { createSession } from "../src/session.ts";
import { stripRawStage } from "../src/marker/engine.ts";
import { wrapV1ResponseJson, wrapV1SseFrame } from "../src/v1internal.ts";
import { VALIDATORS } from "./wire-contract-fakes.ts";

function sse(obj: unknown): string {
    return `data: ${JSON.stringify(obj)}\n\n`;
}

function makeConversation() {
    const core = createCore();
    const config = defaultConfig(200_000);
    const session = createSession(`google-compress-cont-${Math.random().toString(36).slice(2)}`);
    const initialContents: GoogleContent[] = [
        { role: "user", parts: [{ text: "Write the full spec document and apply edits to the target files." }] },
        { role: "model", parts: [{ text: "Reading the repository files first." }] },
        { role: "user", parts: [{ text: "File A contents: " + "alpha ".repeat(120) }] },
        { role: "model", parts: [{ text: "Reviewed File A, reading File B." }] },
        { role: "user", parts: [{ text: "File B contents: " + "beta ".repeat(120) }] },
        { role: "model", parts: [{ text: "Reviewed File B, planning edits." }] },
        { role: "user", parts: [{ text: "Proceed with the edits." }] },
    ];
    const flat = googleToCore({ contents: initialContents });
    const turn = core.processTurn({ messages: flat.msgs, state: session.state, config, tokenCount: 0 });
    session.state = turn.state;
    return { core, config, session, initialContents, flat, turn };
}

test("google compress loop (claude-opus-5-5-high): preserves thought:true on round-2 rebuild after successful compress and continues turn", async () => {
    const { core, config, session, initialContents, flat, turn } = makeConversation();

    const round1Sse =
        sse({
            candidates: [{
                content: {
                    role: "model",
                    parts: [{
                        text: "I need to compress the range m00002 through m00005 before writing the edits.",
                        thought: true,
                    }],
                },
                index: 0,
            }],
        }) +
        sse({
            candidates: [{
                content: {
                    role: "model",
                    parts: [{
                        functionCall: {
                            id: "toolu_vrtx_compress_1",
                            name: "compress",
                            args: {
                                content: "m00002-m00005: file exploration\nRead File A and File B; ready to write spec edits.",
                            },
                        },
                        thoughtSignature: "sig-claude-opus-compress-1",
                    }],
                },
                index: 0,
            }],
        }) +
        sse({
            candidates: [{ content: { role: "model", parts: [] }, finishReason: "STOP", index: 0 }],
            usageMetadata: { promptTokenCount: 1200, candidatesTokenCount: 80, thoughtsTokenCount: 40 },
        });

    const round2Sse =
        sse({
            candidates: [{
                content: {
                    role: "model",
                    parts: [
                        { text: "Now applying the planned edit.", thought: true },
                        {
                            functionCall: {
                                id: "toolu_vrtx_edit_1",
                                name: "edit_file",
                                args: { Path: "/repo/spec.md", Target: "old", Replacement: "new" },
                            },
                            thoughtSignature: "sig-claude-opus-edit-2",
                        },
                    ],
                },
                index: 0,
            }],
        }) +
        sse({
            candidates: [{ content: { role: "model", parts: [] }, finishReason: "STOP", index: 0 }],
        });

    const capturedBodies: Array<{ contents?: GoogleContent[] }> = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
        capturedBodies.push(JSON.parse(String(init?.body ?? "{}")) as { contents?: GoogleContent[] });
        return new Response(round2Sse, { status: 200, headers: { "content-type": "text/event-stream" } });
    }) as typeof fetch;

    const chunks: string[] = [];
    try {
        const reqBody: Record<string, unknown> = { contents: initialContents };
        const adapter = createGoogleAdapter(reqBody, undefined, undefined, "claude-opus-5-5-high");
        for await (const chunk of runCompressLoop(
            new Response(round1Sse, { status: 200 }).body!,
            {
                core,
                config,
                messages: turn.messages,
                compressMessages: flat.msgs,
                session,
                protocol: "google",
                log: () => {},
            },
            reqBody,
            { url: "http://127.0.0.1:1/v1internal:streamGenerateContent?alt=sse", model: "claude-opus-5-5-high", headers: {} },
            adapter,
            "system prompt",
        )) {
            chunks.push(chunk.toString("utf8"));
        }
    } finally {
        globalThis.fetch = origFetch;
    }

    assert.equal(capturedBodies.length, 1, "round 2 re-request fired once");
    assert.deepEqual(VALIDATORS.google(capturedBodies[0], "claude-opus-5-5-high"), [], "round 2 body passes Google wire-contract validator (incl. WC-028)");
    const contents = capturedBodies[0]!.contents ?? [];
    assert.ok(contents.length >= 2, "round 2 body carries model turn and tool-result user turn");

    const lastUser = contents[contents.length - 1]!;
    const lastModel = contents[contents.length - 2]!;
    assert.equal(lastUser.role, "user", "round 2 contents must end with role:user");
    assert.equal(lastModel.role, "model", "preceding turn is role:model");

    const thoughtPart = lastModel.parts.find((p) => p.thought === true);
    assert.ok(thoughtPart, "round-1 reasoning keeps thought:true on round-2 rebuild (never degraded to plain text)");
    assert.match(String(thoughtPart.text), /compress the range m00002/);

    const callPart = lastModel.parts.find((p) => p.functionCall?.name === "compress");
    assert.ok(callPart, "compress functionCall present in round-2 model turn");
    assert.equal(callPart.thoughtSignature, "sig-claude-opus-compress-1", "functionCall thoughtSignature preserved");

    const frPart = lastUser.parts.find((p) => p.functionResponse?.name === "compress");
    assert.ok(frPart, "compress functionResponse present in round-2 trailing user turn");
    assert.equal(frPart.functionResponse?.id, "toolu_vrtx_compress_1");

    const out = chunks.join("");
    assert.ok(out.includes("edit_file"), "round 2 real tool call reached the client so the turn continues");
    assert.ok(!out.includes("saved.] folded at"), "visibility marker has no stray closing bracket before folded at");
});

test("google compress loop (claude-opus-5-5-high): failed decompress (Block b2 not found) preserves thought:true and returns tool error instead of ending run", async () => {
    const { core, config, session, initialContents, flat, turn } = makeConversation();

    const round1Sse =
        sse({
            candidates: [{
                content: {
                    role: "model",
                    parts: [
                        { text: "Let me restore block b2 to check the exact wording.", thought: true },
                        {
                            functionCall: {
                                id: "toolu_vrtx_decomp_1",
                                name: "decompress",
                                args: { blockId: "b2" },
                            },
                            thoughtSignature: "sig-claude-opus-decomp-1",
                        },
                    ],
                },
                index: 0,
            }],
        }) +
        sse({ candidates: [{ content: { role: "model", parts: [] }, finishReason: "STOP", index: 0 }] });

    const round2Sse =
        sse({
            candidates: [{
                content: {
                    role: "model",
                    parts: [{ text: "Block b2 does not exist; continuing with the file edits directly." }],
                },
                index: 0,
            }],
        }) +
        sse({ candidates: [{ content: { role: "model", parts: [] }, finishReason: "STOP", index: 0 }] });

    const capturedBodies: Array<{ contents?: GoogleContent[] }> = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
        capturedBodies.push(JSON.parse(String(init?.body ?? "{}")) as { contents?: GoogleContent[] });
        return new Response(round2Sse, { status: 200, headers: { "content-type": "text/event-stream" } });
    }) as typeof fetch;

    const chunks: string[] = [];
    try {
        const reqBody: Record<string, unknown> = { contents: initialContents };
        const adapter = createGoogleAdapter(reqBody, undefined, undefined, "claude-opus-5-5-high");
        for await (const chunk of runCompressLoop(
            new Response(round1Sse, { status: 200 }).body!,
            {
                core,
                config,
                messages: turn.messages,
                compressMessages: flat.msgs,
                session,
                protocol: "google",
                log: () => {},
            },
            reqBody,
            { url: "http://127.0.0.1:1/v1internal:streamGenerateContent?alt=sse", model: "claude-opus-5-5-high", headers: {} },
            adapter,
            "system prompt",
        )) {
            chunks.push(chunk.toString("utf8"));
        }
    } finally {
        globalThis.fetch = origFetch;
    }

    assert.equal(capturedBodies.length, 1, "failed block lookup re-requests so the model handles the tool error");
    assert.deepEqual(VALIDATORS.google(capturedBodies[0], "claude-opus-5-5-high"), [], "failed decompress round 2 passes Google wire-contract validator (incl. WC-028)");
    const contents = capturedBodies[0]!.contents ?? [];
    const lastUser = contents[contents.length - 1]!;
    const lastModel = contents[contents.length - 2]!;
    assert.equal(lastUser.role, "user", "round 2 ends with role:user functionResponse");
    assert.ok(lastModel.parts.some((p) => p.thought === true), "round-1 thought:true preserved on round 2");
    const fr = lastUser.parts.find((p) => p.functionResponse?.name === "decompress");
    assert.ok(fr, "decompress functionResponse delivered to model");
    assert.match(JSON.stringify(fr.functionResponse?.response), /Block b2 not found/);
    assert.ok(chunks.join("").includes("continuing with the file edits directly"), "model continued after tool error");
});

test("google compress loop: failed-only compress keeps functionCall/functionResponse (never trailing role:model receipt), works with visibilityMarkers=false, and trips signature breaker on repeat", async () => {
    const { core, config, session, initialContents, flat, turn } = makeConversation();

    const makeFailingCompressSse = (callId: string) =>
        sse({
            candidates: [{
                content: {
                    role: "model",
                    parts: [
                        { text: "Compressing range b99.", thought: true },
                        {
                            functionCall: {
                                id: callId,
                                name: "compress",
                                args: { content: [{ startId: "b99", endId: "b99", summary: "x".repeat(60) }] },
                            },
                            thoughtSignature: "sig-failed-compress",
                        },
                    ],
                },
                index: 0,
            }],
        }) +
        sse({ candidates: [{ content: { role: "model", parts: [] }, finishReason: "STOP", index: 0 }] });

    const round2RecoverySse =
        sse({
            candidates: [{
                content: {
                    role: "model",
                    parts: [{ text: "Recovered after compress validation error." }],
                },
                index: 0,
            }],
        }) +
        sse({ candidates: [{ content: { role: "model", parts: [] }, finishReason: "STOP", index: 0 }] });

    // Case 1: first-time failure recovers (even with visibilityMarkers=false) and ends with role:user
    const capturedBodies: Array<{ contents?: GoogleContent[] }> = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
        capturedBodies.push(JSON.parse(String(init?.body ?? "{}")) as { contents?: GoogleContent[] });
        return new Response(round2RecoverySse, { status: 200, headers: { "content-type": "text/event-stream" } });
    }) as typeof fetch;

    const chunks: string[] = [];
    try {
        const reqBody: Record<string, unknown> = { contents: initialContents };
        const adapter = createGoogleAdapter(reqBody, undefined, undefined, "claude-opus-5-5-high");
        for await (const chunk of runCompressLoop(
            new Response(makeFailingCompressSse("call_fail_1"), { status: 200 }).body!,
            {
                core,
                config,
                messages: turn.messages,
                compressMessages: flat.msgs,
                session,
                protocol: "google",
                visibilityMarkers: false,
                log: () => {},
            },
            reqBody,
            { url: "http://127.0.0.1:1/v1internal:streamGenerateContent?alt=sse", model: "claude-opus-5-5-high", headers: {} },
            adapter,
            "system prompt",
        )) {
            chunks.push(chunk.toString("utf8"));
        }
    } finally {
        globalThis.fetch = origFetch;
    }

    assert.equal(capturedBodies.length, 1, "first-time failed compress on google wire re-requests even with visibilityMarkers=false");
    assert.deepEqual(VALIDATORS.google(capturedBodies[0], "claude-opus-5-5-high"), [], "failed compress round 2 passes Google wire-contract validator (incl. WC-028)");
    const contents = capturedBodies[0]!.contents ?? [];
    const lastContent = contents[contents.length - 1]!;
    const prevContent = contents[contents.length - 2]!;
    assert.equal(lastContent.role, "user", "google wire must NEVER send a trailing role:model receipt");
    assert.ok(lastContent.parts.some((p) => p.functionResponse?.name === "compress"), "failure error rides native functionResponse");
    assert.ok(prevContent.parts.some((p) => p.thought === true), "model turn keeps thought:true");
    assert.ok(prevContent.parts.some((p) => p.functionCall?.name === "compress"), "model turn keeps paired functionCall");
    assert.ok(chunks.join("").includes("Recovered after compress validation error."));

    // Case 2 (negative): identical failing compress repeated on round 2 trips the #156 signature breaker
    let repeatFetches = 0;
    globalThis.fetch = (async () => {
        repeatFetches += 1;
        return new Response(makeFailingCompressSse(`call_fail_repeat_${repeatFetches}`), {
            status: 200,
            headers: { "content-type": "text/event-stream" },
        });
    }) as typeof fetch;
    const repeatChunks: string[] = [];
    try {
        const reqBody: Record<string, unknown> = { contents: initialContents };
        const adapter = createGoogleAdapter(reqBody, undefined, undefined, "claude-opus-5-5-high");
        for await (const chunk of runCompressLoop(
            new Response(makeFailingCompressSse("call_fail_first"), { status: 200 }).body!,
            {
                core,
                config,
                messages: turn.messages,
                compressMessages: flat.msgs,
                session,
                protocol: "google",
                log: () => {},
            },
            reqBody,
            { url: "http://127.0.0.1:1/v1internal:streamGenerateContent?alt=sse", model: "claude-opus-5-5-high", headers: {} },
            adapter,
            "system prompt",
        )) {
            repeatChunks.push(chunk.toString("utf8"));
        }
    } finally {
        globalThis.fetch = origFetch;
    }

    assert.equal(repeatFetches, 1, "identical failing compress stops at round 2 via signature breaker");
    assert.ok(repeatChunks.join("").includes("MAX_TOKENS"), "breaker finishes gracefully with MAX_TOKENS");
});

test("google parseStream: empty-text thought:true chunk with thoughtSignature attaches to reasoning instead of standalone_signature", async () => {
    const { core, config, session, initialContents, flat, turn } = makeConversation();

    const round1Sse =
        sse({ candidates: [{ content: { role: "model", parts: [{ thought: true, text: "thinking step" }] }, index: 0 }] }) +
        sse({ candidates: [{ content: { role: "model", parts: [{ thought: true, text: "", thoughtSignature: "sig-late-thought" }] }, index: 0 }] }) +
        sse({ candidates: [{ content: { role: "model", parts: [{ functionCall: { id: "call_st", name: "acp_status", args: {} } }] }, index: 0 }] }) +
        sse({ candidates: [{ content: { role: "model", parts: [] }, finishReason: "STOP", index: 0 }] });

    const adapter = createGoogleAdapter({ contents: initialContents }, undefined, undefined, "claude-opus-5-5-high");
    const events = [];
    for await (const ev of adapter.parseStream(new Response(round1Sse, { status: 200 }).body!, 1)) {
        events.push(ev);
    }
    assert.equal(events.filter((e) => e.kind === "standalone_signature").length, 0, "thought:true signature chunk is not misclassified as standalone_signature");
    assert.ok(events.some((e) => e.kind === "reasoning" && e.signature === "sig-late-thought"), "late signature attached to reasoning event");

    let capturedBody: { contents?: GoogleContent[] } | undefined;
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
        capturedBody = JSON.parse(String(init?.body ?? "{}")) as { contents?: GoogleContent[] };
        return new Response(
            sse({ candidates: [{ content: { role: "model", parts: [{ text: "ok" }] }, finishReason: "STOP", index: 0 }] }),
            { status: 200, headers: { "content-type": "text/event-stream" } },
        );
    }) as typeof fetch;
    try {
        const reqBody: Record<string, unknown> = { contents: initialContents };
        for await (const _ of runCompressLoop(
            new Response(round1Sse, { status: 200 }).body!,
            {
                core,
                config,
                messages: turn.messages,
                compressMessages: flat.msgs,
                session,
                protocol: "google",
                log: () => {},
            },
            reqBody,
            { url: "http://127.0.0.1:1/v1internal:streamGenerateContent?alt=sse", model: "claude-opus-5-5-high", headers: {} },
            createGoogleAdapter(reqBody, undefined, undefined, "claude-opus-5-5-high"),
            "system prompt",
        )) {
            // drain
        }
    } finally {
        globalThis.fetch = origFetch;
    }

    const modelTurn = (capturedBody?.contents ?? []).slice(-2, -1)[0];
    const thoughtPart: GooglePart | undefined = modelTurn?.parts.find((p) => p.thought === true);
    assert.deepEqual(thoughtPart, {
        text: "thinking step",
        thought: true,
        thoughtSignature: "sig-late-thought",
    });
});

test("google compress loop: independently signed thought parts (incl. trailing empty signed thought) keep separate boundaries and never concatenate signatures", async () => {
    const { core, config, session, initialContents, flat, turn } = makeConversation();

    const round1Sse =
        sse({ candidates: [{ content: { role: "model", parts: [{ thought: true, text: "first signed thought", thoughtSignature: "sig-A" }] }, index: 0 }] }) +
        sse({ candidates: [{ content: { role: "model", parts: [{ thought: true, text: "", thoughtSignature: "sig-B" }] }, index: 0 }] }) +
        sse({ candidates: [{ content: { role: "model", parts: [{ functionCall: { id: "call_st2", name: "acp_status", args: {} } }] }, index: 0 }] }) +
        sse({ candidates: [{ content: { role: "model", parts: [] }, finishReason: "STOP", index: 0 }] });

    let capturedBody: { contents?: GoogleContent[] } | undefined;
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
        capturedBody = JSON.parse(String(init?.body ?? "{}")) as { contents?: GoogleContent[] };
        return new Response(
            sse({ candidates: [{ content: { role: "model", parts: [{ text: "ok" }] }, finishReason: "STOP", index: 0 }] }),
            { status: 200, headers: { "content-type": "text/event-stream" } },
        );
    }) as typeof fetch;

    try {
        const reqBody: Record<string, unknown> = { contents: initialContents };
        for await (const _ of runCompressLoop(
            new Response(round1Sse, { status: 200 }).body!,
            {
                core,
                config,
                messages: turn.messages,
                compressMessages: flat.msgs,
                session,
                protocol: "google",
                log: () => {},
            },
            reqBody,
            { url: "http://127.0.0.1:1/v1internal:streamGenerateContent?alt=sse", model: "claude-opus-5-5-high", headers: {} },
            createGoogleAdapter(reqBody, undefined, undefined, "claude-opus-5-5-high"),
            "system prompt",
        )) {
            // drain
        }
    } finally {
        globalThis.fetch = origFetch;
    }

    assert.ok(capturedBody, "round 2 re-request captured");
    assert.deepEqual(VALIDATORS.google(capturedBody, "claude-opus-5-5-high"), []);
    const modelTurn = (capturedBody.contents ?? []).slice(-2, -1)[0];
    const thoughtParts = (modelTurn?.parts ?? []).filter((p) => p.thought === true);
    assert.deepEqual(thoughtParts, [
        { text: "first signed thought", thought: true, thoughtSignature: "sig-A" },
        { text: "", thought: true, thoughtSignature: "sig-B" },
    ]);
});

test("google adapter: done.thinking enables #732 degenerate-turn retry on thinking-only round 2 and stays off when no thinking occurred", async () => {
    const { core, config, session, initialContents, flat, turn } = makeConversation();

    // Positive: thinking-only STOP turn triggers one-shot #732 retry
    const thinkingOnly =
        sse({ candidates: [{ content: { role: "model", parts: [{ thought: true, text: "silent thought after fold" }] }, index: 0 }] }) +
        sse({ candidates: [{ content: { role: "model", parts: [] }, finishReason: "STOP", index: 0 }] });
    const retriedAnswer =
        sse({ candidates: [{ content: { role: "model", parts: [{ text: "Resumed after silent thought." }] }, finishReason: "STOP", index: 0 }] });

    let fetchCount = 0;
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async () => {
        fetchCount += 1;
        return new Response(retriedAnswer, { status: 200, headers: { "content-type": "text/event-stream" } });
    }) as typeof fetch;

    const chunks: string[] = [];
    try {
        const reqBody: Record<string, unknown> = { contents: initialContents };
        for await (const chunk of runCompressLoop(
            new Response(thinkingOnly, { status: 200 }).body!,
            { core, config, messages: turn.messages, compressMessages: flat.msgs, session, protocol: "google", log: () => {} },
            reqBody,
            { url: "http://127.0.0.1:1/v1internal:streamGenerateContent?alt=sse", model: "claude-opus-5-5-high", headers: {} },
            createGoogleAdapter(reqBody, undefined, undefined, "claude-opus-5-5-high"),
            "system prompt",
        )) {
            chunks.push(chunk.toString("utf8"));
        }
    } finally {
        globalThis.fetch = origFetch;
    }
    assert.equal(fetchCount, 1, "thinking-only STOP triggers #732 degenerate-turn retry on google wire");
    assert.ok(chunks.join("").includes("Resumed after silent thought."));

    // Negative: genuinely empty turn with NO thinking does not trigger #732 retry
    const emptyNoThinking = sse({ candidates: [{ content: { role: "model", parts: [] }, finishReason: "STOP", index: 0 }] });
    let noThinkFetches = 0;
    globalThis.fetch = (async () => {
        noThinkFetches += 1;
        return new Response(retriedAnswer, { status: 200, headers: { "content-type": "text/event-stream" } });
    }) as typeof fetch;
    try {
        const reqBody: Record<string, unknown> = { contents: initialContents };
        for await (const _ of runCompressLoop(
            new Response(emptyNoThinking, { status: 200 }).body!,
            { core, config, messages: turn.messages, compressMessages: flat.msgs, session, protocol: "google", log: () => {} },
            reqBody,
            { url: "http://127.0.0.1:1/v1internal:streamGenerateContent?alt=sse", model: "claude-opus-5-5-high", headers: {} },
            createGoogleAdapter(reqBody, undefined, undefined, "claude-opus-5-5-high"),
            "system prompt",
        )) {
            // drain
        }
    } finally {
        globalThis.fetch = origFetch;
    }
    assert.equal(noThinkFetches, 0, "empty STOP with no thinking must not trigger #732 retry");
});

test("buildVisibilityMarker: strips bracket pair before folded-at timestamp without leaving stray ] and strips cleanly on replay", () => {
    const receipt = "[Compressed m00002–m00072 → 1 block(s), ~44810 tokens saved.] folded at 2026-12-30 04:25:58";
    const marker = buildVisibilityMarker("compress", receipt);
    assert.equal(
        marker,
        "\n📦 [ACP] Compressed m00002–m00072 → 1 block(s), ~44810 tokens saved. folded at 2026-12-30 04:25:58\n",
    );

    const nested = "[Compressed m00001–m00010 → 1 block(s), ~500 tokens saved. (note: [x])] folded at 2026-12-30 04:25:58";
    assert.equal(
        buildVisibilityMarker("compress", nested),
        "\n📦 [ACP] Compressed m00001–m00010 → 1 block(s), ~500 tokens saved. (note: [x]) folded at 2026-12-30 04:25:58\n",
    );

    const body: { contents: GoogleContent[] } = {
        contents: [
            { role: "user", parts: [{ text: "start" }] },
            { role: "model", parts: [{ text: marker }] },
            { role: "user", parts: [{ text: "next" }] },
        ],
    };
    const counts = stripRawStage(body, "google");
    assert.equal(counts.markerLines, 1, "marker strips cleanly on incoming Google history");
});

test("v1internal wrapV1ResponseJson/wrapV1SseFrame: top-level API error stays unwrapped while GenerateContentResponse wraps", () => {
    const errObj = { error: { code: 500, message: "upstream error 400", status: "INTERNAL" } };
    const errJson = JSON.stringify(errObj);
    assert.equal(wrapV1ResponseJson(errJson), errJson, "top-level error object must not be nested inside {response}");
    assert.equal(wrapV1SseFrame(`data: ${errJson}\n\n`), `data: ${errJson}\n\n`, "SSE error frame stays top-level");

    const okJson = JSON.stringify({ candidates: [{ index: 0, content: { role: "model", parts: [{ text: "hi" }] } }] });
    const wrapped = JSON.parse(wrapV1ResponseJson(okJson)) as Record<string, unknown>;
    assert.ok(wrapped.response !== undefined, "normal GenerateContentResponse still wraps in {response}");
});
