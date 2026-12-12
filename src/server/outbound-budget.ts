import http from "node:http";
import { defaultPrompts, type CompressionCore, type Config, type CoreMessage } from "acp-kernel";
import { anthropicToCore, googleToCore, openaiToCore, type AnthropicRequestBody, type GoogleRequestBody, type OpenAIRequestBody, type ResponsesRequestBody } from "acp-kernel/wire";
import { APIG_RESIGN_CREDENTIAL_HEADER, APIG_RESIGN_HEADER, APIG_RESIGN_SCHEME, decodeApigCredential, resignApig, type ApigCredential } from "../apig-resign.js";
import { learnedImageReserve, noteClientAbort } from "../cache-ledger.js";
import { codexHealthBarApplies, CODEX_COMPACT_HEALTH_RATIO } from "../codex-compact.js";
import { resolveCompress, type ResolvedKernelConfig } from "../compress-settings.js";
import { findRoute, findRouteKey, resolveConfiguredOutputLimit, resolveResignSettings, type ProxyOptions, type ResignSettings } from "../config.js";
import { AUTO_FOLD_BACKOFF_MS, armAutoFoldBackoff, autoFoldEngaged, autoFoldFloor, externalQueueDroppedAll } from "../external-summary-surface.js";
import { AUTO_FOLD_MIN_BENEFIT_TOKENS, AUTO_FOLD_TARGET_MIN } from "../external-summary-settings.js";
import { epochConfirmPending } from "../fold-reconcile.js";
import { countImagesInParsedBody, countImagesInRawBody, imageTokensInParsedBody, imageTokensInRawBody, resolveImageBilling, upstreamHost, type ResolvedImageBilling } from "../image-tokens.js";
import { limitsMaxMessages, preflightHoldGraceMs as knobPreflightHoldGraceMs } from "../knobs.js";
import { maskUrlForLog } from "../log-mask.js";
import { pluginAgentHeader, pluginHeadersMatchModel, pluginReportedMaxOutput, pluginRuntimeInfoFor, pluginRuntimeInfoForConversation, runtimeConversationId } from "../plugin.js";
import { describeCoreTextDuplication, estimateCoreMessages, estimateCoreMessagesUpper, estimateCoreMessagesUpperBytes, estimateRawBodyBreakdown, estimateRawBodyTokens, preflightCompress, type PreflightDeps, type PreflightResult, type RawBodyBreakdown } from "../preflight.js";
import { peekRegistryOutputLimit } from "../registry.js";
import { patchResponsesInputWithToolImages as patchResponsesInput, responsesToCoreWithToolImages as responsesToCore } from "../responses-tool-output.js";
import { markDirty, postRebuildAnchorTokens, setPostRebuildAnchor, staleSmallAnchorFallback, usageAnchorCycleStale, type Session } from "../session.js";
import { applyEstimateCalibration, currentCalibrationFactor, MIN_ASSUMED_WINDOW_TOKENS, normalizeUpstreamOrigin } from "../util.js";
import { estimateWireOverhead } from "./budget.js";
import { launcherMaxOutput } from "./context-window.js";
import { registerRequestAbort } from "./http-io.js";
import type { PreflightFailFast, Prepared } from "./prepared-types.js";
import { outputBudgetField, readOutputBudget } from "./side-request.js";
import { buildForwardTarget, buildWindowShrinkNote, resolveUpstream } from "./wire-routing.js";
export function imageBillingFor(opts: ProxyOptions, upstreamUrl: string | undefined): ResolvedImageBilling {
    const env = process.env.BILI_IMAGE_BILLING;
    const configured = env === "pixels" || env === "bytes" ? env : findRoute(opts.routes, upstreamUrl)?.imageBilling ?? opts.imageBilling ?? "auto";
    return resolveImageBilling(configured, upstreamUrl);
}

// #1843 L3: per-request per-image token ceiling — per-route imageTokenCap wins
// over the global config level; env BILI_IMAGE_TOKEN_CAP wins over both (the
// env tier is applied inside image-tokens.ts so callers only resolve config).
// 0 = no cap.
export function imageTokenCapFor(opts: ProxyOptions, upstreamUrl: string | undefined): number {
    return findRoute(opts.routes, upstreamUrl)?.imageTokenCap ?? opts.imageTokenCap ?? 0;
}

// #1884: per-provider, per-scheme re-sign policy — the matched route
// entry's `resign["<scheme>"]` block (level 2) wins per-field over the
// global `resign` root, env over both, the same cascade family as
// imageBillingFor. Resolved AFTER routing so the provider (and its model
// filter) is known before the re-sign action runs — the repo's route-first
// ordering, not action-first-then-filter. `scheme` is the request's own
// Authorization scheme, so passthrough/refusal is pinned to exactly the
// signature on the wire. Host-side consumers (native intercept, dsh lane)
// run pre-route and keep the root cascade.
export function resignSettingsFor(opts: ProxyOptions, upstreamUrl: string | undefined, scheme: string = APIG_RESIGN_SCHEME): ResignSettings {
    return resolveResignSettings(process.env, findRoute(opts.routes, upstreamUrl)?.resign, scheme);
}

// #1884/#2228/#3226: resolve the inbound re-sign credential for a request, or
// undefined when the re-sign arm is not engaged (unsigned traffic, scheme
// disabled, or no resolvable credential). Every bili egress that builds its OWN
// body must route through this so the outbound signature covers the bytes
// actually sent — never the inbound request's (whose body bili may have
// rewritten). Shared by the main forward (relay.ts), the nudge-decide side
// channel (#2228) and the preflight summarization egress (#3226).
export function inboundResignCredential(
    reqHeaders: http.IncomingHttpHeaders,
    opts: ProxyOptions,
    upstreamUrl: string | undefined,
): ApigCredential | undefined {
    const marker = String(Array.isArray(reqHeaders[APIG_RESIGN_HEADER]) ? reqHeaders[APIG_RESIGN_HEADER][0] ?? "" : reqHeaders[APIG_RESIGN_HEADER] ?? "");
    if (!resignSettingsFor(opts, upstreamUrl).enabled || marker !== APIG_RESIGN_SCHEME) return undefined;
    const encoded = Array.isArray(reqHeaders[APIG_RESIGN_CREDENTIAL_HEADER]) ? reqHeaders[APIG_RESIGN_CREDENTIAL_HEADER][0] : reqHeaders[APIG_RESIGN_CREDENTIAL_HEADER];
    return decodeApigCredential(encoded);
}

// #1843 L1: the IMAGE-channel reserve for a payload — the prior-based estimate
// (pixels/bytes per the resolved billing + cap) upgraded to LEARNED truth when
// this session holds fresh usage-learned evidence for this route (per-image
// cost x current image count), else the prior unchanged. Every window gate
// consumes its image mass through here so one learning layer serves them all.
export function imageReserveFor(
    session: Session,
    protocol: "anthropic" | "openai" | "responses" | "google",
    body: unknown,
    opts: ProxyOptions,
    upstreamUrl: string | undefined,
): number {
    const billing = imageBillingFor(opts, upstreamUrl);
    const cap = imageTokenCapFor(opts, upstreamUrl);
    const raw = typeof body === "string" || Buffer.isBuffer(body);
    const prior = raw
        ? imageTokensInRawBody(protocol, body as string | Buffer, billing, cap)
        : imageTokensInParsedBody(protocol, body, billing, cap);
    if (prior <= 0) return prior;
    const nImages = raw ? countImagesInRawBody(protocol, body as string | Buffer) : countImagesInParsedBody(protocol, body);
    if (nImages <= 0) return prior;
    // Pass the payload's own prior so the learned value is bounded against it (#4153):
    // without this a poisoned learned cost sails past every window gate unclamped.
    return learnedImageReserve(session, upstreamHost(upstreamUrl), nImages, `${billing}:${cap}`, cap, prior) ?? prior;
}

// #924: one-time-per-model log for the output-budget fallback (request carries
// no budget → configured/registry max output) — same pattern as windowSourceLogged.
export const headroomFallbackLogged = new Set<string>();

// #2096: dedupe the post-reservation effective-window line per model|value —
// the reserved window varies per request (max_tokens), so key on both.
export const headroomEffectiveLogged = new Set<string>();
/** #5191: per session|model|value dedup for the [arm-judge] line — the
 * session overflow arm's judging wall is session-scoped evidence, unlike the
 * config-derived [headroom] value, so the dedup key carries the session id. */
export const armJudgingWallLogged = new Set<string>();
/** One-shot preflight fold gate — per-session "blocked trigger" log dedupe
 *  (managed sessions re-trigger every turn once growth outruns the fold).
 *  Process-lifetime like armJudgingWallLogged; never cleared. Not exported:
 *  used only inside preflightCompressIfNeeded (unused-exports gate #1440 P6). */
const preflightGateBlockedLogged = new Set<string>();

// #1840: best-known OUTPUT ceiling for the request's model, resolved through
// the SAME source chain (and rank order) the output-headroom fallback uses
// (#955 runtime-info > #971 launcher channel > #924 operator-declared route
// value > #853 models.dev registry, cache-only with bundled-snapshot floor).
// Consumed as the #546/#1665 restore floor in restoreOutputBudget: a poisoned
// or missing high-water must not pin the session to a death-rattle budget when
// ANY source knows the model can do more. One resolution for "this model's
// output ceiling" keeps the reservation and the restore from ever disagreeing.
export function resolveKnownOutputCeiling(
    headers: Record<string, string | string[] | undefined>,
    parsed: Record<string, unknown>,
    routes: ProxyOptions["routes"],
    upstreamUrl: string | undefined,
    sessionHeaderName?: string,
    /** The route's already-resolved model, when the caller has one. Needed on
     *  wires that carry the model in the URL path and not in the body
     *  (Anthropic-on-Vertex: `/publishers/anthropic/models/<model>:rawPredict`),
     *  where reading `parsed.model` alone would floor the restore target. */
    resolvedModel?: string,
): number | undefined {
    const model = resolvedModel !== undefined && resolvedModel.length > 0
        ? resolvedModel
        : typeof parsed.model === "string" && parsed.model.length > 0 ? parsed.model : undefined;
    if (!model) return undefined;
    const agent = pluginAgentHeader(headers);
    const runtimeMax = (pluginHeadersMatchModel(headers, model) ? pluginReportedMaxOutput(headers) : undefined)
        ?? (agent !== undefined
            ? pluginRuntimeInfoFor(agent, model)?.maxOutput
            : pluginRuntimeInfoForConversation(runtimeConversationId(headers, parsed, sessionHeaderName), model)?.maxOutput);
    if (typeof runtimeMax === "number" && runtimeMax > 0) return runtimeMax;
    const launcherMax = launcherMaxOutput(model);
    if (typeof launcherMax === "number" && launcherMax > 0) return launcherMax;
    const cfgOut = resolveConfiguredOutputLimit(routes, upstreamUrl, model);
    if (cfgOut !== undefined && cfgOut > 0) return cfgOut;
    let host: string | undefined;
    try { host = upstreamUrl !== undefined ? new URL(upstreamUrl).host : undefined; } catch { host = undefined; }
    return peekRegistryOutputLimit(model, host);
}

// #7: how long the shared-proxy watchdog stays up after its LAST watcher
// died. Long enough for a second session's registration to land when the
// spawner exits immediately after it starts; short enough that an abandoned

const SIDE_LANE_ANCHOR_MIN_ABS_DELTA = 25_000;
// The anchor's OWN request snapshot (lastUsagePayloadUpper, taken at settle)
// carries the honesty margin: a usage report can legitimately under-report a
// text-heavy payload by ~8x (#1820 B — char-bound 220k over a 5k report), so the
// anchor size alone cannot prove pollution; requiring the payload to ALSO tower
// 8x over the payload of the request that produced the anchor keeps #1820 B's
// honest anchors on the fast path while #4805's side-lane sample (anchor request
// ~3k upper, main payload ~680k upper) is refused with 2-20x margin.
const SIDE_LANE_ANCHOR_IMPOSSIBLE_RATIO = 8;
// #7444: upstream clipping (agy-cli's 112 KiB replay cap) only bites on
// multi-MiB sessions — the clip is a fixed byte budget, so the report-vs-payload
// gap only becomes proof of clipping once the forwarded history is far above it.
// 500K chars (~125K tokens) is the floor: below it, a dense-code payload can
// legitimately outrank an honest report by 16x+ (#1820 B e2e: 186K chars over
// a 5k report = 37x) and the anchor must stay on the fast path.
const CLIPPED_REPORT_MIN_OUTBOUND = 500_000;
// #7444: minimum outbound-char-bound / report ratio that proves clipping.
// 16x sits above the honest dense-code under-report band (#1820 B e2e observed
// up to ~37x chars-per-token, but only below the 500K floor) and below the
// agy-cli clip's ~40x gap, so it separates the two without a per-host knob.
const CLIPPED_REPORT_MIN_RATIO = 16;

