# Changelog

All notable changes to the `pi-durable-tui` early-access builds.

This is a fork layer on top of [`earendil-works/pi`](https://github.com/earendil-works/pi).
Upstream releases are tracked in that repository's changelog, which ships inside
each release archive as `UPSTREAM-CHANGELOG.md`.

## [0.16.0] — 2026-12-19

### Added

- **The built-in MCP extension loads by default when an `mcp.json` is
  configured** (global or project) — `-e builtin:mcp` is no longer needed.
  `--no-extensions` still loads nothing, and a `-builtin:mcp` entry in settings
  still disables it. In the default boot mode's filtered boot (non-empty
  disable list) the gate is re-evaluated per session from that session's own
  directory and the settings at that moment — recomputed after session switches
  and `/reload`.
- **MCP tool exposure follows upstream's exact semantics.** `direct` tools are
  available to the model; `codemode` tools are callable only through codemode
  scripts and are not declared to the model; `deferred` tools surface only
  through `tool_search`. Durable's own `codemode` and `tool_search` are not
  declared to the model by default and are activated by the MCP extension when
  needed (matching upstream's default behavior), so upstream's
  "MCP tools ... cannot be called" warning no longer appears. The codemode
  explanation section in the system prompt renders only while codemode tools
  are actually offered to the model.
- **Pending-namespace sync.** While an MCP server is still connecting, codemode
  script calls into its namespace wait and succeed once the tools arrive; a
  failed connection releases the wait promptly and reports the tool as
  unavailable.
- **Bridged tools contribute their prompt text.** Tools that arrive through the
  tool bridge now feed `promptSnippet` and `promptGuidelines` into the system
  prompt's tools and rules sections (for example pi-topic-memory's per-tool
  usage guidance); activated `codemode` and `tool_search` contribute their
  descriptions too.
- **The system prompt is fully assembled: `SYSTEM.md`, `APPEND_SYSTEM.md`, and
  the current model** (preamble, addendum, and model sections, matching
  upstream). `--system-prompt` and `--append-system-prompt` take effect in
  interactive, print, and RPC modes.
- **A `before_agent_start` handler's returned `systemPrompt` applies to that
  run.** The request's system message is replaced with the override text while
  the current tool declarations are kept. The override is not written to the
  session transcript and expires when the run ends; a run's own override stays
  in effect even when further inputs are queued while the run is in flight.

### Fixed

- **Removal-list handling at boot and during tool activation.** History
  removals for unloaded deferred tools and not-yet-registered tools are no
  longer dropped or miswritten; manually activated `codemode` and `tool_search`
  survive a restart.
- The two known limitations listed in 0.15.0 — an `mcp.json` requiring an
  explicit load, and `systemPrompt` overrides not being wired — are resolved in
  this release.

### Tests

- The e2e suite grows to 50 scenarios with six new ones: `mcpdefault`,
  `codemode`, `deferred`, `promptoverride`, `pcodemode`, and `ppromptov`. The
  `tool` scenario now requires the model to actually run a command to answer
  (the result is computed inside the tool and cannot be guessed), and the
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
run directly (upstream only enqueues it).

## [0.15.0] — 2026-12-19

### Added

- **`--mode rpc` runs the upstream RPC mode on durable sessions.** The JSONL
  JSON-RPC protocol over stdin/stdout now speaks to a durable session, with
  extensions bound to the rpc-mode context. When `--mode rpc` and `-p` are
  given together, the mode resolves like upstream and rpc wins.
- **`/tree` navigates by forking into a new durable session.** Selecting an
  entry in the session tree and confirming branches a new durable session at
  that position and switches to it; the original session is fully preserved.
  Selecting a user message starts the new session without that message and
  everything after it, and prefills the editor with the original text (only
  when the editor is empty); selecting an assistant reply keeps the new
  session through that reply. Known differences from upstream's in-place
  navigation: a selected custom message stays in the new session and the
  editor is not prefilled; the "Summarize branch?" choice does not produce a
  branch summary; triggering `/tree` while a run is in progress is refused
  with a notice to wait.

### Fixed

