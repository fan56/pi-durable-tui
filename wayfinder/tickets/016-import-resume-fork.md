# 016 — 第二档差距：普通会话的 /resume 与 /import、/fork（/tree 的近似）

日期：2026-12-19。状态：设计票（未开工）。基线：`main` = `b46de7e51`（含 `sync/upstream-v1.10.0`，VERSION 0.13.0），上游 earendil-works/pi v1.10.0。
本文所有行号均在上述树的源码上逐个读过；没有读到的写「未核实」。本文只含设计与排期，不含实现代码。

路径前缀（沿用 014）：

- fork/ = `packages/coding-agent/src/experimental/durable-tui/`
- core/ = `packages/coding-agent/src/core/`
- modes/ = `packages/coding-agent/src/modes/interactive/`
- durable/ = `packages/durable/src/`；spec = `packages/durable/docs/spec.md`

## 1. 背景与目标

目标：让这三条命令像原版 pi 一样工作（命令、提示文案、交互习惯一致），同时守住 R4（不改 `core/` 与 `packages/durable/`）。

### 1.1 原版行为（v1.10.0 实读）

| 命令 | 入口 | 流程与文案 | 出处 |
| --- | --- | --- | --- |
| `/fork` | `showUserMessageSelector()` | `session.getUserMessagesForForking()` 取全部用户消息（取不到文本的不列）；空则 `No messages to fork from`；`UserMessageSelectorComponent` 默认选中最后一条；选中后 `runtimeHost.fork(entryId)`（默认 `position: "before"`）；成功后 `editor.setText(result.selectedText)` 并 `Forked to new session` | modes/interactive-mode.ts:3518-3522、3365、5839-5875；core/agent-session.ts:4402-4417 |
| `/clone` | `handleCloneCommand()` | 无叶子则 `Nothing to clone yet`；`runtimeHost.fork(leafId, { position: "at" })`；成功 `Cloned to new session` | modes/interactive-mode.ts:3523-3527、5877-5896 |
| `/tree` | `showTreeSelector()` | `sessionManager.getTree()`；空则 `No entries in session`；选中后问 `Summarize branch?`（No summary / Summarize / Summarize with custom prompt，可由 `branchSummarySkipPrompt` 跳过）；需要时先 abort 流式；`session.navigateTree(entryId, …)`；成功清屏重绘、回填编辑器、`Navigated to selected point`；被取消 `Navigation cancelled`；可在树里改标签（`appendLabelChange`） | modes/interactive-mode.ts:3528-3532、5898-6051；core/agent-session.ts:4215-4305 |
| `/resume` | `showSessionSelector()` | `SessionSelectorComponent` 列 `SessionManager.list(cwd, …)` 与 `listAll(…)`；选中走 `handleResumeSession(path)` → `runtimeHost.switchSession(path, …)`；成功 `Resumed session`；原会话 cwd 不存在时问 continue / fork / cancel | modes/interactive-mode.ts:3585-3589、3366、6053-6092、6094-6130、6133-6151 |
| `/import <path.jsonl>` | `handleImportCommand()` | 无参数 `Usage: /import <path.jsonl>`；确认框 `Import session` / `Replace current session with <path>?`；拒绝 `Import cancelled`；`runtimeHost.importFromJsonl(path)`；成功 `Session imported from: <path>` | modes/interactive-mode.ts:6931-6976 |

运行时（`AgentSessionRuntime`）：

- `switchSession(path)`：`emitBeforeSwitch("resume", path)` → `SessionManager.open` → `assertSessionCwdExists` → `teardownCurrent`（先 abort，再发 `session_shutdown`，再 `dispose`）→ 工厂 → `finishSessionReplacement`（TUI 经 `setRebindSession` 重绑）。core/agent-session-runtime.ts:152-167、186-197、215-247。
- `fork(entryId, {position})`：`emitBeforeFork` → `position: "at"` 取条目本身为叶子；`"before"` 要求条目是用户消息，叶子取 `parentId`，`selectedText` 取该条文本 → 持久会话走 `createBranchedSession(leafId)`（新文件、新会话 id、header `parentSession`）；非持久会话走内存分支 → 工厂，`sessionStartEvent.reason = "fork"`。core/agent-session-runtime.ts:169-184、285-374（内存分支 357-373）；core/session-manager.ts:1671-1721。
- `importFromJsonl(path)`：目标文件不存在抛 `SessionImportFileNotFoundError`；把源文件复制到稳定会话目录（已存在则加 `-1`、`-2` 后缀）；**复制之前**发 `session_before_switch(reason: "resume", targetSessionFile: <目标副本路径>)`；被取消则不写任何文件。core/agent-session-runtime.ts:383-442（注释 392-393 明确写着 durable-tui 在这里拒绝）。
- 工厂入参：`{ cwd, agentDir, sessionManager, sessionStartEvent?, projectTrustContext? }`。core/agent-session-runtime.ts:35-41。
- 工厂抛错的后果：`handleFatalRuntimeError` 显示错误后 `process.exit(1)`。modes/interactive-mode.ts:2358-2373。**任何在 teardown 之后才发生的失败都是进程退出**，这是本票全部流程设计的硬约束。

### 1.2 durable 下为什么做不到

| 命令 | 阻塞点 | 性质 |
| --- | --- | --- |
| `/resume`、`/import` | 目标是 JSONL 文件；durable 的转录只在 SQLite 里，经内存 `SessionManager` 重建。没有「把一段现成历史写进 durable 会话」的通道 | 缺导入器 |
| `/fork`、`/clone` | 原版 fork = 新会话文件 + 从文件路径截取；durable 没有会话文件，也没有会话内树 | 缺 fork 落地方式 |
| `/tree` | 原版树是会话内分支（`parentId` 链）；durable 的活动转录是线性的 | 无对应数据模型 |

## 2. 现状盘点（0.13.0，带出处）

