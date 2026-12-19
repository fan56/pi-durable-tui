# durable-tui (v0.16.0)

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
`-e PATH` (extra extension, repeatable) · `--system-prompt TEXT` (replace the
SYSTEM.md-derived prompt; effective in interactive, print, and RPC modes) ·
`--append-system-prompt TEXT` (append paragraphs after APPEND_SYSTEM.md,
repeatable) · `-p` / `--mode text|json` (print
模式) · `--mode rpc` (upstream RPC mode on the durable session; wins over
`-p` like upstream) · `--list` (print recorded sessions) · `--version|-v`
(print `pi-durable-tui <version>` and exit) · `-h`. The local launcher
(`pi-durable-tui`) runs this entry.

**启动时的三种扩展模式**：默认加载 `~/.pi/agent/settings.json` 中全部扩展包，
减去 `/extensions` 保存的禁用清单（没保存过清单 = 全量加载，与原版 pi 一致）；
`--no-extensions` 不加载任何 settings 扩展包、也不读清单；`--with-extensions`
忽略禁用清单全量加载。

**内置扩展**：门面始终把内置 MCP 扩展经 `extensionFactories` 传入（与上游
main.ts 的传法一致），因此配置了 `mcp.json` 后无需 `-e` 即可获得 MCP 工具；
settings 里的 `-builtin:mcp` 在上游发现开启时（默认与 `--with-extensions`）
照常禁用它。禁用清单只管理 settings 扩展包，内置扩展不在其管理范围内：
清单勾掉的包走 filtered boot（上游 `noExtensions` + 显式路径），此时内置
MCP 改经 CLI 路径（即上游 `-e builtin:mcp` 的通道）保持加载；用户显式
`--no-extensions` 遵循上游语义，内置扩展一律不加载。filtered boot 子模式下
是否携带内置 MCP 按每个会话自己的目录与当时的 settings 现算（上游发现同一套
`-builtin:mcp` 检查，逐会话重读），因此切换会话与交互 `/reload` 后都会重算；
注意 `/extensions` 命令触发的 reload 不重算该门控。其余内置扩展
（`codemode`、`tool-search`、`llama.cpp`）未被 durable 桥接，不传入：
`-e builtin:<name>` 引用它们会报 unknown built-in extension。

**MCP pending 命名空间同步**（票 020 A-WP5b）：fork 自有的非 builtin inline
factory（`pending-namespaces.ts`，非用户扩展，经同一 `extensionFactories`
通道传入）把 stable 运行时 pending 表里的 MCP 命名空间同步给工具桥，桥以
`pending: true` 声明到 durable 的 `namespaces`。效果与上游一致：服务器还在
连接时，codemode 脚本就能调用该命名空间的 `<ns>__<tool>`，调用会等待，工具
到达后（桥再次同步）执行。与上游的两处差异（读码核实）：

- durable 对 pending 命名空间的脚本调用最多等 60 秒（durable
  `harness/tool.ts` 的 `PENDING_TOOL_WAIT_MS`），上游没有这个统一上限；连接
  失败时 `ready` settle 即解除 `pending`（factory 的续延推新快照触发桥
  sync），停等的调用立即报 unavailable，一般等不满 60 秒（60 秒保留为兜底）。