- **RPC mode.** Prompt responses return as soon as the input is accepted
  instead of waiting for the whole turn to end; `steer` and `follow_up`
  forward images and options; `@file` arguments are rejected like upstream;
  stdout is taken over before extensions start, so the extension package
  manager's output no longer mixes into the RPC protocol; the process waits
  for the durable session to close before exiting.
- **A failed switch whose rollback also fails no longer strands the process
  on a destroyed session.** Interactive, print, and RPC modes all print the
  recovery steps (reopen with `--session <id>`) and exit non-zero.
- **`/tree` no longer breaks after the switch.** The post-switch path no
  longer touches a stale extension context (it previously lost the marker
  that cancels the upstream navigation), and the guard reads only durable's
  own run state — it previously mistook the branch-summary controller created
  by `navigateTree` itself for an in-progress compaction, cancelling every
  `/tree`.
- **Tool exposure is mapped precisely.** Model-only tools map to a
  model-only surface and are no longer visible to scripts; hidden tools are
  no longer mirrored; the degraded-mapping notice fires only for `codemode`
  and `deferred` exposures instead of also warning about model-only tools.
- **Idle steer and follow-up preflight the model and auth before committing**,
  matching `prompt()`. Previously an RPC steer/follow-up answered success at
  admission and only then failed when the model or credentials were broken.

### Tests

- The e2e suite grows to 44 scenarios with three new ones: `rpc`, `tree`, and
  `imagepaste`. The image-paste scenario is skipped by default and runs only
  when `E2E_CLIPBOARD=1`, the system clipboard is empty, or the clipboard
  holds exactly the scenario's fixture image; it backs up and restores the
  clipboard's text and PNG flavors. The harness isolates its tmux server
  through `TMUX_TMPDIR` by default.
- Two `packages/ai` tests swapped their OpenRouter fixture from the delisted
  `z-ai/glm-4.5v` to `google/gemini-3.5-flash`.

### Internal

- Base code for a bridged-prompt extension and a request-time `systemPrompt`
  projection is included but not wired in this release; no behavior change.

Known limitations: with an `mcp.json` configured, the built-in MCP extension
still needs `-e builtin:mcp` to load in this release — it is not loaded by
default. Under durable, an idle steer starts a run directly (upstream only
enqueues it).

## [0.14.0] — 2026-12-19

### Added

- **Stock pi JSONL sessions import into durable sessions through `/resume` and `/import`.**
  `/resume` pre-flights the selected session before teardown, confirms once
  (`Import stock session`) on first import, then creates a new durable session
  under the effective cwd and switches; the source file is not modified.
  Re-running `/resume` on the same content reuses the already imported session
  without a confirmation, while changed content imports as a new session.
  `/import <path.jsonl>` imports the copy upstream makes and removes it after a
  successful switch or rollback (the source file is never deleted).
  Imported diagnostics report `Imported N messages into a durable session` and
  `Not imported: …` for counted drops; provenance is stored in
  `session.json.importedFrom` (`8d112acbe`).
- **`/fork` and `/clone` branch into a new durable session directory.** `/fork`
  slices the active view before the selected user message and `/clone` at the
  current leaf (when the leaf is a metadata entry, it clones from the nearest
  message); the new sidecar records `parent` and inherits the parent title, and
  the new session is seeded with the parent's current model and thinking level
  (`4ebbdf4d5`, `8900bb37e`).
- **`session_start` reasons are passed through to the durable session.** The
  facade forwards `sessionStartEvent` to `createAgentSessionFromServices`, so
  `resume` / `fork` reasons reach `AgentSession` (`8e8946754`).

### Fixed

- **The bundled entry point now runs `main()`.** Release bundles import
  `durable-tui-runtime.js` behind the `durable-tui.js` launcher, so the
  direct-execution guard never matches there; the launcher now calls the
  exported `main()`, while source runs still use the guard (`a908e5f5d`).
- **Rebuilt transcripts keep entry ids stable and imported compaction heads no
  longer drop the retained segment.** The rebuilt header carries
  `CURRENT_SESSION_VERSION` (an unversioned header triggered v1→v2 migration,
  which reissued every entry id), and imported/forked compaction markers anchor
  their `head` at the first written entry of the retained segment — an entry
  dropped by mapping no longer pushes the anchor past the retained segment,
  which used to make the whole retained segment disappear from context — or at
  the post-compaction segment, else `"self"` (`8e8946754`, `41e59a91e`).