| # | 事实 | 出处 |
| --- | --- | --- |
| 1 | `session_before_fork` 一律取消，提示 `fork is not supported yet (planned) — staying in the current session`。`/clone` 走同一事件，同样被取消 | fork/session-guard.ts:20-21、28-31 |
| 2 | `session_before_tree` 一律取消，提示用 `/sessions` 或 `/new` 分支 | fork/session-guard.ts:24-25、32-35 |
| 3 | `session_before_switch`：`reason !== "resume"` 或无目标文件直接放行；目标路径不是本 fork 的 carrier 则取消，提示 `that session is not a durable session — use /sessions to pick one`。`/import` 也命中这里（它的 `targetSessionFile` 是稳定会话目录里的目标副本路径） | fork/session-guard.ts:22-23、36-44；core/agent-session-runtime.ts:409-412 |
| 4 | 工厂：`reason === "resume"` 且 `getSessionFile()` 解析不出 durable id → 抛 `switching to non-durable sessions is not supported here — use /sessions to pick a durable session`；`reason === "fork"` → 抛 `cross-store fork is not supported yet (planned)`；其余按 `"new"` 建新目录。`createDurableTuiSession` 的入参只有 `cwd / continueSession / sessionId / model / noExtensions / extraExtensions`，**工厂拿到的 `sessionStartEvent` 只用来分支，没有传给新会话** | fork/main.ts:310-331；fork/durable-agent-session.ts:122-135 |
| 5 | 会话身份 = 目录 id（`<13位时间戳>-<uuid>`）+ carrier 路径 `<session-dir>/carrier.jsonl`（不落盘）；根会话的 durable conversation id 恒为 `1`；转录只进 `<session-dir>/session.sqlite` | fork/sessions-extension.ts:22、42-47；fork/durable-agent-session.ts:120、256-259；durable/types.ts:43 |
| 6 | 会话目录按 cwd 哈希分区：`<agentDir>/experimental/durable-tui-sessions/<sha256(cwd)前24位>/<id>/`；一个目录同一时刻只允许一个进程持有（`<dir>.lock`，mkdir 锁，孤儿 10 秒自愈，取锁最多重试 12 次 × 1 秒） | fork/session-location.ts:22-29、54-76、95-112；fork/lock.ts:16-17、44-72 |
| 7 | `/sessions` 切换机制：扩展列出 `session.json` sidecar（每个目录一行）→ 选定后预检（有 `session.sqlite`、未被其它进程锁）→ `ctx.switchSession(<dir>/carrier.jsonl)` → 工厂经 `durableIdFromCarrierPath` 解析出目录 id → `createDurableTuiSession({ sessionId })`。切换 = 关掉旧 facade、整个新建一个 facade（含 services、Harness） | fork/sessions-extension.ts:25-47、49-97；fork/main.ts:312-323 |
| 8 | facade 创建流程：`Harness.open` → `harness.root(context, { agent: { cwd } })` → 仅新目录时 `configure` 初始模型 → `snapshotEntries = root.context(context).entries` → `rebuildTranscript` → 内存 `SessionManager`（id = 目录 id，条目 id = durable 条目 id 的字符串，线性化父子）→ `root.watch(context)` → `harness.resume()`。facade 里对根会话句柄 `root` 的直接使用约 25 处（提交、abort、compact、configure、watch、seam） | fork/durable-agent-session.ts:193-209、217-227、239、256-262、718、1646-1664；`root.` 使用点见 395、638、701、832、970、986、1386-1393、1416-1437、1495-1528、1583、1651、1751、1808、1851、1924、1955、2016 |
| 9 | facade 的 `dispose` 覆盖是 `session.dispose(); void closeDurable()`——关闭不等待；`closeDurable` 顺序为 停 watch → 关 Harness → 清环境 → 释放目录锁 | fork/durable-agent-session.ts:1608-1611、1646-1661 |
| 10 | 转录重建映射：`pi.user` / `pi.assistant` / `pi.tool-result` → `message`；`pi.compaction` → `compaction`；`pi.reset`（带 handoff）→ `message`；`pi.system` 跳过；`tui.custom-entry` → `custom`；`tui.custom-message` → `custom_message` | fork/transcript-rebuild.ts:49-128、160-191 |
| 11 | `session.json` sidecar：`{ id, cwd, createdAt, updatedAt, name?, title? }`；`writeInitialMeta` 从不覆盖；`updateMeta` 只改 `name` / `title`；`listSessions` 每目录一行，按 `createdAt` 倒序 | fork/session-meta.ts:13-22、47-58、61-71、96-113 |
| 12 | durable 的 fork 原语：`Conversation.fork(at, { ownership }, context)`，要求 `at` 是父会话里一个具体可见条目，否则抛 `Entry <at> is not visible from conversation <id>`；子会话拥有父会话到 `at` 为止的条目，按文档策略复制会话文档（`asOf` / `current` / `initial`），任务不复制 | durable/harness/types.ts:1000；durable/harness/harness.ts:174-176、455-472；durable/session/forks.ts:36-38；spec:1083-1084、1803-1841 |
| 13 | `Harness` 公开 `root()`、`conversation(id)`、`createConversation()`；**没有公开的「列出全部会话」**（`usage()` 内部用 `storage.scanConversations`）；`Tx.scanConversations(query, limit, cursor)` 可在 commit 回调里调用 | durable/harness/harness.ts:383-393、414-429；durable/harness/types.ts:1038-1044；durable/session/transaction.ts:329-331 |
| 14 | `Tx.appendEntry(conversationId, draft)` 是公开写入：任意 `kind` 字符串，自增新 id，`head: "self"` 解析为新 id。`EntryDraft` = 条目记录去掉 `id / conversationId / byTaskId / head` 再加可选 `head` | durable/session/transaction.ts:428-464；durable/types.ts:499-502 |
| 15 | `pi.` 前缀的条目 kind「保留给 pi core」只是约定，不做校验；Harness 不按 kind 读输入条目，「上下文、压缩、运行记账只看 `model` 与提交记录」 | spec:7333-7339、3127-3129；durable/harness/submissions.ts:199-200 |
| 16 | harness 自己写转录的形状：`pi.user`（`model: [UserMessage]`，generation.ts:992）、`pi.assistant`（`model: [AssistantMessage]`，generation.ts:1339）、`pi.tool-result`（`model: [ToolResultMessage]`，`data: { diagnostics }`，tool.ts:1552）、`pi.compaction`（`model: [UserMessage]` 包着摘要、`head` 指向第一条保留条目、`data: { reason }`）、`pi.reset`（恒 `head: "self"`） | durable/entries.ts:15-34；durable/harness/generation.ts:992、1289、1339；durable/harness/tool.ts:1552 |
| 17 | `harness.resume()` 是会话库级别的（无会话参数）：`#tasks.resume()`。同一个 SQLite 里现在已经有子代理的任务归属会话（facade 注册了 `Subagent`） | durable/harness/harness.ts:309-312；fork/durable-agent-session.ts:192 |
| 18 | `AgentSession` 构造时 `sessionStartEvent` 缺省为 `{ reason: "startup" }` | core/agent-session.ts:569 |
| 19 | `__durableTui` 全局 seam 只在启动时设置一次，`session` 字段指向启动会话；切换会话后不更新（`/extensions` 在读它，是否受影响未核实） | fork/main.ts:283-286；fork/extensions-manager.ts:132 |
| 20 | 过期文案：`DurableTuiSession.throwingRuntimeFactory` 仍写「/new, /resume, /fork, and import are planned for v0.4」；main.ts 注释仍写三条路径「refuse with a clear error」 | fork/durable-agent-session.ts:145-146、1665-1667；fork/main.ts:294-297 |

