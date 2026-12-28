/**
 * Safe same-provider model failover (Track 2 — Decisions C2 + D2 + E1 default).
 *
 * Design invariants:
 * - Same-provider & same-route only: never crosses providers or credentials.
 * - Delivery safety: never retries/fails over after partial_stream or completed delivery,
 *   and never fails over on account-wide quota exhaustion or generic 4xx client errors.
 * - Capability filtering (C2): every candidate requires a dated capability profile;
 *   unknown required capabilities are treated as ineligible.
 * - Price policy (E1 default): compared against the host-requested ORIGINAL model across
 *   all applicable unit-price categories (input, output, cacheRead, reasoning). Default
 *   maxPriceMultiplier = 1.0 (no higher unit prices). Unknown required price => ineligible.
 * - Session lifetime (D2): replacement sticks per (sessionId, routeKey) until the host
 *   changes its requested model or an explicit reset occurs.
 */

type FailoverDeliveryState = "unknown" | "not_started" | "partial_stream" | "completed";

interface ModelPriceSchedule {
    /** USD per 1M tokens (or consistent provider unit across requested + candidate). */
    input?: number;
    output?: number;
    cacheRead?: number;
    reasoning?: number;
}

interface RequiredModelCapabilities {
    tools?: boolean;
    modalities?: Array<"text" | "image" | "audio" | "video" | "pdf">;
    reasoning?: boolean;
    minContextWindow?: number;
    structuredOutput?: boolean;
}

interface ModelCapabilityProfile {
    modelId: string;
    provider: string;
    routeKey: string;
    verifiedAt: string; // ISO date or timestamp
    available?: boolean;
    tools?: boolean;
    modalities?: Array<"text" | "image" | "audio" | "video" | "pdf">;
    reasoning?: boolean;
    contextWindow?: number;
    structuredOutput?: boolean;
    prices?: ModelPriceSchedule;
}

interface FailoverPricePolicy {
    /** Maximum allowed ratio candidatePrice / originalPrice per category. Default 1.0 (E1). */
    maxPriceMultiplier?: number;
}

interface FailoverEligibilityInput {
    status?: number;
    errorCode?: string;
    deliveryState: FailoverDeliveryState;
    isAccountQuota?: boolean;
}

interface FailoverEligibilityDecision {
    eligible: boolean;
    reason: string;
}

interface RejectedCandidate {
    modelId: string;
    reason:
        | "same_as_requested"
        | "excluded"
        | "different_provider_or_route"
        | "unavailable"
        | "missing_profile"
        | "missing_capability"
        | "insufficient_context_window"
        | "unknown_price"
        | "price_exceeds_policy";
    detail?: string;
}

interface FailoverSelectionInput {
    provider: string;
    routeKey: string;
    hostRequestedModel: string;
    requestedModelPrices?: ModelPriceSchedule;
    requiredCapabilities: RequiredModelCapabilities;
    candidates: ModelCapabilityProfile[];
    pricePolicy?: FailoverPricePolicy;
    excludeModels?: string[];
}

interface FailoverSelectionResult {
    selected?: {
        modelId: string;
        maxPriceRatio: number;
        contextWindow: number;
    };
    eligibleCount: number;
    rejected: RejectedCandidate[];
}

interface SessionFailoverState {
    provider: string;
    routeKey: string;
    hostRequestedModel: string;
    effectiveModel: string;
    reason: string;
    switchedAt: number;
    attemptsUsed: number;
    diagnosticId?: string;
}

const MAX_REJECTED_LIST = 16;
const ELIGIBLE_UNAVAILABLE_CODES = new Set([
    "model_unavailable",
    "model_overloaded",
    "overloaded_error",
    "service_unavailable",
    "capacity_exhausted",
    "MODEL_CAPACITY_EXHAUSTED",
    "UNAVAILABLE",
]);

