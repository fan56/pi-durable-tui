# durable-tui (v0.13.0)

The stable interactive-mode TUI (`packages/coding-agent/src/modes/interactive/`,
unmodified) running on the durable backend (`@earendil-works/pi-durable`
Harness + SQLite root Conversation) through a production AgentSession facade.
Wayfinder tickets 006 (route B) and 009 (host-surface API); decision map in
`wayfinder/MAP.md` at the repo root. Local launcher: `pi-durable`.

## Run

```bash
cd <any working directory>
node --import <repo>/packages/coding-agent/src/experimental/source-resolver.ts \
  <repo>/packages/coding-agent/src/experimental/durable-tui/main.ts [flags]
```

Flags: `--continue|-c` (attach newest session for cwd) · `--session ID` ·
`--provider P --model M` · `--no-extensions|-ne` · `--with-extensions` ·
`-e PATH` (extra extension, repeatable) · `-p` / `--mode text|json` (print
模式) · `--list` (print recorded sessions) · `--version|-v` (print
`pi-durable-tui <version>` and exit) · `-h`. The local launcher
(`pi-durable-tui`) runs this entry.

**启动时的三种扩展模式**：默认加载 `~/.pi/agent/settings.json` 中全部扩展包，
减去 `/extensions` 保存的禁用清单（没保存过清单 = 全量加载，与原版 pi 一致）；
`--no-extensions` 不加载任何 settings 扩展包、也不读清单；`--with-extensions`
忽略禁用清单全量加载。

`/extensions` 维护禁用清单（schema 2，存 `~/.pi/agent/durable-tui-extensions.json`,
override path: `PI_DURABLE_EXT_CONFIG`）：勾掉的包下次启动不加载，重新开启的包
追加到运行中的资源加载器并 `/reload` 立即生效（npm 包同样支持，解析到
`~/.pi/agent/npm/node_modules/<name>` 下 `pi.extensions` 列出的路径）。旧 v1
允许清单只备份为 `.v1.bak`、不换算禁用项，按全量加载并打一行 stderr 提示。
禁用某个包不屏蔽其主题。

Credentials are shared with stable pi (`~/.pi/agent/auth.json`, stored wins
over env). Sessions live under
`~/.pi/agent/experimental/durable-tui-sessions/<cwd-hash>/`, one directory per
session (`session.sqlite` + `session.json` sidecar), locked by an atomic
`<session-dir>.lock` directory with an orphan-healing refresher (`lock.ts`,
self-contained mkdir lock — `proper-lockfile` is no longer used).
`~/.pi/agent` otherwise stays untouched.

## Layout

