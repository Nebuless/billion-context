import test from "node:test";
import assert from "node:assert/strict";
import { buildEgressIdentityInput } from "../src/server/egress-lane-io.js";
import { createSession, type Session } from "../src/session.js";
import { deriveSessionIdentityColumns, type SessionIdentityColumns } from "../src/storage/identity.js";
import { planIngest, toLegacyLike } from "../src/storage/ingest.js";

const IDENTITY_KEYS: readonly (keyof SessionIdentityColumns)[] = [
    "sessionId",
    "parentSessionId",
    "protocol",
    "label",
    "title",
    "hostTitle",
    "namespace",
    "origin",
    "createdAt",
    "updatedAt",
];

function assertIdentityParity(session: Session): void {
    const derived = deriveSessionIdentityColumns(session);
    const egressRow = buildEgressIdentityInput(session);
    const ingestRow = planIngest(toLegacyLike(session)).session;

    for (const key of IDENTITY_KEYS) {
        assert.equal(egressRow[key], derived[key], `egressRow.${key} must match deriveSessionIdentityColumns`);
        assert.equal(ingestRow[key], derived[key], `ingestRow.${key} must match deriveSessionIdentityColumns`);
    }
}

test("ingestSession and buildEgressIdentityInput agree on all 10 shared identity columns for populated sessions", () => {
    const session = createSession("sess-parity-full", {
        protocol: "anthropic",
        upstreamOrigin: "https://api.anthropic.com",
        label: "my-label",
    });
    session.createdAt = 1_700_000_000_000;
    session.lastSeen = 1_700_000_123_456;
    session.meta.title = "Derived Title";
    session.meta.hostTitle = "Host Title";
    session.meta.summaryInstructions = "large prompt bag kept out of egress";
    session.metadata.derivedFromSessionId = "parent-sess-001";
    session.metadata.pluginAgent = "pi";
    session.metadata.egressAuthority = true;
    session.metadata.handoffReply = "large handoff payload";
    session.metadata.handoffResponse = "large response payload";
    session.metadata.effectiveConfig = { modelContextLimit: 200000 };

    assertIdentityParity(session);

    const derived = deriveSessionIdentityColumns(session);
    assert.deepEqual(derived, {
        sessionId: "sess-parity-full",
        parentSessionId: "parent-sess-001",
        protocol: "anthropic",
        label: "my-label",
        title: "Derived Title",
        hostTitle: "Host Title",
        namespace: "pi",
        origin: "https://api.anthropic.com",
        createdAt: 1_700_000_000_000,
        updatedAt: 1_700_000_123_456,
    });

    // KDD #25 preservation: egress row keeps sanitized identity-only meta/metadata,
    // while legacy ingest keeps the full bags.
    const egressRow = buildEgressIdentityInput(session);
    const ingestRow = planIngest(toLegacyLike(session)).session;

    const egressMeta = JSON.parse(egressRow.metaJson) as Record<string, unknown>;
    assert.deepEqual(egressMeta, {
        protocol: "anthropic",
        label: "my-label",
        title: "Derived Title",
        hostTitle: "Host Title",
    });
    const egressMetadata = JSON.parse(egressRow.metadataJson) as Record<string, unknown>;
    assert.equal(egressMetadata.egressAuthority, true);
    assert.equal(egressMetadata.pluginAgent, "pi");
    assert.equal(egressMetadata.derivedFromSessionId, "parent-sess-001");
    assert.equal("handoffReply" in egressMetadata, false);
    assert.equal("handoffResponse" in egressMetadata, false);
    assert.equal("effectiveConfig" in egressMetadata, false);

    const ingestMeta = JSON.parse(ingestRow.metaJson) as Record<string, unknown>;
    assert.equal(ingestMeta.summaryInstructions, "large prompt bag kept out of egress");
    const ingestMetadata = JSON.parse(ingestRow.metadataJson) as Record<string, unknown>;
    assert.equal(ingestMetadata.handoffReply, "large handoff payload");
});

test("empty-string vs missing derivedFromSessionId and pluginAgent normalize identically", () => {
    const emptySession = createSession("sess-parity-empty", {
        protocol: "openai",
        upstreamOrigin: "https://api.openai.com",
    });
    emptySession.metadata.derivedFromSessionId = "";
    emptySession.metadata.pluginAgent = "";
    assertIdentityParity(emptySession);
    const emptyDerived = deriveSessionIdentityColumns(emptySession);
    assert.equal(emptyDerived.parentSessionId, null);
    assert.equal(emptyDerived.namespace, "proxy");

    const missingSession = createSession("sess-parity-missing");
    assertIdentityParity(missingSession);
    const missingDerived = deriveSessionIdentityColumns(missingSession);
    assert.equal(missingDerived.parentSessionId, null);
    assert.equal(missingDerived.namespace, "proxy");
    assert.equal(missingDerived.protocol, null);
    assert.equal(missingDerived.label, null);
    assert.equal(missingDerived.title, null);
    assert.equal(missingDerived.hostTitle, null);
    assert.equal(missingDerived.origin, null);
});

test("non-string and nullish meta fields coerce to null across both paths", () => {
    const session = createSession("sess-parity-nullish");
    (session.meta as Record<string, unknown>).protocol = 42;
    (session.meta as Record<string, unknown>).label = null;
    (session.meta as Record<string, unknown>).title = undefined;
    (session.meta as Record<string, unknown>).hostTitle = { nested: true };
    (session.meta as Record<string, unknown>).upstreamOrigin = false;
    session.metadata.derivedFromSessionId = 999;
    session.metadata.pluginAgent = null;

    assertIdentityParity(session);
    const derived = deriveSessionIdentityColumns(session);
    assert.equal(derived.parentSessionId, null);
    assert.equal(derived.namespace, "proxy");
    assert.equal(derived.protocol, null);
    assert.equal(derived.label, null);
    assert.equal(derived.title, null);
    assert.equal(derived.hostTitle, null);
    assert.equal(derived.origin, null);
});