// estimator only errs EARLY (char-count upper bound → compress earlier, never
// later), is active only while lastInputTokens == 0 (a real usage report takes
// precedence immediately — same invariant as #604's armFailureShrink
// exception), and self-corrects after every fold (the post-fold payload
// shrinks → the next estimate drops). Turn 1 of a fresh explicit session
// still feeds 0 (nothing measured yet; nothing pending either), so
// first-turn behavior is byte-identical to pre-#728.
export function effectiveTokenCount(session: Session, msgs: CoreMessage[], inboundImageTokens = 0): { tokens: number; source: "usage" | "estimate" } {
    // #4383: branch 1's usage grade describes the cycle that PRODUCED it — it
    // says nothing about whether reports are still arriving. When the anchor
    // is cycle-stale (the last send's relay estimate outranks the last settle
    // in time — see usageAnchorCycleStale) the anchors below are frozen
    // history, not a measurement of this payload: skip them and fall through
    // to the per-send measurements (#1595's "ride local estimates" promise)
    // until a real report re-anchors. In #4383 the anchor sat at 4733 while
    // the outbound grew past 300K: growth read as 0 for 154 consecutive
    // turns and the nudge never fired.
    const anchorStale = usageAnchorCycleStale(session.stats);
    // #1492: only usage-grade baselines are authoritative sizing inputs. An
    // estimate-sourced value describes ONE turn's outbound — possibly the FULL
    // raw history on an unfolded fallback turn — and pinning the nudge to it
    // misreads a folded ~160K payload as 1.27M for every later failed turn.
    // Fall through to the per-turn local measurements, which track the actual
    // outbound view (post-fold normally, raw when the transform failed).
    // #1839: an overflow arm rides in here too — it is evidence, not billing,
    // but it is bounded by the declared/stated window so it cannot produce
    // the >100% ghost class, and the next real usage report overwrites it.
    // #4383 (both guards): stale-small — a sidecar/side-request sample under
    // the same session id, superseded by later main sends — must not freeze the
    // meter either; fall through to the fresher measurement.
    // #4805 (size guard): a FRESH tiny anchor can still be lane pollution — a
    // 2-message side request's usage (5100 tok) overwrote a 1700-message
    // conversation's anchor and froze compression until the context blew the
    // window. Time-based staleness cannot catch it (it is seconds old), but the
    // size dimension can: a usage sample cannot describe a resent history whose
    // own upper bound is ~an order of magnitude larger. Fall through to the
    // local estimate then — the nudge sizes the payload it actually sees.
    const payloadUpperNow = estimateCoreMessagesUpper(msgs) + inboundImageTokens;
    const anchorImpossible = session.stats.lastInputTokens > 0
        && (session.stats.lastUsagePayloadUpper ?? 0) > 0
        && payloadUpperNow >= session.stats.lastInputTokens * SIDE_LANE_ANCHOR_IMPOSSIBLE_RATIO
        && payloadUpperNow >= session.stats.lastUsagePayloadUpper! * SIDE_LANE_ANCHOR_IMPOSSIBLE_RATIO
        && payloadUpperNow - session.stats.lastInputTokens > SIDE_LANE_ANCHOR_MIN_ABS_DELTA;
    // #7444: upstream clipping (agy-cli clips to 112 KiB due to agy.exe's 128 KiB
    // ACP prompt limit) makes the usage report describe the CLIPPED payload, not
    // the full payload bili sent. anchorImpossible cannot catch this: condition B
    // requires the current payload to tower 8x over the producer's snapshot, but
    // both are at the same scale because bili sent the full history both times.
    // The distinguishing fact: the outbound char-bound (localInputEstimate) towers
    // 16x+ over the report AND is itself multi-megabyte (>= 500K chars). An
    // honest report of a small-to-medium payload can legitimately under-report
    // by 16x+ on dense code/JSON (chars-per-token up to ~37x observed in #1820
    // B's e2e harness), but the clipped-payload class only manifests on
    // multi-MiB sessions where the upstream's byte cap (112–128 KiB) is far
    // below the forwarded history. The 500K-char floor keeps the #1820 B
    // honesty margin (186K-char harness) on the fast path.
    const reportClipped = session.stats.lastInputTokens > 0
        && (session.stats.localInputEstimate ?? 0) >= session.stats.lastInputTokens * CLIPPED_REPORT_MIN_RATIO
        && (session.stats.localInputEstimate ?? 0) >= CLIPPED_REPORT_MIN_OUTBOUND;
    // #5135: pending compress credit proves THIS session executed its own fold
    // since the last settle — applyRanges (stream.ts) already netted the
    // savings out of lastInputTokens while lastUsageGradeTokens still carries
    // the pre-fold report. Until processTurn materializes the fold and clears
    // the credit, the resent history still contains the covered originals, so
    // the raw inbound upper bound legitimately towers over the last OUTBOUND
    // snapshot on long sessions — letting anchorImpossible stand would refuse
    // this session's own honest anchor and hand the meter the stale pre-fold
    // grade (false pressure-T2 right after a successful T1). Credit can only
    // be minted by this conversation's own folds (foreign usage samples write
    // none), so it exempts exactly this window; the #4805/#4849 anchor-
    // pollution refusal stays fully armed when credit == 0.
    // #5135+#4383 field fix: this branch deliberately overrides cycle-staleness
    // too. A compress BURST (turns whose only output is compress calls) never
    // reaches an upstream settle, so prepare stamps contextTokensSource=
    // "estimate" every turn and usageAnchorCycleStale() stays true for the
    // whole burst — pre-fix the credit exemption was dead exactly when it was
    // needed, the meter fell through to the raw INBOUND upper bound (the full
    // resent history), and a just-folded session read 238112/212992 = 112%
    // "pressure" while its actual outbound was 83K — the phantom that kept
    // re-nudging the model into the very compress loop the folds were supposed
    // to end. The credit window is still bounded: the next real settle clears
    // it (loop/core.ts), so this cannot freeze the meter; zero is a valid
    // drained reading (kernel treats 0 as unknown).
    if (session.stats.lastInputTokensSource === "usage" && (session.stats.compressCreditTokens ?? 0) > 0 && session.stats.lastInputTokens >= 0) return { tokens: session.stats.lastInputTokens, source: "usage" };
    if (!anchorStale && !anchorImpossible && !reportClipped && session.stats.lastInputTokens > 0 && (session.stats.lastInputTokensSource === "usage" || session.stats.lastInputTokensSource === "overflow-arm") && staleSmallAnchorFallback(session.stats, session.stats.lastInputTokens) === null) return { tokens: session.stats.lastInputTokens, source: "usage" };
    // #1820: right after a preflight rebuild the usage-grade baseline above is
    // momentarily absent (the rebuild request's own report hasn't landed yet,
    // or the upstream never reports), and every branch below sizes on the
    // INCOMING RAW history — the very mass the rebuild just folded away —
    // inflating the meter ~3.4× (char-count upper bound) and firing a phantom
    // EMERGENCY nudge into an already-at-window context. Decide against the
    // rebuilt payload's measured size instead (same quantity the preflight fit
    // gate checked); setPostRebuildAnchor bounds the lifetime so never-
    // reporting upstreams fall back to legacy sizing rather than a frozen meter.
    const anchored = postRebuildAnchorTokens(session);
    if (anchored > 0) return { tokens: anchored, source: "estimate" };
    const raw = payloadUpperNow;
    // #1569/#1839: while the latest baseline is not usage-grade (the transient
    // window right after a failed turn), sizing on ANY re-derived view is how
    // ghosts enter: #1569 first tried min(est, raw) — the char-count upper
    // bound, ~3.5× high on code/JSON — then the calibrated estimate of the
    // INBOUND msgs; but msgs is the client's FULL resubmitted history, which
    // carries unfolded raw content that server-side folding/CCR never shrank
    // (#1839: one aborted turn armed 719521 and this branch re-amplified it to
    // 2939167 in the same decision — 20.5× above the real 143419). The only
    // number available without inflation is the last REAL usage report
    // itself. Growth between reports is backstopped by preflight (it measures
    // the actual outbound payload before every forward) and the nudge
    // reference re-anchors as soon as the next usage lands (#1595).
    // #2033: this check runs BEFORE the anonymous-prefix-affinity fallback so
    // an anchored anonymous session (a measured lineage continued through pfa-*
    // resolution) sizes on the anchor too — pre-fix the anonymous early return
    // handed it the full raw-history bound right after one failed turn, the
    // exact ghost path #1839 closed for explicit sessions. Never-reporting
    // upstreams (#553/#728) are unaffected: their anchor stays absent, so the
    // fail-closed upper bounds below still apply.
    const grade = session.stats.lastUsageGradeTokens;
    if (!anchorStale && !reportClipped && grade !== undefined && grade > 0) {
        // #4383: stale-small retained anchor — the calibrated local estimate
        // of the current outbound is strictly better than the char-count
        // branches below (#1839 inflation), so it wins immediately.
        const fallback = staleSmallAnchorFallback(session.stats, grade);
        if (fallback !== null) return { tokens: fallback, source: "estimate" };
        return { tokens: grade, source: "usage" };
    }
    // #553: zero-baseline ANCHOR-LESS anonymous sessions (prefix-affinity
    // mints/forks/reloads) fall back to the raw-history upper bound — see the
    // function header for why feeding 0 blinds them.
    if (session.metadata.anonymousPrefixAffinity) return { tokens: raw, source: "estimate" };
    const est = session.stats.localInputEstimate ?? 0;
    if (est <= 0) return { tokens: 0, source: "estimate" };
    return { tokens: Math.min(est, raw), source: "estimate" };
}

/** #1492: secondary processTurn feeds (count-token previews, the codex
 *  forged-compact handoff, the absorb view) must not light the kernel's
 *  emergency bands on an estimate-grade poison — only a usage-grade baseline
 *  describes real billing. 0 reads as "unknown" to the kernel. */
export function usageGradeInputBaseline(session: Session): number {
    return session.stats.lastInputTokensSource === "usage" ? session.stats.lastInputTokens : 0;
}


const PREFLIGHT_KEEPALIVE_MS = 15_000;
export const DOOMED_PROBE_BYTES_PER_TOKEN = 7.5;
export const DOOMED_PROBE_ABSOLUTE_BYTES = 2_000_000;

function preflightHoldGraceMs(): number {
    return knobPreflightHoldGraceMs();
}

// Cache exhausted walks and non-transient HTTP rejections only for the same
// forwarded body. Transport failures do not establish a content dead end.
// (#4079) the #726 dead-end COOLDOWN was removed entirely — its knob and
// config key with it.

// #3846: a local 413 ("can never fit, NOT forwarded") is independent evidence
// that this origin/model/window cannot accept the payload — but it only ever
// lived in the #726 dead-end marker's body-hash dimension: the moment the
// baseline source demotes to estimate (the #2313 probe re-arms at
// baselineFloor === 0) or the body changes between turns (the hash misses),
// the refusal evaporates and every forward-once escape hatch (estimate-only
// probe / image arbitration / #1839 rebuilt-view divergence / #3146
// fresh-session) re-bets the same estimator guess — production shape: three
// consecutive full-bill forwards of 606K/620K/633K-token payloads bili itself
// had already refused locally. Persist refusals as their own metadata channel
// — NEVER as usage (that field is upstream billing evidence only) — scoped to
// the route/model/window that saw them; an equal-or-wider refused window
// covers the current equal-or-tighter one, anything else evaluates fresh.
interface LocalRefusalRecord {
    origin: string;
    model: string;
    window: number;
    at: number;
}

const LOCAL_REFUSAL_MAX_RECORDS = 16;

/** (#3974/#4079) a local refusal is route-scoped CIRCUMSTANTIAL evidence, not
 *  a permanent property of the model: windows get re-declared (config fix,
 *  catalog refresh, #3993-style fallback recovery), payloads shrink, and an
 *  unexpiring record locked new sessions out of every forward-once escape
 *  hatch forever. Ten minutes covers the aggressive host-retry window the
 *  record exists for (#3846's consecutive full-bill re-sends) while
 *  guaranteeing the lock self-heals without any user action. */
const LOCAL_REFUSAL_TTL_MS = 10 * 60_000;

function readLocalRefusals(metadata: Record<string, unknown>): LocalRefusalRecord[] {
    const raw = metadata.localRefusals;
    if (!Array.isArray(raw)) return [];
    const now = Date.now();
    return raw.filter((r): r is LocalRefusalRecord =>
        !!r && typeof r === "object"
        && typeof (r as LocalRefusalRecord).origin === "string"
        && typeof (r as LocalRefusalRecord).model === "string"
        && typeof (r as LocalRefusalRecord).window === "number"
        // (#4079/#3974) a record without a readable timestamp is treated as
        // expired too — sessions persisted before the TTL carried no `at`, and
        // those are exactly the ones stuck in the never-expiring lock.
        && typeof (r as LocalRefusalRecord).at === "number"
        && (r as LocalRefusalRecord).at > now - LOCAL_REFUSAL_TTL_MS,
    );
}

/** Record a local 413 refusal for (origin, model, window). A wider refusal in
 *  the same scope already dominates (it covers every tighter window); a
 *  narrower one replaces it so the record tracks the widest verdict seen. */
function noteLocalRefusal(session: Session, origin: string | undefined, model: string | undefined, window: number): void {
    if (!origin || !model || !Number.isFinite(window) || window <= 0) return;
    const records = readLocalRefusals(session.metadata);
    const existing = records.find((r) => r.origin === origin && r.model === model);
    if (existing !== undefined && existing.window >= window) return;
    session.metadata.localRefusals = [
        ...records.filter((r) => !(r.origin === origin && r.model === model)),
        { origin, model, window: Math.floor(window), at: Date.now() },
    ].slice(-LOCAL_REFUSAL_MAX_RECORDS);
    markDirty(session);
}

/** True when this session was locally refused (413) by the SAME origin+model
 *  at an equal or WIDER window — the current request may then not reopen any
 *  forward-once escape hatch (#3846). Both sides must be known
 *  (evidence-permitlist discipline: an unprovenanced refusal proves nothing
 *  about an unprovenanced request, and vice versa). */
function localRefusalCovers(metadata: Record<string, unknown>, origin: string | undefined, model: string | undefined, window: number): boolean {
    if (!origin || !model) return false;
    return readLocalRefusals(metadata).some((r) => r.origin === origin && r.model === model && r.window >= window);
}

/** #568: commit the response early so a long preflight cannot lose the client
 *  to its header timeout. Streaming clients get an SSE stream with keep-alive
 *  comment lines (`: bili-preflight` — a spec-mandated no-op for every SSE
 *  consumer, same pattern as OpenAI's SSE pings); non-streaming clients get
 *  chunked JSON padded with whitespace (valid JSON padding). Each byte resets
 *  undici's bodyTimeout (inactivity-based), holding the client for the whole
 *  compression. Returns a stop() ending the keep-alive, or undefined when
 *  nothing could be committed (headers already sent / socket gone — the
 *  existing res "close" abort then handles cancellation). */
function beginPreflightHold(res: http.ServerResponse, prepared: Prepared, log: (level: string, msg: string) => void): (() => void) | undefined {
    if (res.headersSent || res.destroyed || res.writableEnded) return undefined;
    const sid = prepared.session.id;
    const keepAlive = prepared.stream ? ": bili-preflight\n\n" : " ";
    try {
        if (prepared.stream) {
            res.writeHead(200, {
                "content-type": "text/event-stream",
                "cache-control": "no-cache",
                "x-accel-buffering": "no",
                "x-bili-preflight": "compressing",
            });
        } else {
            res.writeHead(200, { "content-type": "application/json", "x-bili-preflight": "compressing" });
        }
    } catch {
        return undefined;
    }
    log("info", `[${sid}] preflight still running after ${preflightHoldGraceMs()}ms grace — committed early ${prepared.stream ? "SSE" : "JSON"} headers + keep-alive to hold the client (#568)`);
    try {
        res.write(keepAlive);
    } catch { /* client gone */ }
    const iv = setInterval(() => {
        try {
            res.write(keepAlive);
        } catch {
            clearInterval(iv);
        }
    }, PREFLIGHT_KEEPALIVE_MS);
    return () => clearInterval(iv);
}

// #1647: sibling of the #568 hold, covering the STREAMING phase. After the 2xx
// commit, bili keeps consuming upstream bytes that never reach the client — the
// rewriter/strip pipes swallow SSE comment pings (`: ping`, which llama.cpp &
// friends emit precisely to keep intermediate hops alive), and the
// fake-completion backstop + compress loop buffer whole rounds before emitting.

