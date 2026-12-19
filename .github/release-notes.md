Experimental pre-release of the durable coding agent (pi-durable-tui 0.16.0, 2026-12-19).

The official durable coding agent is in development; this is a preview that runs
the stable pi TUI on the durable runtime. See the README for what works and what
is not wired yet.

Requires Node >= 24. The durable store uses `node:sqlite`, which Bun does not
implement — that is why this ships a bundle rather than a single-file binary.

**Install (npm):** `npm i -g @aiwayds/pi-durable-tui`, then run
`pi-durable-tui`.

**Install (archive):** unpack the archive for your platform, then
`npm install --omit=dev` and `./pi-durable-tui`.

## 0.16.0 — 2026-12-19

### Added

- With an `mcp.json` configured (global or project), the built-in MCP extension
  loads by default — `-e builtin:mcp` is no longer needed. It is not loaded
  under `--no-extensions`; a `-builtin:mcp` entry in settings still disables it.
  In the default boot mode's filtered boot (non-empty disable list) the gate is
  re-evaluated per session from that session's own directory and the settings at
  that moment — recomputed after session switches and `/reload`.
- MCP tool exposure follows upstream's exact semantics: `direct` tools are
  available to the model, `codemode` tools are callable only through codemode
  scripts and are not declared to the model, and `deferred` tools surface only
  through `tool_search`. Durable's own `codemode` and `tool_search` are not
  declared to the model by default and are activated by the MCP extension when
  needed (matching upstream's default behavior), so upstream's
  "MCP tools ... cannot be called" warning no longer appears. The codemode
  explanation section in the system prompt renders only while codemode tools
  are actually offered to the model.
- Pending-namespace sync: while an MCP server is still connecting, codemode
  script calls into its namespace wait and succeed once the tools arrive; a
  failed connection releases the wait promptly and reports the tool as
  unavailable.
- Tools that arrive through the tool bridge now contribute their
  `promptSnippet` and `promptGuidelines` to the system prompt's tools and rules
  sections (for example pi-topic-memory's per-tool usage guidance); activated
  `codemode` and `tool_search` contribute their descriptions too.
- `SYSTEM.md`, `APPEND_SYSTEM.md`, and the current model now feed the system
  prompt (preamble, addendum, and model sections, matching upstream);
  `--system-prompt` and `--append-system-prompt` take effect in interactive,
  print, and RPC modes.
- A `before_agent_start` handler's returned `systemPrompt` applies to that run:
  the request's system message is replaced with the override text while the
  current tool declarations are kept. The override is not written to the
  session transcript and expires when the run ends; a run's own override stays
  in effect even when further inputs are queued while the run is in flight.

### Fixed

- Removal-list handling at boot and during tool activation: history removals
  for unloaded deferred tools and not-yet-registered tools are no longer
  dropped or miswritten; manually activated `codemode` and `tool_search`
  survive a restart.
- The two known limitations listed in 0.15.0 — an `mcp.json` requiring an
  explicit load, and `systemPrompt` overrides not being wired — are resolved in
  this release.

Tests: the e2e suite grows to 50 scenarios with new `mcpdefault`, `codemode`,
`deferred`, `promptoverride`, `pcodemode`, and `ppromptov` coverage; the `tool`
scenario now requires the model to actually run a command to answer, and the
image-paste scenario restores an originally empty clipboard to empty.

Known gaps: the system prompt carries no `mcp_servers` section (server list,
connection state, and instructions), and `codemode.mode: only`
(`prepareLoadout`) has no durable equivalent. Durable's own tools (`codemode`,
`tool_search`) do not deliver `tool_call` events to the MCP extension, so its
"wait for all servers ready" does not apply to them. A queued follow-up that
starts a new run later does not trigger `before_agent_start` again — that run
uses the plain system prompt. A model reply produced under an override stays in
the session history and can influence later runs (upstream behaves the same).
On connection failure a script call only receives the generic "tool
unavailable" answer, without upstream's specific reason. The built-in `mcp`,
`codemode`, and `tool_search` do not yield to third-party same-name
registrations (the opposite of upstream's replaceable semantics). A reload
triggered by the `/extensions` command does not re-evaluate the MCP settings
gate (the interactive `/reload` does). Under durable, an idle steer starts a
run directly (upstream only enqueues it). See the README for known semantic
differences.

Assets: darwin-arm64, darwin-x64, linux-x64, linux-arm64. `SHA256SUMS` covers
all four.