- **Session locks are released on `/quit`, and orphan locks no longer block
  `/sessions`.** `dispose()` now calls the lock's synchronous release on the
  quit path, and the `/sessions` precheck only treats a lock directory as active
  when it was refreshed within the 10-second orphan threshold; older orphan
  locks are healed by the factory's lock acquisition. This fixes a defect
  present since 0.13.0: quitting a session left its lock behind, and `/sessions`
  permanently reported that session as "open in another process", so a session
  the user had exited could not be switched back to through `/sessions`
  (`8a710546f`).
- **Failed switches no longer turn a rollback into process exit, and discard the
  created directory while its lock is still held.** Facade `close()` returns its
  in-flight promise and is idempotent; only a failed lock release rejects
  `close()` (other cleanup-step failures are logged instead of aborting the
  rollback), and a failed switch deletes the newly created directory before
  releasing its lock so a concurrent `-c` cannot attach to it, then rolls back
  to the previous session with a warning diagnostic (`ef62b3e5d`, `cbc2cfb51`,
  `44e40f220`).
- **Cross-directory idempotent lookups use the effective cwd, normalized, and
  stop repeating the import confirmation.** The precheck and the factory look up
  imported sessions under the effective cwd (the source header cwd when it
  exists, otherwise the current cwd), `tuiSessionsRoot` hashes
  `realpath(resolve(cwd))`, reuse takes the directory name as the location id,
  and carrier resolution and rollback use the same normalized cwd — so an
  already imported session is found and switched to instead of prompting again
  (`a9d592f43`, `98e2b8dda`).
- **`/extensions` targets the current session after a switch, and runtime-added
  extensions carry into switched sessions.** The `__durableTui.session`
  reference is refreshed after every successful switch, rollback and startup;
  extension paths enabled at runtime are tracked as resolved load sources and
  passed as extra extensions to every new facade instead of being replayed onto
  the old session (`8d112acbe`, `2f7b6074e`).
- **`/import` copy cleanup uses real guards without directory side effects.**
  Cleanup removes a copy only when it did not exist before the event and lives
  directly inside the cwd's stock default session directory (the resolved path
  is frozen at registration, and the default directory path is computed without
  the mkdir side effect of `getDefaultSessionDir`), so it never deletes files
  outside that directory; the missing-cwd retry flag is also reset on each
  terminal path (`fc186d4d9`, `e6a44ca94`).
- **`/fork` and `/clone` translate session entry ids to durable entry ids.** The
  stock fork selector passes in-memory session entry ids while `planFork`
  matches durable numeric ids; the facade now keeps both directions (also on
  switched sessions) and the fork host translates the cut point, so `/fork` and
  `/clone` no longer fail with entry-not-found (`59ad4f414`, `33e824cc8`,
  `3a4c29e62`).
- **`/clone` works after metadata entries such as model changes or session
  renames.** When the current leaf has no durable id, the fork host walks the
  in-memory parent chain to the nearest mapped active entry and clones there
  (`8900bb37e`).
- **Fork and tree handlers reset the missing-cwd retry flag.** A stale retry
  flag from a previous `/resume` event can no longer affect the next fork or
  tree command (`001b0263d`).

### Changed

- **`/tree` notice now points at `/fork`**: `durable-tui: tree navigation is not
  supported — use /fork to branch from a message, or /new for a fresh session
  (staying in the current session)` (`4ebbdf4d5`).

## [0.13.0] — 2026-12-19

### Upstream sync

- **Synced the upstream base from pi v1.5.2 to v1.10.0** (coding-agent 1.10.0,
  durable 1.10.0, ai 1.10.0), including durable's 1.6.0 / 1.6.1 breaking
  changes: tool calls may now park (`{ kind: "sleep" | "wait" }`), `RunEndTask`
  is renamed `HookTask`, codemode namespaces come from extensions, and the
  `pi.tool` / `pi.generation` task versions advanced. The fork adapted the tool
  bridge and event adapter: parked tool slots remain in flight until `done`
  instead of emitting a premature `tool_execution_end`, and mirrored extension
  tools refuse parks with an explicit error result.