未核实（读不到或没读）：facade 的内存 `SessionManager.inMemory(...)` 是否 `persist === false`（决定 `runtime.fork()` 走哪个分支；`isPersisted()` 返回 `this.persist`，core/session-manager.ts:1157-1159；按命名与 facade 只设 `sessionFile` 推断走内存分支 357-373）；`AgentSessionRuntimeDiagnostic` 的字段形状。

## 3. 约束与假设

**约束**

- R4：只加新文件；`core/` 与 `packages/durable/` 不动；durable 侧只经公开契约接入（本票用到的是 `Conversation.commit` + `Tx.appendEntry`、`Conversation.context(context, { at })`、`Conversation.fork`、`Harness.conversation`）。
- teardown 之后工厂失败 = 进程退出（§1.1）。因此：**能预检的都在 teardown 之前做；工厂里只做机械步骤；工厂失败要有回退。**
- 文档中文；本票之外不写文件；不跑 build/test/e2e。

**未确认假设（设计按推荐答案展开，落地前须确认）**

- U1（A 的交互）：`/resume` 选中普通会话后弹一次确认，再导入并切换。理由见 3.1.6。
- U2（B 的方向）：fork 落为「新目录 + 复用导入写入器」（B1），而不是「同目录多会话」（B2）。这是对上一轮评估结论的修正，理由见 3.2.1，**需用户拍板**。
- U3（A 的幂等）：同一源文件（内容哈希相同）重复 `/resume` 复用已导入的会话；源文件变了则导入为新会话，不合并。
- H1（沿用 014）：`UserInput` 里的图片能经 durable 上下文到达模型，未实跑。导入含图片的用户消息依赖它。

## 4. 设计

### 4.0 共同底座：三条命令共用的一条流水线

三条命令在 durable 下收敛为同一件事：**「一段历史 → 一个 durable 会话目录 → 切换过去」**。

```
源（JSONL 文件 / 已打开的 SessionManager / 父会话的活动条目）
  → 计划器 planImport(source) → ImportPlan（纯函数，无副作用，teardown 之前运行）
  → 写入器 writeImportPlan(conversation, plan, context)（单个 commit，全有或全无）
  → 往返校验（写入后的 context().messages 必须等于计划期望，否则废弃目标）
  → 工厂在新目录上建 facade（现有已验证路径）并切换
```

- `/resume`、`/import`：源是原版 JSONL。
- `/fork`、`/clone`：源是父会话在分叉点的活动条目（B1）。
- `/tree` 近似：等于 `/fork` 加自动切换。

**工厂失败回退（fail-soft）**：工厂对 `resume`（非 carrier）、`fork` 两个分支包一层 try/catch。失败时不抛给上游，而是重新挂回切换前的 durable 会话（`previousSessionFile` 是它的 carrier），并把错误放进返回值的 `diagnostics`（TUI 重绑时会显示运行诊断）。只有回退本身也失败才重新抛出。效果：导入或 fork 中途失败从「进程退出」降为「留在原会话 + 一条错误」。`toRuntimeResult` 现在写死 `diagnostics: []`（fork/main.ts:74），需改为可传入。

**`session_start` 透传**：`createDurableTuiSession` 增加 `sessionStartEvent` 选项并交给 `createAgentSessionFromServices`。现在无论 `/new`、`/sessions` 切换还是将来的 fork，扩展收到的 `session_start` 都是 `startup`（事实 #4、#18），与原版不一致；本票改动工厂时顺手补上。

**接线通道**：jiti 加载的扩展拿不到主模块的实例，只能经 `globalThis.__durableTui`（main.ts:283 的既有做法）。本票在该 seam 上增加一个 `forkHost` 对象，由 main.ts 在**每次**切换后更新为当前 facade 的方法（不依赖已过期的 `session` 字段）：

```ts
interface DurableTuiForkHost {
  /** 预检并生成分叉计划；任何失败都在这里抛出，此时尚未 teardown。 */
  planFork(entryId: string, position: "before" | "at"): Promise<ForkPlan>;
  /** 取当前会话内存转录里的一条（用于 /tree 近似的落点判定）。 */
  getTranscriptEntry(entryId: string): { type: string; role?: string; parentId: string | null } | undefined;
}
```

### 4.1 A. 导入器（服务 `/resume` 与 `/import`）

#### 4.1.1 输入输出契约

```ts
/** 导入源：二选一。路径形态给 /resume 的预检用；已打开形态给工厂（上游已替我们打开并解析）。 */
type ImportSource =
  | { kind: "file"; path: string }               // 稳定 JSONL 路径
  | { kind: "manager"; manager: SessionManager }; // 工厂收到的 options.sessionManager

type ImportPlan = {
  contentHash: string;            // 源文件字节的 sha256，幂等键
  source: { id: string; cwd: string; createdAt: string; modifiedAt: string };
  name?: string;                  // 源里最后一条 session_info
  title?: string;                 // 整条路径上第一条有文本的用户消息（截 120 字）
  /** 要写入的活动段：从最后一次 compaction 起（含该 compaction 条目）。 */
  entries: ImportEntry[];         // 已完成映射的 durable 条目草稿序列（顺序即写入顺序）
  seedAgent?: { model?: ModelRef; thinkingLevel?: string };  // 路径上最后一条 model_change / thinking_level_change
  skipped: Record<SkipReason, number>;   // 丢弃统计，逐类计数
};

type SkipReason = "offBranch" | "preCompaction" | "branchSummary" | "label" | "usage"
  | "orphanToolResult" | "compactionDetails" | "contextEditOmitted" | "unknownKind";

/** 返回导入目标目录 id；写入与校验失败一律抛出。 */
function executeImport(plan: ImportPlan, cwd: string, options: { reuseExistingId?: string }): Promise<string>;
```

`planImport` 是纯函数（只读源文件），可以在 teardown 之前运行；`writeImportPlan` 只依赖一个 `Conversation` 句柄。

#### 4.1.2 映射表（稳定 JSONL 条目 → durable 记录）

只导入**当前分支**（从叶子回到根的路径），不入分支的条目计入 `offBranch`。只写**活动段**（最后一次 compaction 及之后），更早的条目计入 `preCompaction`——durable 的转录重建本来也只读活动条目（facade 从 `context().entries` 重建，事实 #8），可见结果与原版 compact 后一致。

