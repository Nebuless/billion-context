import type { CoreMessage, NudgeDecision, PackSurface, Prompts } from "acp-kernel";
import type { AnthropicRequestBody, BiliMessage, ResponsesProjection } from "acp-kernel/wire";
import type { CommandcodeEnvelopeMeta } from "../commandcode-wire.js";
import type { NudgeStamps, PendingRetrieval, Session } from "../session.js";
import type { WireProtocol } from "../util.js";
import type { ZedEnvelopeMeta } from "../zed-wire.js";
import type { SeparatorManifest } from "./responses-ordering.js";
import type { ThreadsReforgePlan } from "./threads-lane.js";

export type Prepared = {
    body: string | Buffer;
    /** The pre-serialization form of `body` when the lane built it as an
     *  object (every prepare-* does: `body` is JSON.stringify(rebuilt)).
     *  Consumers that would re-parse the string (image walk, overhead
     *  estimate) read this instead — JSON round-trips are structurally
     *  equal, and one full-body parse per consumer per turn is pure CPU
     *  (#2078 seam rationale applied to the prepared body). */
    parsedBody?: unknown;
    session: Session;
    processedMessages: CoreMessage[];
    /** Original CoreMessages from the protocol conversion, BEFORE processTurn
     *  folded/replaced anything. compress/decompress/acp_status need the raw
     *  text (collectBlockContent reads message text by id); processedMessages
     *  has compressed messages replaced with placeholders → empty content. */
    originalMessages: CoreMessage[];
    /** #4241: set when the snapshot-render lane REPLACED the view this turn
     *  (renderMsgs !== inbound msgs, reference-checked): the outbound's ground
     *  truth is the SERVER-rendered transcript (summary anchors + store rows),
     *  so the invariant judge must reconcile the exit against THIS baseline —
     *  reconciling against the client's inbound bytes false-positives I2 on
     *  every render turn (covered/overridden originals are legitimately absent
     *  from the frozen prefix). Undefined = client-authoritative turn, the
     *  judge keeps originalMessages (byte-identical behavior). */
    judgeBaseline?: readonly CoreMessage[];
    /** #564/#2627: producer-owned Responses ordering separators resolved into
     *  the exact indexes of `parsedBody.input`. Handed to the invariant judge
     *  as an explicit argument so it can exempt ONLY bili's own outbound-only
     *  markers — never client prose that happens to carry identical text. The
     *  manifest is re-anchored against the final wire array at judge time. */
    separatorManifest?: SeparatorManifest;
    protocol: WireProtocol;
    stream: boolean;
    compressInjected: boolean;
    /** True when the session is driven by a cooperative agent-side plugin
     *  (x-bili-plugin header, see src/plugin.ts): tools are native, the
     *  response must pass through verbatim, and usage is sniffed instead of
     *  captured by the compress loop. */
    pluginMode?: boolean;
    /** #4344: this request declared the compress tool ONLY in the MCP dialect
     *  (mcp__bili__compress, no bare `compress`) — the prepared standing
     *  prompt carries the MCP name-mapping note (withMcpDialectNote). Threads
     *  to the round-2 system rebuild for byte-parity. */
    mcpDialectNote?: boolean;
    /** #5418 watermark fastpath: extra SUCCESS-response headers built by the
     *  prepare lane (x-bili-pf-seq = this turn's server-measured element
     *  count, for client-side watermark convergence). The relay's 2xx path
     *  merges them onto the upstream response headers. */
    responseExtraHeaders?: Record<string, string>;
    /** Envelope (discussions/7978): the request's x_bili_env identity for the
     *  egress_debug ids plane. The field is stripped from the outbound body during
     *  prepare (never forwarded upstream), so the relay cannot regex it out of
     *  the wire — the lane hands it over here. Identity only (cmd + anchorId +
     *  entry count), no message payloads. */
    envDebug?: { cmd: "create" | "append"; anchorId?: string; entries: number };
    responsesTextProtocol?: boolean;
    resetAfterSuccess?: boolean;
    responsesProjection?: ResponsesProjection;
    anthropicSystem?: AnthropicRequestBody["system"];
    /** #2189: the client's billing-attribution block captured from the INBOUND
     *  anthropic system (pre-anchor). Preflight summary calls must carry it —
     *  subscription-OAuth upstreams answer calls lacking it with 429
     *  rate_limit_error "Error" (#2189). See extractBillingAttributionBlock. */
    anthropicBillingBlock?: { type: "text"; text: string };
    anthropicCacheMarks?: Map<string, { type: "ephemeral" }>;
    /** #2499: the client's own harvested message-level cache_control breakpoints
     *  (keyed by content-hash id), returned verbatim by the steady path. The
     *  round-2 rebuild applies `anthropicCacheMarks ?? anthropicClientCacheControls`
     *  exactly like the steady path — a client-managed session (no bili marks)
     *  must re-stamp its own breakpoint on the trigger turn or the post-fold
     *  prefix is never written to the prefix cache. */
    anthropicClientCacheControls?: Map<string, unknown>;
    /** Original leading system/developer prefix text captured by the kernel's
     *  openai hoist (0.0.37). The fold space no longer carries it, so every
     *  rebuilt payload and compress-loop round must re-inject it. */
    openaiSystemText?: string;
    /** The route's resolved model — read off the body on most wires, off the
     *  URL path where the body carries none (Gemini, and Anthropic-on-Vertex
     *  whose `publishers/anthropic/models/<model>:rawPredict` path is the only
     *  source). The relay's compress-loop rebuild keys its system prompt on it,
     *  so a wire without this field would rebuild against `undefined`. */
    model?: string;
    /** Google wire: the client's own `systemInstruction` text (the kernel hoists
     *  it out of the fold space) and the path-derived model. Both are needed to
     *  rebuild `systemInstruction` and to synthesize chunks on every compress
     *  loop round. */
    google?: { system?: string; model?: string };
    /** #1085: stable-system-anchor update notes for this turn — re-injected
     *  as trailing user messages so compress-loop rounds see the same
     *  updated-instructions context the main request did. */
    systemNotes?: string[];
    /** [#1343] Plugin-lane retrievals snapshotted onto THIS request's body.
     *  Carried so forward() commits them on upstream success or drops them
     *  (logged + corrective note) on failure — the ack is already out, so the
     *  full text must never vanish silently. */
    attachedRetrievals?: PendingRetrieval[];
    /** [#1457] ids of the corrective notes snapshotted onto THIS request's body.
     *  Committed ONLY when upstream accepts (2xx); on any failure they stay
     *  pending for the next request — a note must never be consumed before the
     *  correction actually reaches the model. */
    attachedRetrievalNoteIds?: string[];
    nudge?: NudgeDecision;
    /** #3004: post-gate delivery fact for this round's armed nudge — what
     * ACTUALLY reached the payload, not the pre-gate intent. The model-decided
     * gate runs asynchronously between diagNudge's label and the rebuild, so
     * consumers that need truth (self-heal streaks, log labels) read this.
     * "injected": an advisory/directive/fallback message landed; "vetoed":
     * the decision gate ran and nothing was injected (model declined or the
     * answer was unusable); "skipped": armed but nothing renderable (empty
     * nudge text / yes-with-no-live-range); "gated" (#3461): over-limit
     * pressure admitted by every standing gate but held by the emergency
     * backoff this round — a pressure fact for self-heal credit, not a
     * delivery. Undefined = no arm this round, or the arm was gated off
     * before delivery was attempted (suppression / breaker / gate off) —
     * consumers test for "injected" (+ "gated" where pressure counts). */
    nudgeOutcome?: "injected" | "vetoed" | "skipped" | "gated";
    /** The nudge stamps before this turn, so a rejected request can un-show its nudge (rejectNudge). */
    nudgeStampsBefore?: NudgeStamps;
    /** Render strategy the prepare used for processTurn ("none" for codex
     *  compaction triggers / ACP_RENDER_NONE). The #422 fold-refresh hook in
     *  forward() re-runs processTurn with the same strategy so the re-request
     *  renders tags exactly like the request that produced it. */
    renderTags?: "text-only" | "none";
    /** [#1592] The exact reasoning-drop closure this wire's steady path applied
     *  (prepareAnthropic/prepareOpenai/prepareResponses capture theirs; google
     *  serializes thinking itself and leaves it unset). refreshFolded must
     *  apply the SAME drop the steady path used, or the folded re-request and
     *  the next client turn render one history with two shapes (mid-history
     *  byte-prefix break on every fold). */
    dropReasoning?: (msgs: BiliMessage[]) => BiliMessage[];
    /** Effective compression prompts for this request (three-level cascade,
     *  defaults to the kernel's defaultPrompts). Carried so the compress loop
     *  in forward() rebuilds the SAME system prompt the request was prepared
     *  with. */
    prompts?: Prompts;
    /** Effective pack surface (promptPack) for this request: tool prompts,
     *  system-prompt sections, nudge sections. Same carrying rationale as
     *  prompts — the compress loop must rebuild the identical surface. */
    surface?: PackSurface;
    /** #388: side request (title-gen etc.) — transport with render-tag strip
     *  only. Skips preflight (handle() returns before it), the fake-completion
     *  retry wrapper, the compress loop, and every usage-sniffing pipe; the
     *  #460 strip pipes in forward() run with session=undefined. */
    sidePassthrough?: boolean;
    /** Set when a codex native-compaction request was intercepted and a
     *  success response was forged locally (BILI_CODEX_COMPACT=intercept +
     *  gate passed). forward() serves `body` without contacting upstream. */
    codexForge?: { kind: "endpoint" | "trigger" | "prompt"; body: string; contentType: string };
    /** #1295: the request came from a declared `commandcode` endpoint — an
     *  openai-completions-shaped conversation inside the nested CLI envelope.
     *  The pipeline above ran on the UNWRAPPED flat body; forward() rewraps it
     *  into the envelope at the final boundary (and every compress-loop re-send
     *  via wireTransform) using this meta. Presence also gates the JSONL
     *  response codecs and disables #371 fake-completion retry. */
    commandcode?: { meta: CommandcodeEnvelopeMeta };
    /** zed cloud wire: the request came as a cloud.zed.dev /completions
     *  envelope — the pipeline ran on the UNWRAPPED provider wire body;
     *  forward() rewraps it into the envelope at the final boundary (and every
     *  compress-loop re-send via wireTransform) using this meta. Presence also
     *  forces the NDJSON response to raw byte-passthrough and disables #371
     *  fake-completion retry (no in-stream loop on this lane). */
    zed?: { meta: ZedEnvelopeMeta };
    /** #2740: set when a Claude Code auto-mode classifier one-shot was answered
     *  locally (BILI_AUTO_MODE_FORGE, default on). forward() serves `body`
     *  without contacting upstream — zero egress, zero billing for the lane. */
    autoModeForge?: { variant: "severity" | "block"; body: string; contentType: string };
    /** [#2926] anthropic Threads lane: `thread` bodies hold server-side
     *  state the proxy cannot rewrite in place — prepare forwarded the turn
     *  byte-faithfully after mirroring it into the unified store
     *  (`session_ext` threads:mirror:*). Preflight must skip these turns:
     *  the wire body (a delta-only continue) says nothing about the real
     *  thread size, and the lane owns the budget via the mirror. */
    threadsLane?: boolean;
    /** [#2926] armed by prepare when the mirror estimate crossed the window
     *  on a continue and the rollout flag is on. handle.ts executes it
     *  (summary side-call with the client's auth, then swaps the continue
     *  for a fresh create) before the forward. Fail-open: an unsuccessful
     *  execution leaves `body` (the original continue) untouched. */
    threadsReforge?: ThreadsReforgePlan;
};

/** Fail-fast outcome (#301): the payload still overflows the window and
 *  preflight could not fix it, so the proxy answers with a structured error
 *  instead of forwarding a guaranteed-400 payload (wasted quota + retry
 *  storms). */
export interface PreflightFailFast {
    failFast: true;
    status: number;
    message: string;
    retryable: boolean;
    /** False when the client already disconnected — there is nothing to write. */
    respond: boolean;
}

export function isPreflightFailFast(outcome: Prepared | PreflightFailFast): outcome is PreflightFailFast {
    return "failFast" in outcome;
}
