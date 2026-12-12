import http from "node:http";
import { APIG_RESIGN_CREDENTIAL_HEADER, APIG_RESIGN_HEADER } from "../apig-resign.js";
import type { ProxyOptions } from "../config.js";
import { hostIdForLog, maskHostPortForLog, maskUrlForDiagnostics } from "../log-mask.js";
import { log as loggerLog } from "../logger.js";
import { readMitmUpstream } from "../mitm.js";
import { conversationHeaderSource } from "../session-id.js";
import { BILI_TUNNEL_HEADER, classifyIp, localMachineIps, normalizeIpLiteral, parseIpLiteral } from "../tunnel-guard.js";
import type { SkippedProxyInfo } from "../upstream-fail.js";
import { resolveProxyDecision, type UpstreamProxyDecision } from "../upstream-proxy.js";
import { isLoopbackAddress, type WireProtocol } from "../util.js";
import { BILI_HOP_HEADER } from "./context-window.js";
import { connectionNamedHeaders, stripRemoteCompactionBetaFeature, UPSTREAM_HOP_HEADERS } from "./headers.js";

export const NON_CONVERSATION_RELAY_WARN_CAP = 4096;
export const nonConversationRelayWarned = new Set<string>();
export const declPinConflictWarned = new Set<string>();

export function getDeclPinConflictStats(): { total: number } {
    return { total: declPinConflictWarned.size };
}

export function selfAddressedLocalPath(reqUrl: string, localPort: number | undefined): string | undefined {
    if (!reqUrl.startsWith("http://") && !reqUrl.startsWith("https://")) return undefined;
    if (localPort === undefined) return undefined;
    try {
        const u = new URL(reqUrl);
        const port = u.port !== "" ? Number(u.port) : u.protocol === "https:" ? 443 : 80;
        if (port !== localPort) return undefined;
        const host = u.hostname.replace(/^\[|\]$/g, "").toLowerCase();
        const mine = host === "0.0.0.0" || host === "::" || host === "localhost" || classifyIp(host) === "loopback" || localMachineIps().has(normalizeIpLiteral(host));
        if (!mine) return undefined;
        return u.pathname + u.search;
    } catch {
        // malformed absolute URL — not a self fetch
    }
    return undefined;
}

