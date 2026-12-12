import http from "node:http";
import {
    limitsReceiveBytes as knobLimitsReceiveBytes,
    requestWatchdogBudgetMs as knobRequestWatchdogBudgetMs,
    streamKeepAliveMs as knobStreamKeepAliveMs,
} from "../knobs.js";
import { maskUrlForLog } from "../log-mask.js";

const requestAborts = new WeakMap<http.ServerResponse, AbortController>();

export function registerRequestAbort(res: http.ServerResponse, ac: AbortController): void {
    // 取消可能已在 preflight 与 relay 交接前发生，close 事件不会重放。
    if (requestAborts.get(res)?.signal.aborted || res.destroyed || res.writableEnded || res.socket?.destroyed) ac.abort();
    requestAborts.set(res, ac);
}

export function requestWatchdogBudgetMs(): number {
    return knobRequestWatchdogBudgetMs();
}

let requestWatchdogDelayOverrideMs: number | null = null;
export function _setRequestWatchdogDelayForTest(ms: number | null): void {
    requestWatchdogDelayOverrideMs = ms;
}

let requestWatchdogRearmCount = 0;
export function _requestWatchdogRearmCountForTest(): number {
    return requestWatchdogRearmCount;
}
export function _resetRequestWatchdogSeamsForTest(): void {
    requestWatchdogDelayOverrideMs = null;
    requestWatchdogRearmCount = 0;
}

export function armRequestWatchdog(req: http.IncomingMessage, res: http.ServerResponse, log: (level: string, msg: string) => void): void {
    const budgetMs = requestWatchdogBudgetMs();
    if (!Number.isFinite(budgetMs) || budgetMs <= 0) return;
    const startedAt = Date.now();
    let timer: NodeJS.Timeout | undefined;
    const fire = (): void => {
        timer = undefined;
        if (res.writableEnded || res.destroyed || !res.socket || res.socket.destroyed) return;
        const secs = Math.round((Date.now() - startedAt) / 1000);
        log("error", `[watchdog] ${req.method ?? "?"} ${maskUrlForLog(req.url ?? "")} produced no output for ${secs}s (idle budget ${Math.round(budgetMs / 1000)}s) — closing the request so the client can fail fast instead of hanging forever`);
        requestAborts.get(res)?.abort();
        try {
            if (!res.headersSent) {
                res.writeHead(504, { "content-type": "application/json", "connection": "close" });
                res.end(JSON.stringify({ error: { type: "gateway_timeout", message: `billion-context watchdog: no output within ${Math.round(budgetMs / 1000)}s; retry the request` } }));
            } else if (!res.writableEnded) {
                res.end();
            }
        } catch { /* client already gone */ }
    };
    const arm = (): void => {
        if (timer) clearTimeout(timer);
        timer = setTimeout(fire, requestWatchdogDelayOverrideMs ?? budgetMs);
        timer.unref?.();
    };
    const origWrite = res.write.bind(res);
    res.write = ((...args: Parameters<typeof origWrite>) => {
        arm();
        requestWatchdogRearmCount += 1;
        return origWrite(...args);
    }) as typeof res.write;
    res.on("close", () => { if (timer) clearTimeout(timer); });
    arm();
}

function streamKeepaliveMs(): number {
    return knobStreamKeepAliveMs();
}

export function beginStreamKeepalive(res: http.ServerResponse, sid: string, log: (level: string, msg: string) => void): void {
    const idleMs = streamKeepaliveMs();
    if (idleMs <= 0 || res.destroyed || res.writableEnded) return;
    const sock = res.socket;
    if (!sock) return;
    let baseline = sock.bytesWritten;
    let warned = false;
    let stopped = false;
    // SAFETY: __biliKeepaliveBoundary is an internal per-response boolean tag used only by beginStreamKeepalive.
    const anyRes = res as unknown as { __biliKeepaliveBoundary?: boolean };
    let origWrite: typeof res.write;
    if (anyRes.__biliKeepaliveBoundary === undefined) {
        origWrite = res.write.bind(res);
        anyRes.__biliKeepaliveBoundary = true;
        res.write = ((...args: Parameters<typeof origWrite>) => {
            const chunk = args[0];
            try {
                if (typeof chunk === "string") {
                    if (chunk.length > 0) anyRes.__biliKeepaliveBoundary = chunk.endsWith("\n");
                } else if (Buffer.isBuffer(chunk) || chunk instanceof Uint8Array) {
                    if (chunk.length > 0) anyRes.__biliKeepaliveBoundary = chunk[chunk.length - 1] === 0x0a;
                }
            } catch { /* observation must never break the write */ }
            return origWrite(...args);
        }) as typeof res.write;
    }
    const stop = (): void => {
        if (stopped) return;
        stopped = true;
        clearInterval(iv);
        res.removeListener("close", stop);
    };
    res.once("close", stop);
    const iv = setInterval(() => {
        try {
            if (res.destroyed || res.writableEnded || !res.socket) {
                stop();
                return;
            }
            const written = res.socket.bytesWritten;
            if (written > baseline) {
                baseline = written;
                return;
            }
            if (anyRes.__biliKeepaliveBoundary === false) return;
            res.write(": bili-keepalive\n\n");
            if (!warned) {
                warned = true;
                log("info", `[${sid}] stream silent ${idleMs}ms — holding client with SSE keep-alive comments past its undici body timeout (#1647)`);
            }
        } catch {
            stop();
        }
    }, Math.max(50, Math.floor(idleMs / 3)));
}

export function headerValue(req: http.IncomingMessage, name: string): string | undefined {
    const lower = name.toLowerCase();
    for (const [k, v] of Object.entries(req.headers)) {
        if (k.toLowerCase() === lower) return Array.isArray(v) ? v[0] : v;
    }
    return undefined;
}

/** Thrown by readBody when the request body exceeds the configured receive-body
 *  budget (limitsReceiveBytes). handle() catches this and attempts a 413 response;
 *  readBody also destroys the request socket so a client that keeps streaming a
 *  pathological body cannot hold the connection open. */
export class BodyTooLargeError extends Error {
    constructor(public readonly limit: number) {
        super(`request body exceeds ${limit} bytes`);
        this.name = "BodyTooLargeError";
    }
}

export function readBody(req: http.IncomingMessage): Promise<Buffer> {
    return new Promise((resolve, reject) => {
        const chunks: Buffer[] = [];
        let size = 0;
        let settled = false;
        const cleanup = () => {
            settled = true;
            chunks.length = 0;
            req.off("data", onData);
            req.off("end", onEnd);
            req.off("error", onError);
            req.off("close", onClose);
        };
        const onError = (error: unknown) => {
            if (settled) return;
            cleanup();
            reject(error);
        };
        const onData = (c: Buffer) => {
            if (settled) return;
            size += c.length;
            const limit = knobLimitsReceiveBytes();
            if (size > limit) {
                onError(new BodyTooLargeError(limit));
                req.destroy();
                return;
            }
            chunks.push(c);
        };
        const onEnd = () => {
            if (settled) return;
            try {
                const body = Buffer.concat(chunks);
                cleanup();
                resolve(body);
            } catch (error) {
                onError(error);
            }
        };
        const onClose = () => onError(new Error("request closed before body completed"));
        req.on("data", onData);
        req.on("end", onEnd);
        req.on("error", onError);
        req.on("close", onClose);
    });
}
