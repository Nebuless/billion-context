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
| 2026-12-30 | #15 | `src/antigravity/install.ts:138-140` | `nit` | `findAgyBinary()` reads `process.env.HOME` directly instead of taking `env` from `opts.env`, unlike the rest of `install.ts`. Thread `env` through when next touching install helpers. | open |
| 2026-12-30 | #15 | `src/plugin-install.ts:3094` | `nit` | `updateLane` for `"antigravity"` does not inspect `res.ok` before returning the `"refreshed"` message (benign while `skipValidate: true` is passed, since errors throw). Add explicit `res.ok` check if validation is enabled in update path. | open |
| 2026-12-30 | #15 | `src/antigravity/handoff/cli.ts:413` | `info` | If child `SessionStart` records `CHILD_ACKED` before parent's `GetConversation(createdId)` returns, `updateHandoffState(..., { state: "CHILD_VERIFIED" })` overwrites `state` from `CHILD_ACKED` back to `CHILD_VERIFIED` (mitigated because `childAckedAt` is preserved and checked by `archiver.ts:62`, and `nudge.ts:51` terminates on both states). | open |
| 2026-12-30 | #15 | `src/antigravity/transcript.ts:184`, `src/antigravity/engine.ts:151-155` | `nit` | If `transcript_full.jsonl` were ever truncated (`startByteOffset > stat.size`), incremental read resets to offset `0` while `syncConversationSession` appends to existing messages. Transcripts are append-only in practice; reset stored messages on truncation if needed. | open |
| 2026-12-30 | #15 | `src/antigravity/engine.ts:442,456` | `nit` | Search snippet centering uses `lower.indexOf(terms[0]!)` even when only a later query term matched (falls back to offset `0` safely). Center on first matching term in a follow-up. | open |