| JSONL 条目 | durable 落地 | 说明 |
| --- | --- | --- |
| header `session` | 不写条目；进 `session.json.importedFrom`（源 id、源 cwd、源创建时间、内容哈希） | `cwd` 字段不沿用：导入会话归属**生效 cwd**（见 4.1.4） |
| `message` · user | `tx.appendEntry(conv, { kind: "pi.user", model: [UserMessage] })` | 时间戳、图片块、`bashExecution` 等字段随消息原样；图片到模型未实跑（H1） |
| `message` · assistant（无工具调用） | `{ kind: "pi.assistant", model: [AssistantMessage] }` | `stopReason` 原样保留，含 `aborted`（与原版重建后的上下文一致） |
| `message` · assistant（含 `toolCalls`） | 同上，一条条目带整条消息 | 与 harness 自写形状一致（事实 #16） |
| `message` · toolResult | `{ kind: "pi.tool-result", model: [ToolResultMessage], data: { diagnostics: [] } }`，**每个 toolCallId 一条** | 稳定的一条 `ToolResultMessage` 可带并行结果；durable 是否一条只承载一个结果未核实（§7 F1）。是则拆开写 |
| toolResult 之前没有对应调用 | 丢弃，计 `orphanToolResult` | durable 规范本身也丢弃无调用的结果（spec:326） |
| `compaction` | `{ kind: "pi.compaction", head: <firstKeptEntryId 对应的新 durable id>, model: [{ role: "user", content: [{ type: "text", text: "<summary>…</summary>" }], timestamp }], data: { reason: "manual" } }` | 包装格式取 `unwrapCompactionSummary` 的逆（fork/transcript-rebuild.ts:27-28、41-46）；`tokensBefore / details / usage / fromHook / systemMessage` 无法承载，计 `compactionDetails`；`firstKeptEntryId` 不在已写序列里时，`head` 取其后第一条已写条目 |
| `branch_summary` | 丢弃，计 `branchSummary` | durable 没有会话内树 |
| `label` | 丢弃，计 `label` | 同上 |
| `usage` | 丢弃，计 `usage` | 用量记账由 durable 自己记，导入会话的累计用量从 0 开始 |
| `model_change`、`thinking_level_change` | 不写条目；最后一条进 `seedAgent`，新会话创建时 `configure` | durable 的 agent 是单一当前状态，没有逐条历史 |
| `session_info`（name） | 进 `session.json.name`（最后一条生效） | 不写条目 |
| `custom`（`customType`, `data`） | `{ kind: "tui.custom-entry", data: { customType, data } }` | `transcript-rebuild.ts:112-122` 的逆；014 §4.5 已定的记录形态 |
| `custom_message`（`customType`, `content`, `details`, `display`） | `{ kind: "tui.custom-message", data: { customType, display, details? }, model: [{ role: "user", content, timestamp }] }` | `transcript-rebuild.ts:98-110` 的逆；不写 `echoToken` |
| `context_edit`（`targetId`, `replacement`） | 写入前预应用：有值则替换目标消息的 content；`null` 则不写该目标条目，计 `contextEditOmitted` | 不使用 durable 的 `edits` 字段（其语义未核实） |
| `aborted` / 错误 | 没有独立条目类型：aborted 的 assistant 消息按上面 assistant 行处理；`errorMessage` 随消息保留 | |
| 未知 `type`、未来新增类型 | 丢弃，计 `unknownKind` | 永不因未知类型中断 |
| 损坏的行（JSON 解析失败） | 预检阶段直接判为不可导入，不创建任何东西 | 上游读取器对坏行的容忍度未核实（§7 F5） |

#### 4.1.3 告知用户、幂等、命名、切换、与 `/sessions` 的关系

- **告知**：导入成功后一条 `notify`（info）：`Imported N messages into a durable session`；有丢弃时追加（warning）`Not imported: 2 branch summaries, 3 labels, 5 usage records, 1 tool result without a call`。逐类计数同时存进 `session.json.importedFrom.skipped`。
- **幂等**（U3）：幂等键 = 源文件字节的 sha256。预检时扫描本 cwd 根下所有 sidecar 的 `importedFrom.contentHash`，命中则直接复用该目录，不再写。源文件变了（哈希不同）→ 导入为新会话，并提示 `Source changed since it was imported; imported as a new session`。永不覆盖、永不合并。
- **命名**：`title` = 整条路径上第一条有文本的用户消息；`name` = 源的 `session_info`；目录 id 仍按 `<13位时间戳>-<uuid>` 生成，`createdAt` = 导入时刻，源的创建时间记在 `importedFrom`。
- **导入后自动切换**：是。原版 `/resume` 与 `/import` 都是选中即切换。
- **与 `/sessions` 的关系**：导入会话就是普通 durable 会话，自动出现在 `/sessions` 与 `--list`，不需要改选择器。第一阶段不给标签加「imported」后缀。

#### 4.1.4 `/resume` 选中普通会话的交互（推荐，U1）

原版的 `/resume` 选择器在 durable 下**本来列出的就只有原版会话**（durable 会话不在稳定会话目录里；它们继续由 `/sessions` 负责）。选中后的推荐流程：

1. `session_before_switch` 处理器（teardown 之前）读目标文件，`planImport`。文件不存在、损坏、没有任何可导入内容 → `notify` 原因并 `{ cancel: true }`，用户留在当前会话。
2. 计划有效 → 弹一次确认：`This is a stock pi session. Import it into a durable session and switch to it?`。选否 → `{ cancel: true }`。
3. 选是 → 把计划存到 seam，**不取消**，让上游的 `switchSession` 继续；工厂看到非 carrier 目标，取出计划执行导入并切换。

**为什么加确认**：这是一次单向拷贝（之后在 durable 里的新回合不会写回 JSONL），且用户按的是「恢复」而不是「导入」。原版 `/import` 自己也有确认框。被否的备选：不确认、只事后提示——更接近原版的零摩擦，但把一次有副作用的拷贝藏在「恢复」后面。

**确认框在 `session_before_switch` 里能不能弹**未核实（§7 F3）。不能弹时退化为「直接导入 + 事后提示」。

**cwd**：导入会话落在**生效 cwd** 的根下。原版会话的 cwd 与当前不同时，沿用上游的 continue / fork / cancel 提示；`continue` 会带 `cwdOverride`，上游打开后的 `getCwd()` 就是当前 cwd，工厂按 `options.cwd` 落目录（现在工厂用的是启动时的 `cwd`，需改）。原会话 cwd 记在 `importedFrom.sourceCwd`。

#### 4.1.5 `/import` 的流程

`/import` 的确认框上游自带。它在 `session_before_switch` 时**源文件还不可读**（事件里只有目标副本路径，而副本在事件之后才复制，core/agent-session-runtime.ts:409-417），所以无法在 teardown 之前预检：

