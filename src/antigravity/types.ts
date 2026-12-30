// Types for the Antigravity Native Plugin (zero-proxy acp-kernel + handoff).
// Hook stdin/stdout follow Antigravity's protojson contract: camelCase keys,
// zero-values (such as invocationNum: 0) omitted on the wire.

export type HookEventName = "SessionStart" | "PreInvocation" | "PostToolUse" | "Stop";

export interface HookToolCall {
    id?: string;
    name?: string;
    args?: Record<string, unknown>;
}

interface HookBaseStdin {
    event?: string;
    conversationId?: string;
    rootConversationId?: string;
    transcriptPath?: string;
    artifactDirectoryPath?: string;
    workspacePaths?: string[];
    cwd?: string;
    model?: string;
    modelName?: string;
}

export interface SessionStartStdin extends HookBaseStdin {
    lastUserInput?: string;
    prompt?: string;
    isResume?: boolean;
}

export interface PreInvocationStdin extends HookBaseStdin {
    /** Omitted on invocation 0 in protojson; treat absent as 0. */
    invocationNum?: number;
    stepIdx?: number;
}

export interface PostToolUseStdin extends HookBaseStdin {
    stepIdx?: number;
    toolCall?: HookToolCall;
    result?: string;
    error?: string;
}

export interface StopStdin extends HookBaseStdin {
    reason?: string;
    stepIdx?: number;
}

interface HookStepMetadata {
    user_markdown?: string;
}

interface HookSystemMessageStep {
    systemMessage: string;
    metadata?: HookStepMetadata;
}

interface HookInjectStep {
    systemMessage?: HookSystemMessageStep;
}

export interface HookOutput {
    /** PostToolUse: replaces the model-visible tool result. */
    overwriteResult?: string;
    /** PreInvocation / SessionStart: injects steps into the trajectory. */
    injectSteps?: HookInjectStep[];
    /** PreInvocation: "terminate" halts the current run cleanly. */
    terminationBehavior?: "terminate";
}

export const AGY_META_CONVERSATION_ID = "antigravity.google/conversation_id";
export const AGY_META_ROOT_CONVERSATION_ID = "antigravity.google/root_conversation_id";
export const AGY_META_ARTIFACTS_DIR = "antigravity.google/artifacts_dir";

export interface McpCallerIdentity {
    conversationId?: string;
    rootConversationId?: string;
    artifactsDir?: string;
}

export type HandoffState =
    | "MANUAL_SEED"
    | "CREATING"
    | "CHILD_CREATED"
    | "CHILD_VERIFIED"
    | "CHILD_ACKED"
    | "ARCHIVING"
    | "COMPLETE"
    | "FAILED_SAFE";

export type HandoffMode = "auto" | "manual" | "off" | "auto-headless";

export interface AntigravityPluginConfig {
    offload: {
        minTokens: number;
        headLines: number;
        tailLines: number;
    };
    handoff: {
        mode: HandoffMode;
        prepareTokens: number;
        triggerTokens: number;
        emergencyTokens: number;
        ackTimeoutMs: number;
        seedBudgetTokens: number;
    };
    nudge: {
        /** Override kernel flat 50K growth step (tests only / explicit user knob). */
        growthTokens?: number;
    };
}

export interface LineageRecord {
    lineageId: string;
    rootConversationId: string;
    createdAt: number;
    updatedAt: number;
}

export interface ConversationRecord {
    conversationId: string;
    lineageId: string;
    generation: number;
    rootConversationId: string;
    parentConversationId: string | null;
    transcriptPath: string | null;
    artifactDir: string | null;
    model: string | null;
    contextWindow: number;
    lastTokenCount: number;
    lastProviderTokens: number | null;
    anchorMessageCount: number;
    lastInvocationNum: number;
    lastNudgeInvocation: number;
    lastPrepareInvocation: number;
    lastTriggerInvocation: number;
    createdAt: number;
    updatedAt: number;
}

export interface OffloadRecord {
    offloadRef: string;
    conversationId: string;
    stepIdx: number;
    toolName: string;
    contentHash: string;
    originalTokens: number;
    stubTokens: number;
    stubText: string;
    sourcePath: string | null;
    createdAt: number;
}

export interface HandoffJournalRecord {
    handoffId: string;
    lineageId: string;
    generation: number;
    parentConversationId: string;
    childConversationId: string | null;
    state: HandoffState;
    reason: string;
    leaseOwner: string;
    leaseExpiresAt: number;
    seedContentHash: string | null;
    childAckedAt: number | null;
    errorMessage: string | null;
    createdAt: number;
    updatedAt: number;
}

export interface TranscriptCursorRecord {
    conversationId: string;
    transcriptPath: string;
    byteOffset: number;
    lastStepIdx: number;
    updatedAt: number;
}

export interface ParsedTranscriptStep {
    stepIdx: number;
    type: string;
    status?: string;
    timestamp?: number;
    text?: string;
    toolCalls?: Array<{ name: string; args?: Record<string, unknown> }>;
    toolResultText?: string;
    toolName?: string;
    model?: string;
    inputTokens?: number;
    cacheReadTokens?: number;
    outputTokens?: number;
    isBiliInjected?: boolean;
}
