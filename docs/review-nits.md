# Review Nits Log

Append-only operational log for non-blocking `nit` and `info` findings deferred during PR code review (see `AGENTS.md` §4 **PR merge gate** and §7.4).

Rules:

- **Blocking findings (`critical`, `high`, `medium`, `low`) do NOT belong here** — they must be fixed before merge.
- Log each deferred nitpick or informational note before merging the PR so it can be revisited later.
- Never delete historical rows; update `Status` (e.g. `open` → `resolved (#PR)` or `wontfix: <reason>`) when revisited.

| Date | PR | File/Line | Severity (`nit` / `info`) | Summary | Status |
|---|---|---|---|---|---|
| 2026-12-30 | #15 | `src/antigravity/mcp-entry.ts:369` | `nit` | `readline.createInterface` on `process.stdin` has no explicit `rl.on("close", () => process.exit(0))` handler (compare `src/mcp.ts:547`). Add explicit close + SQLite store teardown if async timers/keepalives are introduced. | open |
| 2026-12-30 | #15 | `src/antigravity/engine.ts:375-383`, `src/antigravity/mcp-entry.ts:69` | `info` | `executeDecompressTool` writes restored payloads via `fs.writeFileSync` when `args.toFile` is set while MCP tool annotation carries `readOnlyHint: true` (matching `acp-kernel` convention across other lanes). Document local write behavior in security notes and consider optional path confinement if requested. | open |
| 2026-12-30 | #15 | `src/antigravity/store.ts:56-62` | `info` | `agy_content` has no TTL or size-budget GC eviction policy yet; `antigravity.db` grows monotonically over long-term offloading. Follow up with 30-day / size-budget GC matching `sessions.gc`, respecting active lineage refs. | open |
| 2026-12-30 | #15 | `src/antigravity/transcript.ts:294` | `nit` | Older Antigravity transcripts can emit a `"finish"` pseudo-tool call inside `PLANNER_RESPONSE` without a subsequent `GENERIC` tool-result step, leaving a dangling `openCalls` entry. Filter `"finish"` once confirmed against archived fixtures. | open |
| 2026-12-30 | #15 | `src/doctor.ts:99` | `nit` | `REFERENCE_LANES` does not yet include `"antigravity"`, so `bili doctor` displays its cosmetic `kind` column as `"host-managed"` rather than `"reference"` (verdict/staleness/target-missing checks are unaffected). | open |