1. 处理器：目标是稳定会话目录下尚不存在的路径 → 只登记「待导入」，不取消。
2. 上游复制文件、打开、teardown、调工厂；工厂拿到 `options.sessionManager`（上游已解析好的源）→ `planImport({ kind: "manager" })` → 执行导入 → 切换。
3. 源文件不存在的情况上游在发事件之前就抛了（`SessionImportFileNotFoundError`），不到这里。
4. 导入失败 → 走 §4.0 的工厂回退：留在原会话 + 错误诊断。

这是一个明确的弱点：`/import` 的内容校验发生在 teardown 之后，靠回退兜底而不是靠预检。R4 下没有更早的钩子（`/import` 是上游内置文本命令，扩展命令覆盖不了）。

### 4.2 B. `/fork` 与 `/clone`

#### 4.2.1 方向选择（U2，需用户拍板）

| | B1 新目录 + 复用导入写入器（**推荐**） | B2 同目录多会话（durable 原生 fork） |
| --- | --- | --- |
| 做法 | 读父会话在分叉点的活动条目 → 生成计划 → 写进一个新目录 | `Conversation.fork(at, { ownership: { kind: "ownerless" } })`，同一 SQLite 里多一个会话 |
| `/sessions` 里的呈现 | 一行一个 fork，与原版一致；选择器不用改 | 需要把列表、carrier 路径、`--session`、环境变量、守卫全部扩成「目录 + 会话」定位符 |
| 两个终端同时开父与 fork | 可以（各自一个目录锁） | **不行**：一个目录同时只允许一个进程（事实 #6） |
| 打开 fork 时会不会带动父会话 | 不会（不同库） | `harness.resume()` 是库级别的（事实 #17）：打开任一会话会把库里所有会话的未完成工作一并恢复，可能产生用户看不见的后台运行。未实跑验证（§7 F4） |
| 保真度 | 模型上下文与可见转录一致；**不带**扩展的会话文档（`store()/load()`）、累计用量、compaction 之前的历史；模型与思考档取父会话**当前**值（不是分叉点当时的值） | 完全保真：条目、分叉点的 agent 配置、按策略复制会话文档 |
| facade 改动 | 无需参数化（新目录的根会话就是普通会话） | 约 25 处 `root.` 改为「当前会话」句柄，watch / 压缩 / 重建 / 基线全部参数化（014 §12 已指出该文件是单点） |
| 同目录重挂 | 不涉及 | 旧 facade 的关闭是不等待的（事实 #9），需让工厂等待旧 facade 完全关闭后再取锁、再开 SQLite |
| 依赖的前置事实 | F1（原样写入的条目行为一致）——A 反正也依赖它 | F4（库级恢复的范围、父会话有活动任务时能否 fork） |
| 工作量（估计） | A 之后约 0.5–1 天 | 约 2–3 天，且与 A 无共用 |

**推荐 B1 的理由**：(1) A 必须做的写入器正是跨库复制最贵的部分，上一轮「跨库更贵」的结论在这点上已不成立；(2) B2 有两个原版没有的限制——父子会话不能在两个终端同时打开、打开一个会牵动同库其它会话的恢复；(3) B2 要动 facade 的全部根会话假设，风险面最大。B1 的代价是保真度，而三项丢失里对用户最可能在意的是「分叉点的模型」——可接受的近似，登记为差异。

**B2 何时更合适**：F1 核实不通过（A 与 B1 都做不了），或用户明确要「fork 带走扩展状态与完整历史」且接受单终端限制。B2 的设计要点见 4.2.6，足以在选它时直接开工。

#### 4.2.2 B1 数据模型

- 每个 fork 是一个独立的会话目录，布局与普通会话完全相同（`session.sqlite` + `session.json` + carrier 约定）。
- `session.json` 新增可选字段 `parent?: { id: string; entryId: string; position: "before" | "at" }`（父目录 id、分叉点条目 id、方式）。旧 sidecar 没有该字段，读取方按「非 fork」处理。
- `title` 继承父会话的 `title`；`name` 不继承（原版 fork 是否带 `session_info` 未核实）。
- 新会话创建时 `configure(seedAgent)`：取父会话当前解析出的模型与思考档（`root.agent(context)`）。

#### 4.2.3 时机与切换流程

分叉点的翻译在 `session_before_fork` 处理器里完成（teardown 之前，父 facade 还活着）：

| 上游给的 | durable 分叉点 |
| --- | --- |
| `position: "at"`, `entryId` | 父会话活动条目中 id ≤ `entryId` 的全部 |
| `position: "before"`, `entryId`（用户消息） | id ≤ `selectedEntry.parentId` 的全部（`parentId` 是内存转录里上一条已映射条目，其 id 就是 durable 条目 id，事实 #8） |
| `position: "before"` 且 `parentId === null`（第一条用户消息之前） | 空会话：等价 `/new` 加一条 `parent` 记录（对齐上游 agent-session-runtime.ts:319-333、359-360） |

1. TUI：`/fork` 选择器与 `/clone` 完全用上游的，文案不变（`Forked to new session` / `Cloned to new session` / `No messages to fork from` / `Nothing to clone yet`）。
2. 处理器：`forkHost.planFork(entryId, position)` → 读父会话 `context(context).entries` → 截取 → `planFork(...)`。条目不存在、会话正在压缩 → `notify` 并 `{ cancel: true }`。
3. 不取消；把计划存到 seam。上游 teardown（流式中的回合先 abort 并落盘，与原版一致）→ 工厂 `reason === "fork"`。
4. 工厂：取计划 → `createDurableTuiSession({ cwd, importPlan, seedAgent, sessionStartEvent, parent })`（新目录）→ 失败走 §4.0 回退。
5. TUI 重绑后 `editor.setText(selectedText)`、`Forked to new session`——上游代码，无需改动。

`/fork` 在流式进行中：上游允许，teardown 会先 abort。durable 下读取分叉点发生在 abort 之前，只读已提交条目，不受影响。

#### 4.2.4 B1 与原版的差异（登记）

1. 不带扩展的会话文档；扩展若把状态存在 `store()/load()` 里，fork 从空开始。
2. 不带 compaction 之前的历史与累计用量。
3. 模型与思考档取父会话当前值，而非分叉点当时的值。
4. 没有回溯到「被放弃分支」的会话内导航——那是 `/tree` 的事（见 4.3）。

#### 4.2.5 facade 需要的新增点（B1 与 A 共用）

`createDurableTuiSession` 的选项与返回值：