/** #1493: the OUTBOUND payload size (what would actually be sent upstream):
 *  post-fold message content + wire overhead + images. Single source of truth —
 *  BOTH preflightCompressIfNeeded (trigger floor + fit gates) and armFailureShrink
 *  (no-usage arming) measure this, or they diverge (arming once counted the raw
 *  JSON body → raw-history scale, firing preflight on a payload that fit).
 *  Terms: #488 images are invisible to the kernel text model; #470 system+tools
 *  ride the wire too; #767 images billed by resolved mode (buildForwardTarget fallback). */
export function outboundPayloadBreakdown(
    prepared: Prepared,
    opts: ProxyOptions,
    route: ReturnType<typeof resolveUpstream>,
    reqUrl: string,
): { textEstimate: number; overheadEstimate: number; imageTokens: number; payloadEstimate: number; armEstimate: number } {
    const billingUpstream = route?.rewrittenUrl ?? (/^https?:\/\//i.test(reqUrl) ? reqUrl : opts.upstream);
    // Image token estimate caliber: the token estimate must judge what the wire
    // will actually carry. The projection re-parses, so hand it a STRING view
    // (parsedBody may be the already-parsed object; body may arrive as a Buffer).
    const imageBodyStr = prepared.parsedBody !== undefined ? JSON.stringify(prepared.parsedBody) : (typeof prepared.body === "string" ? prepared.body : prepared.body.toString("utf8"));
    const imageTokens = imageReserveFor(prepared.session, prepared.protocol, imageBodyStr, opts, billingUpstream);
    // #1498-F2: a kernel-transform failure leaves processedMessages empty while
    // the outbound IS the raw client body — measure that view instead of arming
    // at wire overhead only (the mirror of localInputEstimate's fallback).
    const msgs = prepared.processedMessages.length > 0 ? prepared.processedMessages : prepared.originalMessages;
    const textEstimate = estimateCoreMessages(msgs);
    const overheadEstimate = estimateWireOverhead(prepared.protocol, (prepared.parsedBody as Record<string, unknown> | undefined) ?? prepared.body);
    // #1498-F1: the arm value is not only a preflight floor — the kernel's
    // tool-result truncation loop consumes it as its remaining-depth input, so
    // an optimistic text estimate (chars/4 undercounts dense JSON/code by up to
    // ~4x, #553) stops the loop one candidate early and re-breaks the #604
    // relay rescue. The arming quantity is therefore floored by the text char
    // bound, which never undershoots and deliberately does NOT count image
    // base64 — image-heavy payloads keep the billing-accurate payloadEstimate
    // (#1493) while text-dominated near-window payloads arm deep enough for the
    // truncation loop to clear hidden upstream tolerances (#604).
    const armEstimate = Math.max(textEstimate, estimateCoreMessagesUpper(msgs)) + overheadEstimate + imageTokens;
    return { textEstimate, overheadEstimate, imageTokens, payloadEstimate: textEstimate + overheadEstimate + imageTokens, armEstimate };
}

/** #2078: `parsed` carries the caller's pre-parsed send body so forward() does
 *  not pay a second full JSON.parse of the largest payload in flight per
 *  request. Three states: undefined = parse here (legacy callers), object =
 *  project from it (numbers identical to re-parsing the same string), null =
 *  caller already tried and failed → keep the prepared projection and skip the
 *  doomed re-parses inside the helpers (they return 0 on unparseable input). */
/** #2117: both calibers of one outbound send, computed in ONE projection pass.
 *  upperBound is the char-count upper bound (every character counts as one
 *  token — never undershoots; the fail-closed decision/display caliber, and
 *  the legacy outboundContextEstimate value). textOverhead is the billing
 *  caliber preflight calibrates with k̂ (#1933 F1): CJK-aware
 *  estimateCoreMessages + system/tools wire overhead. imageTokens is the
 *  separate image term (learned per-route #1843/#1857), kept out of both so
 *  callers can recombine per channel. */
interface OutboundContextEstimates {
    upperBound: number;
    textOverhead: number;
    imageTokens: number;
}

/** #2078: `parsed` carries the caller's pre-parsed send body so forward() does
 *  not pay a second full JSON.parse of the largest payload in flight per
 *  request. Three states: undefined = parse here (legacy callers), object =
 *  project from it (numbers identical to re-parsing the same string), null =
 *  caller already tried and failed → keep the prepared projection and skip the
 *  doomed re-parses inside the helpers (they return 0 on unparseable input). */
export function outboundContextEstimates(
    prepared: Prepared,
    wireBody: string,
    opts: ProxyOptions,
    upstream: string,
    parsed?: Record<string, unknown> | null,
): OutboundContextEstimates {
    let msgs = prepared.processedMessages.length > 0 ? prepared.processedMessages : prepared.originalMessages;
    const project = (value: unknown): void => {
        switch (prepared.protocol) {
            case "anthropic": msgs = anthropicToCore(value as AnthropicRequestBody).msgs; break;
            case "openai": msgs = openaiToCore(value as OpenAIRequestBody).msgs; break;
            case "responses": msgs = responsesToCore(value as ResponsesRequestBody).msgs; break;
            case "google": msgs = googleToCore(value as GoogleRequestBody).msgs; break;
        }
    };
    let raw: string | Record<string, unknown>;
    if (parsed === undefined) {
        try { project(JSON.parse(wireBody)); } catch { /* Preserve the prepared projection if the wire codec cannot project a provider extension. */ }
        raw = wireBody;
    } else if (parsed !== null) {
        try { project(parsed); } catch { /* Preserve the prepared projection if the wire codec cannot project a provider extension. */ }
        raw = parsed;
    } else {
        raw = "";
    }
    const overhead = estimateWireOverhead(prepared.protocol, raw);
    const imageTokens = imageReserveFor(prepared.session, prepared.protocol, raw, opts, upstream);
    return {
        upperBound: estimateCoreMessagesUpper(msgs) + overhead + imageTokens,
        textOverhead: estimateCoreMessages(msgs) + overhead,
        imageTokens,
    };
}

export function outboundContextEstimate(
    prepared: Prepared,
    wireBody: string,
    opts: ProxyOptions,
    upstream: string,
    parsed?: Record<string, unknown> | null,
): number {
    return outboundContextEstimates(prepared, wireBody, opts, upstream, parsed).upperBound;
}


interface MeasuredOutbound {
    tokens: number;
    breakdown: RawBodyBreakdown;
}

// #5000 item 3: dimension clause for the measured-doom messages — which part
// of the body carries the mass, so "trim the oversized content" tells the
// operator WHERE (a 55.2 MiB #5000 body with 1.44 MiB of messages[] means the
// mass is tools[], not a giant paste).
export function measuredBreakdownClause(b: RawBodyBreakdown): string {
    return `messages ~${b.messages.toLocaleString("en-US")} · tools[] ~${b.tools.toLocaleString("en-US")} · system ~${b.system.toLocaleString("en-US")} · other ~${b.other.toLocaleString("en-US")}`;
}

export function measuredOutbound(prepared: { body: string | Buffer; parsedBody?: unknown }): MeasuredOutbound | undefined {
    let parsed: unknown = prepared.parsedBody;
    if (parsed === undefined) {
        const raw = typeof prepared.body === "string" ? prepared.body : prepared.body.toString("utf8");
        try {
            parsed = JSON.parse(raw);
        } catch {
            return undefined;
        }
    }
    const breakdown = estimateRawBodyBreakdown(parsed);
    return { tokens: breakdown.total, breakdown };
}

function responsesPreflightMeter(prepared: Prepared, limit: number) {
    const projection = prepared.responsesProjection;
    if (prepared.protocol !== "responses" || !projection) return undefined;
    const measured = measuredOutbound(prepared);
    const declared = prepared.session.metadata.effectiveContextLimit;
    const fuseWindow = Math.max(typeof declared === "number" && declared > 0 ? declared : limit, MIN_ASSUMED_WINDOW_TOKENS);
    if (!measured) return undefined;
    const body = prepared.parsedBody ?? JSON.parse(typeof prepared.body === "string" ? prepared.body : prepared.body.toString("utf8"));
    return {
        tokens: measured.tokens,
        fuseWindow,
        measure: (view: CoreMessage[]): number => estimateRawBodyTokens({
            ...body,
            input: patchResponsesInput(projection, view),
        }),
    };
}

export async function preflightCompressIfNeeded(
    prepared: Prepared,
    runPrepare: () => Promise<Prepared>,
    req: http.IncomingMessage,
    _inboundBody: Buffer,
    res: http.ServerResponse,
    opts: ProxyOptions,
    core: CompressionCore,
    config: Config,
    _configuredWindow: number,
    model: string | undefined,
    resolvedNativeWindow: number | undefined,
    windowShrinkReason: "operator" | "codex" | undefined,
    route: ReturnType<typeof resolveUpstream>,
    affinity: string | undefined,
    anonymous: boolean,
    log: (level: string, msg: string) => void,
    instanceId: string,
    v1Meta?: Record<string, unknown>,
): Promise<Prepared | PreflightFailFast> {
    const session = prepared.session;
    // #3450: when an upstream-stated overflow proved this provider bills the
    // COMPLETION against the same wall ("N in the messages, N in the
    // completion"), the foldable quantity is MESSAGES — every payload-vs-wall
    // judgment below runs on window − reservation instead of the raw window.
    // The reservation applies MIN-wise to the stated wall, never subtracted
    // from config.modelContextLimit: handle.ts rewrites that value IN PLACE
    // with the output-headroom reservation (its [headroom] line: "nudge/
    // preflight judge input against ${reserved}"), so subtracting the
    // demonstrated completion share again would count it twice and collapse
    // the wall toward zero whenever a stated count lands on a reserved
    // session (#3450 × #3738 merge regression; case 3 of
    // tests/fix-arm-headroom-clamp.test.ts pins the recovery). In the rare
    // stated-below-declared corner the min() over-folds slightly — the safe
    // direction (availability over context retention).
    const statedWall = typeof session.stats.overflowArmTokens === "number" && session.stats.overflowArmTokens > 0 ? session.stats.overflowArmTokens : 0;
    const completionReserve = typeof session.stats.overflowArmCompletionReserve === "number" && session.stats.overflowArmCompletionReserve > 0 ? session.stats.overflowArmCompletionReserve : 0;
    const limit = completionReserve > 0 && statedWall > 0
        ? Math.max(0, Math.min(config.modelContextLimit, statedWall - completionReserve))
        : config.modelContextLimit;
    // #5191: handle.ts already announced "nudge/preflight judge input against
    // ${reserved}" ([headroom]) — but when THIS session's overflow arm proved the
    // upstream bills the completion share against the same wall (#3450), the
    // judgments below run on min(reserved, statedWall - completionReserve),
    // which can sit BELOW the announced window. An incident log showing two
    // windows with no explanation sent the #5191 reporter chasing config that
    // was never read. State the wall that actually judges, once per
    // session|model|arm-value|headroom-value (the [headroom] number itself
    // moves — the #3450 provider-lifetime proof clamps it later, e.g.
    // 1,086,000 → 894,000 — and each new announcement deserves its own arm
    // note). Reference the #4205 reserved twin, NOT config.modelContextLimit:
    // the post-400 recovery pass reaches this code with modelContextLimit
    // already rewritten to the armed ceiling, which would mislabel the
    // comparison number as the [headroom] window.
    const headroomWindow = typeof session.metadata.reservedContextLimit === "number" && session.metadata.reservedContextLimit > 0
        ? session.metadata.reservedContextLimit
        : config.modelContextLimit;
    if (limit < headroomWindow) {
        const armKey = `${session.id}|${String(model ?? "?")}|${limit}|${headroomWindow}`;
        if (!armJudgingWallLogged.has(armKey)) {
            armJudgingWallLogged.add(armKey);
            log("info", `[arm-judge] upstream overflow proof (stated wall ${statedWall}, ${completionReserve} billed to completion): nudge/preflight judge input against ${limit} — BELOW the [headroom] window ${headroomWindow}; that line does not apply while this arm is live (#3450, #5191)`);
        }
    }
    // #321: codex's local auto-compaction runs at ~90% of its OWN context window,
    // so bili's preflight must stay ahead of that bar to win the race — a 100%
    // trigger lets codex compact first and the ACP lane becomes a backstop.
    // #3686: the lowered bar is HOST policy — it applies only when the requesting
    // host IS codex (a declared plugin host that ships a codex-shaped UA for
    // relay compatibility keeps its full-limit bar).
    const overflowTarget = prepared.protocol === "responses" && codexHealthBarApplies(req.headers)
        ? limit * CODEX_COMPACT_HEALTH_RATIO
        : limit;
    // [#autoFold] Growth folding: with externalSummary.autoFold on (and the
    // chain resolvable — an unresolvable target collapses the rail to
    // enabled=false), the operator asked for a LEAN context, not just a
    // fitting one: lower the walk target from the window to the growth
    // floor so the SAME preflight machinery (external chain, kernel-chosen
    // ranges, zero model involvement) folds at the nudge-arm point instead
    // of only at overflow. The model never sees a nudge (the wire prepare
    // suppresses injection while autoFold is active) and never drafts
    // compression plans. Fail-open rule: every FAIL-FAST below is an
    // overflow concept — a growth-armed payload still fits the real window,
    // so failures forward as-is instead of refusing the request.
    const autoFoldOn = autoFoldEngaged(config, session);
    // The implicit half-window default must respect the documented
    // [8192, 10M] target range too: a window below ~16K would otherwise arm a
    // floor under the documented minimum. Clamping to the minimum disarms
    // auto-fold on sub-8K windows outright (target >= overflow ⇒ growthArmed
    // false), which matches the documented feature scope.
    // [#3444] A configured target below what this session can physically reach
    // (system prompt + tool schemas + live tail) is UNREACHABLE: every fold
    // lands above it and the trigger re-fires on every request (fold storm).
    // An exhausted growth pass measures the irreducible floor into session
    // metadata — raise the effective target to it so the trigger arms on real
    // GROWTH past the floor instead of the permanent gap. Latest measurement
    // wins (tracks baseline drift); a floor at/above the window collapses the
    // arming entirely (growthArmed false ⇒ classic mode, nudge suppression
    // releases via growthFoldingArmed's measuredFloor arg).
    const measuredFloor = autoFoldOn ? autoFoldFloor(session) : undefined;
    const autoFoldTarget = autoFoldOn
        ? Math.min(Math.max(Math.max(AUTO_FOLD_TARGET_MIN, Math.min((config as ResolvedKernelConfig).externalSummary?.autoFoldTargetTokens ?? (overflowTarget > 0 ? Math.round(overflowTarget / 2) : 0), overflowTarget)), measuredFloor ?? 0), overflowTarget)
        : undefined;
    const growthArmed = autoFoldOn && autoFoldTarget !== undefined && autoFoldTarget > 0 && autoFoldTarget < overflowTarget; // narrowing form of growthFoldingArmed(config, overflowTarget, measuredFloor) — keep in sync (PR #2581 review)
    const compressionTarget = growthArmed ? autoFoldTarget : overflowTarget;
    // A fresh session (id rotated, e.g. after a model switch) has
    // lastInputTokens = 0 while still carrying a full raw history; size the
    // trigger on the real post-fold payload too. outboundPayloadBreakdown is the
    // single source of truth for that size (#1493) — armFailureShrink measures
    // the same quantity so a no-usage failure can't arm lastInputTokens to raw-
    // history scale and fire preflight on a payload that actually fits.
    const { textEstimate, overheadEstimate, imageTokens } = outboundPayloadBreakdown(prepared, opts, route, req.url ?? "");
    const measuredWire = responsesPreflightMeter(prepared, limit);
    const wireMeter = measuredWire && measuredWire.tokens > measuredWire.fuseWindow ? measuredWire : undefined;
    // #553: anonymous requests resolve their session by prefix affinity. After
    // an ACP compression breaks the chain hash, the client's replay mints a NEW
    // session id (a fork) whose lastInputTokens is 0 — yet it carries the full
    // raw history. Judging that on the optimistic chars/4 estimate undercounts
    // code/JSON replays by up to ~4x, so an over-window payload triggers
    // nothing and is forwarded raw (upstream 400 / long-prefill timeout). Judge
    // exactly those sessions by the char-count upper bound (never undershoots;
    // the image/wire floors still apply — #488/#470 postdate the fork).
    // Sessions with a client-provided identity keep the optimistic path: their
    // 0-baseline means a genuinely new conversation or a post-native-compaction
    // replay, both small enough to self-heal via the learned-window path.
    const unknownBaseline = anonymous && session.stats.lastInputTokens <= 0;
    // #1492: floor the trigger on the baseline only while it is authoritative
    // for THIS payload. A usage-grade baseline measures what upstream billed
    // (it can legitimately exceed every local estimate — invisible thinking/
    // cache components). An overflow-armed baseline (#1839 "overflow-arm") is
    // upstream REJECTION evidence at that size — floor it too, or the #1195
    // in-request refold and #987 next-turn fold lose their trigger whenever
    // the payload's own calibrated estimate undershoots. ANY baseline is the
    // best signal when the current payload is unmeasured (kernel transform
    // failed → the outbound IS the raw body). An estimate-sourced failure arm
    // (#604) on a measured (folded) payload describes a different view and
    // must not pull preflight into multi-minute runs over a payload whose own
    // post-fold estimate fits the window.
    const baselineFloorRaw = prepared.processedMessages.length > 0
        ? ((session.stats.lastInputTokensSource === "usage" || session.stats.lastInputTokensSource === "overflow-arm") ? session.stats.lastInputTokens : 0)
        : session.stats.lastInputTokens;
    // #1933 F2: a usage baseline is only authoritative for the route that
    // measured it — provider billing scales differ per upstream (the incident:
    // ~257K local estimate vs 59-63% real usage on one route; after a mid-
    // session model switch the stale cross-route baseline kept arming preflight
    // on payloads the new upstream billed far below the window). Demote to
    // untrusted when the request now routes elsewhere; the payload's own
    // (calibrated) estimate then judges it. Unprovenanced baselines (sessions
    // started before this field existed) keep the legacy behavior.
    let baselineFloor = baselineFloorRaw;
    const currentOrigin = normalizeUpstreamOrigin(route?.upstream);
    const baselineOrigin = normalizeUpstreamOrigin(session.stats.lastInputTokensOrigin);
    if (baselineFloor > 0 && currentOrigin !== undefined && baselineOrigin !== undefined && baselineOrigin !== currentOrigin) {
        log("info", `[${session.id}] preflight usage-baseline ~${baselineFloor} tok was measured on ${maskUrlForLog(baselineOrigin)}, request now routes to ${maskUrlForLog(currentOrigin)} — demoting to untrusted, judging by this payload's own estimate (#1933)`);
        baselineFloor = 0;
    }
    // Identity fast path (2026-11-22 opencode 413 incident): when the server
    // already knows this conversation (identified sid) AND has REAL upstream
    // reality on record for this exact origin+model — a successful usage bill
    // or an overflow-arm rejection, both measured on the same route — the
    // local estimate may no longer VETO a forward. The field incident: the
    // image channel's local estimate ran ~4x over the upstream's actual
    // bill (948,600 estimated vs ~229K billed; the same session's prior turn
    // was ACCEPTED at 824,944 tokens over the 786,432 window), and the
    // estimate-driven doom-math answered 413 while the lane was demonstrably
    // live. Rule: every deterministic doom verdict below is converted into
    // "forward the outbound as configured" — a genuine upstream 400 is
    // absorbed by the existing overflow-arm recovery (armOverflowShrink +
    // post-400 compression), which runs on REAL evidence. The protection
    // chain keeps judging when: anonymous, no prior reality (first request),
    // the ORIGIN changed since the last evidence (#1933 F2 demotion
    // semantics), or the upstream has already stated its overflow wall
    // (#3450 — that wall IS recorded reality and must keep judging). Model
    // changes ARE a demotion: acceptance evidence is per model as well as per
    // origin (#2189 — a bill on claude-big binds nothing for claude-small), so
    // the gate below requires the settlement-stamped model to match this
    // request's model; a model switch since the last evidence closes the fast
    // path and the protection chain judges.
    const evidenceSource = session.stats.lastInputTokensSource;
    const hasUpstreamReality = session.stats.lastInputTokens > 0
        && (evidenceSource === "usage" || evidenceSource === "overflow-arm");
    const evidenceOriginMatch = hasUpstreamReality && currentOrigin !== undefined && baselineOrigin === currentOrigin;
    // Acceptance evidence is per MODEL as well as per origin (#2189: 300k
    // billed on claude-big binds nothing for claude-small on the same lane).
    // The stamp is written at settlement/arming (settleUsageReport, relay arm)
    // — NOT metadata.lastModel, which prepare re-covers with the CURRENT
    // request's model before preflight ever runs. Absent on legacy sessions →
    // demote and let the protection chain judge.
    const evidenceModel = typeof session.stats.lastInputTokensModel === "string" && session.stats.lastInputTokensModel !== "" ? session.stats.lastInputTokensModel : undefined;
    const evidenceModelMatch = evidenceModel !== undefined && typeof model === "string" && model !== "" && evidenceModel === model;
    // The fast path converts ESTIMATE-based doom verdicts — verdicts judged
    // against a window the local estimate says the payload overruns. It must
    // NOT touch sessions where the upstream already declared an overflow wall
    // (statedWall > 0): against a proven wall the protection chain is exact.
    // A payload that genuinely cannot fit costs at most ONE guaranteed 400 —
    // every overflow 400 stamps overflowArmTokens (relay.ts window branch or
    // the unparseable-window fallback), which demotes the next request back
    // to the evidence-judged chain (#4185 test 4 pins this bounded form).
    const trustedForward = !anonymous && hasUpstreamReality && evidenceOriginMatch && evidenceModelMatch && statedWall <= 0;
    if (hasUpstreamReality && !anonymous && !trustedForward) {
        log("info", `[${session.id}] identity fast path demoted: upstream reality ~${session.stats.lastInputTokens} tok (${evidenceSource}) exists on ${maskUrlForLog(baselineOrigin ?? "unprovenanced")} (model ${evidenceModel ?? "unknown"}) but this request routes to ${maskUrlForLog(currentOrigin ?? "unknown")} (model ${typeof model === "string" && model !== "" ? model : "unknown"})${statedWall > 0 ? " and the overflow wall is already stated" : ""} — the protection chain judges this payload`);
    }
    // #1933 F1: scale the local text estimate by the per-route calibration
    // factor k̂ learned from this session's own usage reports (local estimate ÷
    // what upstream actually billed; clamped 0.25–4, two-way since #2366 — see
    // settleUsageReport). Unknown/mismatched origin → raw estimate, i.e. the
    // uncalibrated legacy behavior. #2117 B: the model dimension gates too — a
    // factor learned on another model acts as absent here rather than deciding
    // with a cross-model billing scale (currentCalibrationFactor).
    const kFactor = currentCalibrationFactor(session.stats, session.metadata?.lastModel);
    const kOrigin = session.stats.calibratedEstimateOrigin;
    const calibratedText = applyEstimateCalibration(textEstimate + overheadEstimate, kFactor, kOrigin, currentOrigin);
    const calibratedPayload = calibratedText + imageTokens;
    const tokenCount = unknownBaseline
        ? estimateCoreMessagesUpper(prepared.processedMessages) + overheadEstimate + imageTokens
        : Math.max(baselineFloor, calibratedPayload);
    // #1843 dual-channel accounting: the trigger runs on the TEXT channel —
    // text vs `target − imageReserve`. Exact algebraic rewrite of the old
    // total-view trigger: subtracting the constant reserve from both sides of
    // max(B, T + R) >= C gives max(B − R, T) >= C − R, and flooring the
    // baseline projection at zero only matters when C − R < 0 — a case where
    // the old trigger fired unconditionally anyway (images alone clear the
    // whole window). Which requests fire is unchanged; what changes is what
    // can MOVE the decision: an image-estimate error (±15x on non-pixel-tile
    // upstreams, #1800) can no longer arm preflight over a text payload that
    // fits, nor keep it armed after the text has been folded down.
    const textChannel = unknownBaseline
        ? estimateCoreMessagesUpper(prepared.processedMessages) + overheadEstimate
        : calibratedText;
    const textBudget = Math.max(0, compressionTarget - imageTokens);
    const decisionTrigger = Math.max(Math.max(0, baselineFloor - imageTokens), textChannel);
    // [#3444] expected-benefit gate for growth folds: once the payload sits at
    // the (possibly floor-raised) target, every further request re-crosses it
    // with only marginal new content — folding that burns a full external-
    // summary round trip to save less than its fixed cost. Require the text
    // channel to exceed the budget by at least AUTO_FOLD_MIN_BENEFIT_TOKENS
    // before arming; below that the payload fits the window by definition and
    // forwards as-is until enough material accrues. Classic overflow preflight
    // is untouched (its bar is the window itself — there, firing is mandatory).
    // Image-dominant payloads keep the original unconditional arm: images are
    // not foldable, so their overage is not "expected benefit" at all.
    const growthWorthIt = !growthArmed || imageTokens >= compressionTarget || decisionTrigger - textBudget >= AUTO_FOLD_MIN_BENEFIT_TOKENS;
    const triggerFires = wireMeter !== undefined || growthWorthIt && (imageTokens >= compressionTarget || decisionTrigger >= textBudget);
    // #2283 sub-defect 2: pair upstream billing with the same-payload local estimate on
    // EVERY request (not only when preflight triggers) — the offline data source for the
    // chars/4 deviation distribution behind the #2273 RC2 calibration decision.
    if (opts.debug) {
        const billed = session.stats.lastInputTokens > 0 && session.stats.lastInputTokensSource === "usage" ? session.stats.lastInputTokens : "none";
        log("debug", `[${session.id}] [usage-vs-est] upstream-billed=${billed} est=${Math.round(textEstimate)} k̂=${kFactor !== undefined ? kFactor.toFixed(2) : "n/a"} route=${currentOrigin === undefined ? "?" : maskUrlForLog(currentOrigin)} model=${model ?? "?"} baseline-grade=${session.stats.lastInputTokensSource ?? "none"} (#2283)`);
    }
    // #5000 item 2: the COUNT dimension — a hard upstream wire constraint on
    // the messages[] array length that no byte/token estimate can express.
    // #5000's 55.2 MiB / 26,903-message session cleared EVERY size gate (core
    // text 1.44 MiB, 2 MiB absolute floor, egress byte floor) and died at the
    // upstream with the count error. The limit is per-upstream: operators opt
    // in with BILI_MAX_MESSAGES (or network.maxMessages); 0 = disabled (no
    // global default — a wrong value must not false-block lanes whose
    // upstream has no count limit). Doom-only: folding cannot close a
    // 21,903-message gap inside one preflight round budget (the planner is
    // token-benefit-driven, #3444), and the actionable remedy is client-side
    // (restart / rewind). Runs BEFORE the trigger guard: a token-fit
    // 6,000-message body never triggers preflight yet still 400s upstream —
    // that IS the #5000 case.
    const maxMessages = limitsMaxMessages();
    if (maxMessages > 0) {
        const msgCount = prepared.processedMessages.length > 0 ? prepared.processedMessages.length : prepared.originalMessages.length;
        if (msgCount > maxMessages) {
            const gap = msgCount - maxMessages;
            const countMessage = `message count ${msgCount.toLocaleString("en-US")} exceeds the upstream wire limit ${maxMessages.toLocaleString("en-US")} (COUNT dimension — the messages[] array length is a hard upstream constraint that no byte/token estimate expresses, #5000: a 26,903-message session cleared every size gate and died at the upstream). Folding cannot close ~${gap.toLocaleString("en-US")} messages inside one preflight; reduce the session history — restart the session or rewind to an earlier point — and retry.`;
            log("error", `[${session.id}] preflight fail-fast 413 (retryable=false, count gate): ${countMessage}`);
            noteLocalRefusal(session, currentOrigin, model, limit);
            return { failFast: true, status: 413, message: countMessage, retryable: false, respond: !res.writableEnded };
        }
    }
    if (limit <= 0 || !model || !triggerFires) return prepared;
    // One-shot fold gate: proxy-driven preflight folding gets exactly ONE
    // effective attempt per session lifecycle. Once the session has been
    // compressed by bili (a committed fold) or its fold attempt was aborted
    // by a client disconnect, the trigger forwards as-is. (Fork children of a
    // managed session inherit the committed count — src/plugin.ts
    // fork-session — so they are born managed and never spend their own shot;
    // their growth is covered by #1195 + the model-side compress tool.) Why: a slow
    // self-summarizer + a client stream watchdog (~300s) turn repeated
    // triggers into a never-shrinking abort loop (2026-11-22 incident:
    // nine preflight runs of the same ~77K payload, each a 3.5-4 min
    // self-summary, each aborted at exactly +300.0s, payload identical on
    // every retry). Fast summary failures (429/400/empty) do NOT spend the
    // shot — the #726/#4079 contract keeps re-running the walk on
    // transient summary outages. After the shot is spent, overflow recovery
    // stays with #1195 in-request refold and the egress fuse, and
    // steady-state growth is the model's job via the compress tool
    // (nudge path) — not another proxy-side multi-minute summary.
    // #3641/#6069 epoch exception: while the epoch-confirm latch is pending,
    // the resent history shares nothing with the fold substrate (wholesale
    // replacement) — the committed folds belong to the REPLACED epoch and are
    // suspended exactly like folding itself (preflight pauses/resumes on the
    // same latch, src/preflight.ts). The new epoch gets its own one-shot
    // attempt: its spent state is re-armed at the latch site (fold-reconcile),
    // and once the new fold commits the latch clears on the first clean pass,
    // so this gate blocks again on the fresh committed count.
    const epochReplaced = epochConfirmPending(session);
    const compressionCommitted = !epochReplaced && (session.state.stats?.compressionCount ?? 0) > 0;
    const preflightSpent = (session.stats.preflightRuns ?? 0) > 0;
    if (compressionCommitted || preflightSpent) {
        if (!preflightGateBlockedLogged.has(session.id)) {
            preflightGateBlockedLogged.add(session.id);
            log("warn", `[${session.id}] preflight trigger fired but the session's one-shot fold is already spent (${compressionCommitted ? `session compression-managed (${session.state.stats?.compressionCount} committed fold(s))` : "an earlier fold attempt was aborted by a client disconnect"}) — forwarding as-is; overflow recovery stays with #1195 in-request refold and the egress fuse`);
        }
        return prepared;
    }
    // #3846: an earlier local 413 for THIS origin+model at an equal or wider
    // window is independent evidence the payload cannot fit here — the
    // forward-once escapes below must not re-bet the estimator guess. Fitting
    // payloads are unaffected (they never reach an escape hatch); another
    // origin/model or a larger window judges fresh, exactly like the #1933 F2
    // baseline demotion does.
    const localRefusalHere = localRefusalCovers(session.metadata, currentOrigin, model, limit);
    // #2313: an estimate may not block the forward. The trigger above can
    // fire on the calibrated chars/4 estimate alone; when the current
    // upstream's billing scale diverges from the estimator's caliber
    // (incident #2313: a local OpenAI-compatible shim billed ~200 B/token —
    // the trigger read 7.3M-10.3M against a real 305K input, ~24-34x over),
    // calibration cannot correct it (k̂ is two-way since #2366 but clamped
    // 0.25-4, and a 24-34x shim sits far outside the clamp; consistent
    // samples below CALIBRATION_SAMPLE_MIN are discarded), so
    // estimate-driven folding demands unreachable targets, cannot finish
    // inside client stream patience (~300s idle abort), and never lets a
    // forward through — 0 successful forwards in 12h while every failed
    // turn ratchets the estimate-sourced meter higher: the livelock. Rule:
    // when the session carries a nonzero baseline NONE of which is upstream
    // evidence for THIS route (estimate-sourced, or usage/overflow-arm
    // demoted by #1933 F2 — in both cases baselineFloor === 0), forward once
    // and let the upstream arbitrate size instead of folding first: success
    // settles a usage baseline, a 4xx overflow arms one (armOverflowShrink
    // stamps the evidence origin so the arm survives F2 on this route).
    // Either outcome re-arms honest metering and fail-fast semantics resume
    // from the next request. Generalizes the #496/#1800 forward-once image
    // arbitration to the estimate channel. Fresh sessions
    // (lastInputTokens <= 0 / unknownBaseline #553) keep the fold-first
    // judgment — they hold no known-wrong meter to replace.
    // [#autoFold] a growth trigger is operator intent, not a billing guess —
    // it never needs upstream evidence and must fold on the FIRST armed
    // request, so the #2313 estimate-only forward-once never skips it.
    // #7537: the shrink note now rides the FORWARD warns (the local size 413s
    // are gone) — same gate as the failFast closure: windowShrinkReason is set
    // ONLY by the operator-override and codex-align paths (#736/#737).
    const shrinkNote = buildWindowShrinkNote({
        reason: windowShrinkReason,
        limit,
        nativeWindow: resolvedNativeWindow,
        routeMissedConfigured: Object.keys(opts.routes).length > 0 && findRouteKey(opts.routes, route?.rewrittenUrl) === undefined,
        upstreamEndpoint: route?.rewrittenUrl,
        knownKeys: Object.keys(opts.routes),
    });
    const probeForEvidence = !growthArmed && !unknownBaseline && session.stats.lastInputTokens > 0 && baselineFloor <= 0 && prepared.processedMessages.length > 0;
    if (probeForEvidence && !wireMeter) {
        // #2490: mathematically-doomed probe guard. The forward-once below bets
        // one request on "the estimator might be wrong about size"; that bet has
        // positive expected value only while SOME tokenizer could make the
        // payload fit. Price the bet in UTF-8 BYTES of the core text against TWO
        // bars — window×7.5 (densest live-route billing observed: ~6.8 B/token,
        // #2122's calibrated shim) AND an absolute 2MB floor. The floor keeps
        // synthetic-but-legal dense payloads probing (the #1001 rewrite test
        // rides 86KB at 8.6 B/tok against a 10K window — repetitive text real
        // tokenizers DO compress past 7.5 B/token): below 2MB the probe costs
        // one small request and density assumptions deserve the benefit of the
        // doubt; past it (incident #2490: a 7.5MB single assistant turn against
        // a 1M window) forwarding "for evidence" is a guaranteed 400 with a
        // multi-MB body, not an experiment — fail fast with the byte math so
        // the operator can verify it by hand. Bytes, not chars: CJK monsters
        // are char-cheap (1 char ≈ 1 token already) but byte-doomed; every legit
        // fitting English payload sits ~4× under the ratio bar.
        // #5000/#4543: this probe gate keeps the #2490 byte-floor contract
        // (7.5 B/tok = the densest REAL billing observed, the most conservative
        // density; the 2MB absolute keeps experiment-sized payloads probing —
        // the #1001 shape, where real tokenizers compress past any byte-ratio
        // bar, must stay able to bet one request and settle a usage baseline).
        // A measured-token tier lives at the gates where a forward is
        // arbitration of a body preflight already tried to shrink: the #1839
        // forward-once arm below, the #3146/#4185 post-fold block further down,
        // and the egress fuse in relay.ts. A probe that the local egress fuse
        // would block cannot acquire upstream evidence: use the normal fold
        // path instead, without recording a persistent route refusal.
        const coreTextBytes = estimateCoreMessagesUpperBytes(prepared.processedMessages);
        if (coreTextBytes > Math.max(DOOMED_PROBE_ABSOLUTE_BYTES, limit * DOOMED_PROBE_BYTES_PER_TOKEN)) {
            // #7537 (owner ruling 2026-11-22): NO estimate-based refusal. The
            // doom math is a local guess multiplied by a window value that is
            // itself often wrong (fallback windows, #7205) — refusing on their
            // product killed requests that would have succeeded (#7167/#7382/
            // #2490/#2847 family). Forward the probe and let the UPSTREAM
            // answer with its own real numbers; bili logs the local
            // measurement as evidence next to the passthrough (see the
            // upstream size-error annotation in relay.ts, same issue).
            log("warn", `[${session.id}] preflight size profile: core text alone ~${coreTextBytes} bytes (≥ ~${Math.ceil(coreTextBytes / DOOMED_PROBE_BYTES_PER_TOKEN)} tok at the densest observed density, #2122) vs window ${limit} (model=${model}${trustedForward ? `; upstream reality ~${session.stats.lastInputTokens} tok, ${evidenceSource}` : ""}) — forwarding per #7537 (no local estimate-refusal); the upstream's own size verdict is authoritative${shrinkNote}`);
            log("info", `[${session.id}] preflight forward core-text profile: ${describeCoreTextDuplication(prepared.processedMessages)}`);
            return prepared;
        }
        const declaredWindow = typeof session.metadata.effectiveContextLimit === "number" && session.metadata.effectiveContextLimit > 0
            ? session.metadata.effectiveContextLimit : 0;
        const probeMeasurement = declaredWindow > 0 && !prepared.sidePassthrough && req.method !== "GET" && req.method !== "HEAD"
            ? measuredOutbound(prepared) : undefined;
        const probeBlockedByEgress = probeMeasurement !== undefined
            && probeMeasurement.tokens > Math.max(declaredWindow, MIN_ASSUMED_WINDOW_TOKENS);
        if (localRefusalHere) {
            // #3846: bili already refused this scope locally — the estimate-only
            // bet is spent. Fall through to fold/fail-fast instead of re-forwarding.
            log("warn", `[${session.id}] preflight trigger fired on estimate only (~${Math.round(textChannel)} text + ~${imageTokens} image vs window ${limit}) but this origin/model was locally refused (413) at an equal or wider window — NOT re-forwarding for evidence; falling through to fold/fail-fast (#3846)`);
        } else if (probeBlockedByEgress) {
            log("info", `[${session.id}] estimate-only probe would be refused by the local egress window fuse (~${Math.round(probeMeasurement!.tokens)} tokens); folding before forwarding instead of probing (#2313/#4079)`);
        } else {
            log("info", `[${session.id}] preflight trigger fired on estimate only (~${Math.round(textChannel)} text + ~${imageTokens} image vs window ${limit}); baseline ${session.stats.lastInputTokens} (${session.stats.lastInputTokensSource ?? "unprovenanced"}) carries no current-route upstream evidence — forwarding once to acquire usage/overflow evidence before compressing (#2313)`);
            return prepared;
        }
    }
    // #3146: judge fit on the calibrated CJK-aware estimate for EVERY regime —
    // the char-count bound (tokenCount) is the TRIGGER arm only. Judging fit on
    // it made a fresh session whose real size fits the window read as over-window
    // and fail-fast on the early no-compressible-ranges path below (#3146).
    const payloadFitsWindow = calibratedPayload < limit && !wireMeter;
    // #496 forward-once-then-learn: the default image cost (base64/4) matches byte
    // relays (#488) but overestimates pixel-tile upstreams (a 400KB JPEG ≈ 1.6K real
    // tokens, not ~133K), so an image-dominated payload can clear the window on ESTIMATE
    // alone. When images are the sole over-window component (text fits) and we hold no
    // upstream overflow evidence, forward once and let the upstream arbitrate billing:
    // tile upstreams accept it; byte relays reject it (400) → the rejection
    // arms the emergency shrink (at the stated window, or the declared one
    // when the body carries no number) → later requests fail-fast.
    // #488's 400 loop stays broken (exactly one rejected forward). Evidence signals:
    // A usage-grounded or overflow-armed baseline ≥ window is evidence (#1839:
    // "overflow-arm" IS upstream overflow evidence — the rejection itself
    // proved the payload overflows; without it the arm would no longer close
    // the hatch and #488's 400 loop reopens); an estimate-derived or
    // legacy-unmarked baseline is NOT (#857: preflight used to write image
    // estimates back into lastInputTokens, which permanently closed this
    // hatch on pixel-billing upstreams). With overflow evidence present we
    // trust the estimate and fall through to fold / fail-fast below.
    // #1839 refinement (identity fast path): a usage-grade baseline ≥ limit
    // is TOLERANCE evidence, not overflow evidence — the upstream BILLED a
    // payload of that size on this lane (the 2026-11-22 incident lane accepted
    // 824,944 against a 786,432 window; reading that as overflow closed the
    // hatch and turned an image-dominated payload into a 413 on the wrong
    // image estimate). Only an overflow-arm settlement (the upstream's own
    // 400) is overflow evidence. Estimate-grade and legacy-unmarked baselines
    // never carry evidence (legacy behavior, #857). Everything under limit
    // carries none.
    const baselineSource = session.stats.lastInputTokensSource;
    const baselineMeetsWindow = session.stats.lastInputTokens >= limit;
    const noOverflowEvidence = !baselineMeetsWindow || baselineSource !== "overflow-arm";
    // #1800/#1843: the TEXT channel fits the window but `text + imageReserve`
    // does not, and we hold no overflow evidence → the image reserve clears the
    // window on ESTIMATE alone while the real bill may be far smaller (pixel-tile
    // upstreams charge ~3K/screenshot, not the bytes-billing estimate), so we let
    // the upstream arbitrate billing instead of fail-fast'ing. But do NOT unconditionally
    // short-circuit here: that permanently disabled auto-compression — preflight
    // never ran while the inflated estimate sat over-window, so a growing text
    // payload was folded 0× for the whole session (#1800). Only take the immediate
    // forward when there is literally NOTHING compressible; otherwise remember the
    // arbitration and let preflightCompress fold the text portion first, re-applying
    // this same forward-instead-of-fail-fast decision after compression (below).
    const imageArbitration = imageTokens > 0 && textChannel < limit && textChannel + imageTokens >= limit && noOverflowEvidence;
    // #3846: a scoped local 413 outranks the image-arbitration bet too.
    if (imageArbitration && !localRefusalHere && (prepared.nudge?.compressibleRanges ?? []).length === 0) {
        log("warn", `[${session.id}] image-dominated payload (~${textEstimate} text + ~${imageTokens} image tokens) exceeds window ${limit} by estimate only, nothing compressible, no upstream overflow evidence — forwarding for the upstream to arbitrate billing (#496/#1800)`);
        return prepared;
    }
    // #301: forwarding as-is is safe ONLY when the payload's own estimate
    // fits the window. The trigger (and the loop's fit check) floor on
    // session.stats.lastInputTokens, which can be stale — e.g. a
    // double-counted usage report (#300) — and must not turn a fitting
    // payload into a fail-fast false positive.
    // #869 review: quote the POST-FOLD size once folding happened — reporting
    // only the original tokenCount reads as "nothing happened" even when 16
    // folds removed hundreds of thousands of tokens. foldedTokens/rangesLeft
    // stay undefined when no fold ran, so the original phrasing holds there.
    let remainingImageTokens = imageTokens;
    const failFast = (status: number, detail: string, retryable: boolean, foldedTokens?: number, rangesLeft?: number): PreflightFailFast => {
        const imageNote = remainingImageTokens >= limit
            ? ` Images alone account for ~${remainingImageTokens} estimated tokens (≥ window ${limit}); reduce the remaining image payload or raise the window.`
            : "";
        const sizeClause = foldedTokens !== undefined && foldedTokens < tokenCount
            ? `context ~${foldedTokens} tokens (down from ~${tokenCount} before preflight) exceeds the model window ${limit}`
            : `context ~${tokenCount} tokens exceeds the model window ${limit}`;
        const rangesClause = rangesLeft !== undefined ? `, with ${rangesLeft} compressible range(s) still visible` : "";
        // #736: when the wall is bili's own shrunken window, say so — "raise the
        // model context window" otherwise sends operators to the upstream when
        // their compress.modelContextLimit is the actual ceiling. Gate on
        // windowShrinkReason (set ONLY by the operator-override and codex-align
        // paths) — NOT just on limit < resolvedNativeWindow: the per-request
        // output-headroom reservation (reserveOutputHeadroom) also lowers
        // reqConfig.modelContextLimit below native for every turn whose route
        // reserves headroom (non-anthropic wires plus anthropic routes lacking
        // separate-output-budget evidence, #4205), so comparing alone would emit
        // this note for a setting the operator never touched (#737 review).
        const ffEmbeddedUrl = route?.rewrittenUrl;
        const ffProviderKeys = Object.keys(opts.routes);
        const shrinkNote = buildWindowShrinkNote({
            reason: windowShrinkReason,
            limit,
            nativeWindow: resolvedNativeWindow,
            routeMissedConfigured: ffProviderKeys.length > 0 && findRouteKey(opts.routes, ffEmbeddedUrl) === undefined,
            upstreamEndpoint: ffEmbeddedUrl,
            knownKeys: ffProviderKeys,
        });
        // #3146: when the size figure rests on bili's LOCAL estimate alone (no
        // per-route calibration k̂, no usage/overflow-arm baseline), say so —
        // presenting "~N tokens" as established fact misleads operators when the
        // estimator diverges from upstream billing (#3146 read chars-as-tokens
        // ~2x high). Rejections backed by real evidence keep today's wording.
        const estimateOnly = baselineFloor === 0 && kFactor === undefined
            && session.stats.lastInputTokensSource !== "usage" && session.stats.lastInputTokensSource !== "overflow-arm";
        const estimateNote = estimateOnly ? " (size judged by bili's local estimate, which can diverge from what the upstream actually bills)" : "";
        const message =
            `${sizeClause} (model=${model})${rangesClause}${estimateNote} ` +
            `and preflight compression could not bring it under: ${detail.replace(/\.\s*$/, "")}.` +
            imageNote +
            shrinkNote +
            ` This request's over-window payload was NOT forwarded to the upstream.`;
        log("error", `[${session.id}] preflight fail-fast ${status} (retryable=${retryable}): ${message}`);
        return { failFast: true, status, message, retryable, respond: !res.writableEnded };
    };
    if ((prepared.nudge?.compressibleRanges ?? []).length === 0) {
        // Headroom or a stale baseline can trigger preflight on a fitting payload.
        // #3146: fit is judged on the CJK-aware estimate (payloadFitsWindow) for
        // every regime, so a fresh session whose real size fits forwards here.
        if (payloadFitsWindow) {
            log("info", `[${session.id}] preflight target reached (~${tokenCount}) but the payload fits with no compressible ranges (~${Math.round(calibratedPayload)}/${limit}${kFactor !== undefined ? `, k̂=${kFactor.toFixed(2)}` : ""}); forwarding as-is`);
            return prepared;
        }
        // Over-window with nothing foldable in the normal config: fall through to
        // preflightCompress for EVERY regime — its relax path (#330) folds the
        // soft-protected recent zone when that is the only foldable content, and
        // if nothing folds the caller decides forward-once vs fail-fast on the
        // payload's own estimate (#3146 replaces the old char-count fail-fast
        // that rejected a fitting fresh session).
    }
    // (#4079) the #726 dead-end cooldown was removed: a 5-minute keyed
    // freeze answered every identical retry with a cached local refusal, but
    // dsh-class hosts resend the same startup payload from every session, so
    // the cooldown was experienced as a global outage window (users
    // uninstalled, #3974). The fail-fast answers below already carry
    // retryable:false (413 for deterministic can-never-fit, 502 for relay
    // exhaustion), the #3846 local-refusal record still pins the
    // forward-once escape hatches shut for the refusing scope, and #4093
    // teaches the estimator from overflow 400s — the walk itself spends zero
    // upstream calls in the deterministic-exhausted case, so nothing else
    // needed the cooldown's protection.
    // #330: the payload overflows the window (or nothing is foldable in the
    // normal pass but it doesn't fit). Let preflightCompress try to fold it —
    // it relaxes the soft-protected recent zone when nothing is foldable
    // outside it, and fails fast with an actionable error only when truly
    // nothing is foldable (no summarization call is spent in that case). The
    // old pre-check failed fast here on the normal-config compressibleRanges,
    // which excluded the soft zone — bricking the #330 livelock.
    // #1933 F4: the trigger line now carries both measurement scales — the
    // provider-billed baseline and the (calibrated) local estimate — so a
    // false trigger is diagnosable from the log alone instead of requiring a
    // cross-reference between gate and nudge lines.
    log("warn", `[${session.id}] context ${tokenCount} tokens reached preflight target ${compressionTarget}${growthArmed ? " (auto-fold growth floor)" : ""}${completionReserve > 0 ? ` (window ${config.modelContextLimit} minus proven completion reservation ${completionReserve})` : ""} (model window ${limit}, model=${model}; usage-baseline=${baselineFloor > 0 ? baselineFloor : "none"} local-est=${Math.round(calibratedText)}${kFactor !== undefined ? ` raw=${Math.round(textEstimate + overheadEstimate)} k̂=${kFactor.toFixed(2)}` : ""}); preflight compressing before forward`);
    // #300: stamp the chain marker so a downstream bili skips these
    // summarization calls too (preflight always processes).
    const { upstreamUrl, headers, proxyUrl } = buildForwardTarget(req, opts, route, affinity, instanceId);
    const clientAbort = new AbortController();
    registerRequestAbort(res, clientAbort);
    res.on("close", () => {
        if (!res.writableEnded) {
            clientAbort.abort();
            noteClientAbort(session);
        }
    });
    const started = Date.now();
    let stopHold: (() => void) | undefined;
    const holdTimer = setTimeout(() => {
        stopHold = beginPreflightHold(res, prepared, log);
    }, preflightHoldGraceMs());
    holdTimer.unref();
    // #2133: compress.streamSummary (same three-level cascade as this request's
    // own reqConfig resolution) forces SSE summarization — the error-driven
    // learn path can't see gateway timeouts (524/503), so operators behind such
    // gateways need a deterministic escape hatch.
    const forceStreamSummary = resolveCompress(opts.routes, route?.rewrittenUrl, model, opts.compress).streamSummary === true;
    // #2155: the same cascade resolved FALSE is an explicit operator opt-out —
    // neither learn path (400 "stream required" nor the 524/504 first-hit
    // learn) may arm streaming summaries for this request's session lane.
    const streamSummaryOff = resolveCompress(opts.routes, route?.rewrittenUrl, model, opts.compress).streamSummary === false;
    // #3226: re-sign the summarization egress over its own body (same arm as the
    // main forward); undefined for unsigned traffic.
    const preflightResignCtx = inboundResignCredential(req.headers, opts, upstreamUrl);
    const responsesProjection = prepared.responsesProjection;
    const preflightDeps: PreflightDeps = {
        core,
        session,
        config,
        compressionTarget,
        compressReason: growthArmed ? "growth" : "overflow",
        prompts: prepared.prompts ?? defaultPrompts,
        surface: prepared.surface,
        protocol: prepared.protocol,
        billingBlock: prepared.anthropicBillingBlock,
        v1Meta,
        url: upstreamUrl,
        headers,
        resign: preflightResignCtx !== undefined ? (hdrs: Record<string, string>, bodyStr: string) => {
            try {
                resignApig(hdrs, preflightResignCtx, "POST", upstreamUrl, bodyStr, findRoute(opts.routes, upstreamUrl));
            } catch (err) {
                log("warn", `[${session.id}] [preflight] re-sign failed; sending the previous signature: ${String(err)}`);
            }
        } : undefined,
        model,
        proxyUrl,
        signal: clientAbort.signal,
        log,
        imageReserve: imageTokens,
        measureImageReserve: prepared.protocol === "responses" && responsesProjection
            ? (view) => imageReserveFor(session, "responses", { input: patchResponsesInput(responsesProjection, view) }, opts, upstreamUrl)
            : undefined,
        wireOverhead: overheadEstimate,
        measureWireTokens: wireMeter?.measure,
        unknownBaseline,
        upstreamOrigin: currentOrigin,
        forceStreamSummary,
        streamSummaryOff,
    };
    let result: PreflightResult;
    // #5974: when the corrective pass below folds nothing, its probe rebuild IS the final outbound — reuse it instead of paying for another prepare over a multi-MB body.
    let pendingRebuild: Prepared | undefined;
    try {
        result = await preflightCompress(preflightDeps, prepared.originalMessages);
        // #5974 (#4543-①): view-vs-reconstruction convergence. The walk's fit exit judges on its own blind processTurn(originalMessages) view, which can undershoot the full-pipeline reconstruction — fold-reconcile id churn re-enters unfolded mass the two pipelines disagree about. When the fresh rebuild measures over the window while the view exited early-fit with foldable mass left, run ONE corrective second pass seeded with the measured divergence as its exit bar: the fit judgment is forced through the post-reconstruction single source of truth (issue expectation clause ②). Bounded: the divergence must clear max(10K tok, 2% of window), unknown-baseline sessions keep their legacy upper-bound regime (#553), and a corrective pass that folds nothing falls through unchanged to the arms below.
        if (result.compressedRanges > 0 && !unknownBaseline && result.failure === undefined && result.rangesRemaining > 0) {
            const probe = await runPrepare();
            session.stats.requests -= 1;
            pendingRebuild = probe;
            const probeMsgs = probe.processedMessages.length > 0 ? probe.processedMessages : probe.originalMessages;
            const probeTextSize = estimateCoreMessages(probeMsgs) + overheadEstimate;
            // #6865: never let the #5974 probe demote an active overflow-arm
            // baseline — the arm is the evidence floor that keeps an armed
            // session folding instead of trusting optimistic local estimates
            // (same doctrine as the #5880 fix and relay.ts #2484
            // armFailureShrink). Without this, the probe rewrites the armed
            // tag to "estimate" before the #5880 guard reads it, re-opening
            // the #5880 400-livelock on a different code path.
            if (probeTextSize > session.stats.lastInputTokens
                && session.stats.lastInputTokensSource !== "overflow-arm") {
                session.stats.lastInputTokens = probeTextSize;
                session.stats.lastInputTokensSource = "estimate";
            }
            const correctiveMeter = wireMeter ? responsesPreflightMeter(probe, limit) : undefined;
            const probeCalibrated = Math.max(
                applyEstimateCalibration(probeTextSize, kFactor, kOrigin, currentOrigin) + imageTokens,
                correctiveMeter?.tokens ?? 0,
            );
            const divergence = Math.round(probeCalibrated - result.payloadEstimate);
            if (probeCalibrated >= limit && divergence >= Math.max(10_000, Math.round(limit * 0.02))) {
                log("warn", `[${session.id}] preflight view fits (~${Math.round(result.payloadEstimate)} tok) but the rebuilt body measures ~${Math.round(probeCalibrated)} tok (Δ~${divergence} tok) — running one corrective second pass with the measured divergence as its exit bar (#5974)`);
                const corrective = await preflightCompress({
                    ...preflightDeps,
                    viewDeltaCorrection: divergence,
                    measureWireTokens: correctiveMeter?.measure,
                }, prepared.originalMessages);
                // Phase 1 exited early-fit (failure undefined), so phase 2's verdicts are strictly newer.
                result.compressedRanges += corrective.compressedRanges;
                result.savedTokens += corrective.savedTokens;
                result.payloadEstimate = corrective.payloadEstimate;
                result.rangesRemaining = corrective.rangesRemaining;
                result.fitsWindow = corrective.fitsWindow;
                result.hadFoldableCandidates = result.hadFoldableCandidates || corrective.hadFoldableCandidates;
                if (corrective.failure !== undefined) result.failure = corrective.failure;
                if (corrective.externalDispatch !== undefined) {
                    const prev = result.externalDispatch ?? { calls: 0, attempts: 0 };
                    result.externalDispatch = { calls: prev.calls + corrective.externalDispatch.calls, attempts: prev.attempts + corrective.externalDispatch.attempts };
                }
                if (corrective.compressedRanges > 0) {
                    pendingRebuild = undefined; // stale — the standard block below must rebuild fresh
                }
            }
        }
    } finally {
        clearTimeout(holdTimer);
        stopHold?.();
    }
    // #726: a preflight that did not end in failure clears any dead-end marker
    // — the state changed (conversation shrank, upstream recovered).
    if (!result.failure) delete session.metadata.preflightDeadEnd; // (#4079) legacy #726 field: purge any persisted marker so upgraded sessions start clean
    // #2662: zero progress caused purely by queue drops (batches submitted, no
    // attempt dispatched) is scheduler congestion, not a chain failure — it
    // must not burn 10 minutes of auto-fold. Undefined for classic preflights.
    const queueDroppedAll = externalQueueDroppedAll(result.externalDispatch);
    // #330: decide forward/fail on the payload actually forwarded, not
    // result.payloadEstimate — the preflight's relaxed-zone processTurn trims
    // that estimate more than the normal-config prepare does, which can turn a
    // guaranteed-400 forward into a false "fits". Images ride the payload
    // verbatim (#488): add their cost back or #496's image-dominated payload
    // would look "fitting" on its text estimate alone. Unknown-baseline
    // sessions keep the loop's own upper-bound judgment (result.fitsWindow,
    // #553) — the optimistic re-estimate is exactly what that regime distrusts.
    let outbound: Prepared = prepared;
    let reducedImageWire = false;
    let fits: boolean;
    let foldedCalibratedSize: number | undefined;
    if (result.compressedRanges > 0) {
        // #5974: the corrective probe above may already hold the final rebuild —
        // reuse it (a prepare pass over a multi-MB CJK body is not free).
        const rebuilt = pendingRebuild ?? await runPrepare();
        if (pendingRebuild === undefined) {
            // runPrepare re-incremented stats.requests; the rebuild is internal
            // to this single client request.
            session.stats.requests -= 1;
        }
        pendingRebuild = undefined;
        outbound = rebuilt;
        // #1987: anchor the usage baseline to what ACTUALLY ships — the rebuilt
        // normal-config payload (text + wire overhead; images excluded per the
        // #857 never-persist-the-image-floor rule: a bytes-mode image floor
        // overestimates pixel-billing upstreams ~100× and would poison the
        // upward window self-heal). The preflight-side anchor used the kernel's
        // no-emergency-truncate view, which keeps tool outputs prepare() trims
        // near the window edge — so the post-compression reading could EXCEED
        // the trigger-time reading ("~42619 tokens saved (2309870 → 2818817)")
        // and inflate every later meter until a real usage report landed.
        // Same measurement the fit gate below uses — the view that actually
        // goes out (processedMessages empty ⇒ kernel transform failure ⇒ the
        // raw body rides; mirror outboundPayloadBreakdown's fallback).
        const rebuiltMsgs = rebuilt.processedMessages.length > 0 ? rebuilt.processedMessages : rebuilt.originalMessages;
        const rebuiltTextSize = estimateCoreMessages(rebuiltMsgs) + overheadEstimate;
        const rebuiltImageTokens = imageReserveFor(session, rebuilt.protocol, rebuilt.body, opts, upstreamUrl);
        remainingImageTokens = rebuiltImageTokens;
        reducedImageWire = result.compressedRanges > 0 && rebuiltImageTokens < imageTokens;
        // #6865: same guard as the #5974 probe above — the post-rebuild anchor
        // must not demote an active overflow-arm either. The probe guard alone
        // does not hold the arm through the turn: this anchor runs in the same
        // preflight flow, on the same local estimate, and rewrites the armed
        // tag to "estimate" before the #5880 guard reads it (same doctrine as
        // relay.ts #2484 armFailureShrink — an upstream-proven ceiling must
        // never be demoted by a local payload estimate).
        if (rebuiltTextSize > session.stats.lastInputTokens
            && session.stats.lastInputTokensSource !== "overflow-arm") {
            session.stats.lastInputTokens = rebuiltTextSize;
            session.stats.lastInputTokensSource = "estimate";
        }
        // Same calibrated caliber as the trigger above — gate, per-round exit
        // and this final fit must judge the payload on one scale (#1933 F1).
        // The baseline anchor above stays raw deliberately: it is a floor for
        // future meters, and a deflated (k̂ < 1) value would only delay the
        // next trigger, never advance it.
        const rebuiltCalibrated = Math.max(
            applyEstimateCalibration(rebuiltTextSize, kFactor, kOrigin, currentOrigin) + rebuiltImageTokens,
            wireMeter ? measuredOutbound(rebuilt)?.tokens ?? Infinity : 0,
        );
        // #3645: hoist the calibrated post-fold figure so the fail-fast message
        // quotes the same scale as this fit and the pre-fold tokenCount — quoting
        // the raw size there claimed a sub-window number exceeds the window when k̂>1.
        foldedCalibratedSize = rebuiltCalibrated;
        log("info", `[${session.id}] preflight compressed ${result.compressedRanges} range(s), ~${result.savedTokens} tokens saved (${tokenCount} → ${foldedCalibratedSize}) in ${Date.now() - started}ms`);
        fits = unknownBaseline ? result.fitsWindow : rebuiltCalibrated < limit;
        // #1820: anchor the meter to the rebuilt payload's measured size — the
        // rebuild request's own usage report (the only sample that can supersede
        // this) hasn't landed yet, and the meter's fallback branches would size
        // on the incoming raw history, firing a phantom EMERGENCY nudge into an
        // already-at-window context. Raw caliber (images included, no k̂
        // deflation) mirrors the fit-gate quantity; lifetime is bounded (see
        // session.ts) so never-reporting upstreams fall back to legacy sizing.
        setPostRebuildAnchor(session, rebuiltTextSize + rebuiltImageTokens);
        // [#3444] exhausted honest pass: the chain folded everything it could
        // (no failure) yet the rebuilt payload still sits at/above the growth
        // target — the target is physically unreachable for this session.
        // Record the measured floor so the next trigger arms on real growth
        // past it instead of re-firing every request; latest measurement wins.
        if (growthArmed && result.failure === undefined && rebuiltTextSize + rebuiltImageTokens >= compressionTarget) {
            session.metadata.autoFoldFloorTokens = rebuiltTextSize + rebuiltImageTokens;
            markDirty(session);
            log("warn", `[${session.id}] auto-fold target ${compressionTarget} unreachable — the session's irreducible baseline measures ~${rebuiltTextSize + rebuiltImageTokens} tokens (system prompt + tools + live tail); effective target raised to the floor until the gap closes (#3444). Raise compress.externalSummary.autoFoldTargetTokens above ${rebuiltTextSize + rebuiltImageTokens} for headroom`);
        }
    } else {
        // No block landed: judge the same prepared wire with the same scoped
        // calibration used at entry, including its raw-body fallback. A fresh
        // core-only estimate can reject fitting requests or admit oversized ones.
        fits = unknownBaseline ? result.fitsWindow : payloadFitsWindow;
    }
    const f = result.failure;
    // 重建过程也会让出执行权；所有转发许可都必须在此重新检查取消。
    if (clientAbort.signal.aborted || f?.kind === "aborted") {
        // One-shot fold gate: a client-disconnected abort is the livelock
        // shape (2026-11-22 log-32: nine 3.5-4 min self-summaries of the
        // same payload, each cut at exactly +300.0s, payload never
        // shrinking). The aborted attempt spent the session's one preflight
        // shot: the next trigger forwards as-is (overflow recovery stays
        // with #1195 in-request refold). A FAST failure (summary 429/400/
        // empty) does NOT spend the shot — the #726/#4079 retry contract
        // must keep re-running the walk on transient summary outages.
        session.stats.preflightRuns = (session.stats.preflightRuns ?? 0) + 1;
        markDirty(session);
        const detail = f?.kind === "aborted" ? f.detail : "the client disconnected during preflight compression";
        log("warn", `[${session.id}] preflight aborted (${detail}); not forwarding`);
        return { failFast: true, status: 0, message: detail, retryable: false, respond: false };
    }
    if (fits) {
        if (result.compressedRanges === 0) {
            // [#autoFold] A growth-armed payload fits the real window by definition,
            // so a zero-progress fold is not an error — but it does mean the chain
            // could not deliver at all. Arm the cooldown right here (the fail-open
            // arm branch below is unreachable from this path — it sits after this
            // return) so classic nudges resume instead of re-attempting the dead
            // chain every turn. The arm is deliberately NOT gated on the calibrated
            // payload: a calibration straddle (estimate < limit <= calibrated) used
            // to skip it, re-firing the trigger every turn with a guaranteed-400
            // forward and no recovery (PR #2581 review) — now the straddle arms
            // too, and the forwarded request's 400 arms overflow-shrink with real
            // evidence. Exception (#2662): when NO attempt was ever dispatched
            // the chain did not fail — the shared pool dropped every batch in
            // the queue, which clears on its own; backing off here would cost
            // 10 minutes of auto-fold exactly while the host is congested.
            if (growthArmed) {
                if (queueDroppedAll) {
                    log("warn", `[${session.id}] auto-fold made no progress (0 range(s) folded) — no summary attempt was ever dispatched (shared pool saturated / deadline expired before dispatch); congestion, not a chain failure — NOT backing off, auto-fold retries next turn (#2662); forwarding as-is (estimate fits the model window ${limit})`);
                } else if (result.hadFoldableCandidates) {
                    log("warn", `[${session.id}] auto-fold made no progress (0 range(s) folded) — forwarding as-is (estimate fits the model window ${limit}); backing off auto-fold for ${Math.round(AUTO_FOLD_BACKOFF_MS / 60_000)}m so classic nudges resume`);
                    armAutoFoldBackoff(session);
                    markDirty(session);
                } else {
                    // #2638: lean steady state — no candidate ever passed the list gates
                    // (advertised spans carry remembered structural dead verdicts / are
                    // sub-minimum), so zero progress is EXPECTED and a dead chain is not
                    // the cause. Arming the cooldown here cycled classic nudges at the
                    // same dead spans every AUTO_FOLD_BACKOFF_MS (the issue's nudge
                    // churn); forward quietly — the next growth turn re-evaluates from
                    // live state.
                    log("info", `[${session.id}] auto-fold steady state: payload fits and no foldable candidates remained — forwarding as-is without backoff (#2638)`);
                }
            } else {
                // #5907 facet 3: this exact branch is where an UNATTRIBUTED chain burns
                // its turn silently — the request carried no conversation identity, so
                // bili minted a pfa-* chain whose window came from the static ladder
                // (table / registry / configured / default), never a host report; the
                // fit verdict rests on the optimistic estimate; and the forward then
                // dies upstream (400 / stream silence) with nothing in the log naming
                // the class. An on-site operator reading only bili.log could not tell
                // "mis-sized anonymous window" from a healthy fit-forward without an
                // external probe. Name it in the one line they already grep for —
                // identified sessions keep the original wording verbatim.
                log("warn", `[${session.id}] preflight made no progress but the payload fits; forwarding as-is${anonymous ? " — unattributed chain (no conversation identity in this request's headers): the effective window came from bili's static ladder, not a host report, and may be mis-sized for the model actually served; if this turn 400s or stalls upstream, make the sending path carry the identity headers so the turn attaches to the real session (#5907)" : ""}`);
            }
        } else if (growthArmed && !queueDroppedAll && result.savedTokens < AUTO_FOLD_MIN_BENEFIT_TOKENS) {
            // [#3444] sub-benefit fold: a full external-summary round trip saved
            // less than its fixed cost — same economics as a zero-progress pass,
            // so arm the same cooldown instead of paying per-request for
            // marginal folds. Estimation error is the usual cause (the trigger
            // believed more was over budget than the fold could actually save);
            // #2662's congestion exemption applies unchanged.
            log("warn", `[${session.id}] auto-fold saved only ~${result.savedTokens} tokens (< ${AUTO_FOLD_MIN_BENEFIT_TOKENS} worth) — forwarding as-is (estimate fits the model window ${limit}); backing off auto-fold for ${Math.round(AUTO_FOLD_BACKOFF_MS / 60_000)}m so classic nudges resume (#3444)`);
            armAutoFoldBackoff(session);
            markDirty(session);
        }
        return outbound;
    }
    // #5000/#4543/#5885: parse the rebuilt outbound ONCE, up front, for the
    // measured-body doom tiers below (the #1839 arm and the #3146/#4185 gate)
    // AND for the output-budget read nativeFitAfterClamp needs. The meter is
    // the #554 side-request guard's own: it walks every string field of the
    // serialized body (system + tools + arguments + messages, CJK-aware), so
    // unlike the m.text byte floor it sees the mass that actually rides the
    // wire. Parse failure leaves both readings undefined — the byte-floor
    // fallbacks stay binding for those bodies.
    let outboundBudgetTokens: number | undefined;
    let outboundRawTokens: number | undefined;
    let outboundBreakdown: RawBodyBreakdown | undefined;
    try {
        const outBody: unknown = JSON.parse(typeof outbound.body === "string" ? outbound.body : outbound.body.toString("utf8"));
        outboundBreakdown = estimateRawBodyBreakdown(outBody);
        outboundRawTokens = outboundBreakdown.total;
        const outField = outputBudgetField(outBody);
        const rawBudget = outField !== null ? readOutputBudget(outBody as Record<string, unknown>, outField) : undefined;
        if (typeof rawBudget === "number" && rawBudget > 0) outboundBudgetTokens = rawBudget;
    } catch {
        outboundBudgetTokens = undefined;
    }
    // #1839: the two measurements disagree — preflight's own final view
    // (post-fold content + images + wire overhead) fits, but the fresh
    // normal-config rebuild measures over. That divergence produced the
    // self-contradictory fail-fast ("context ~44231 … exceeds window
    // 253725"). Forward once and let the upstream arbitrate (the #496
    // house pattern): a genuinely over-window payload is rejected once
    // and armOverflowShrink recovers with real evidence; a fitting
    // payload is no longer refused on a stale measurement. One forward
    // only — the #330 relaxed-zone caveat still bounds the risk.
    if (result.compressedRanges > 0 && !unknownBaseline && result.payloadEstimate < limit && !localRefusalHere) {
        // #5000/#4543/#5885: the disagreement above is between two ESTIMATES — a
        // MEASURED body is authoritative. If the rebuilt body itself exceeds the
        // window on the #554 meter, "forwarding once for arbitration" is a
        // guaranteed 400 (#4543: a 4.1 MiB CJK body measuring 1,121,674 tokens
        // against a 1M window) and the log's "NOT forwarded" claim would be a
        // lie (#5885 defect 3) — answer it 413 instead of burning the send.
        // Bar: the NATIVE window when bili knows it (a body over the upstream's
        // real window can never fit, on any tokenizer), the headroom limit as
        // fallback — a meter over-count against the POLICY headroom must not
        // swallow the #1839/#4185 "fits the native window" forwards.
        // Images are NOT part of this comparison: an image-dominated overage is
        // the #496/#1800 billing-arbitration domain (forward, let upstream bill
        // or 400 for real evidence), not a doom — #857's screenshot turn pins
        // that. The #554 meter excludes image payloads (image_url/data/url/...),
        // so `outboundRawTokens` is text-only by construction.
        const armMeasuredBar = typeof resolvedNativeWindow === "number" && resolvedNativeWindow > 0 ? resolvedNativeWindow : limit;
        if (outboundRawTokens !== undefined && outboundRawTokens > armMeasuredBar) {
            // #7537: the measured body exceeds the local window bar — forward
            // anyway. The meter reads the body honestly, but the BAR (the
            // window) is a local value that is often wrong-small, and the
            // upstream's own verdict carries its real numbers. Same
            // no-estimate-refusal ruling as the probe gate above.
            log("warn", `[${session.id}] rebuilt outbound measures ~${outboundRawTokens.toLocaleString("en-US")} TEXT tokens (${outboundBreakdown ? measuredBreakdownClause(outboundBreakdown) : "by field: n/a"}; the #554 meter) over window ${armMeasuredBar.toLocaleString("en-US")} (model=${model}) — forwarding per #7537 (no local estimate-refusal); the upstream's own size verdict is authoritative${shrinkNote}`);
            return outbound;
        }
        log("warn", `[${session.id}] preflight view fits (~${result.payloadEstimate}/${limit}) but the rebuilt payload measures over — forwarding once for upstream arbitration (#1839)`);
        return outbound;
    }
    // [#autoFold] fail-fast is an OVERFLOW concept: a growth-armed payload
    // fits the real window by definition, so a fold that could not reach the
    // lean target forwards anyway — the session stays functional and the
    // next growth-armed request retries the fold (the former #726 cooldown
    // never armed for growth: the key comparison paths above returned
    // earlier, and the dead-end arm below no longer exists).
    // Exception (#2662): pure queue drops (no attempt dispatched) are pool
    // congestion, not a chain failure — they must not convert into a
    // terminal verdict, so the very next turn retries instead of idling.
    if (growthArmed && payloadFitsWindow) {
        if (queueDroppedAll) {
            log("warn", `[${session.id}] auto-fold did not reach the growth target ${compressionTarget} (${result.compressedRanges} range(s) folded) — no summary attempt was ever dispatched (shared pool saturated / deadline expired before dispatch); congestion, not a chain failure — NOT backing off, auto-fold retries next turn (#2662); forwarding anyway (payload fits the model window ${limit})`);
        } else if (result.hadFoldableCandidates) {
            log("warn", `[${session.id}] auto-fold did not reach the growth target ${compressionTarget} (${result.compressedRanges} range(s) folded) — forwarding anyway (payload fits the model window ${limit}); backing off auto-fold for ${Math.round(AUTO_FOLD_BACKOFF_MS / 60_000)}m so classic nudges resume`);
            armAutoFoldBackoff(session);
            markDirty(session);
        } else {
            // #2638: same lean-steady-state distinction as the fits branch above — no
            // foldable candidate existed, so the unreachable target is a property of the
            // session state, not of the chain; do not cycle nudges at dead spans.
            log("info", `[${session.id}] auto-fold steady state: growth target ${compressionTarget} unreachable while nothing foldable remained (${result.compressedRanges} range(s) folded) — forwarding anyway (payload fits the model window ${limit}) without backoff (#2638)`);
        }
        return outbound;
    }
    // #1800: still over-window after compression, but the residual excess is carried
    // ENTIRELY by the image estimate (text+overhead fits on its own) and we hold no
    // upstream overflow evidence. Forward for the upstream to arbitrate billing
    // instead of fail-fasting a payload whose real bill likely fits (#496). The text
    // portion was already folded above when foldable; we do NOT re-loop.
    const imageArbitrationAfterFold = reducedImageWire && resolveImageBilling(opts.imageBilling, upstreamUrl) === "pixels"
        && session.stats.lastInputTokensSource !== "overflow-arm";
    if ((imageArbitration || imageArbitrationAfterFold) && !localRefusalHere) {
        // Same fallback as the fit-gate measurement above: processedMessages
        // empty ⇒ kernel transform failure ⇒ the raw body rides.
        const outMsgs = outbound.processedMessages.length > 0 ? outbound.processedMessages : outbound.originalMessages;
        const outText = estimateCoreMessages(outMsgs);
        const remainingImages = imageReserveFor(session, outbound.protocol, outbound.body, opts, upstreamUrl);
        if (outText + overheadEstimate < limit && outText + overheadEstimate + remainingImages >= limit) {
            log("info", `[${session.id}] preflight folded ${result.compressedRanges} range(s); remaining images (~${remainingImages} estimated tokens) still exceed window ${limit}; forwarding the reduced wire for upstream billing arbitration (#496/#1800)`);
            return outbound;
        }
    }
    // #3146: a FRESH (unknown-baseline) session that still measures over-window
    // by the calibrated CJK-aware estimate after maximum folding holds NO upstream
    // evidence either way — the local estimate may undershoot (dense content) or
    // overshoot, exactly like the estimate-only meter the #2313 probe refuses to
    // trust. Forward once and let the upstream arbitrate the size (the #496/#1839/
    // #2313 house pattern): success settles a usage baseline, a 4xx overflow arms
    // one (armOverflowShrink), and honest metering + fail-fast resume from the next
    // request. A mathematically-doomed body (#2490 byte math on the POST-FOLD
    // payload) fails fast with 413 instead of burning a multi-MB guaranteed-400
    // forward. This replaces the old char-count reject-forward gate, which
    // fail-fasted a successfully-folded payload that actually fit (#3146).
    // #4185: the gate above keyed on unknownBaseline, whose `anonymous &&`
    // (#553 trigger-side concern) excluded IDENTIFIED fresh sessions — the
    // dsh/codex/claude-code lanes stamp their own session ids, so their first
    // over-headroom request skipped this gate and hit the final fail-fast;
    // #3846 pinned every retry and the session was dead from message one
    // (2026-10-21 raccoon incident: ~227K est vs the 192001 headroom target
    // while payload + clamped output budget fit the 256000 native window).
    // Two more arms, same internals: noUpstreamEvidence extends "zero
    // evidence → arbitrate" to identified fresh sessions — but only for a
    // DETERMINISTIC exhaustion (zero compressible ranges after maximum
    // folding, #4185's shape): a relay-dependent failure (transient summary
    // 503/429/524, empty or truncated summaries) keeps the classic 502
    // fail-fast, because the walk may succeed once the relay recovers and
    // forwarding an over-window payload then would only hammer the upstream
    // (#301/#726). nativeFitAfterClamp forwards whenever the OUTBOUND body
    // (already #453/#2096-clamped in prepare) plus its declared output budget
    // fits the NATIVE window — the headroom reservation is a policy
    // preference, not a physical limit, and with nothing left to fold the
    // choice is a smaller output budget vs a dead session. statedWall > 0
    // (the upstream already stated its overflow wall on record) keeps the
    // native-fit arm closed; doom bytes (#2490) and #3846 guard every arm.
    const deterministicExhaustion = f?.kind === "exhausted" && f.deterministic;
    const noUpstreamEvidence = session.stats.lastInputTokens <= 0 && statedWall <= 0 && deterministicExhaustion;
    const outboundCalibrated = foldedCalibratedSize ?? calibratedPayload;
    const nativeFitAfterClamp = statedWall <= 0 && outboundBudgetTokens !== undefined && typeof resolvedNativeWindow === "number" && resolvedNativeWindow > 0
        && outboundCalibrated + outboundBudgetTokens <= resolvedNativeWindow;
    // trustedForward joins the #3146/#4185 arms: for an identified session
    // with same-origin+model upstream reality, "still over window after
    // maximum folding" forwards the outbound instead of failing fast (the
    // doom gates inside this block are bypassed for it, below).
    if ((unknownBaseline || noUpstreamEvidence || nativeFitAfterClamp || trustedForward) && !growthArmed) {
        const outMsgs = outbound.processedMessages.length > 0 ? outbound.processedMessages : outbound.originalMessages;
        // #5000/#4543: the measured body is the stronger reading — if it exceeds
        // the window no upstream can accept it, whatever the byte floor says
        // (the floor only sees m.text; #5000's 55.2 MiB wire body and #4543's
        // 4.1 MiB CJK body both cleared it). Same bar as the #1839 arm above:
        // the native window when known (a #4185 headroom over-count must not
        // false-refuse a natively-fitting body), the headroom limit as
        // fallback. Measured tier first, byte floor below stays as the
        // fallback for unparseable bodies.
        // Same text-only rule as the #1839 arm above: image-dominated overage
        // belongs to the #496/#1800 billing arbitration, never to a local doom.
        const gateMeasuredBar = typeof resolvedNativeWindow === "number" && resolvedNativeWindow > 0 ? resolvedNativeWindow : limit;
        if (outboundRawTokens !== undefined && outboundRawTokens > gateMeasuredBar) {
            // #7537: measured over the local window bar after maximum folding —
            // forward anyway (same no-estimate-refusal ruling as above).
            log("warn", `[${session.id}] outbound measures ~${outboundRawTokens.toLocaleString("en-US")} TEXT tokens (${outboundBreakdown ? measuredBreakdownClause(outboundBreakdown) : "by field: n/a"}) over window ${gateMeasuredBar.toLocaleString("en-US")} after ${result.compressedRanges} fold(s) (model=${model}) — forwarding per #7537 (no local estimate-refusal); the upstream's own size verdict is authoritative${shrinkNote}`);
            log("info", `[${session.id}] preflight forward core-text profile: ${describeCoreTextDuplication(outMsgs)}`);
            return outbound;
        }
        const doomBytes = estimateCoreMessagesUpperBytes(outMsgs);
        if (doomBytes > Math.max(DOOMED_PROBE_ABSOLUTE_BYTES, limit * DOOMED_PROBE_BYTES_PER_TOKEN)) {
            // #7537: byte-math doom after maximum folding — forward anyway.
            log("warn", `[${session.id}] core text alone is ~${doomBytes} bytes even after ${result.compressedRanges} fold(s) (≥ ~${Math.ceil(doomBytes / DOOMED_PROBE_BYTES_PER_TOKEN)} tok at the densest observed density vs window ${limit}, model=${model}) — forwarding per #7537 (no local estimate-refusal); the upstream's own size verdict is authoritative${shrinkNote}`);
            log("info", `[${session.id}] preflight forward core-text profile: ${describeCoreTextDuplication(outMsgs)}`);
            return outbound;
        }
        if (localRefusalHere && !trustedForward) {
            // #3846: bili already refused this scope locally — do not re-bet on
            // the estimator; fall through to the fail-fast below. A trusted
            // forward overrides a stale local refusal: that refusal was an
            // ESTIMATOR verdict, and recorded upstream reality outranks it.
            log("warn", `[${session.id}] payload still over window ${limit} by local estimate (~${Math.round(result.payloadEstimate)} tok, ${result.compressedRanges} range(s) folded) but this origin/model was locally refused (413) at an equal or wider window — NOT re-forwarding for size arbitration (#3846/#4185)`);
        } else if (trustedForward) {
            log("warn", `[${session.id}] identity fast path: local verdict says over-window (~${Math.round(result.payloadEstimate)} tok est after ${result.compressedRanges} fold(s), window ${limit}) — upstream reality (~${session.stats.lastInputTokens} tok, ${evidenceSource} on this origin+model) outranks the local estimate; forwarding the outbound as configured`);
            return outbound;
        } else {
            const viaNativeFit = nativeFitAfterClamp && !noUpstreamEvidence && !unknownBaseline;
            log("info", `[${session.id}] payload still over window ${limit} by local estimate (~${Math.round(result.payloadEstimate)} tok, ${result.compressedRanges} range(s) folded) ${viaNativeFit ? `but the outbound view (~${Math.round(outboundCalibrated)} tok) + clamped output budget ${outboundBudgetTokens ?? 0} fits the native window ${resolvedNativeWindow}` : "with no upstream evidence"} — forwarding once for the upstream to arbitrate size before failing fast (#3146/#4185)`);
            return outbound;
        }
    }
    // The payload still overflows the window: fail fast with a diagnostic
    // error instead of forwarding a guaranteed-400 payload (#301).
    // #3461 problem 2: DETERMINISTIC exhaustion (futile-round math proved no
    // combination of folds can close the gap regardless of upstream health)
    // can never succeed for this identical payload — answer it 413 like every
    // other "can never fit as-is" verdict (#2847 lesson applied to the
    // exhaustion path; #2921/#3146 doomed-bytes precedent) instead of 502,
    // which status-code-driven headless hosts read as transient and spin on
    // forever (field measurement: 5+ doomed rounds). Relay-dependent
    // exhaustion (empty/truncated/incomplete summaries, budget draws, pool
    // saturation) stays 502: those walks succeed once the relay recovers.
    // AND only when bili's own calibrated meter agrees the payload is over the
    // window (!payloadFitsWindow): when the calibrated estimate FITS but the
    // walk still ran (char-count trigger arm, overflow-armed baseline), the
    // doom is a relay-billing artifact bili cannot compute (#496/#767/#857
    // byte-relay lanes) — bili must not declare structural doom for it; those
    // lanes keep their 502 fail-fast contract where NOT re-forwarding IS the
    // protection, not a client spin.
    // Identity fast path, final net: a DETERMINISTIC exhaustion (futile-round
    // math — no combination of folds closes the gap, #3461 problem 2) would
    // answer 413 by the mapping below. For an identified session with
    // same-origin+model upstream reality, that local doom-math is exactly the
    // judgment the incident showed unreliable — forward the outbound instead.
    // Relay-dependent (non-deterministic) exhaustion keeps its 502: that is
    // bili's own summary relay failing, not a payload verdict.
    if (trustedForward && f?.kind === "exhausted" && f.deterministic) {
        log("warn", `[${session.id}] identity fast path: fold walk exhausted deterministically — upstream reality (~${session.stats.lastInputTokens} tok, ${evidenceSource} on this origin+model) outranks the local doom-math; forwarding the outbound as configured (a genuine 400 arms the overflow recovery)`);
        return outbound;
    }
    // #7537 (owner ruling 2026-11-22): a DETERMINISTIC size exhaustion used to
    // answer 413 — a LOCAL estimate verdict that the ruling supersedes: fold
    // as far as the walk gets, then FORWARD; the upstream answers with its
    // own real numbers (annotated in relay.ts). Only relay-side failures keep
    // a local refusal: the summary relay itself is down (non-deterministic
    // exhaustion → 502) or the relay hit an upstream 429 (→ 503).
    if (f?.kind === "exhausted" && f.deterministic && !payloadFitsWindow) {
        if (statedWall > 0) {
            // Evidence-based refusal — the one local 413 that survives the
            // #7537 estimate-refusal ruling: the UPSTREAM itself proved this
            // wall (a stated overflow number, or its own 400/413 arming at
            // ~statedWall tok), the futile-round math proves no combination of
            // folds can close the gap, and bili's calibrated meter agrees the
            // payload is over the window. This is upstream evidence, not a
            // local estimate (#3461/#496/#767/#857) — re-forwarding unchanged
            // bytes would only re-burn the wire and re-teach the same wall.
            noteLocalRefusal(session, currentOrigin, model, limit);
            log("warn", `[${session.id}] preflight fail-fast 413 (retryable=false): deterministic size exhaustion against a PROVEN window (~${statedWall.toLocaleString("en-US")} tok upstream evidence; local estimate ~${Math.round(result.payloadEstimate)} tok after ${result.compressedRanges} fold(s), window ${limit}) — refusing locally; estimate-based refusals are gone (#7537) but this one is upstream evidence (#3461/#496)`);
            return failFast(413, f?.detail ?? "the payload still exceeds the window after preflight compression — the upstream has already proved this wall and nothing more can fold", false, result.compressedRanges > 0 ? foldedCalibratedSize : undefined, result.rangesRemaining);
        }
        const fwdMsgs = outbound.processedMessages.length > 0 ? outbound.processedMessages : outbound.originalMessages;
        log("warn", `[${session.id}] fold walk exhausted deterministically (nothing more can fold and the payload is still over window ${limit} by local estimate (~${Math.round(result.payloadEstimate)} tok, ${result.compressedRanges} range(s) folded) — no proven upstream wall on record — forwarding per #7537 (no local estimate-refusal); the upstream's own size verdict is authoritative${shrinkNote}`);
        log("info", `[${session.id}] preflight forward core-text profile: ${describeCoreTextDuplication(fwdMsgs)}`);
        return outbound;
    }
    const status = f?.kind === "upstream" && f.status === 429 ? 503 : 502;
    // #3918: non-deterministic exhaustion WITH committed progress is not terminal —
    // the folds persist in the session, so the next attempt starts from a smaller
    // baseline and continues the fold. Reporting retryable=false told hosts to stop
    // spinning exactly where each retry makes real progress (incident: 64 effective
    // folds, every round declared terminal). Deterministic exhaustion keeps today's
    // verdict: nothing more can fold from this view, so retries are genuinely doomed.
    const progressContinues = f?.kind === "exhausted" && !f.deterministic && result.compressedRanges > 0;
    // #3846: a deterministic can-never-fit verdict is local refusal evidence for
    // #2189: an explicit retryable=false from preflight (credential-shape
    // rejection — deterministic for the identical payload) overrides the
    // status-based heuristic below; every other path keeps today's mapping.
    const retryable = progressContinues ? true : f?.retryable === false ? false : f?.retryable === true || (f?.kind === "upstream" && f.status !== undefined && (f.status === 429 || f.status >= 500));
    let ffDetail = f?.detail ?? "the payload still exceeds the window after preflight compression";
    if (progressContinues) {
        const shortfall = foldedCalibratedSize !== undefined ? Math.max(0, limit - foldedCalibratedSize) : undefined;
        ffDetail += ` ${result.compressedRanges} range(s) folded this turn persist in the session — the next attempt starts from a smaller baseline and continues the fold${shortfall !== undefined ? ` (~${shortfall.toLocaleString("en-US")} tokens short of the target)` : ""}.`;
    }
    const ff = failFast(status, ffDetail, retryable, result.compressedRanges > 0 ? foldedCalibratedSize : undefined, result.rangesRemaining);
    // (#4079) the #726 dead-end cooldown arming was removed with the whole
    // mechanism — see the block comment where the walk starts. The retry
    // contract lives entirely in this answer's retryable:false/status.
    return ff;
}
