# Billion Context (Antigravity Native Plugin)

Zero-proxy context management powered by `acp-kernel` (in-process) with automatic thread handoff.

## Core Tools

The `bili` MCP server provides five eager tools:
- `compress`: Fold consumed message ranges into compact self-contained summaries (`m00001–m00050 Topic\n...`).
- `decompress`: Restore a compressed block (`b1`), an offloaded tool output (`o…`), or a message from an earlier generation (`g1:b1`, `g1:m00020`) via `decompress({ ref: "..." })`. Pass `toFile` to write to disk without inflating context.
- `search_context`: Search compressed blocks, messages, and offloaded outputs across the current conversation (`scope: "conversation"`) or the full continuation lineage (`scope: "lineage"`).
- `acp_status`: Inspect current context usage, offloaded outputs, compressible ranges, and handoff status.
- `bili_handoff`: Check handoff readiness or trigger manual/auto continuation instructions.

## Operating Guidelines

1. **Offloaded tool outputs**: Large tool outputs are automatically saved losslessly to the local SQLite content store and replaced in context with a compact head/tail stub containing an `o…` handle. Use `decompress({ ref: "o..." })` (or `decompress({ ref: "o...", toFile: "/path/to/out.txt" })`) whenever you need the full payload.
2. **Compression cadence**: Compress consumed ranges when nudged (every ~50K tokens of growth). Batch multiple ranges into a single `compress` call. Never compress content actively needed for the current step.
3. **Thread handoff**: When a `PreInvocation` advisory indicates that context is approaching the handoff threshold, finish your current atomic step, run `compress` on remaining consumed work, and then execute the handoff command (`node "<pluginDir>/bin/bili-agy-handoff.mjs" --reason threshold`, or the exact command printed in the `PreInvocation` advisory) via `run_command`. Once the continuation conversation is created and verified, stop working in the current conversation.
4. **Cross-generation recall**: If this conversation is a continuation (`gen > 1`), use `search_context({ query, scope: "lineage" })` and `decompress({ ref: "g<n>:..." })` to inspect exact details from prior generations.