- **`scripts/generate-coding-agent-install-lock.mjs` now validates internal
  package versions against the workspace package list only**, not the
  `@earendil-works/pi-` scope prefix. Upstream durable gained the registry
  dependency `@earendil-works/pi-images@0.1.1`, which the old scope-based check
  misclassified as an internal package and rejected on version. Upstream test
  fixtures were refreshed for the model catalog drift.

### Install and distribution

- **New npm package `@aiwayds/pi-durable-tui`** (`npm i -g
  @aiwayds/pi-durable-tui`, command `pi-durable-tui`), built from the
  self-contained bundle and published alongside the four-platform GitHub
  Release archives. The release workflow's `npm-publish` job only runs when the
  repository has an `NPM_TOKEN` secret; without it the version is published
  manually with a locally logged-in account. The package manifest comes from
  `scripts/durable-tui-package.json.template`.
- **Default startup loads all global settings packages minus the disabled
  list.** `--no-extensions` / `-ne` skips every settings package without
  reading the manifest (upstream semantics); `--with-extensions` ignores the
  manifest and loads everything. `/extensions` is now a disabled checklist
  persisted as schema 2 at `~/.pi/agent/durable-tui-extensions.json`, covering
  local directories and `npm:` packages. A legacy v1 allow-list is backed up
  to `.v1.bak`, replaced with an empty disabled list, and announced once on
  stderr.
- **Print mode** (`-p` / `--print`, `--mode text|json`) runs through upstream
  `runPrintMode` on the durable runtime.

### Extension compatibility

- Extension `tool_result` events are dispatched from the durable `afterTool`
  hook, with result writes (`content`, `details`, `isError`, `usage`,
  `structuredContent`) applied back to the durable result.
- `tool_call` handlers can block and mutate arguments in place; durable
  re-validates rewritten arguments after the hook. `terminate` remains
  unsupported and is ignored.
- `before_agent_start` fires on `prompt` / `steer` / `followUp`, and all its
  returned messages are appended individually as custom messages before the
  input. A returned `systemPrompt` override is not applied and is reported to
  the user.
- Image input is accepted on prompts, `sendUserMessage`, and `sendMessage`.
- Prompt templates and `/skill:name` expansion run on the prompt path.
- `pi.sendUserMessage` and `pi.sendMessage` are wired to the durable runtime
  seam, including hidden context-only messages (`display: false` is model-visible
  but hidden in the UI; `display: true` is rendered).
- `pi.appendEntry` persists as `tui.custom-entry` records and replays on resume;
  custom messages persist as `tui.custom-message` records.
- `session_compact`, `agent_before_settle` (boundary entries and `continue`),
  and request-time `context` / `context_with_system` events are now dispatched.
- MCP and other non-`direct` exposure tools are mirrored into the tool bridge
  as `direct` (degraded mapping); `hidden` tools are skipped.

### Added

- **Durable sessions now have a stable session identity.** The session id is
  the durable session directory id, and the session file points at
  `<session-dir>/carrier.jsonl` without ever writing JSONL (the transcript
  stays in SQLite). Plugins that tell subagents apart by checking for a session
  file — pi-topic-memory's automatic injection — now work under durable-tui
  (`cf641bf5a`).
- **`--version` / `-v`** prints `pi-durable-tui <version>` and exits without
  touching sessions, extensions, or the network (`efaa6c5cf`).
- **The update check compares against the fork's own npm package.** The
  interactive startup notice checks the latest `@aiwayds/pi-durable-tui` on
  npm, throttled to once per 24 hours via
  `~/.pi/agent/durable-tui-update-check.json`; the upstream check is disabled
  with `PI_SKIP_VERSION_CHECK=1`. The check stays silent while the package is
  unpublished or the network fails (`efaa6c5cf`).

### Fixed

- **Parked tool slots no longer end early.** A tool slot in `sleeping` /
  `waiting` stays in flight until `done`, so consumers do not see a
  `tool_execution_end` while the call is still parked.
