---
name: bili-context
description: Manage long Antigravity sessions with billion-context native compression, tool-output offload recall, and thread handoff across generations.
---

# bili-context Skill

Use this skill when managing context growth, recalling compressed or offloaded history, or handing off a long top-level Antigravity conversation to a fresh continuation thread.

## When to Compress
- When a `PreInvocation` nudge recommends folding consumed ranges (~50K token growth cadence).
- Before triggering a thread handoff so the continuation seed carries tight, high-signal summaries.

## How to Compress
1. Call `acp_status` (no arguments) if you need the current message ref ranges.
2. Call `compress` once with a single `content` string containing one or more blocks:
   ```
   m00010–m00045 Build investigation
   - Keep exact file paths, line numbers, error strings, decisions, and open objectives.
   ```
3. Batch multiple ranges in one `compress` call.

## How to Recall Offloaded or Compressed Content
- Offloaded tool output (`o…` handle in stub, stored losslessly in the local SQLite content store): `decompress({ ref: "o123456789abc" })` (or pass `toFile: "/path/to/out.txt"` to write to disk without inflating context).
- Compressed block (`b1`): `decompress({ ref: "b1" })` (or pass `toFile` to write to disk without inflating context).
- Prior generation in a lineage: `search_context({ query: "...", scope: "lineage" })`, then `decompress({ ref: "g1:b1" })` or `decompress({ ref: "g1:o..." })`.

## How to Hand Off a Long Session
1. Finish the current atomic edit/check and compress any remaining consumed ranges.
2. Run the plugin's handoff CLI via `run_command` (cross-platform on POSIX, Windows CMD, and PowerShell):
   ```bash
   node "<pluginDir>/bin/bili-agy-handoff.mjs" --reason threshold
   ```
   (Use the exact command printed in the `PreInvocation` advisory or `bili_handoff({ action: "status" })`.)
3. On persistent Language Server surfaces (Desktop App, shared `agy server`), `bili-agy-handoff` creates a top-level continuation conversation with a budgeted seed, verifies it, and schedules a detached archiver to archive the parent once the child acknowledges.
4. On ephemeral surfaces (`agy acp` or headless `-p`), `bili-agy-handoff` writes a manual markdown seed file and leaves the parent unarchived.
5. After auto-handoff succeeds, stop working in the parent conversation immediately.