- 上游把 `ready` reject 的原因（连接错误、需要 `/mcp login`）带给脚本调用；
  durable 只回通用 unavailable 文案，原因文本丢失。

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
self-contained mkdir lock — `proper-lockfile` is no longer used). `/quit`
releases the lock synchronously on dispose; the `/sessions` precheck only
treats a lock refreshed within the orphan threshold as active, and older
orphan locks are healed when the factory acquires the lock.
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
| `tool-bridge.ts` | v0.2: mirrors ACTIVE stable extension tools into the durable registry (same-name reinstall) and forwards durable tool calls as stable `tool_call` events — this is what makes stable's built-in MCP integration run unmodified. Exposure mapping (ticket 020 `exposure-mapping.ts`): `model-only` → `callers: ["model"]`，`codemode` → `callers: ["tools"]` + namespace，`deferred` → `deferred: true` + namespace（命名空间按 D-5a：description 缺省补空串、aliases 丢弃）——前三者精确、无提示；发现工具（durable `codemode` / `tool_search`，门面已装，经 `discoveryToolsAvailable` 传入）不可用时 codemode / deferred 回退为 direct 降级镜像并打一条 stderr 提示——该降级路径在生产不可达：门面恒传 `discoveryToolsAvailable: true`，发现工具安装失败会让会话创建失败并报错，不会静默降级；`hidden` 不镜像 |
| `transcript-rebuild.ts` | durable active entries → `SessionManager` entry chain, so `--continue` renders history |
| `session-location.ts` | session directories + locks under the isolated p1 root |
| `lock.ts` | self-contained `<session-dir>.lock` directory lock with an orphan-healing refresher (replaces `proper-lockfile`) |
| `session-meta.ts` | `session.json` sidecars: identity, `/name` persistence, `--list` |
| `session-guard.ts` | gates session switches / forks / tree navigation before teardown: passes carrier paths through, pre-flights stock JSONL `/resume`/`/import` targets (confirm once on first import), registers a one-shot switch token, and rejects `/tree` while a run or compaction is in progress (the guard reads durable's own run state, not the branch-summary controller `navigateTree` creates) |
| `sessions-extension.ts` | v0.4: the `/sessions` picker — lists durable sidecars, excludes the current session, pre-validates the target's lock, switches through a carrier path the runtime factory resolves |
| `session-switch-host.ts` | runtime factory for `/sessions`, `/resume`, `/import`, `/fork`, `/clone` and `/new`: resolves the switch branch from the one-shot token, reuses imported sessions by content hash, writes imports/forks into new directories, cleans `/import` copies, rolls back to the previous session on failure, and keeps `current` / `__durableTui.session` fresh |
| `session-import-types.ts` | contract types only: `ImportPlan`, `ForkPlan`, `PendingSwitch`, `DurableTuiSeam`, sidecar seed and facade additions |
| `session-import-mapping.ts` | stock session entry → durable import draft (message roles, branch summary, bash execution, custom entries, compaction, system), `context_edit` pre-application, `seedAgent` / `title` / `name` extraction |
| `session-import-plan.ts` | pure plan of one stock session import: active-segment selection (retained segment + post-compaction), mapping, skip counts, metadata |
| `session-import-hash.ts` | canonical content hash (idempotency key) for import plans |
| `session-import-write.ts` | writes an `ImportPlan` in one durable commit (entries first, trailing compaction marker last) and verifies the projection |
| `session-fork-plan.ts` | slices a parent's active entries by view index into a `ForkPlan` (rewrites `head` and `edits` targets; empty slice allowed) |
| `session-import-seam.ts` | one-shot switch tokens on `globalThis.__durableTui` and `/import` copy cleanup with its guards |
| `session-import-wiring.ts` | binds the mapping / plan / fork helpers into the switch host's `planImport` and `planFork` collaborators |
| `extensions-manager.ts` | v0.5: the `/extensions` picker — toggle-and-save the startup extension set; appends new picks to the live loader and reloads (installed npm packages resolve to their managed directory) |
| `activity-panel.ts` | v0.7: the activity panel — one viewport above the editor alternating live model thinking (🧠) and live tool output (🔧 + elapsed), auto-hiding on settle; ships always-on with the entry |
| `extension-picker.ts` | v0.5: selection persistence + global-package discovery shared by boot and `/extensions`; `resolveExtensionBootPlan` decides upstream discovery vs. explicit enabled paths |
| `prompt.ts` | durable prompt extension: system prompt sections and context files (moved from the removed upstream experimental durable dir) |
| `pending-namespaces.ts` | 票 020 A-WP5b：fork 自有的非 builtin inline factory（经 `extensionFactories` 传入，`<inline:durable-pending-namespaces>`），在 stable 运行时内读 `pi.getPendingNamespaces()`（pending 表唯一读取口，票 020 C-3），把 `{ name, description }` 快照（D-5a：description 缺省补空串）经共享 holder 推给工具桥；读表点为构造时与每次 `before_agent_start`，另给每个 pending 表项挂 `ready` 续延，工具到达或连接失败即时推新快照并触发桥 sync。无状态：`/reload` 重复构造只做快照替换，过期 runtime 的读表抛错被吞 |
| `bridge-prompt.ts` | 票 020 A2：包装 `pi-prompt` 的 `tools` 与 `rules` 两段，把桥接工具的 `promptSnippet` / `promptGuidelines` 带进系统提示。已知耦合：`wrapSection` 完全接管 `tools` / `rules` 两个 key，第三方扩展若也提供同名 section，其内容会被静默覆盖（票 020 §8 登记） |
| `prompt-parity.ts` | 提示词对齐纯函数：`/skill:name` 与模板展开、`before_agent_start` 调用 |
| `context-events.ts` | 请求期 `context` / `context_with_system` 事件的分发扩展 |
| `subagent.ts` | durable subagent tool (task-owned child conversation) (moved from the removed upstream experimental durable dir) |
| `print-mode-entry.ts` | print / rpc 模式参数解析与非交互入口（rpc 模式接管 stdout、拒绝 `@file`、进程退出前等待 durable 关闭） |
| `exposure-mapping.ts` | upstream `ToolExposure` → durable registration fields 的纯映射：`direct`/`model-only` 精确，`hidden` 排除，`codemode`/`deferred` 降级为 direct 镜像（降级提示只对这两类打；仅当 `discoveryToolsAvailable` 为 false，生产里门面恒传 true，该分支不可达） |
| `fatal-switch-teardown.ts` | 切换失败且回退也失败时的致命收尾：交互/print/RPC 三种入口打印恢复步骤（`--session <id>` 重新打开）并以非 0 退出码退出 |
| `update-check.ts` | fork update check against `@aiwayds/pi-durable-tui` on npm (24h throttle, cache in the agent dir, silent failures) |

Tests: `packages/coding-agent/test/durable-tui-*.test.ts` (vitest).
Typecheck: 仓库根 `npx tsc --noEmit`。

## durable 记录 kind

- `tui.custom-entry`：data `{ customType, data? }`；只用于显示/状态，不进模型上下文（`pi.appendEntry`）。
- `tui.custom-message`：data `{ customType, display }` 加 `model` 里的用户消息；`display: false` 时界面不显示（隐藏上下文消息），模型仍可见。

## 导入与分叉（/resume、/import、/fork、/clone）

durable 没有 JSONL 会话文件，导入/分叉统一为「一段历史 → 一个新的 durable 会话目录 → 切换过去」。所有预检与确认在 `session_before_switch` / `session_before_fork` 里、teardown 之前完成；工厂拿到一次性切换令牌后只做机械步骤，任何失败都会回退到切换前的会话并给出 warning 诊断。

### `/resume` — 导入普通 pi 会话

- `/resume` 仍用原版选择器（列出普通 JSONL 会话）；durable 会话用 `/sessions` 选。
- 选中普通会话后在 teardown 之前预检：文件不可读、缺少 `session` header、或活动段没有可导入内容时，提示 warning 并留在当前会话。源 cwd 不存在时交给原版 Continue / Fork / Cancel 提示；选 Continue 后按生效 cwd 重跑流程。
- 幂等查找按**生效 cwd** 的 durable 会话根进行：源 header 的 cwd 存在时用它，否则用当前 cwd（按 `realpath(resolve(cwd))` 归一化）。该根下已有相同内容哈希的导入（`session.json.importedFrom.contentHash`）时，`/resume` 不再确认，直接切到已导入的那份；复用的 `locationId` 取目录名，不信任 sidecar 里的 `id`。
- 首次导入弹一次确认：`Import stock session` / `This is a stock pi session. Import a durable copy and switch to it? The original session file will not be modified.`。取消会提示 `durable-tui: import cancelled — staying in the current session` 并留在原会话；确认后按生效 cwd 新建 durable 会话目录、写入并校验计划、重建转录后切换。**本功能不改写源 JSONL 文件**；上游 `SessionManager.open` 打开旧版本或末行缺换行的会话文件时的既有迁移/补换行改写行为不变。
- 源文件内容变了（内容哈希不同）会重新确认并再导入一份新会话，不合并、不覆盖。成功后诊断：`Imported N messages into a durable session`（info）；有丢弃时追加 `Not imported: <reason> <count>, ...`（warning）。
- 没有 UI（`!ctx.hasUI`）时无法确认，取消切换并提示 warning。
- 导入会话就是普通 durable 会话，出现在 `/sessions` 与 `--list`。`title` = 路径上第一条有文本的用户消息（截 120 字），`name` = 最后一条 `session_info`，来源记录在 `session.json.importedFrom`（`sourceId`、`sourceCwd`、`sourceCreatedAt`、`contentHash`、`skipped`）。

### `/import <path.jsonl>`

- 原版命令先确认 `Import session` / `Replace current session with <path>?`，再把源文件复制到当前会话目录（重名加 `-1`、`-2`……），并在复制前发 `session_before_switch("resume", <副本路径>)`。
- 事件触发时上游副本尚不存在，守卫登记一次性 `import` 令牌，不再二次确认；工厂用上游已打开的 manager 重新计划，写入并切换到新 durable 会话。原版最终状态为 `Session imported from: <path>`。
- 切换成功后（失败回退时也）删除上游留下的副本，守卫：事件前目标不存在（`destinationExistedBefore === false`）、目标直接位于该 cwd 的原版默认会话目录之内；守卫在事件登记时冻结解析后的目标路径（`resolvedTargetPath`），默认目录路径按原版规则计算且不触发建目录副作用。清理失败只记日志。若进程在「复制之后、清理之前」崩溃，会残留一个副本，该副本会出现在 `/resume` 列表里。
- 源文件本来就在默认会话目录且同名（`sourceAlreadyStored`）时上游不复制；守卫把该已有路径按 `/resume` 目标处理（命中内容哈希则复用，否则弹导入确认），源文件保留。事件里拿不到源路径，所以这种情况下可能在上游确认之外再看到一次导入确认。
- 源文件不存在时上游在发事件前就抛 `SessionImportFileNotFoundError`。内容为空/缺 header 等情况在工厂里失败，回退到原会话并显示 warning。

### `/fork` 与 `/clone`

- `/fork` 使用原版用户消息选择器，数据来自当前 facade 的内存转录，因此只列**当前活动转录**里的用户消息（原文件里已被压缩掉的历史和其它分支不在列表里）；`/clone` 在当前叶子处分叉，叶子是元数据条目（模型切换、会话改名等）时沿内存父链回落到最近一条已映射的活动条目。
- `before` 要求所选条目是 `pi.user`，保留它之前的条目；`at` 保留到该条目（含）。切片按活动视图的数组下标（head 标记在前、其后是更早的保留条目），不按数值 id；`pi.compaction.head` 与 `edits[].target` 按位置重写到切片内。没有消息的空切片是合法空会话（等价 `/new` 加一条 `parent` 记录）。
- 切换宿主在父会话的当前 cwd 下新建 durable 目录，`session.json` 记录 `parent: { id, entryId, position }`，继承父会话 `title`（不继承 `name`），并用父会话**当前**的模型与思考档初始化新会话。父会话本身不变。
- 切换后原版 TUI 行为不变：`/fork` 回填所选消息文本并显示 `Forked to new session`，`/clone` 清空编辑器并显示 `Cloned to new session`。

### 导入映射与丢弃项

活动段对齐原版 `buildContextEntries`：有 compaction 时是「从 `firstKeptEntryId` 到最近一次 compaction 之前」的保留段 + compaction 之后的条目；`firstKeptEntryId` 悬挂时丢弃全部 compaction 之前的条目；没有 compaction 时是整条路径。

计入 `skipped`（也出现在 `Not imported:` 提示里）：

- `offBranch`：不在当前活动叶子路径上的条目。
- `preCompaction`：最近一次 compaction 之前、且不属于保留段的条目。
- `keptCompaction`：保留段里的旧 compaction 条目（fork 切片里非首条 compaction 也计这里）。
- `keptSystem`：保留段里的 `role: "system"` 消息（原版活动段同样排除）。
- `compactionDetails`：最近一次 compaction 的 `tokensBefore`、`details`、`usage`、`fromHook`、`systemMessage` 每项各计 1。
- `excludedBash`：`excludeFromContext: true` 的 `bashExecution` 消息。
- `orphanToolResult`：`toolCallId` 不在活动 assistant 工具调用里的 toolResult。
- `contextEditOmitted`：被 `replacement: null` 的 `context_edit` 丢弃的目标消息。
- `label`、`usage`：标签与用量记录（导入会话累计用量从 0 开始）。
- `unknownKind`：未知条目类型或形状；永不因未知类型中断。

映射与降级：

- `message`：user → `pi.user`；assistant → `pi.assistant`（一条消息一条条目，`stopReason` 原样保留，但 durable 投影不把 `aborted` / `error` / `deferred` 的 assistant 送进模型上下文）；toolResult → `pi.tool-result`（`data: { diagnostics: [] }`）；system → `pi.system`（`content` 为 null 变空串）；`bashExecution` → `pi.user`（套 `bashExecutionToText`）；`role: "custom"` → `tui.custom-message`。`custom` 条目 → `tui.custom-entry`；`custom_message` → `tui.custom-message`（不写 `echoToken`）；`branch_summary` → 套分支摘要前缀/后缀的 `pi.user`；最近一次 compaction → 单独的 `plan.compaction`，最后写入 `pi.compaction`（摘要包装串、`data: { reason: "manual" }`，`head` 解析到保留段第一条已写条目，否则后续段第一条，否则 `"self"`）。
- `model_change` / `thinking_level_change` 不写条目，进入 `seedAgent`：思考档取最后一条 `thinking_level_change`，缺省 `"off"`；模型取最后一条 `model_change` 与最后一条 assistant 消息的 provider/model 中靠后的那个。优先级：`seedAgent` > 启动 `--provider/--model` > 设置默认；模型不可用或思考档不受支持时回落默认并给 warning 诊断。
- `session_info` 不写条目，最后一条成为 `session.json.name`。
- `context_edit` 在写入前对活动段预应用（同一目标以活动段内最后一条为准；`replacement: null` 丢弃目标）。与原版差异：会改变 TUI 显示的原始消息内容，原版只改模型投影；`replacement` 替换对 `bashExecution` / `branch_summary` 目标不生效（它们映射为普通用户消息后按原角色无法替换，`replacement: null` 仍会丢弃目标）。
- header 不写条目，只记录 `importedFrom`；导入会话归属**生效 cwd**，不是源 cwd。
- 时间戳：durable 条目没有逐条时间；转录重建给每个导入条目同一个导入时刻，`createdAt` 也是导入时刻（源文件里的时间丢失）。
- 不导入：compaction 之前的历史、累计用量、扩展会话文档（`store()/load()`）与任务；fork 同样不带这些，也不带分叉点当时的模型与思考档。
- 显示差异：`branch_summary` 与 `bashExecution` 显示为普通用户消息，没有原版的摘要通知行或命令块样式。
- 幂等键是计划内容的规范哈希（源 session id、seed agent、写入条目、保留段计数、compaction），不含源文件字节：换行修复、迁移改写、被丢弃的分支都不改变哈希，只有活动段内容变化才改变。

### 已知差异与瑕疵

- 分叉点当时的模型与思考档不保留，新会话取父会话当前值。
- 工厂失败回退时，先显示回退的 warning 诊断，上游随后仍会显示成功文案（`Forked to new session`、`Cloned to new session`、`Resumed session`、`Session imported from: <path>`）。
- `/tree` 是近似实现：在选中条目处 fork 出新 durable 会话并切换（上游是会话内移动叶子）。上游 `/tree` 行为里选中 user 消息会把消息移出上下文并预填编辑器；custom 消息上游同样移出并预填其内容，近似实现保持 `at`（消息留在新会话上下文里、不预填）——`runtime.fork` 只接受 user 条目的 `before` 切割（core，不可改），干净地在 fork 层复刻需要改 fork host 的目标解析与预填来源，暂不做。上游的 `Summarize branch?` 选择在近似实现下不会生成分支摘要：导航被取消，`navigateTree` 在摘要请求发出之前就返回（不发模型请求、不动用户的 `branchSummary.skipPrompt` 设置），用户会看到成功提示但新会话没有分支摘要条目。
- `/resume` 与 `/sessions` 是两个选择器：前者是原版普通会话选择器（现可导入），后者列出 durable 会话。
- 诊断按「类型 + 文案」去重，同一进程里两次内容相同的导入提示，第二次不显示。
- `/import` 的 `session_before_switch` 事件拿不到源路径：副本清理的守卫以「事件前目标不存在 + 直接位于该 cwd 的原版默认会话目录内」为准（登记时冻结解析后的目标路径），`sourceAlreadyStored` 按 `/resume` 路径处理；副本清理只在切换成功或回退时执行。
- 空切片按票放行：`planFork` 允许空切片生成空 `ForkPlan`（等价 `/new` 加一条 `parent` 记录），不视为错误。
- 幂等查找按生效 cwd（源 header 的 cwd 存在时用它，否则当前 cwd）的 durable 会话根进行：源 cwd 存在时，同一源文件即使从另一个 cwd `/resume` 也会复用该根下的同一会话；只有源 cwd 不存在且从不同当前 cwd 继续导入时才会各得一个会话。
- `context_edit` 的替换内容对 `bashExecution` / `branch_summary` 目标不生效（`replacement: null` 仍会丢弃目标）。
- `/fork` 选择器只列当前活动转录里的用户消息；在保留段第一条用户消息之前分叉只能得到「摘要 + 空」；fork 不带扩展会话文档、任务、compaction 之前的历史与累计用量。
- `/resume` 源 cwd 不存在时选 Fork，上游生成的派生 JSONL 文件会按普通会话导入，该派生文件不清理。
- durable 自带的 `codemode`、`tool_search`、`builtin:mcp` 在第三方注册同名工具或同名扩展时不让出（上游的 replaceable 语义是同名后来者接管，fork 的安装顺序与同名 reinstall 语义相反：先装者占位），第三方同名注册不生效也不报错。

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

系统提示按上游三段组装（票 020 A2）：SYSTEM.md（preamble）、APPEND_SYSTEM.md
（addendum）与当前模型（model 段）都进入请求的 system 消息；`--system-prompt`
替换 SYSTEM.md 得到的部分、`--append-system-prompt` 追加段落，交互、print、
RPC 三种模式一致。经工具桥接入的扩展工具把 `promptSnippet` /
`promptGuidelines` 带进 tools 与 rules 段（bridge-prompt 扩展）；durable 自带
的 `codemode` 与 `tool_search` 默认不向模型声明，由 MCP 扩展按需激活，系统提示
里的 codemode 说明段只在 codemode 工具被提供给模型时渲染（discovery-prompt-gate）。

`before_agent_start` 的 `systemPrompt` 覆盖已接线（wayfinder 票 020 B-WP2b）：处理器返回的覆盖文本以请求期投影作用于本次 run 的每次模型请求，不写进转录；run 结束（含起跑前失败、abort）即清空。清空按 preparation 自己的 token 计：进行中排队（含竞速成排队）的输入只丢弃它自己安装的覆盖，不清流式 run 的活覆盖；该输入经 `agent_before_settle` 续跑链搭上仍活着的旧覆盖时，链上请求继续带旧覆盖（与稳定会话一次 run 覆盖其 steer/follow-up 轮一致），链 settle 后的下一个 run 用普通提示。进程重启后的续跑部分回到普通提示。

## Not wired（按当前阶段的设计）

已知差异见仓库根 `README.md` 的「已知差异」小节。