- **Thinking now has a single display owner.** The activity panel yields the
  thinking phase to `pi-think-panel` when it is loaded (`/activity think
  auto|activity|off`, default `auto`), and still yields to the native expanded
  thinking block with `hideThinkingBlock: false`.
- **Print mode no longer fails silently with empty output.** A missing model or
  credentials now fails with an actionable error on stderr and a non-zero exit
  code instead of a silent no-op run.
- **Your own prompt now renders in the live transcript.** Live `pi.user` entries
  emit a paired `message_start` / `message_end`, so user input appears as soon
  as it is submitted and steering / follow-up queue entries dequeue as they are
  placed.
- **`/compact` no longer crashes** when assigning to a frozen durable record.
  Emitted messages, streaming partials, and custom-message payloads are
  deep-copied before they reach the TUI.
- **Auto-compaction summaries are no longer shown as duplicated user
  messages.** The event adapter maps only transcript message entries
  (`pi.user`, `pi.assistant`, `pi.tool-result`, and user `pi.reset` handoffs);
  `pi.compaction` and `pi.system` surface only through `appendedEntries`.
- **Queued message mirrors clear correctly**, including while a busy
  `pi.sendMessage` queues a custom message. Custom-message entries stay out of
  the steering / follow-up text mirrors, and placed entries are removed by
  submission identity.
- **Aborted runs skip `agent_before_settle`** and settle directly, matching
  upstream behavior.
- **`tool_result` handlers receive a mutable copy of the model arguments.**
  The `input` handed to the extension event is deep-copied before dispatch, so
  an extension can rewrite it in place without touching the deep-frozen
  durable record (`914d6469f`).
- **Prompts typed right after launch are no longer treated as history.** The
  event adapter's baseline now comes from the transcript snapshot taken when
  the session is created (`2d20a0905`), so a prompt committed before the first
  watch frame renders in the UI, lands in the session branch as a user message,
  and is included by `/compact` instead of reporting "Nothing to compact".
- **A run that ends before the first watch frame is replayed.** Entries outside
  the baseline are re-emitted as a complete finished turn (`4c684d02f`), so the
  reply is not dropped and `prompt()` returns once the run settles instead of
  waiting out the timeout.
- **`/tree` is now refused with a notice** and stays in the current session,
  pointing at `/sessions` or `/new` for branching (`60993fbc7`).
- **Fast tool calls no longer show truncated arguments in the live audit row.**
  Streamed tool blocks are closed with the full arguments from the committed
  entry (`d810c12c3`).
- **Default startup no longer loads `npm:` packages twice.** Duplicate resource
  registration filled the startup screen with theme-conflict diagnostics. With
  an empty disabled list the entry now keeps upstream settings discovery on
  (plain upstream loading); with a non-empty disabled list the enabled npm
  packages resolve to their installed
  `~/.pi/agent/npm/node_modules/<name>` directory, falling back to the raw
  `npm:` spec only when not installed. Re-enabling an npm package in
  `/extensions` resolves the same way (`8a61529f4`, `efaa6c5cf`).
- **Bridged extension tools now receive the complete execution context.** The
  minimal context lacked `modelRegistry` (and the rest of the stable context),
  so orchestrator's `handoff` always failed; the bridge now reuses upstream's
  `session.extensionRunner.createToolContext(toolCallId, signal)` (`e5186ee36`).
- **Release archives and the npm package now ship the native prebuilds.**
  Without the precompiled `.node` files, features such as image paste failed
  silently; `bundle/native/` now carries the 6-platform prebuilds from
  upstream `pi-tui`'s `native/` tree (`b0e2f6bc9`).
- **The update panel no longer suggests `Run pi update`** (which would
  reinstall upstream pi) (`efaa6c5cf`).

### Known differences and not in this release

Known differences:

- `tool_result.input` is the model's raw arguments and does not reflect
  extension rewrites or validation.
- Non-`direct` tools mirrored as `direct` make prompts larger; `hidden` tools
  are skipped.
- Disabling an extension package does not hide the themes it provides.
- `sendMessage` with `triggerTurn: false` during a run lands at the next
  context boundary, not immediately.