| 新增 | 用途 | 落点 |
| --- | --- | --- |
| 选项 `importPlan?: ImportPlan` | 在快照与转录重建**之前**写入计划（现 facade/durable-agent-session.ts:239 之前），之后的基线、重建、标题锁全部沿用现有逻辑 | facade |
| 选项 `seedAgent?: { model?; thinkingLevel? }` | 新目录的初始 `configure` 用它覆盖默认初始模型（现 217-227） | facade |
| 选项 `sessionStartEvent?` | 透传给 `createAgentSessionFromServices` | facade |
| `close(): Promise<void>` 返回在途关闭的 promise | 幂等且可等待完成（现在重复调用立即返回，等待方等不到）；工厂切换前先等旧 facade 关完，避免两个 Harness 短暂同时开同一个 SQLite | facade |
| 返回 `conversationId: number` | 当前绑定的会话 id（B1 恒为 1；为 B2 留口） | facade |
| `forkHost` 挂到 `__durableTui` 并在每次切换后更新 | 见 §4.0 | main.ts |

压缩与 watch：B1 下切换就是「关一个 facade、开一个 facade」，压缩任务随旧 Harness 关闭而终止、watch 随之停止，新 facade 的基线取自新目录的快照——全部是现有 `/sessions` 切换路径已有的行为，不需要新的处理。

#### 4.2.6 B2 设计要点（备选，供选择时直接开工）

- **数据模型**：目录内多会话。`session.json` 新增可选 `conversations: [{ id, createdAt, updatedAt, name?, title?, parent?: { id, at } }]`；根会话（id `1`）的元数据继续用顶层字段，**0.13.0 及之前创建的目录不需要迁移**。
- **定位符**：会话身份从「目录 id」扩为「目录 id + 可选会话后缀」。carrier 路径对根会话保持 `<dir>/carrier.jsonl` 不变，非根会话用 `<dir>/c-<n>/carrier.jsonl`；`durableIdFromCarrierPath` 的替代解析器同时接受两种形态，`session-guard.ts`、main.ts 工厂、`selectTuiSessionById` 同步改。`--session` 与退出提示里的 `locationId` 同一语法。
- **facade 参数化**：`root` 句柄换成 `current`；参数化点是 事实 #8 列出的全部使用点，外加 `rebuildTranscript` 的会话 id 参数、`baselineThroughEntryId`、`setCurrentTuiSessionId`。
- **时机**：处理器里用活着的 Harness 执行 `current.fork(at, …)`，**所有 durable 侧错误都在 teardown 之前暴露**；工厂只负责重挂。
- **压缩与 watch**：切换会话 = 停 watch → 换句柄 → 重新取快照与基线 → 重开 watch；旧会话的手动压缩任务用 `Conversation.abort()` 收掉（现 facade/durable-agent-session.ts:1386-1393 已这么做）。
- **锁与并发**：同一目录两个进程仍然互斥（锁在目录上）。同进程内重挂必须先等旧 facade 关完（`close()` 可等待）。库里其它会话的未完成工作会被 `harness.resume()` 一并恢复——需要先核实（F4），且没有按会话限定恢复范围的公开 API。

### 4.3 C. `/tree` 的近似

**与原版的差异**：原版的树导航留在同一个会话文件里，产生会话内分支，可选对被放弃的分支做摘要，发 `session_before_tree` / `session_tree` 事件，支持标签；durable 没有会话内分支，「回到某个点继续」只能变成「从那个点分叉出一个新会话并切过去」。

**第一阶段（随 B 一起交付）**：保留现有守卫，只改提示文案，指向 `/fork`：`durable-tui: tree navigation is not supported here — use /fork to branch from a message (staying in the current session)`。

**第二阶段（可选，B 稳定后）**：在 `session_before_tree` 处理器里把导航翻译成 fork：

- 选中点是用户消息或 custom message → `position: "before"`（对齐原版「叶子移到父节点、文本回填编辑器」）；其它条目 → `position: "at"`。
- 处理器返回 `{ cancel: true }`，并在返回之后延迟触发 `ctx.switchSession(新目录的 carrier)`。原版「Summarize branch?」那一步无法去掉，用户选 `No summary` 即可（或设 `branchSummarySkipPrompt`）。
- 已知瑕疵：上游会在 `navigateTree` 返回 cancelled 后显示 `Navigation cancelled`，紧接着会话切换——状态行会先闪一条「已取消」。扩展随后补一条 `Forked at this point and switched`。
- 依赖 `ExtensionContext.switchSession` 在事件处理器里可用（core/extensions/types.ts:459；未在事件处理器里实跑，§7 F5）。

第二阶段不建议和第一阶段一起做：它把「树」和「会话列表」耦合在一起（每导航一次多一个会话），收益不如风险明确。

## 5. 拆分（工作包表）

通用验证命令（由验证角色执行，不在实现包内）：类型 `npx tsc --noEmit`（仓库根）；单测 `cd packages/coding-agent && npx vitest --run test/durable-tui-<name>.test.ts`。

