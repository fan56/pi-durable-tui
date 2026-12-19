Experimental pre-release of the durable coding agent (pi-durable-tui 0.14.0, 2026-12-19).

The official durable coding agent is in development; this is a preview that runs
the stable pi TUI on the durable runtime. See the README for what works and what
is not wired yet.

Requires Node >= 24. The durable store uses `node:sqlite`, which Bun does not
implement — that is why this ships a bundle rather than a single-file binary.

**Install (npm):** `npm i -g @aiwayds/pi-durable-tui`, then run
`pi-durable-tui`.

**Install (archive):** unpack the archive for your platform, then
`npm install --omit=dev` and `./pi-durable-tui`.

## 0.14.0 — 2026-12-19

### Added

- Stock pi JSONL sessions import into durable sessions through `/resume` and
  `/import`: `/resume` confirms once on first import and reuses an already
  imported session by content hash, `/import` removes the upstream copy after
  the switch, and provenance is recorded in `session.json`.
- `/fork` and `/clone` create a new durable session directory and switch to it;
  the sidecar records `parent`, inherits the title, and seeds the parent's
  current model and thinking level. When the current leaf is a metadata entry,
  `/clone` branches from the nearest message.
- `session_start` (`resume` / `fork`) reasons are passed through to the durable
  session.

### Fixed

- The bundled entry point now runs the exported `main()`.
- Rebuilt transcripts keep entry ids stable (versioned header) and imported
  compaction markers anchor at the first written retained-segment entry, so a
  mapped-away first entry no longer hides the retained segment from context.
- `/quit` releases the session lock synchronously, and the `/sessions` precheck
  no longer treats leftover orphan locks as "open in another process" (a
  0.13.0 defect that blocked switching back to a quit session).
- Failed switches delete a newly created directory while its lock is still
  held, roll back to the previous session with a warning, and only fail close
  when the lock cannot be released.
- Import reuse looks up the effective cwd (normalized), avoiding duplicate
  confirmations across cwds; runtime-enabled extensions carry into switched
  sessions; `/import` copy cleanup removes only a pre-event-absent copy inside
  the cwd's stock session directory.
- `/fork` and `/clone` translate session entry ids to durable ids, and `/clone`
  works after metadata entries (model switches, session renames).

### Changed

- `/tree` refuses with a notice pointing at `/fork`.

Known gaps: in-session `/tree` navigation is not supported (the notice points at
`/fork`; the second-stage `forkAndSwitch` is not implemented), RPC mode and
`before_agent_start` `systemPrompt` overrides are not wired, and rollback
success messages still follow a warning. See the README for known semantic
differences.

Assets: darwin-arm64, darwin-x64, linux-x64, linux-arm64. `SHA256SUMS` covers
all four.