- `agent_before_settle` continuations are capped at 5 consecutive runs
  (upstream has no cap); exceeding the cap reports a boundary error and settles
  the run.
- The busy-continuation fallback writes a model-visible `Continue.` into the
  context as a hidden entry.
- An idle `prompt()` waits for its run to finish before returning, as upstream
  does; a `prompt` / `steer` / `followUp` submitted during a run returns once
  admitted, and later delivery failures are reported asynchronously through
  `runner.emitError`.
- `context_with_system` system messages carry empty `content`; the text lives in
  the `sections` field (and the shape differs from upstream).

Not in this release: `/fork` and `/tree` (durable has no in-session branch
tree; use `/sessions` and `/new`), `/import`, `/resume` over plain JSONL
sessions, RPC mode, and `before_agent_start` `systemPrompt` overrides.

## [0.12.1] — 2026-11-11

### Fixed

- **`/import` no longer crashes when the current session is in-memory**
  (`--no-session`, or a durable session that has never been written to disk).
  The import used to fall back to an empty session directory (`mkdir ''` →
  ENOENT); it now resolves the cwd's default session store — the same
  directory `SessionManager.create` uses, honoring `PI_CODING_AGENT_DIR` — and
  the imported session lands there.
- **The think display is single even with `hideThinkingBlock: false`.** The
  activity panel used to keep rendering its 🧠 band next to the transcript's
  native expanded thinking block. During thinking phases (and the
  thinking→tool bridge) the panel now yields the whole viewport so the native
  block is the only thinking display; tool phases keep the panel, and the
  setting is re-read on entry into each thinking phase, so a live toggle takes
  effect on the next phase.
- **The activity panel reads the host's effective settings instead of its own
  settings-file pass.** Building a private `SettingsManager` defaulted
  `projectTrusted` to true and could diverge from the host's real project-trust
  decision — on an untrusted project with a project-level
  `hideThinkingBlock: true`, the double display above could resurface. The
  panel now reads `pi.getSettings()`, the same merged view the host runs on.
  A committed regression test covers the yield path (yield vs panel-owned vs
  per-phase refresh timing).

### Changed

- Dropped the daily `schedule:` trigger from the `durable-tui-ci` workflow; it
  runs on push, pull request, and manual dispatch only.

## [0.12.0] — 2026-11-11

### Changed

- **Synced the upstream base to pi v1.5.2** (coding-agent 1.5.2, durable 1.5.2,
  ai 1.5.2). The upstream change that reaches this fork most directly: a session
  whose original folder no longer exists now offers `Continue`, `Fork`, or
  `Cancel` instead of only continuing. `Continue` runs the session in the current
  directory without storing the choice; `Fork` is refused here (see Fixed) and
  leaves the current session untouched.
- **The coding-agent package now declares its chord dependencies at the v2
  subpaths** (`@earendil-works/chord/context`, `@earendil-works/chord/json`), and
  `@earendil-works/pi-durable` and `@earendil-works/chord` are pinned exactly at
  `1.5.2`. The generated install-lock is regenerated to match.
- **The release archive no longer pins the dead `@earendil-works/chord@1.1.0`
  entry.** It was unreachable from the bundle but could make a mirror-default
  install fail; the archive manifest now lists only the three public runtime
  dependencies.

### Fixed

- **The thinking panel no longer shows twice.** While the activity panel is
  enabled it is the only thinking view: the transcript's collapsed one-line
  "Thinking..." placeholder is suppressed, so a run shows the panel's rows and
  nothing else, and no placeholder is left in history after the turn settles.
  `/activity off` and session shutdown restore the stock placeholder. With
  `hideThinkingBlock` off, the transcript's expanded thinking block is unaffected.
- **Forks and cross-store session switches are refused before the live session
  is torn down.** Upstream tears the current session down first and lets the
  runtime factory refuse afterwards, which killed the process for `/fork` and
  left the TUI bound to a dead session for extension switches. The new guard
  cancels at `session_before_fork` / `session_before_switch` and reports
  "fork is not supported yet (planned) — staying in the current session"; picking
  `Fork` in the missing-folder prompt behaves the same way and keeps the open
  session usable.

