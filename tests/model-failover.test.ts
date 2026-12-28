import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
    evaluateFailoverEligibility,
    formatFailoverNotice,
    selectCompatibleReplacement,
    SessionFailoverStore,
} from "../src/model-failover.js";

describe("safe same-provider model failover (C2 + D2 + E1)", () => {
    it("enforces strict status/code, delivery-safety, and account-quota eligibility gates", () => {
        assert.equal(evaluateFailoverEligibility({ status: 503, deliveryState: "not_started" }).eligible, true);
        assert.equal(evaluateFailoverEligibility({ status: 529, deliveryState: "unknown" }).eligible, true);
        assert.equal(
            evaluateFailoverEligibility({ status: 429, errorCode: "MODEL_CAPACITY_EXHAUSTED", deliveryState: "not_started" }).eligible,
            true,
        );
        assert.equal(
            evaluateFailoverEligibility({ status: 429, modelScopedCapacity: true, deliveryState: "not_started" }).eligible,
            true,
        );
        // Generic UNAVAILABLE on 403 or 429 must NOT qualify
        assert.equal(evaluateFailoverEligibility({ status: 403, errorCode: "UNAVAILABLE", deliveryState: "not_started" }).eligible, false);
        assert.equal(evaluateFailoverEligibility({ status: 429, errorCode: "UNAVAILABLE", deliveryState: "not_started" }).eligible, false);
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

    it("rejects bogus ISO verifiedAt, NaN contextWindow/multiplier, and missing applicable original prices", () => {
        const baseCand = {
            modelId: "gemini-flash-safe",
            provider: "google",
            routeKey: "default",
            verifiedAt: "2026-12-01",
            tools: true,
            reasoning: true,
            modalities: ["text", "image"] as Array<"text" | "image">,
            contextWindow: 1_000_000,
            prices: { input: 1, output: 5, reasoning: 5 },
        };

        // Invalid verifiedAt
        const badDate = selectCompatibleReplacement({
            provider: "google",
            routeKey: "default",
            hostRequestedModel: "gemini-pro",
            requestedModelPrices: { input: 2, output: 10, reasoning: 10 },
            requiredCapabilities: { tools: true },
            candidates: [{ ...baseCand, verifiedAt: "bogus" }],
        });
        assert.equal(badDate.selected, undefined);
        assert.equal(badDate.rejected[0]?.reason, "missing_profile");

        // NaN minContextWindow
        const nanCtx = selectCompatibleReplacement({
            provider: "google",
            routeKey: "default",
            hostRequestedModel: "gemini-pro",
            requestedModelPrices: { input: 2, output: 10 },
            requiredCapabilities: { minContextWindow: Number.NaN },
            candidates: [baseCand],
        });
        assert.equal(nanCtx.selected, undefined);

        // NaN price multiplier
        const nanMult = selectCompatibleReplacement({
            provider: "google",
            routeKey: "default",
            hostRequestedModel: "gemini-pro",
            requestedModelPrices: { input: 2, output: 10 },
            requiredCapabilities: {},
            candidates: [baseCand],
            pricePolicy: { maxPriceMultiplier: Number.NaN },
        });
        assert.equal(nanMult.selected, undefined);

        // Reasoning required, but original reasoning price missing -> must reject as unknown_price
        const missingOrigReasoning = selectCompatibleReplacement({
            provider: "google",
            routeKey: "default",
            hostRequestedModel: "gemini-pro",
            requestedModelPrices: { input: 2, output: 10 },
            requiredCapabilities: { reasoning: true },
            candidates: [baseCand],
        });
        assert.equal(missingOrigReasoning.selected, undefined);
        assert.equal(missingOrigReasoning.rejected[0]?.reason, "unknown_price");
    });

    it("ranks candidates deterministically regardless of input permutation", () => {
        const c1 = {
            modelId: "m-alpha",
            provider: "google",
            routeKey: "default",
            verifiedAt: "2026-12-01",
            contextWindow: 500_000,
            prices: { input: 1, output: 5 },
        };
        const c2 = {
            modelId: "m-beta",
            provider: "google",
            routeKey: "default",
            verifiedAt: "2026-12-01",
            contextWindow: 1_000_000,
            prices: { input: 1, output: 5 },
        };
        const c3 = {
            modelId: "m-gamma",
            provider: "google",
            routeKey: "default",
            verifiedAt: "2026-12-01",
            contextWindow: 2_000_000,
            prices: { input: 1.5, output: 5 },
        };

        const perms = [
            [c1, c2, c3],
            [c3, c2, c1],
            [c2, c3, c1],
            [c1, c3, c2],
        ];
        for (const candidates of perms) {
            const res = selectCompatibleReplacement({
                provider: "google",
                routeKey: "default",
                hostRequestedModel: "gemini-pro",
                requestedModelPrices: { input: 2, output: 10 },
                requiredCapabilities: {},
                candidates,
            });
            assert.equal(res.selected?.modelId, "m-beta");
        }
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

        const afterSwitch = store.resolveModel("sess-42", "default", "gemini-ultra");
        assert.equal(afterSwitch, undefined);
        assert.equal(store.resolveModel("sess-42", "default", "gemini-pro"), undefined);
    });
});