export function resolveUpstream(_opts: ProxyOptions, reqUrl: string, req?: http.IncomingMessage): { upstream: string; rewrittenUrl: string; explicitProtocol?: WireProtocol; tunnel?: boolean } | undefined {
    const mitmUpstream = readMitmUpstream(req?.socket);
    if (mitmUpstream) {
        const mitmKey = mitmUpstream.replace(/^https:\/\//, "mitm://");
        return { upstream: mitmUpstream, rewrittenUrl: mitmKey + (reqUrl ?? "") };
    }
    const KNOWN_PROTOCOLS = ["responses", "anthropic", "openai", "google"] as const;
    if (reqUrl.startsWith("/bili/")) {
        let rest = reqUrl.slice(6);
        let explicitProtocol: WireProtocol | undefined;
        for (const p of KNOWN_PROTOCOLS) {
            const prefix = `${p}/`;
            if (rest.startsWith(prefix + "http://") || rest.startsWith(prefix + "https://")) {
                explicitProtocol = p;
                rest = rest.slice(prefix.length);
                break;
            }
        }
        if (rest.startsWith("http://") || rest.startsWith("https://")) {
            try {
                const u = new URL(rest);
                return { upstream: `${u.protocol}//${u.host}`, rewrittenUrl: rest, explicitProtocol, tunnel: true };
            } catch {
                // malformed embedded URL
            }
        }
    }
    if (reqUrl.startsWith("http://") || reqUrl.startsWith("https://")) {
        try {
            const u = new URL(reqUrl);
            return { upstream: `${u.protocol}//${u.host}`, rewrittenUrl: reqUrl, tunnel: true };
        } catch {
            // malformed absolute URL
        }
    }
    return undefined;
}

type GooglePathKind = "stream-generate" | "generate" | "count-tokens";

export function googlePathKind(urlPath: string): GooglePathKind | null {
    if (urlPath.includes(":streamGenerateContent")) return "stream-generate";
    if (urlPath.includes(":generateContent")) return "generate";
    if (urlPath.includes(":countTokens")) return "count-tokens";
    return null;
}

export function googleModelFromPath(urlPath: string): string | undefined {
    const m = /\/models\/([^:?]+):(?:streamGenerateContent|generateContent|countTokens)\b/.exec(urlPath);
    if (!m || !m[1]) return undefined;
    try {
        return decodeURIComponent(m[1]);
    } catch {
        return m[1];
    }
}

export function vertexAnthropicModelFromPath(urlPath: string): string | undefined {
    const m = /\/publishers\/anthropic\/models\/([^/:?]+):(?:streamRawPredict|rawPredict)\b/.exec(urlPath);
    if (!m || !m[1]) return undefined;
    try {
        return decodeURIComponent(m[1]);
    } catch {
        return m[1];
    }
}

type ForwardTarget = {
    upstreamUrl: string;
    headers: Record<string, string>;
    proxyUrl: string | undefined;
    skippedProxy?: SkippedProxyInfo;
};

const loggedUpstreamProxyDecisions = new Set<string>();
function logUpstreamProxyDecision(opts: ProxyOptions, upstreamUrl: string | undefined, decision: UpstreamProxyDecision): void {
    if (!upstreamUrl) return;
    let host = upstreamUrl;
    try {
        host = new URL(upstreamUrl).host;
    } catch {
        /* keep the raw url as the key */
    }
    const key = `${host}|${decision.proxy ?? ""}|${decision.source}`;
    if (loggedUpstreamProxyDecisions.has(key)) return;
    loggedUpstreamProxyDecisions.add(key);
    const via = decision.proxy ? `via ${maskUrlForDiagnostics(decision.proxy)}` : "direct";
    if (opts.log) loggerLog("info", `[upstream-proxy] ${maskHostPortForLog(host)} ${via} (source=${decision.source})`);
}

export function forwardUpstreamUrl(req: http.IncomingMessage, opts: ProxyOptions, route: ReturnType<typeof resolveUpstream>): string {
    const reqUrl = req.url ?? "";
    const isAbsoluteUrl = /^https?:\/\//i.test(reqUrl);
    const rewritten = route ? route.rewrittenUrl : isAbsoluteUrl ? reqUrl : opts.upstream + reqUrl;
    return rewritten.replace(/^mitm:\/\//, "https://");
}

export function buildForwardTarget(
    req: http.IncomingMessage,
    opts: ProxyOptions,
    route: ReturnType<typeof resolveUpstream>,
    affinity?: string,
    hopMarker?: string,
): ForwardTarget {
    const upstreamUrl = forwardUpstreamUrl(req, opts, route);
    const headers: Record<string, string> = {};
    const reqConnNamed = connectionNamedHeaders(req.headers["connection"]);
    for (const [k, v] of Object.entries(req.headers)) {
        const lower = k.toLowerCase();
        if (UPSTREAM_HOP_HEADERS.has(lower) || reqConnNamed.has(lower) || v === undefined) continue;
        if (lower === APIG_RESIGN_HEADER || lower === APIG_RESIGN_CREDENTIAL_HEADER) continue;
        headers[k] = Array.isArray(v) ? v.join(", ") : v;
    }
    if (hopMarker !== undefined) headers[BILI_HOP_HEADER] = hopMarker;
    if (route?.tunnel) {
        let destLoopback = false;
        let destAdminPath = false;
        try {
            const du = new URL(upstreamUrl);
            const lit = parseIpLiteral(du.hostname.replace(/^\[|\]$/g, ""));
            destLoopback = lit !== null && classifyIp(lit) === "loopback";
            const dp = du.pathname;
            destAdminPath = dp === "/__bili/" || dp.startsWith("/__bili/") || dp === "/__acp/" || dp.startsWith("/__acp/");
        } catch {
            // unparseable upstream URL — stamp defensively
        }
        if (!(isLoopbackAddress(req.socket.remoteAddress) && destLoopback && destAdminPath)) headers[BILI_TUNNEL_HEADER] = "1";
    }
    headers["host"] = new URL(upstreamUrl).host;
    stripRemoteCompactionBetaFeature(headers);
    const convSource = conversationHeaderSource(req.headers);
    if (affinity && (!convSource || convSource.name === "x-bili-plugin-conversation")) {
        headers["x-session-id"] = affinity;
    }
    const decision = resolveProxyDecision(opts.routes, opts.proxy, route?.rewrittenUrl ?? upstreamUrl, opts.proxyFallback);
    logUpstreamProxyDecision(opts, upstreamUrl, decision);
    return { upstreamUrl, headers, proxyUrl: decision.proxy, skippedProxy: decision.skippedProxy };
}

const routeMissWarned = new Set<string>();

export function _resetRouteMissWarnedForTest(): void {
    routeMissWarned.clear();
}

export function warnRouteMissIfNew(
    origin: string | undefined,
    model: string | undefined,
    knownKeys: string[],
    log: (level: string, msg: string) => void,
): boolean {
    if (!origin || !model || knownKeys.length === 0) return false;
    const key = `${origin}\u0000${model}`;
    if (routeMissWarned.has(key)) return false;
    routeMissWarned.add(key);
    const hosts = knownKeys.map((k) => hostIdForLog(k));
    let msg = `[route] no provider route matched ${hostIdForLog(origin)} (model=${model}) — its per-provider settings (context/compress/…) are IGNORED; known providers keys: ${hosts.join(", ")}. Add a matching key to the providers block in ~/.config/billion-context/billion-context.json.`;
    if (origin.startsWith("mitm://")) {
        const host = origin.slice("mitm://".length);
        const siblings: string[] = [];
        let hasMitmTwin = false;
        for (const k of knownKeys) {
            let u: URL;
            try {
                u = new URL(k);
            } catch {
                continue;
            }
            if (u.protocol === "https:" && u.host === host) siblings.push(k);
            else if (u.protocol === "mitm:" && u.host === host) hasMitmTwin = true;
        }
        if (siblings.length > 0 && !hasMitmTwin) {
            const twin = `mitm://${hostIdForLog(`https://${host}`)}`;
            msg += ` Scheme mismatch: your settings sit under ${siblings.map((s) => hostIdForLog(s)).join(", ")} but MITM-lane lookups use "${twin}" — add that key (the https:// entries keep serving /bili/-embedded requests).`;
        }
    }
    log("warn", msg);
    return true;
}

const modelNameMissWarned = new Set<string>();

export function _resetModelNameMissWarnedForTest(): void {
    modelNameMissWarned.clear();
}

export function warnModelNameMissIfNew(
    origin: string | undefined,
    model: string | undefined,
    declaredNames: string[],
    log: (level: string, msg: string) => void,
): boolean {
    if (!origin || !model || declaredNames.length === 0) return false;
    const key = `${origin}\u0000${model}`;
    if (modelNameMissWarned.has(key)) return false;
    modelNameMissWarned.add(key);
    const shown = declaredNames.slice(0, 8).join(", ");
    const more = declaredNames.length > 8 ? `, … (+${declaredNames.length - 8})` : "";
    log("warn", `[route] providers key ${hostIdForLog(origin)} matched but model=${model} is not among its declared per-model entries [${shown}${more}] — its context/output/compress overrides are IGNORED. If the client renames model ids (/ . → -), declare that spelling too; otherwise add "${model}" under the providers key.`);
    return true;
}

export function buildWindowShrinkNote(args: {
    reason: "operator" | "codex" | undefined;
    limit: number;
    nativeWindow?: number;
    routeMissedConfigured?: boolean;
    upstreamEndpoint?: string;
    knownKeys?: string[];
}): string {
    if (args.reason === undefined || args.nativeWindow === undefined || args.limit >= args.nativeWindow) return "";
    const head = ` Note: bili's effective window ${args.limit} is below the model's full window ${args.nativeWindow} — `;
    if (args.reason === "operator") {
        return head + `your compress.modelContextLimit setting overrides it; if the upstream actually serves the larger window, raise or remove that setting (hot-reloaded, no session restart needed).`;
    }
    if (args.routeMissedConfigured) {
        const up = args.upstreamEndpoint ? hostIdForLog(args.upstreamEndpoint) : "this upstream";
        const keys = (args.knownKeys ?? []).map((k) => hostIdForLog(k)).join(", ");
        return head + `it was aligned down to codex's own window perception, and your upstream (${up}) matched NO configured providers key${keys ? ` — your pinned context/modelContextLimit sit under: ${keys}` : ""}. Add a providers entry for this upstream so the pinned window applies here.`;
    }
    return head + `it was aligned down to codex's own window perception; set compress.modelContextLimit explicitly if your upstream serves the larger window.`;
}