## [0.11.0] — 2026-11-03

### Changed

- **Synced the upstream base to pi v1.5.0** (coding-agent 1.5.0, durable 1.5.0,
  ai 1.5.0). Highlights from upstream: tool argument validation moved from
  TypeBox to `pi-schema`, so plain JSON Schema tools (including MCP tools) now
  get the same coercion TypeBox tools had, while TypeBox-only features
  (`Type.Refine()`, `Type.BigInt()`, codecs, custom formats) no longer apply
  to tool arguments and validation failures list pi-schema's messages;
  GPT-6.1 Terra is available through OpenAI, Azure OpenAI Responses, and
  Codex; the built-in model catalog moved to the models.dev v2 pipeline, so
  realtime and image-only models are no longer offered as chat models;
  extension packages can show their changelog on the next fresh launch after
  an update, condensed by the `collapseChangelog` setting; streaming renders
  faster — large tool calls are parsed incrementally and code-heavy answers
  and tool rows reuse highlighting and rendered Markdown; `pi.exec()` gained
  a `maxBuffer` option and a `truncated` result field; and `undici` was
  updated to 8.12.3 for security advisories.
- **The durable-tui event adapter was rebuilt on conversation-view snapshot
  diffing.** Upstream durable 1.5.0 removed the event stream layer
  (`watchEvents` and its AgentEvent types, spec §9.4): renderers watch state
  via `Conversation.watch()`. The pi-agent-core AgentEvents the stable
  session pipeline consumes are now re-derived by diffing successive
  ConversationView snapshots — transcript entry appends become
  message_start/message_end, `pi.live.generation.message` becomes the
  streamed message_start/message_update partials, `pi.live.tools` slots
  become tool_execution_start/update/end, and runs frame as
  agent_start/agent_end. A recovered run is adopted into the first snapshot
  so abort/settle keep working, and it reports `agent_start` immediately.
- **Turn boundaries are now inferred.** Upstream emits no explicit turn
  events, so the adapter closes a turn at assistant/user transcript
  boundaries instead of a dedicated turn marker.
- **Entries persisted while the agent is idle no longer emit `message_end`
  to the TUI event surface.** Persistence is unaffected — only what live
  event listeners see changes.

### Fixed

- **Zhipu/Z.ai usage-limit errors (code `1308`) are no longer retried
  automatically.** They were treated as transient HTTP 429 errors, causing
  retries that cannot succeed until the usage cap resets.
- **`tool_search` (and codemode `searchTools()`) now matches Chinese,
  Japanese, Thai, and other non-ASCII queries.** The tokenizer kept only
  ASCII letters and digits, so such queries found nothing; words in any
  script now match, and space-less text such as `搜索记录` is split into
  words.
- **Sonnet 5.5 keeps Anthropic's official 0.2 cache-read price** in the
  models.dev v2 catalog pipeline, where models.dev lists 0.1 — the fork's
  earlier price override is ported into the catalog's Anthropic provider map
  step.
- The subagent extension's tool parameter schema imports `Type` from
  `typebox` directly, since pi-ai 1.5.0 no longer re-exports TypeBox; a
  TypeBox schema is plain JSON Schema, which durable 1.5's `defineTool`
  takes.

## [0.10.0] — 2026-10-30

### Changed

- **Synced the upstream base to pi v1.4.0** (coding-agent 1.4.0, durable 1.4.0,
  ai 1.4.0). The fork's own catalog-drift fixes are retired in favor of the
  upstream ones: Xiaomi providers now default to `mimo-v2.6-pro` and
  `github-copilot` defaults to `gpt-6.1-sol` (upstream's pick after gpt-5.4
  left the catalog; the fork's interim `gpt-5.6-luna` default is gone).
  Model-catalog fixtures follow the upstream 1.4.0 catalog.
- **Upstream durable 1.4.0 migrates the SQLite conversation store to schema
  version 2 on first open.** The migration is automatic and one-way: after a
  session store has been opened by this release, pi-durable-tui 0.9.x and
  earlier cannot open it. The fork's session directory locks are file locks
  and are unaffected.

### Fixed

- **The release archive boots again: `activity-panel.js` was missing from
  `bundle/`.** The durable-tui entry loads the panel as a jiti extension
  resolved next to itself; the bundle script only emitted the other two
  siblings (sessions-extension, extensions-manager), so every released
  archive since 0.7.0 crashed at startup with "cannot locate the bundled
  extension ./activity-panel.{ts,js}" (source runs were unaffected — the
  `.ts` sibling probe hit first). The bundle script now emits all three, and
  a comment ties its list to the `resolveSiblingExtension()` calls in
  durable-tui/main.ts.
