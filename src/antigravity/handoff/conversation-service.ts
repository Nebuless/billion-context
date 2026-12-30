// Connect JSON client for Antigravity's product.v1.ConversationService.
// Reads ANTIGRAVITY_LS_ADDRESS and ANTIGRAVITY_CSRF_TOKEN ONLY from its own
// process env (F8 — the documented, sanctioned agent-shell credential path).

interface ConversationAnnotations {
    archived?: boolean;
    pinned?: boolean;
    tags?: string[];
    title?: string;
}

interface ConversationMetadata {
    conversationId?: string;
    rootConversationId?: string;
    parentConversationId?: string;
    projectId?: string;
    environmentId?: string;
    title?: string;
    model?: string;
    runState?: string;
    tags?: string[];
    annotations?: ConversationAnnotations;
}

interface ConversationStateApi {
    runState?: string;
    summary?: string;
    updateTime?: string;
}

export interface ConversationRecordApi {
    id?: string;
    conversationId?: string;
    metadata?: ConversationMetadata;
    annotations?: ConversationAnnotations;
    state?: ConversationStateApi;
    runState?: string;
}

interface CreateConversationRequest {
    projectId?: string;
    environmentId?: string;
    title: string;
    tags?: string[];
    model?: string;
    prompt: Array<{ text: string }>;
}

interface CreateConversationResponse {
    conversationId: string;
    conversation?: ConversationRecordApi;
}

interface ListConversationsResponse {
    conversations: ConversationRecordApi[];
    nextPageToken?: string;
}

export class ConversationServiceError extends Error {
    constructor(
        message: string,
        readonly status: number,
        readonly connectCode?: string,
    ) {
        super(message);
        this.name = "ConversationServiceError";
    }

    get isNotFound(): boolean {
        return this.status === 404 || this.connectCode === "not_found" || this.connectCode === "unimplemented";
    }
}

interface ConversationServiceClientOptions {
    address: string;
    csrfToken: string;
    timeoutMs?: number;
    fetchImpl?: typeof fetch;
}

