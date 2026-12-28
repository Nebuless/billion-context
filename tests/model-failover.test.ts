import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
    evaluateFailoverEligibility,
    formatFailoverNotice,
    selectCompatibleReplacement,
    SessionFailoverStore,
} from "../src/model-failover.js";

describe("safe same-provider model failover (C2 + D2 + E1)", () => {
    it("enforces delivery safety, account-quota, and status eligibility gates", () => {
        assert.equal(evaluateFailoverEligibility({ status: 503, deliveryState: "not_started" }).eligible, true);
        assert.equal(evaluateFailoverEligibility({ status: 529, deliveryState: "unknown" }).eligible, true);
        assert.equal(
            evaluateFailoverEligibility({ status: 429, errorCode: "MODEL_CAPACITY_EXHAUSTED", deliveryState: "not_started" }).eligible,
            true,
        );
        // Never replay partial_stream or completed
        assert.equal(evaluateFailoverEligibility({ status: 503, deliveryState: "partial_stream" }).eligible, false);
        assert.equal(evaluateFailoverEligibility({ status: 503, deliveryState: "completed" }).eligible, false);
        // Never failover on account quota or ambiguous 429 or 4xx
        assert.equal(
            evaluateFailoverEligibility({ status: 429, errorCode: "MODEL_CAPACITY_EXHAUSTED", deliveryState: "not_started", isAccountQuota: true }).eligible,
            false,
        );
        assert.equal(evaluateFailoverEligibility({ status: 429, deliveryState: "not_started" }).eligible, false);
        assert.equal(evaluateFailoverEligibility({ status: 400, deliveryState: "not_started" }).eligible, false);
    });

    it("filters by provider/route, dated capabilities, and E1 default (1.0x) price policy", () => {
        const candidates = [
            // Cross-provider -> rejected
            {
                modelId: "other-provider-model",
                provider: "anthropic",
                routeKey: "default",
                verifiedAt: "2026-12-01",
                tools: true,
                reasoning: true,
                modalities: ["text", "image"] as Array<"text" | "image">,
                contextWindow: 1_000_000,
                prices: { input: 1, output: 2 },
            },
            // Missing capability (no tools) -> rejected
            {
                modelId: "gemini-no-tools",
                provider: "google",
                routeKey: "default",
                verifiedAt: "2026-12-01",
                tools: false,
                reasoning: true,
                modalities: ["text", "image"] as Array<"text" | "image">,
                contextWindow: 1_000_000,
                prices: { input: 1, output: 2 },
            },
            // Higher output price (1.5x) -> rejected under E1 default (1.0x)
            {
                modelId: "gemini-pricier",
                provider: "google",
                routeKey: "default",
                verifiedAt: "2026-12-01",
                tools: true,
                reasoning: true,
                modalities: ["text", "image"] as Array<"text" | "image">,
                contextWindow: 1_000_000,
                prices: { input: 2, output: 15 },
            },
            // Unknown price -> rejected
            {
                modelId: "gemini-unknown-price",
                provider: "google",
                routeKey: "default",
                verifiedAt: "2026-12-01",
                tools: true,
                reasoning: true,
                modalities: ["text", "image"] as Array<"text" | "image">,
                contextWindow: 1_000_000,
            },
            // Eligible cheaper replacement
            {
                modelId: "gemini-flash-safe",
                provider: "google",
                routeKey: "default",
                verifiedAt: "2026-12-01",
                tools: true,
                reasoning: true,
                modalities: ["text", "image"] as Array<"text" | "image">,
                contextWindow: 1_000_000,
                prices: { input: 1, output: 5 },
            },
        ];

        const e1 = selectCompatibleReplacement({
            provider: "google",
            routeKey: "default",
            hostRequestedModel: "gemini-pro",
            requestedModelPrices: { input: 2, output: 10 },
            requiredCapabilities: { tools: true, reasoning: true, modalities: ["text", "image"], minContextWindow: 500_000 },
            candidates,
        });
        assert.equal(e1.selected?.modelId, "gemini-flash-safe");
        assert.equal(e1.eligibleCount, 1);
        assert.ok(e1.rejected.some((r) => r.modelId === "gemini-pricier" && r.reason === "price_exceeds_policy"));
        assert.ok(e1.rejected.some((r) => r.modelId === "gemini-unknown-price" && r.reason === "unknown_price"));

        // With E2 multiplier = 2.0, gemini-pricier becomes eligible too, but cheaper gemini-flash-safe still ranks first.
        const e2 = selectCompatibleReplacement({
            provider: "google",
            routeKey: "default",
            hostRequestedModel: "gemini-pro",
            requestedModelPrices: { input: 2, output: 10 },
            requiredCapabilities: { tools: true, reasoning: true, modalities: ["text", "image"], minContextWindow: 500_000 },
            candidates,
            pricePolicy: { maxPriceMultiplier: 2.0 },
        });
        assert.equal(e2.eligibleCount, 2);
        assert.equal(e2.selected?.modelId, "gemini-flash-safe");
    });

    it("keeps replacement sticky for the session (D2) and resets when host changes requested model", () => {
        const store = new SessionFailoverStore();
        store.commitReplacement("sess-42", {
            provider: "google",
            routeKey: "default",
            hostRequestedModel: "gemini-pro",
            effectiveModel: "gemini-flash-safe",
            reason: "upstream_http_503",
            switchedAt: Date.now(),
            attemptsUsed: 1,
            diagnosticId: "diag_abc",
        });

        const sticky = store.resolveModel("sess-42", "default", "gemini-pro");
        assert.equal(sticky?.effectiveModel, "gemini-flash-safe");
        assert.ok(formatFailoverNotice(sticky!).includes("gemini-pro -> gemini-flash-safe"));
        assert.ok(formatFailoverNotice(sticky!).includes("diagnostic=diag_abc"));

        // Host switches to another requested model -> sticky override clears automatically.
        const afterSwitch = store.resolveModel("sess-42", "default", "gemini-ultra");
        assert.equal(afterSwitch, undefined);
        assert.equal(store.resolveModel("sess-42", "default", "gemini-pro"), undefined);
    });
});