- The tui package's CJK punctuation now renders bold/italic correctly
  (upstream added `marked-cjk-friendly`, #3353).

### Changed (from the accumulated [Unreleased])

- **The repo root README is now the project's own.** The fork's readme moved
  from `README-FORK.md` to `README.md` (upstream pi's README is preserved
  verbatim at `README-UPSTREAM.md`), `README-FORK.md` is removed, and the
  release bundle ships the new root README. The flag table now matches the
  shipped launcher — `--with-extensions` never parsed (it exits with
  "unknown argument"); the clean-base switch is `--no-extensions`, which
  applies the saved `/extensions` selection — and the stale
  `deepseek/deepseek-flash` fallback note is gone.

## [0.7.1] — 2026-10-13

### Fixed

- **Release archive shipped no runtime assets.** The archive copied only
  `dist/bundle`, but the bundled-node layout resolves builtin themes under
  `<install>/dist/modes/interactive/theme/` (`getThemesDir`), so opening the
  settings/theme selector crashed with ENOENT on `dark.json`. The build now
  also ships the theme JSONs, the bundled interactive asset, the HTML export
  templates (used by `/export`), and the docs/examples referenced from the
  system prompt — copied from `src/` so `--skip-build` builds work too.
- **Codemode wasm missing from the archive.** `getQuickJSWasmPath` resolves
  `quickjs-wasi/quickjs.wasm` from `node_modules` at runtime, but the archive's
  pinned dependencies did not include the package, so the first codemode call
  would fail resolution. `quickjs-wasi` is now pinned in the archive's
  `package.json`.

## [0.7.0] — 2026-10-09

> First packaged early-access build. The version is the fork's own line, not
> upstream pi's 1.x, and starts at 0.7.0 because upstream already uses the
> 0.6.x tags for unrelated 2025 releases — reusing v0.6.0 would make
> `git tag` ambiguous between the two histories.

### Added

- **Self-contained release archive.** `pi-durable-tui-<version>-<platform>.tar.gz`
  ships the esbuild bundle plus the three runtime packages the bundle keeps
  external, so a download unpacks, runs `npm install --omit=dev`, and starts.
  Selection of this shape (rather than a Bun single-file binary) is documented
  in `scripts/build-durable-tui-release.sh`.
- **`/extensions` startup selection.** First boot loads none of the global
  settings packages; the picker toggles them, persists the choice to
  `~/.pi/agent/durable-tui-extensions.json`, and appends newly checked paths to
  the live resource loader so additions apply without a restart.
- **`/sessions` picker and `/new`.** Session management on the durable store:
  newest-first listing with titles from the first prompt, the current session
  excluded, switch pre-validating the target's lock, and `--session <id>` direct
  attach.
- **Crash-proof session locks and directory-rename completion.** Interrupted
  unsafe tools report `interrupted` and generation continues on resume.

### Fixed

- **Sibling extension resolution under bundling.** The entry located
  `sessions-extension` / `extensions-manager` with `new URL("./x.ts",
  import.meta.url)`, which breaks once the entry is bundled to
  `durable-tui-runtime.js`. It now probes the `.ts` sibling first (source runs)
  and falls back to the emitted `.js` sibling (the release archive).

### Known limitations

See the "Not wired (by design, per the phasing)" section of the package README.
In short: `/fork` and `/tree` across stores, stable-JSONL `/resume`, images,
`/login`, prompt-template and `/skill:` expansion, and MCP exposure modes other
than `direct` are not implemented.

### Requirements

- **Node ≥ 24.** The durable conversation store is backed by `node:sqlite`,
  which Bun does not implement — this is why no standalone binary is published.
