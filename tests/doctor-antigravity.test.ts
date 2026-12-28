import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { renderAntigravityDoctorReport, runAntigravityDoctor } from "../src/doctor.js";

type SpawnFn = NonNullable<NonNullable<Parameters<typeof runAntigravityDoctor>[0]>["spawnSyncImpl"]>;

describe("bili doctor antigravity", () => {
    it("reports healthy cloudcode configuration when agy supports --no-server", async () => {
        const fakeSpawn = ((_cmd: string, args: string[]) => {
            if (args.includes("--version")) return { status: 0, stdout: "agy 1.6.4\n", stderr: "" };
            if (args.includes("--help")) return { status: 0, stdout: "", stderr: "  --no-server  Run embedded\n" };
            return { status: 0, stdout: "", stderr: "" };
        }) as unknown as SpawnFn;

        const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "bili-agy-doc-"));
        try {
            const report = await runAntigravityDoctor({
                runningVersion: "0.1.219-nebuless.3",
                env: {},
                homeDir: tmpHome,
                cwd: tmpHome,
                spawnSyncImpl: fakeSpawn,
                fetchImpl: (async () => new Response("{}", { status: 404 })) as unknown as typeof fetch,
            });
            assert.equal(report.binary.found, true);
            assert.equal(report.binary.probeOk, true);
            assert.equal(report.binary.version, "agy 1.6.4");
            assert.equal(report.binary.supportsNoServer, true);
            assert.equal(report.routing.mode, "cloudcode");
            const rendered = renderAntigravityDoctorReport(report);
            assert.match(rendered, /bili doctor antigravity/);
            assert.match(rendered, /--no-server=yes/);
        } finally {
            fs.rmSync(tmpHome, { recursive: true, force: true });
        }
    });

    it("fails when agy --version exits non-zero, rejects directory CA paths, detects GEMINI_API_KEY mode, and scrubs URL credentials", async () => {
        const failingSpawn = ((_cmd: string, args: string[]) => {
            if (args.includes("--version")) return { status: 1, stdout: "", stderr: "startup failed\n" };
            return { status: 1, stdout: "", stderr: "" };
        }) as unknown as SpawnFn;

        const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "bili-agy-doc-"));
        try {
            const report = await runAntigravityDoctor({
                runningVersion: "0.1.219-nebuless.3",
                env: {
                    GEMINI_API_KEY: "test-key",
                    CLOUD_CODE_URL: "https://user:secret@daily-cloudcode-pa.googleapis.com/?token=xyz",
                    AGY_CA_CERT: tmpHome, // directory, not a regular file
                },
                homeDir: tmpHome,
                cwd: tmpHome,
                spawnSyncImpl: failingSpawn,
                fetchImpl: (async () => new Response("{}", { status: 404 })) as unknown as typeof fetch,
            });
            assert.equal(report.verdict, "error");
            assert.equal(report.binary.probeOk, false);
            assert.equal(report.binary.version, undefined);
            assert.ok(report.findings.some((f) => f.code === "binary_probe_failed"));
            assert.equal(report.routing.mode, "gemini-api");
            assert.ok(!report.routing.baseUrl.includes("secret"));
            assert.ok(!report.routing.baseUrl.includes("token=xyz"));
            assert.ok(report.findings.some((f) => f.code === "ca_file_unreadable"));
        } finally {
            fs.rmSync(tmpHome, { recursive: true, force: true });
        }
    });
});
