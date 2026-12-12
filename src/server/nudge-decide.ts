import http from "node:http";
import { resignApig } from "../apig-resign.js";
import { findRoute, type ProxyOptions } from "../config.js";
import { fetchWithTimeout } from "../fetch-util.js";
import { DECIDE_TIMEOUT_MS, extractDecisionText, parseDecision, recordDecision, type DecisionOutcome } from "../nudge-decide.js";
import { extractSummaryFromSse } from "../preflight.js";
import { markDirty, type Session } from "../session.js";
import { proxyDispatcher } from "../upstream-proxy.js";
import { inboundResignCredential } from "./outbound-budget.js";
import { buildForwardTarget, resolveUpstream } from "./wire-routing.js";

export function diagNudge(
    turn: { nudge?: { shouldInject: boolean; reason: string; contextUsage: number; tier: number | null; breakdown?: Record<string, number> } | null },
    sessionId: string,
    tokenCount: number,
    limit: number,
    model: string | undefined,
    willInject: boolean,
    decidePending = false,
    surfaceOff?: string,
): string {
    const n = turn.nudge;
    if (!n) return `[${sessionId}] nudge: unavailable`;
    const b = n.breakdown ?? {};
    const pct = limit > 0 ? `${Math.round((tokenCount / limit) * 100)}%` : "?";
    const growth = b["growth"] ?? 0;
    const floor = b["growthFloor"] ?? 0;
    const interval = b["nudgeGrowthTokens"] ?? 0;
    const pendingT1 = b["pendingT1"] ?? 0;
    const ref = b["growthReference"] ?? 0;
    const inject = willInject
        ? (decidePending ? `INJECT-PENDING T${n.tier ?? "?"}` : (n.shouldInject ? `INJECT T${n.tier ?? "?"}` : `INJECT-ESC T${n.tier ?? "?"}`))
        : (n.shouldInject ? `ARMED-SUPPRESSED T${n.tier ?? "?"}` : "idle");
    const modelTag = model ? ` model=${model}` : "";
    const offTag = surfaceOff ? `, ${surfaceOff}` : "";
    return `[${sessionId}] nudge ${inject}: usage=${pct} (${tokenCount}/${limit}), growth=${growth}/${floor} (ref=${ref}, interval=${interval}), pendingT1=${pendingT1}/${interval}${modelTag}${offTag}, reason="${n.reason.slice(0, 120)}"`;
}

export async function runNudgeDecision(args: {
    req: http.IncomingMessage;
    opts: ProxyOptions;
    protocol: "anthropic" | "openai" | "google" | "responses";
    sideBody: Record<string, unknown>;
    session: Session;
    log: (level: string, msg: string) => void;
}): Promise<DecisionOutcome> {
    const { req, opts, protocol, sideBody, session, log } = args;
    let outcome: DecisionOutcome;
    try {
        const route = resolveUpstream(opts, req.url ?? "", req);
        const target = buildForwardTarget(req, opts, route);
        let url = target.upstreamUrl;
        if (protocol === "google" && url.includes(":streamGenerateContent")) {
            url = url.replace(":streamGenerateContent", ":generateContent");
        }
        const bodyStr = JSON.stringify(sideBody);
        const headers: Record<string, string> = { "content-type": "application/json", ...target.headers };
        const resignCtx = inboundResignCredential(req.headers, opts, target.upstreamUrl);
        if (resignCtx !== undefined) {
            try {
                resignApig(headers, resignCtx, "POST", target.upstreamUrl, bodyStr, findRoute(opts.routes, target.upstreamUrl));
            } catch (err) {
                log("warn", `[acp-decide] session=${session.id} re-sign failed; sending the previous signature: ${String(err)}`);
            }
        }
        const { response, clearTimer } = await fetchWithTimeout(url, { method: "POST", headers, body: bodyStr, dispatcher: proxyDispatcher(target.proxyUrl) }, DECIDE_TIMEOUT_MS);
        try {
            if (!response.ok) {
                outcome = { kind: "failed", detail: `HTTP ${response.status}` };
            } else {
                const text = await response.text();
                let json: Record<string, unknown> | null = null;
                try {
                    json = JSON.parse(text) as Record<string, unknown>;
                } catch {
                    json = null;
                }
                outcome = parseDecision(json !== null ? extractDecisionText(protocol, json) : extractSummaryFromSse(protocol, text));
            }
        } finally {
            clearTimer();
        }
    } catch (e) {
        outcome = { kind: "failed", detail: String(e) };
    }
    recordDecision(session.metadata, outcome.kind !== "failed");
    markDirty(session);
    log(
        outcome.kind === "failed" ? "warn" : "info",
        `[acp-decide] session=${session.id} ${protocol}: ${outcome.kind === "failed" ? outcome.detail : outcome.kind === "yes" ? `yes${outcome.range ? ` (${outcome.range})` : ""}` : "no"}`,
    );
    return outcome;
}