function normalizeBaseUrl(raw: string): string {
    const trimmed = raw.trim().replace(/\/+$/, "");
    if (/^https?:\/\//i.test(trimmed)) return trimmed;
    return `http://${trimmed}`;
}

export function readLsCredentialsFromEnv(env: NodeJS.ProcessEnv = process.env): { address: string; csrfToken: string } | null {
    const address = env.ANTIGRAVITY_LS_ADDRESS?.trim();
    const csrfToken = env.ANTIGRAVITY_CSRF_TOKEN?.trim();
    if (!address || !csrfToken) return null;
    return { address, csrfToken };
}

export class ConversationServiceClient {
    private readonly baseUrl: string;
    private readonly csrfToken: string;
    private readonly timeoutMs: number;
    private readonly fetchImpl: typeof fetch;

    constructor(opts: ConversationServiceClientOptions) {
        this.baseUrl = normalizeBaseUrl(opts.address);
        this.csrfToken = opts.csrfToken;
        this.timeoutMs = opts.timeoutMs ?? 15_000;
        this.fetchImpl = opts.fetchImpl ?? fetch;
    }

    private async rpc<T>(method: string, body: Record<string, unknown>): Promise<T> {
        const url = `${this.baseUrl}/product.v1.ConversationService/${method}`;
        const res = await this.fetchImpl(url, {
            method: "POST",
            headers: {
                "content-type": "application/json",
                "connect-protocol-version": "1",
                "x-antigravity-csrf-token": this.csrfToken,
                "x-codeium-csrf-token": this.csrfToken,
                "x-csrf-token": this.csrfToken,
            },
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(this.timeoutMs),
        });

        const text = await res.text();
        let parsed: Record<string, unknown> | undefined;
        try {
            parsed = text ? (JSON.parse(text) as Record<string, unknown>) : {};
        } catch {
            parsed = undefined;
        }

        if (!res.ok) {
            const connectCode = typeof parsed?.code === "string" ? parsed.code : undefined;
            const detail = typeof parsed?.message === "string" ? parsed.message : text.slice(0, 300);
            throw new ConversationServiceError(
                `ConversationService/${method} failed (${res.status}${connectCode ? ` ${connectCode}` : ""}): ${detail}`,
                res.status,
                connectCode,
            );
        }

        return (parsed ?? {}) as T;
    }

    async getConversation(conversationId: string): Promise<ConversationRecordApi> {
        const res = await this.rpc<Record<string, unknown>>("GetConversation", { conversationId });
        if (res.conversation && typeof res.conversation === "object") {
            return res.conversation as ConversationRecordApi;
        }
        return res as ConversationRecordApi;
    }

    async createConversation(req: CreateConversationRequest): Promise<CreateConversationResponse> {
        const body: Record<string, unknown> = {
            title: req.title,
            prompt: req.prompt,
        };
        if (req.projectId) body.projectId = req.projectId;
        if (req.environmentId) body.environmentId = req.environmentId;
        if (req.tags && req.tags.length > 0) body.tags = req.tags;
        if (req.model) body.model = req.model;
        const res = await this.rpc<Record<string, unknown>>("CreateConversation", body);
        const conv = (res.conversation && typeof res.conversation === "object"
            ? res.conversation
            : undefined) as ConversationRecordApi | undefined;
        const conversationId =
            (typeof res.conversationId === "string" && res.conversationId) ||
            extractConversationId(conv) ||
            (typeof res.id === "string" ? res.id : "") ||
            "";
        if (!conversationId) {
            throw new ConversationServiceError("CreateConversation returned no conversationId", 500);
        }
        return { conversationId, conversation: conv };
    }

    async listConversations(opts?: {
        includeArchived?: boolean;
        projectId?: string;
        pageSize?: number;
        pageToken?: string;
    }): Promise<ListConversationsResponse> {
        const body: Record<string, unknown> = {};
        if (opts?.includeArchived) body.includeArchived = true;
        if (opts?.projectId) body.projectId = opts.projectId;
        if (opts?.pageSize && opts.pageSize > 0) body.pageSize = opts.pageSize;
        if (opts?.pageToken) body.pageToken = opts.pageToken;
        const res = await this.rpc<Record<string, unknown>>("ListConversations", body);
        const list = Array.isArray(res.conversations) ? (res.conversations as ConversationRecordApi[]) : [];
        const nextPageToken = typeof res.nextPageToken === "string" && res.nextPageToken.length > 0
            ? res.nextPageToken
            : undefined;
        return { conversations: list, nextPageToken };
    }

    async updateConversation(
        conversationId: string,
        annotations: ConversationAnnotations,
    ): Promise<ConversationRecordApi> {
        const res = await this.rpc<Record<string, unknown>>("UpdateConversation", {
            conversationId,
            annotations,
        });
        if (res.conversation && typeof res.conversation === "object") {
            return res.conversation as ConversationRecordApi;
        }
        return res as ConversationRecordApi;
    }
}

export function extractConversationId(conv?: ConversationRecordApi | null): string | undefined {
    if (!conv) return undefined;
    const raw = conv.id ?? conv.conversationId ?? conv.metadata?.conversationId;
    return typeof raw === "string" && raw.trim().length > 0 ? raw.trim() : undefined;
}

export function extractConversationTags(conv: ConversationRecordApi): string[] {
    const out: string[] = [];
    const seen = new Set<string>();
    const sources = [conv.annotations?.tags, conv.metadata?.tags, conv.metadata?.annotations?.tags];
    for (const src of sources) {
        if (!Array.isArray(src)) continue;
        for (const t of src) {
            if (typeof t === "string" && t.length > 0 && !seen.has(t)) {
                seen.add(t);
                out.push(t);
            }
        }
    }
    return out;
}

export function isConversationArchived(conv: ConversationRecordApi): boolean {
    return conv.annotations?.archived === true || conv.metadata?.annotations?.archived === true;
}