| WP | 范围 | 文件所有权 | 依赖 | 完成的定义 | 可并行 |
| --- | --- | --- | --- | --- | --- |
| WP0 只读核实 | §7 的 F1–F5，只读代码，结论写回本票 §7 | 无（只读） | — | 每项有 file:line 或「需实跑」的明确结论；需要实跑的交验证角色单独立项 | 最先 |
| WP1 契约类型 | 新建 `session-import-types.ts`：`ImportSource` / `ImportPlan` / `ImportEntry` / `SkipReason` / `ForkPlan` / `DurableTuiForkHost`，只放类型与签名 | `session-import-types.ts`（新） | WP0 | `tsc --noEmit` 通过 | — |
| WP2 导入计划器 | `session-import-plan.ts`：`planImport(source)` 按 4.1.2 映射、活动段裁剪、`context_edit` 预应用、丢弃计数、内容哈希 | `session-import-plan.ts`（新）、`test/durable-tui-import-plan.test.ts`（新） | WP1 | 单测覆盖映射表每一行、`offBranch` / `preCompaction` 计数、`seedAgent` 提取、`title` / `name` 提取 | 与 WP3、WP4a、WP5 并行 |
| WP3 导入写入器 | `session-import-write.ts`：`writeImportPlan(conversation, plan, context)` 单 commit 写入；写后往返校验（`context().messages` 对比计划期望，不等则抛）；`planFork(entries, cutEntryId, position)` | `session-import-write.ts`（新）、`test/durable-tui-import-write.test.ts`（新） | WP1、WP0 的 F1 | 单测：写入后上下文等于期望；写入失败时零条目；`planFork` 的三种分叉点 | 与 WP2、WP4a、WP5 并行 |
| WP4a facade 接种选项 | `createDurableTuiSession` 新增 `importPlan` / `seedAgent` / `sessionStartEvent` 选项；在快照之前写计划；返回 `conversationId` | `durable-agent-session.ts`、`test/durable-tui-session-identity.test.ts` | WP1、WP3 | 三个选项各有单测；不带选项时行为与现在一致 | 与 WP2、WP3、WP5 并行 |
| WP4b facade 关闭可等待 | `close()` 返回在途 promise（幂等、可等待完成） | `durable-agent-session.ts`、`test/durable-tui-session-identity.test.ts` | WP4a | 单测：并发两次 `close()` 都在同一时刻完成；锁在返回前已释放 | WP4a 之后 |
| WP5 sidecar 新字段 | `TuiSessionMeta` 新增可选 `importedFrom` / `parent`；`updateMeta` 支持写入；`listSessions` 不变；`findImportedByHash(root, hash)` | `session-meta.ts`、`test/durable-tui-session-meta.test.ts`（新） | WP1 | 单测：旧 sidecar（无新字段）读写不变；哈希命中与未命中 | 与 WP2、WP3、WP4a 并行 |
| WP6 `/resume` 与 `/import` 接线 | `session-guard.ts`：非 carrier 的 `resume` 目标改为「预检 → 确认 → 登记」（4.1.4、4.1.5）；`main.ts`：工厂非 carrier 分支执行导入、按 `options.cwd` 落目录、失败回退；`session_start` 透传；更新过期注释 | `session-guard.ts`、`main.ts`、`test/durable-tui-session-guard.test.ts` | WP2、WP3、WP4a、WP4b、WP5 | 单测：选中普通会话→确认→导入→切换；取消→留在原会话；损坏文件→取消并提示；同文件重复导入→复用；工厂失败→回退到原会话并带诊断 | WP4b 之后 |
| WP7 `/fork` 与 `/clone` 接线、`/tree` 文案 | `session-guard.ts`：`session_before_fork` 改为经 `forkHost.planFork` 生成分叉计划；`session_before_tree` 文案指向 `/fork`；`main.ts`：`reason === "fork"` 分支、`forkHost` 挂载与每次切换后更新 | `session-guard.ts`、`main.ts`、`test/durable-tui-session-guard.test.ts` | WP6 | 单测：三种分叉点各自生成正确计划；条目不存在→取消并提示；工厂失败→回退；`/clone` 走通 | WP6 之后（同文件，串行） |
| WP8 文档 | `durable-tui/README.md`：三条命令的行为、两个选择器的分工、4.2.4 的差异 | `durable-tui/README.md` | WP7 | README 与实际行为一致 | 与 WP9 并行 |
| WP9 e2e（验证角色） | `e2e/durable-tui/run.sh` 增场景：`/resume` 导入、`/fork`、`/clone`、重复导入、0.13.0 旧目录启动 | `e2e/durable-tui/run.sh`、`e2e/durable-tui/README.md` | WP7 | 各场景断言通过 | — |

**依赖顺序**：WP0 → WP1 → { WP2 ‖ WP3 ‖ WP4a ‖ WP5 } → WP4b → WP6 → WP7 → { WP8 ‖ WP9 }。

**必须先做**：WP0（F1 不通过则 A 与 B1 都要重议）。

**分期建议**

| 期 | 内容 | 出口 |
| --- | --- | --- |
| 一 | WP0–WP5：契约、计划器、写入器、facade 选项、sidecar | 写入器往返校验的单测是这一期的门槛 |
| 二 | WP6：`/resume`、`/import` 可用 | e2e：原版会话导入后能继续对话，重启后历史仍在 |
| 三 | WP7：`/fork`、`/clone` 可用，`/tree` 文案更新 | e2e：fork 后 `/sessions` 多一行，父子会话可分别在两个终端打开 |
| 四（可选） | `/tree` 近似的第二阶段；或改选 B2 | 另行评估 |

**若选 B2 的追加包**（替换 WP7 的 fork 部分）：facade 根会话参数化（`durable-agent-session.ts`，估计需拆成两个包）；定位符解析与 carrier 扩展（`sessions-extension.ts`、`session-location.ts`）；`/sessions` 按会话列行（`sessions-extension.ts`）；同目录重挂时序（`main.ts`）。每个包 ≤45 分钟的可行性需在 WP0 的 F4 之后复估。

## 6. 被否备选、风险与不可逆点

### 6.1 被否备选

| 决策点 | 采用 | 被否与理由 |
| --- | --- | --- |
| 导入的接线位置 | 处理器预检 + 工厂执行（`/resume`）；工厂执行 + 回退（`/import`） | 全在工厂里做：内容校验发生在 teardown 之后，坏文件 = 进程退出。否。全在处理器里做并自行调 `ctx.switchSession`：在上游 `switchSession` 的 emit 里再触发一次 `switchSession`，会在旧会话的 runner 还在 emit 时把它 dispose，其它扩展的处理器会跑在已销毁的会话上。否 |
| 历史写入方式 | `Conversation.commit` + `Tx.appendEntry` 单事务 | 用 `input` 提交重放用户消息：每条都会起一轮真实模型运行，不是导入。否。经 `pi.generation.beforeRequest` 注入：只影响单次请求、不落盘。否 |
| 写入的条目范围 | 只写活动段 | 写整条路径：TUI 与模型都看不到 compaction 之前的条目，只增加原样写入的条目面。否 |
| 导入幂等 | 内容哈希复用 | 永远新建：反复 `/resume` 同一个原版会话会刷出一排重复会话。否。按源路径复用：文件内容变了仍复用，静默丢掉源里新增的回合。否 |
| `/resume` 是否确认 | 确认一次（U1） | 见 4.1.4 |
| fork 落地方式 | B1 新目录（U2） | 见 4.2.1；B2 作为备选保留 |
| `/tree` | 第一阶段只改文案 | 直接上近似：把树导航和会话列表耦合，且状态行会先闪「已取消」。留第二阶段 |
| 在 durable 里建会话内树 | 不做 | 需要改 `core/session-manager.ts` 的树语义与 durable 的线性活动转录，两边都违反 R4 |

### 6.2 风险

