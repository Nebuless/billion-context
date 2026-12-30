# Review Nits Log

Append-only operational log for non-blocking `nit` and `info` findings deferred during PR code review (see `AGENTS.md` §4 **PR merge gate** and §7.4).

Rules:

- **Blocking findings (`critical`, `high`, `medium`, `low`) do NOT belong here** — they must be fixed before merge.
- Log each deferred nitpick or informational note before merging the PR so it can be revisited later.
- Never delete historical rows; update `Status` (e.g. `open` → `resolved (#PR)` or `wontfix: <reason>`) when revisited.

| Date | PR | File/Line | Severity (`nit` / `info`) | Summary | Status |
|---|---|---|---|---|---|
