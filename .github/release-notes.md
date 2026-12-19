Experimental pre-release of the durable coding agent (pi-durable-tui 0.15.0, 2026-12-19).

The official durable coding agent is in development; this is a preview that runs
the stable pi TUI on the durable runtime. See the README for what works and what
is not wired yet.

Requires Node >= 24. The durable store uses `node:sqlite`, which Bun does not
implement — that is why this ships a bundle rather than a single-file binary.

**Install (npm):** `npm i -g @aiwayds/pi-durable-tui`, then run
`pi-durable-tui`.

**Install (archive):** unpack the archive for your platform, then
`npm install --omit=dev` and `./pi-durable-tui`.

## 0.15.0 — 2026-12-19

### Added

- `--mode rpc` runs the upstream RPC mode on durable sessions: the JSONL
  JSON-RPC protocol over stdin/stdout speaks to a durable session with
  extensions bound to the rpc-mode context. When `--mode rpc` and `-p` are
  given together, the mode resolves like upstream and rpc wins.
- `/tree` navigates by forking into a new durable session: selecting an entry
  in the session tree and confirming branches a new durable session at that
  position and switches to it, leaving the original session fully preserved.
  A selected user message starts the new session without that message and
  everything after it, with the editor prefilled from the original text (only
  when the editor is empty); a selected assistant reply keeps the new session
  through that reply.

### Fixed

- RPC mode: prompt responses return as soon as the input is accepted instead
  of waiting for the whole turn to end; `steer` and `follow_up` forward
  images and options; `@file` arguments are rejected like upstream; stdout is
  taken over before extensions start, so the extension package manager's
  output no longer mixes into the RPC protocol; the process waits for the
  durable session to close before exiting.
- A failed switch whose rollback also fails no longer strands the process on
  a destroyed session: interactive, print, and RPC modes print the recovery
  steps (reopen with `--session <id>`) and exit non-zero.
- `/tree` no longer breaks after the switch: the post-switch path stops
  touching a stale extension context (it lost the marker that cancels the
  upstream navigation), and the guard reads only durable's own run state — it
  mistook the branch-summary controller created by `navigateTree` itself for
  an in-progress compaction, cancelling every `/tree`.
- Tool exposure is mapped precisely: model-only tools are no longer visible
  to scripts, hidden tools are no longer mirrored, and the degraded-mapping
  notice fires only for `codemode` and `deferred` exposures.
- Idle steer and follow-up preflight the model and auth before committing,
  matching `prompt()`, so they no longer answer success and then fail.

### Changed

- `/tree` differences from upstream's in-place navigation: a selected custom
  message stays in the new session and the editor is not prefilled; the
  "Summarize branch?" choice does not produce a branch summary; `/tree` while
  a run is in progress is refused with a notice to wait.

Tests: the e2e suite grows to 44 scenarios with new `rpc`, `tree`, and
`imagepaste` coverage; the image-paste scenario only runs when
`E2E_CLIPBOARD=1`, the clipboard is empty, or it holds exactly the fixture
image, and it restores the clipboard's text and PNG flavors afterwards. Two
`packages/ai` tests swapped a delisted OpenRouter fixture model for a current
one.

Known gaps: with an `mcp.json` configured, the built-in MCP extension still
needs `-e builtin:mcp` to load in this release (not loaded by default); under
durable, an idle steer starts a run directly (upstream only enqueues it);
`before_agent_start` `systemPrompt` overrides are not wired. See the README
for known semantic differences.

Assets: darwin-arm64, darwin-x64, linux-x64, linux-arm64. `SHA256SUMS` covers
all four.
