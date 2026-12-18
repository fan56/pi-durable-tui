Experimental pre-release of the durable coding agent (pi-durable-tui 0.13.0, 2026-12-19).

The official durable coding agent is in development; this is a preview that runs
the stable pi TUI on the durable runtime. See the README for what works and what
is not wired yet.

Requires Node >= 24. The durable store uses `node:sqlite`, which Bun does not
implement — that is why this ships a bundle rather than a single-file binary.

**Install (npm):** `npm i -g @aiwayds/pi-durable-tui`, then run
`pi-durable-tui`.

**Install (archive):** unpack the archive for your platform, then
`npm install --omit=dev` and `./pi-durable-tui`.

Highlights since 0.12.1:

- Synced the upstream base from pi v1.5.2 to v1.10.0, including durable 1.6.0 /
  1.6.1 breaking changes (tagged tool parks, parked tool slots kept in flight).
- New npm package `@aiwayds/pi-durable-tui` alongside the GitHub Release
  archives; default startup now loads all settings packages minus the
  `/extensions` disabled list; print mode (`-p`, `--mode text|json`) works.
- Extension parity: `tool_result` events, `tool_call` argument rewrites,
  `before_agent_start` message injection, image input, prompt templates,
  `/skill:name`, `sendUserMessage` / `sendMessage`, `appendEntry` persistence,
  `session_compact` / `agent_before_settle` / `context` events, and degraded
  `direct` mirroring of non-direct MCP tools.
- Stabilized durable session identity (session id = session directory id, a
  carrier session file, so non-subagent gates such as pi-topic-memory's work),
  added `--version`, and pointed the startup update check at
  `@aiwayds/pi-durable-tui` (24-hour throttle, silent when unpublished/offline).
- Fixes: parked tool slots no longer end early; thinking has one display owner
  (the activity panel yields to pi-think-panel and native thinking); default
  startup no longer loads `npm:` packages twice; bridged extension tools get
  the full tool context (`createToolContext`); release archives and the npm
  package ship the 6-platform native prebuilds; the update notice no longer
  says `Run pi update`.

Known gaps: `/fork`, `/tree`, `/import`, `/resume` over JSONL sessions, RPC
mode, and `before_agent_start` `systemPrompt` overrides are not wired. See the
README for known semantic differences.

Assets: darwin-arm64, darwin-x64, linux-x64, linux-arm64. `SHA256SUMS` covers
all four.