export function evaluateFailoverEligibility(input: FailoverEligibilityInput): FailoverEligibilityDecision {
    if (input.deliveryState === "partial_stream" || input.deliveryState === "completed") {
        return { eligible: false, reason: `unsafe_delivery_state:${input.deliveryState}` };
    }
    if (input.isAccountQuota) {
        return { eligible: false, reason: "account_quota_exhausted" };
    }
    if (input.status === 503 || input.status === 529) {
        return { eligible: true, reason: `upstream_http_${input.status}` };
    }
    if (input.status === 429) {
        // Only model-scoped capacity/overload 429 is eligible; account quota already rejected above.
        if (input.errorCode && ELIGIBLE_UNAVAILABLE_CODES.has(input.errorCode)) {
            return { eligible: true, reason: `model_429:${input.errorCode}` };
        }
        return { eligible: false, reason: "ambiguous_429" };
    }
    if (input.errorCode && ELIGIBLE_UNAVAILABLE_CODES.has(input.errorCode)) {
        return { eligible: true, reason: `error_code:${input.errorCode}` };
    }
    return { eligible: false, reason: `ineligible_status_${input.status ?? "unknown"}` };
}

function checkCapabilities(
    profile: ModelCapabilityProfile,
    req: RequiredModelCapabilities,
): { ok: true } | { ok: false; reason: RejectedCandidate["reason"]; detail: string } {
    if (!profile.verifiedAt || profile.verifiedAt.trim().length === 0) {
        return { ok: false, reason: "missing_profile", detail: "unverified capability profile" };
    }
    if (req.tools && profile.tools !== true) {
        return { ok: false, reason: "missing_capability", detail: "tools required" };
    }
    if (req.reasoning && profile.reasoning !== true) {
        return { ok: false, reason: "missing_capability", detail: "reasoning required" };
    }
    if (req.structuredOutput && profile.structuredOutput !== true) {
        return { ok: false, reason: "missing_capability", detail: "structuredOutput required" };
    }
    if (req.modalities && req.modalities.length > 0) {
        const supported = new Set(profile.modalities ?? []);
        for (const m of req.modalities) {
            if (!supported.has(m)) {
                return { ok: false, reason: "missing_capability", detail: `modality ${m} unsupported` };
            }
        }
    }
    if (req.minContextWindow !== undefined) {
        if (typeof profile.contextWindow !== "number" || profile.contextWindow < req.minContextWindow) {
            return {
                ok: false,
                reason: "insufficient_context_window",
                detail: `need >=${req.minContextWindow}, have ${profile.contextWindow ?? "unknown"}`,
            };
        }
    }
    return { ok: true };
}

function checkPrices(
    original: ModelPriceSchedule | undefined,
    candidate: ModelPriceSchedule | undefined,
    req: RequiredModelCapabilities,
    maxMultiplier: number,
): { ok: true; maxRatio: number } | { ok: false; reason: "unknown_price" | "price_exceeds_policy"; detail: string } {
    if (!original || !candidate) {
        return { ok: false, reason: "unknown_price", detail: "missing original or candidate price schedule" };
    }
    const categories: Array<keyof ModelPriceSchedule> = ["input", "output"];
    if (original.cacheRead !== undefined) categories.push("cacheRead");
    if (req.reasoning || original.reasoning !== undefined) categories.push("reasoning");

    let maxRatio = 0;
    for (const cat of categories) {
        const origVal = original[cat];
        const candVal = candidate[cat];
        if (origVal === undefined || origVal < 0 || !Number.isFinite(origVal)) {
            if (cat === "input" || cat === "output") {
                return { ok: false, reason: "unknown_price", detail: `original ${cat} price unknown` };
            }
            continue;
        }
        if (candVal === undefined || candVal < 0 || !Number.isFinite(candVal)) {
            return { ok: false, reason: "unknown_price", detail: `candidate ${cat} price unknown` };
        }
        if (origVal === 0) {
            if (candVal > 0) {
                return { ok: false, reason: "price_exceeds_policy", detail: `${cat} ${candVal} > free original` };
            }
            continue;
        }
        const ratio = candVal / origVal;
        if (ratio > maxMultiplier + 1e-9) {
            return {
                ok: false,
                reason: "price_exceeds_policy",
                detail: `${cat} ratio ${ratio.toFixed(3)}x exceeds ${maxMultiplier}x`,
            };
        }
        if (ratio > maxRatio) maxRatio = ratio;
    }
    return { ok: true, maxRatio };
}

