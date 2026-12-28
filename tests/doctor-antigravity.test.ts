import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { renderAntigravityDoctorReport, runAntigravityDoctor } from "../src/doctor.js";

describe("bili doctor antigravity", () => {
    it("reports healthy cloudcode configuration when agy supports --no-server", () => {
        const fakeSpawn = ((_cmd: string, args: string[]) => {
            if (args.includes("--version")) return { status: 0, stdout: "agy 1.6.4\n", stderr: "" };
            if (args.includes("--help")) return { status: 0, stdout: "", stderr: "  --no-server  Run embedded\n" };
            return { status: 0, stdout: "", stderr: "" };
        }) as unknown as Parameters<typeof runAntigravityDoctor>[0] extends { spawnSyncImpl?: infer T } ? T : never;

        const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "bili-agy-doc-"));
        try {
            const report = runAntigravityDoctor({
                runningVersion: "0.1.219-nebuless.3",
                env: {},
                homeDir: tmpHome,
                cwd: tmpHome,
                spawnSyncImpl: fakeSpawn,
            });
            assert.equal(report.binary.found, true);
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

    it("reports error when agy binary is missing or CA cert file is unreadable", () => {
        const missingSpawn = (() => {
            const err = Object.assign(new Error("spawn agy ENOENT"), { code: "ENOENT" });
            return { status: null, stdout: "", stderr: "", error: err };
        }) as unknown as Parameters<typeof runAntigravityDoctor>[0] extends { spawnSyncImpl?: infer T } ? T : never;

        const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "bili-agy-doc-"));
        try {
            const report = runAntigravityDoctor({
                runningVersion: "0.1.219-nebuless.3",
                env: {
                    AGY_LLM_GATEWAY_URL: "https://gw.example.internal",
                    AGY_LLM_GATEWAY_CA_CERT: path.join(tmpHome, "does-not-exist.pem"),
                },
                homeDir: tmpHome,
                cwd: tmpHome,
                spawnSyncImpl: missingSpawn,
            });
            assert.equal(report.verdict, "error");
            assert.equal(report.routing.mode, "enterprise-gateway");
            assert.ok(report.findings.some((f) => f.code === "binary_missing"));
            assert.ok(report.findings.some((f) => f.code === "ca_file_unreadable"));
        } finally {
            fs.rmSync(tmpHome, { recursive: true, force: true });
        }
    });
});