| # | 风险 | 影响 | 缓解 |
| --- | --- | --- | --- |
| R1 | 原样写入的 `pi.*` 条目与 harness 自写条目行为不一致（工具调用与结果配对、下一次请求、压缩边界） | A 与 B1 全部不可用 | F1 先核实；写入器的往返校验单测作为每次上游同步后的回归门槛 |
| R2 | 用了 durable「保留给 pi core」的 `pi.` 条目 kind（约定，不强制） | 上游未来收紧或改形状 | 同 R1 的回归门槛；写入器集中在一个文件，形状变化只改一处 |
| R3 | `/import` 无 teardown 之前的校验 | 坏文件只能靠工厂回退兜底 | §4.0 回退；回退失败才会退出 |
| R4′ | fork 的模型取父会话当前值而非分叉点当时的值 | 用户在分叉点之后换过模型时，fork 的模型与原版不同 | 登记为差异（4.2.4）；后续可从 `model_change` 历史改进 |
| R5 | 导入的会话 cwd 与当前不同 | 落目录的根不同；工厂现在用启动 cwd 查目录 | 工厂改用 `options.cwd`（WP6）；e2e 覆盖 |
| R6 | `__durableTui.session` 在切换后过期（事实 #19） | `/extensions` 可能操作旧会话（未核实） | 本票不依赖该字段；登记为独立问题 |
| R7 | 确认框在 `session_before_switch` 里不可用（F3） | U1 的交互退化为「直接导入」 | 退化路径已定义 |
| R8 | `durable-agent-session.ts` 与 `main.ts` 同时是 WP4 与 WP6/WP7 的串行瓶颈 | 排期 | WP4a 与 WP4b 已拆开；WP2/WP3/WP5 并行 |

### 6.3 不可逆点

- **已存会话目录的兼容（B1）**：存储布局不变。0.13.0 及之前创建的目录在新版本下照常打开；新字段（`importedFrom`、`parent`）都是 sidecar 上的可选字段，旧二进制读取时忽略。反向（新二进制创建的导入目录被 0.13.0 打开）：目录里是只有条目、没有提交记录的库，转录重建只读条目，应当能渲染——**未实跑验证**。
- **已存会话目录的兼容（B2）**：一旦在既有目录里创建了额外会话，它们不能搬出该目录；旧二进制仍只打开根会话，fork 对它不可见（安全但不可用）。
- **写入即承诺**：导入会话与 fork 的库依赖 Harness 继续把原样写入的 `pi.*` 条目当作转录。这是本票最主要的长期承诺。
- **fork 的目录结构**：B1 与 B2 的 fork 在磁盘上形态不同，发布后不能互换。这是 U2 必须在开工前拍板的原因。

## 7. 开工前需要先核实的事实（只列问题与查法）

| # | 问题 | 查法 |
| --- | --- | --- |
| F1 | 经 `Conversation.commit(tx => tx.appendEntry(...))` 写入的 `pi.user` / `pi.assistant` / `pi.tool-result` / `pi.compaction`（没有提交记录、没有任务记录）在 `context()` 投影、下一次生成请求、压缩边界上是否与 harness 自写条目一致？带未完成工具调用的 assistant 条目会不会在下一次运行时被补写 `missing_result`？一条 `pi.tool-result` 是否只承载一个结果？ | 读 durable/harness/context.ts、generation.ts（「calls it did not offer」一段）、tool.ts:1552 附近；由验证角色写一个 durable 单测：内存或 SQLite 存储上原样写入一组条目，断言 `context().messages`，再用假 `Models` 提交一条输入并捕获请求消息 |
| F2 | facade 带 `importPlan` 创建时，在快照之前写入条目，会不会触发任务调度或恢复？`Harness.open` / `root()` 对一个只有原样条目的库是否有副作用？ | 读 durable/harness/harness.ts 的 `open`、`root`、`#tasks.open`；WP3 的单测顺带断言 `harness.inspect()` 无活动任务 |
| F3 | `session_before_switch` 的处理器在运行时等待 emit 期间能否弹确认框？上游选择器在调 `handleResumeSession` 之前已 `done()` 关闭自身（modes/interactive-mode.ts:6065-6068），覆盖层是否空闲？`/import` 触发事件时 `targetSessionFile` 是否确实尚不存在？ | 读 core/extensions/runner.ts 的 `emit` 与 `ExtensionContext.ui` 的对话框实现；验证角色在 e2e 里实跑一次；单测用临时目录复现 agent-session-runtime.ts:400-417 的时序 |
| F4（仅选 B2 时需要） | 打开同库的一个会话时，`harness.resume()` 会不会恢复其它无主会话的未完成工作？父会话有活动任务时 `fork()` 是否允许？ | 读 durable/harness/scheduler.ts 的 `resume` / `openTasks` 与 task-graph 的归属判定；单测：同一库里两个会话，一个留有中断任务，重开后观察任务图 |
| F5 | `AgentSessionRuntimeDiagnostic` 的字段形状与 TUI 的显示路径（`showRuntimeDiagnostics`）；`ExtensionContext.switchSession` 在事件处理器里调用是否可用（`/tree` 近似第二阶段）；上游读取器对 JSONL 坏行的容忍度 | 读 core/agent-session-runtime.ts 的诊断类型与 modes/interactive-mode.ts 的 `showRuntimeDiagnostics`、`rebindCurrentSession`；读 core/session-manager.ts 的读取循环 |

## 8. 开放问题（需用户确认）

1. **U2 fork 的方向**：B1（新目录，推荐）还是 B2（同目录多会话）。可见差别是「父子会话能否在两个终端同时打开」与「fork 是否带走扩展状态和完整历史」。
2. **U1 `/resume` 的确认**：加一次确认（推荐）还是直接导入加提示。
3. **U3 重复导入**：同内容复用、内容变了新建（推荐），还是每次新建。
4. `/tree` 近似的第二阶段是否排期。

## 9. 自评审

- **薄弱点**：U2 推翻上一轮评估的方向，依据是本次新读到的事实（写入器与 A 共用；目录锁与库级恢复），其中「库级恢复会带动同库其它会话」只到 API 层面，未实跑。`/import` 没有 teardown 之前的校验，是 R4 下的结构性弱点而非实现疏漏。B1 的三项保真度丢失里，「分叉点的模型」最可能被用户注意到。
- **隐藏耦合**：(1) fork 点的翻译依赖「内存转录的条目 id 等于 durable 条目 id 的字符串」这一恒等映射（transcript-rebuild 的 identity map）；上游若改变重建时的 id 策略，fork 点翻译会静默错位。(2) `/import` 与 `/resume` 在 `session_before_switch` 里无法按 `reason` 区分，只能按「目标文件当时是否存在」判断。(3) 工厂回退依赖 `previousSessionFile` 是 durable carrier。
- **单点故障**：`durable-agent-session.ts`（facade 选项与关闭时序）与 `main.ts`（工厂的两个新分支和回退）同时是 WP6、WP7 的必经文件；工厂回退若有漏洞，故障形态仍是进程退出。
- **未验证清单**：F1–F5 全部；H1（图片）；facade 的 `SessionManager` 是否 `persist === false`；旧二进制打开导入目录；`__durableTui.session` 过期对 `/extensions` 的实际影响。