export function selectCompatibleReplacement(input: FailoverSelectionInput): FailoverSelectionResult {
    const maxMultiplier = input.pricePolicy?.maxPriceMultiplier ?? 1.0;
    const excluded = new Set(input.excludeModels ?? []);
    const rejected: RejectedCandidate[] = [];
    const pushReject = (item: RejectedCandidate) => {
        if (rejected.length < MAX_REJECTED_LIST) rejected.push(item);
    };

    const eligible: Array<{ modelId: string; maxPriceRatio: number; contextWindow: number }> = [];

    for (const c of input.candidates) {
        if (c.modelId === input.hostRequestedModel) {
            pushReject({ modelId: c.modelId, reason: "same_as_requested" });
            continue;
        }
        if (excluded.has(c.modelId)) {
            pushReject({ modelId: c.modelId, reason: "excluded" });
            continue;
        }
        if (c.provider !== input.provider || c.routeKey !== input.routeKey) {
            pushReject({ modelId: c.modelId, reason: "different_provider_or_route" });
            continue;
        }
        if (c.available === false) {
            pushReject({ modelId: c.modelId, reason: "unavailable" });
            continue;
        }

        const cap = checkCapabilities(c, input.requiredCapabilities);
        if (!cap.ok) {
            pushReject({ modelId: c.modelId, reason: cap.reason, detail: cap.detail });
            continue;
        }

        const price = checkPrices(input.requestedModelPrices, c.prices, input.requiredCapabilities, maxMultiplier);
        if (!price.ok) {
            pushReject({ modelId: c.modelId, reason: price.reason, detail: price.detail });
            continue;
        }

        eligible.push({
            modelId: c.modelId,
            maxPriceRatio: price.maxRatio,
            contextWindow: c.contextWindow ?? 0,
        });
    }

    // Deterministic ranking: smallest max price ratio, then largest context window, then lexicographic id.
    eligible.sort((a, b) => {
        if (Math.abs(a.maxPriceRatio - b.maxPriceRatio) > 1e-9) return a.maxPriceRatio - b.maxPriceRatio;
        if (a.contextWindow !== b.contextWindow) return b.contextWindow - a.contextWindow;
        return a.modelId.localeCompare(b.modelId);
    });

    return {
        selected: eligible[0],
        eligibleCount: eligible.length,
        rejected,
    };
}

export class SessionFailoverStore {
    private readonly entries = new Map<string, SessionFailoverState>();

    private key(sessionId: string, routeKey: string): string {
        return `${sessionId}\0${routeKey}`;
    }

    /**
     * Resolve effective model for (sessionId, routeKey) under D2 lifetime:
     * - Returns the active replacement while hostRequestedModel is unchanged.
     * - Automatically clears the override if the host explicitly switches models.
     */
    resolveModel(sessionId: string, routeKey: string, hostRequestedModel: string): SessionFailoverState | undefined {
        const k = this.key(sessionId, routeKey);
        const existing = this.entries.get(k);
        if (!existing) return undefined;
        if (existing.hostRequestedModel !== hostRequestedModel) {
            this.entries.delete(k);
            return undefined;
        }
        return existing;
    }

    commitReplacement(sessionId: string, state: SessionFailoverState): void {
        this.entries.set(this.key(sessionId, state.routeKey), state);
    }

    reset(sessionId: string, routeKey?: string): void {
        if (routeKey !== undefined) {
            this.entries.delete(this.key(sessionId, routeKey));
            return;
        }
        const prefix = `${sessionId}\0`;
        for (const k of this.entries.keys()) {
            if (k.startsWith(prefix)) this.entries.delete(k);
        }
    }
}

export function formatFailoverNotice(state: SessionFailoverState): string {
    const diagPart = state.diagnosticId ? `diagnostic=${state.diagnosticId}` : "diagnostics unavailable";
    return `[bili] model failover (session-sticky): ${state.hostRequestedModel} -> ${state.effectiveModel} (${state.reason}; ${diagPart})`;
}