| file | role |
| --- | --- |
| `main.ts` | entry: arg parsing, theme init, `AgentSessionRuntime`, `InteractiveMode` (wraps it to run the fork update check) |
| `durable-agent-session.ts` | the facade: real `AgentSession` (in-memory SessionManager, engine never runs) + durable reroutes; closes the six host-surface gaps (ticket 009 resolution 6); attaches the carrier session file identity |
| `durable-runtime-seam.ts` | 扩展 API 到 durable 引擎的 `DurableRuntimeSeam` 契约（仅类型） |
| `headless-session.ts` | the externally-driven headless session contract: the single typed place reaching AgentSession private seams (ticket 009 resolution 7) |
| `harness-setup.ts` | durable Harness wiring: coding registry, execution envs, model/settings resolution (moved from the removed upstream experimental durable dir) |
| `event-adapter.ts` | durable `AgentEvent` → pi-agent-core `AgentEvent`; folds streamed deltas, buffers tool output, normalizes string user content, drops positional system messages |
| `tool-bridge.ts` | v0.2: mirrors ACTIVE stable extension tools into the durable registry (same-name reinstall) and forwards durable tool calls as stable `tool_call` events — this is what makes stable's built-in MCP integration run unmodified |
| `transcript-rebuild.ts` | durable active entries → `SessionManager` entry chain, so `--continue` renders history |
| `session-location.ts` | session directories + locks under the isolated p1 root |
| `lock.ts` | self-contained `<session-dir>.lock` directory lock with an orphan-healing refresher (replaces `proper-lockfile`) |
| `session-meta.ts` | `session.json` sidecars: identity, `/name` persistence, `--list` |
| `session-guard.ts` | cancels unsupported session switches / forks / tree navigation before the runtime tears the live session down |
| `sessions-extension.ts` | v0.4: the `/sessions` picker — lists sidecars, excludes the current session, pre-validates the target's lock, switches through a carrier path the runtime factory resolves |
| `extensions-manager.ts` | v0.5: the `/extensions` picker — toggle-and-save the startup extension set; appends new picks to the live loader and reloads (installed npm packages resolve to their managed directory) |
| `activity-panel.ts` | v0.7: the activity panel — one viewport above the editor alternating live model thinking (🧠) and live tool output (🔧 + elapsed), auto-hiding on settle; ships always-on with the entry |
| `extension-picker.ts` | v0.5: selection persistence + global-package discovery shared by boot and `/extensions`; `resolveExtensionBootPlan` decides upstream discovery vs. explicit enabled paths |
| `prompt.ts` | durable prompt extension: system prompt sections and context files (moved from the removed upstream experimental durable dir) |
| `prompt-parity.ts` | 提示词对齐纯函数：`/skill:name` 与模板展开、`before_agent_start` 调用 |
| `context-events.ts` | 请求期 `context` / `context_with_system` 事件的分发扩展 |
| `subagent.ts` | durable subagent tool (task-owned child conversation) (moved from the removed upstream experimental durable dir) |
| `print-mode-entry.ts` | print 模式参数解析与 `runPrintMode` 入口 |
| `update-check.ts` | fork update check against `@aiwayds/pi-durable-tui` on npm (24h throttle, cache in the agent dir, silent failures) |

Tests: `packages/coding-agent/test/durable-tui-*.test.ts` (vitest).
Typecheck: 仓库根 `npx tsc --noEmit`。

## durable 记录 kind

- `tui.custom-entry`：data `{ customType, data? }`；只用于显示/状态，不进模型上下文（`pi.appendEntry`）。
- `tui.custom-message`：data `{ customType, display }` 加 `model` 里的用户消息；`display: false` 时界面不显示（隐藏上下文消息），模型仍可见。

## Verified (2026-10-08, real model)

Core loop (streaming/tools/abort), `--continue` transcript rebuild,
`--list`, manual `/compact` (summary entry + tokensBefore + Already/Nothing
refusals), steering mid-run, `/model` switch (takes effect next request),
kill-and-resume (interrupted unsafe tools report `interrupted`, generation
continues), subagent tool (task-owned child conversation), and
**pi-powerline-footer fully green** as the v0.1 acceptance sample (footer
segments, cwd-border editor, last-request widget, thinking-level segment).

v0.4: **session management** — `/new` (runtime factory creates a fresh durable
session), `/sessions` picker (newest first, titles from the first prompt,
current session excluded via a process-env channel — jiti gives extensions
their own module instances, so module state is invisible to them; switch
pre-validates the target before the runtime tears the live session down, a
rule borrowed from dsh-tui-pi), `--session <id>` direct attach, and `/resume`
over stable JSONL refused with a clear error.

v0.2: **stable MCP reuse end-to-end** — hand-written stdio MCP server
(echo/add) via `.pi/mcp.json` (`"exposure": "direct"`), model calls
`mcp__echo-test__add(17,26)` → `43` through the bridge; `/mcp` management
panel (server status); footer and MCP co-exist; extension commands dispatch
from the facade prompt path.

## Not wired（按当前阶段的设计）

`/fork` 与 `/tree`（durable 无会话内分支树，用 `/sessions` + `/new` 代替）；
`/import`；普通 JSONL 会话的 `/resume`（明确拒绝，用 `/sessions`）；rpc 模式；
`before_agent_start` 的 `systemPrompt` 覆盖（不应用，提示用户）。已知差异见仓库根
`README.md` 的「已知差异」小节。
