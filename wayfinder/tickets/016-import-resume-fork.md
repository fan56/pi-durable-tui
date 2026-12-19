# 016 — 第二档差距：普通会话的 /resume 与 /import、/fork（/tree 的近似）

日期：2026-12-19。状态：设计票第 2 版（按 oldfox 评审意见与 WP0 核实结论修订；未开工）。基线：`main` = `b46de7e51`（含 `sync/upstream-v1.10.0`，VERSION 0.13.0），上游 earendil-works/pi v1.10.0。
本文行号在 v1.10.0 源码上读过；没有读到的写「未核实」。本文只含设计与排期，不含实现代码。

路径前缀（沿用 014）：

- fork/ = `packages/coding-agent/src/experimental/durable-tui/`
- core/ = `packages/coding-agent/src/core/`
- modes/ = `packages/coding-agent/src/modes/interactive/`
- durable/ = `packages/durable/src/`；spec = `packages/durable/docs/spec.md`

第 2 版相对第 1 版的变化：U2 已裁决为 B1；§2 换入 WP0 核实的事实并删掉「未核实」段；§4 重写活动段定义、fork 切点、`/import` 残留副本、失败回退、seam 令牌、幂等键、跨 cwd；§5 工作包重排为 ≤45 分钟且文件所有权互不重叠；§7 从「待核实」改为「核实结论 + 仍需实跑」。

## 1. 背景与目标

目标：让这三条命令像原版 pi 一样工作（命令、提示文案、交互习惯一致），同时守住 R4（不改 `core/` 与 `packages/durable/`）。

### 1.1 原版行为（v1.10.0 实读）

| 命令 | 入口 | 流程与文案 | 出处 |
| --- | --- | --- | --- |
| `/fork` | `showUserMessageSelector()` | `session.getUserMessagesForForking()` 遍历**文件里全部条目**取用户消息（取不到文本的不列）；空则 `No messages to fork from`；`UserMessageSelectorComponent` 默认选中最后一条；选中后 `runtimeHost.fork(entryId)`（默认 `position: "before"`）；成功后 `editor.setText(result.selectedText)` 并 `Forked to new session` | modes/interactive-mode.ts:5839-5875；core/agent-session.ts:4402-4417 |
| `/clone` | `handleCloneCommand()` | 无叶子则 `Nothing to clone yet`；`runtimeHost.fork(leafId, { position: "at" })`；成功 `editor.setText("")`、`Cloned to new session` | modes/interactive-mode.ts:5877-5896 |
| `/tree` | `showTreeSelector()` | `sessionManager.getTree()`；空则 `No entries in session`；选中后问 `Summarize branch?`；需要时先 abort 流式；`session.navigateTree(entryId, …)`；成功清屏重绘、回填编辑器、`Navigated to selected point`；被取消 `Navigation cancelled` | modes/interactive-mode.ts:5898 起 |
| `/resume` | `showSessionSelector()` | 列 `SessionManager.list(cwd, …)` 与 `listAll(…)`；选中后先 `done()` 关闭选择器再 `handleResumeSession(path)` → `runtimeHost.switchSession(path, …)`；成功 `Resumed session`；原会话 cwd 不存在时问 continue / fork / cancel | modes/interactive-mode.ts:6053-6092（6065-6068）、6094-6130 |
| `/import <path.jsonl>` | `handleImportCommand()` | 无参数 `Usage: /import <path.jsonl>`；确认框 `Import session` / `Replace current session with <path>?`；拒绝 `Import cancelled`；`runtimeHost.importFromJsonl(path)`；成功 `Session imported from: <path>` | modes/interactive-mode.ts:6931-6976 |

运行时（`AgentSessionRuntime`）：

- `switchSession(path)`：`emitBeforeSwitch("resume", path)` → `SessionManager.open` → `assertSessionCwdExists` → `teardownCurrent`（先 abort，再发 `session_shutdown`，再 `dispose`）→ 工厂（`cwd` 取 `sessionManager.getCwd()`，带 `sessionStartEvent.reason = "resume"`）→ `finishSessionReplacement`。core/agent-session-runtime.ts:215-247。
- `fork(entryId, {position})`：**先** `emitBeforeFork`（290），**后**校验条目（297-307：条目不存在、或 `"before"` 时不是用户消息 → 抛错）。`"at"` 取条目本身为叶子；`"before"` 叶子取 `parentId`，`selectedText` 取该条文本。持久会话走 `createBranchedSession`；**非持久会话走内存分支**（357-373）：teardown 后在旧 manager 上 `createBranchedSession` / `newSession({ parentSession })`，再调工厂，`reason = "fork"`。core/agent-session-runtime.ts:285-374。
- `importFromJsonl(path)`：源不存在抛 `SessionImportFileNotFoundError`；目标目录 = 当前 manager 的 sessionDir，为空串（in-memory manager）时回落到 `getDefaultSessionDir(cwd)`，即 `~/.pi/agent/sessions/--<cwd>--/`（394-398；core/session-manager.ts:592-597）；目标名 = 源文件 basename，已存在则加 `-1`、`-2`（400-408）；源本身就在该目录且同名（`sourceAlreadyStored`，401）时不复制；**复制之前**发 `session_before_switch(reason: "resume", targetSessionFile: <目标副本路径>)`（409）；被取消则不写任何文件。cwd 缺失时上游自己删掉刚复制的副本（424-430）。core/agent-session-runtime.ts:383-442。
- 工厂入参：`{ cwd, agentDir, sessionManager, sessionStartEvent?, projectTrustContext? }`。
- 工厂抛错的后果：`handleFatalRuntimeError` 显示错误后 `process.exit(1)`（modes/interactive-mode.ts:6128、6974）。**任何在 teardown 之后才发生的失败都是进程退出**，这是本票全部流程设计的硬约束。

### 1.2 durable 下为什么做不到

| 命令 | 阻塞点 | 性质 |
| --- | --- | --- |
| `/resume`、`/import` | 目标是 JSONL 文件；durable 的转录只在 SQLite 里，经内存 `SessionManager` 重建。没有「把一段现成历史写进 durable 会话」的通道 | 缺导入器 |
| `/fork`、`/clone` | 原版 fork = 新会话文件 + 从文件路径截取；durable 没有会话文件，也没有会话内树 | 缺 fork 落地方式 |
| `/tree` | 原版树是会话内分支（`parentId` 链）；durable 的活动转录是线性的 | 无对应数据模型 |

## 2. 现状盘点（0.13.0，带出处）

| # | 事实 | 出处 |
| --- | --- | --- |
| 1 | `session_before_fork` 一律取消，提示 `fork is not supported yet (planned) — staying in the current session`。`/clone` 走同一事件 | fork/session-guard.ts:20-21、28-31 |
| 2 | `session_before_tree` 一律取消，提示用 `/sessions` 或 `/new` 分支 | fork/session-guard.ts:24-25、32-35 |
| 3 | `session_before_switch`：`reason !== "resume"` 或无目标文件直接放行；目标路径不是本 fork 的 carrier 则取消。`/import` 也命中这里 | fork/session-guard.ts:22-23、36-44 |
| 4 | 工厂：`reason === "resume"` 且 `getSessionFile()` 解析不出 durable id → 抛错；`reason === "fork"` → 抛 `cross-store fork is not supported yet (planned)`；其余按 `"new"` 建新目录。三个分支都用启动时的 `sessionFlags`（含启动 `cwd`），**不使用 `options.cwd`**；工厂拿到的 `sessionStartEvent` 只用来分支，没有传给新会话 | fork/main.ts:310-331；fork/durable-agent-session.ts:122-135、264-269 |
| 5 | 会话身份 = 目录 id（`<13位时间戳>-<uuid>`）+ carrier 路径 `<session-dir>/carrier.jsonl`（不落盘）；根会话的 durable conversation id 恒为 `1` | fork/sessions-extension.ts:22、42-47；fork/durable-agent-session.ts:120、256-259 |
| 6 | 会话目录按 cwd 哈希分区：`<agentDir>/experimental/durable-tui-sessions/<sha256(cwd)前24位>/<id>/`；一个目录同一时刻只允许一个进程持有（`<dir>.lock`，mkdir 锁，孤儿 10 秒自愈，取锁最多重试 12 次 × 1 秒）。**`-c` 只按目录名正则取最新目录**，不检查里面有没有库 | fork/session-location.ts:22-29、54-76（62-67）、95-112；fork/lock.ts:16-17、44-72 |
| 7 | `/sessions` 切换机制：扩展按 `ctx.cwd` 列出根下的 `session.json` sidecar → 预检 → `ctx.switchSession(<dir>/carrier.jsonl)` → 工厂经 `durableIdFromCarrierPath` 解析出目录 id。切换 = 关掉旧 facade、整个新建一个 facade | fork/sessions-extension.ts:42-47、63、94；fork/main.ts:312-323 |
| 8 | facade 创建流程：`selectTuiSession*`（**一开始就建目录 + 加锁**）→ `Harness.open` → `harness.root(...)` → 仅新目录时 `configure` 初始模型 → `root.context(context).entries` 快照 → 仅非新目录时 `rebuildTranscript` → 内存 `SessionManager`（条目 id = durable 条目 id 的字符串，线性化父子）→ `createAgentSessionFromServices` → `root.watch` → `harness.resume()`。失败路径只释放锁、**不删本次新建的目录** | fork/durable-agent-session.ts:158-168、193-209、213-227、239-241、256-269、1664、1677-1687 |
| 9 | facade 的 `dispose` 覆盖是 `session.dispose(); void closeDurable()`——关闭不等待；`close()`（即 `closeDurable`）在已开始关闭后重复调用立即返回，等待方等不到完成；`closeDurable` 顺序为 停 watch → 关 Harness → 清环境 → 释放目录锁 | fork/durable-agent-session.ts:1608-1611、1646-1661 |
| 10 | 转录重建映射：`pi.user` / `pi.assistant` / `pi.tool-result` → `message`；`pi.compaction` → `compaction`（`firstKeptEntryId = String(entry.head)`）；`pi.reset`（带 handoff）→ `message`；**`pi.system` 跳过**；`tui.custom-entry` → `custom`；`tui.custom-message` → `custom_message`。重建给所有条目同一个时间戳（取当前时刻），父子关系按映射后的顺序线性化 | fork/transcript-rebuild.ts:49-128（124-126）、160-191 |
| 11 | `session.json` sidecar：`{ id, cwd, createdAt, updatedAt, name?, title? }`；`writeInitialMeta` 从不覆盖；`updateMeta` 只改 `name` / `title` | fork/session-meta.ts:13-22、47-58、61-71 |
| 12 | durable 的 fork 原语：`Conversation.fork(at, { ownership }, context)`；子会话拥有父会话到 `at` 为止的条目，按文档策略复制会话文档（`asOf` / `current` / `initial`），**任务不复制** | durable/harness/types.ts:1000；durable/harness/harness.ts:174-176、455-472；durable/session/forks.ts:36-38；spec:1083-1084、1803-1841 |
| 13 | `Harness` 没有公开的「列出全部会话」 | durable/harness/harness.ts:383-393、414-429 |
| 14 | `Tx.appendEntry(conversationId, draft)` 是公开写入：任意 `kind` 字符串；id 由 `storage.mintId()` 分配；`head: "self"` 解析为新 id；`byTaskId` 取当前任务作用域，事务外为 `undefined` | durable/session/transaction.ts:428-464（447、456-457）；durable/types.ts:499-502 |
| 15 | `pi.` 前缀的条目 kind「保留给 pi core」只是约定；Harness 不按 kind 读输入条目 | spec:7333-7339；durable/harness/submissions.ts:199-200 |
| 16 | harness 自写转录的形状：`pi.user`（`model: [UserMessage]`）、`pi.assistant`（`model: [AssistantMessage]`）、`pi.system`（`model: [SystemMessage]`，`content` 为空串）、`pi.tool-result`（`model: [ToolResultMessage]`，`data: { diagnostics }`）、`pi.compaction`（`model: [UserMessage]` 包着摘要，`head` 指向第一条保留条目，`data: { reason }`）、`pi.reset`（恒 `head: "self"`） | durable/entries.ts:15-34 |
| 17 | `harness.resume()` 是会话库级别的。调度器在 `resume()` 之前不派发（`#enabled = false`）；`open()` 按状态扫**全库**任务，非 readOnly 时把 `running` 改回 `pending`（508-511） | durable/harness/scheduler.ts:443、483-523、529-534；fork/durable-agent-session.ts:1664 |
| 18 | 上下文投影规则：可见范围从最新的 head 标记起（`minEntryId = head.head`）；活动条目顺序是**标记在前、其后才是 id 更小的保留条目**；`stopReason` 为 `aborted` / `error` / `deferred` 的 assistant 不进模型上下文；工具结果按调用顺序紧跟其 assistant，缺的合成 `missing_result`（只在投影里合成，不落盘），多出的丢弃；`edits`（`omit` / `replace`）挂在条目上参与投影 | durable/harness/context.ts:10、44、245-252、272-280、283-289、317-320、340-342、348-382；durable/types.ts:493 |
| 19 | 生成侧会在带 head 标记且其后没有 `pi.system` 时写一条完整的基线 `pi.system`，并用 `edits` 把保留的旧 `pi.system` 全部 `omit` | durable/harness/prompt.ts:70-92 |
| 20 | `__durableTui` 全局 seam 只在启动时设置一次；`/extensions` 启用扩展时经 `seam.session.addExtensionPaths` 推入的是**启动时**那个 facade 的加载器，切换后不是当前会话的 | fork/main.ts:283-286；fork/extensions-manager.ts:132-146（145） |
| 21 | 原版把 `role: "system"` 的消息当普通 message 条目落盘；启动时从转录的全部 system 消息还原工具负载（`_restoreToolsFromTranscript` 读 `getBranch()`），读不到就用当前默认工具 | core/agent-session.ts:1251-1258、1954-1992 |
| 22 | 原版 `!` 命令的消息是独立的 `role: "bashExecution"`，同样当 message 条目落盘；进模型时按 `convertToLlm` 转成 user 文本，`excludeFromContext` 的丢弃 | core/agent-session.ts:4130-4150、4176-4184；core/messages.ts:84-100、161-170 |
| 23 | 原版读取器：JSON 坏行静默跳过；首行不是合法 header 则整份按空处理；末行缺换行时会**改写源文件**补一个换行；旧版本文件在 `open` 时被迁移并**重写**。`SessionManager.open` 对不存在的文件（carrier）把 cwd 取为 `process.cwd()`；`packages/coding-agent/src` 内没有任何 `process.chdir` 调用 | core/session-manager.ts:619-627、630-675、1105-1121、1805-1823 |
| 24 | 事件处理器拿到的 `ctx` 由 `runner.createContext()` 生成，**没有 `switchSession`**（它只在命令上下文上）；`emit` 逐个 await 处理器，遇到第一个 cancel 就返回。`ctx.ui.confirm` 经对话框栈实现，新对话框会先关掉当前选择器 | core/extensions/runner.ts:897-975、1010-1047（1038-1041）、1109-1138；modes/interactive-mode.ts:2954-2976、3015-3025 |
| 25 | 运行诊断：`AgentSessionRuntimeDiagnostic = { type; message }`，`type` 取 `"info"`、`"warning"`、`"error"` 之一；TUI 在每次会话重绑后取未报告的诊断并显示（error → 红字、warning → 黄字、info → 状态行）；同类型同文案只报告一次 | core/agent-session-services.ts:25-28；core/agent-session-runtime.ts:127-134；modes/interactive-mode.ts:767-771、2317-2327 |
| 26 | 过期文案：`throwingRuntimeFactory` 仍写「planned for v0.4」；main.ts 注释仍写三条路径「refuse with a clear error」；`toRuntimeResult` 写死 `diagnostics: []` | fork/durable-agent-session.ts:1665-1667；fork/main.ts:68-76（74）、294-297 |

## 3. 约束与假设

**约束**

- R4：只加新文件；`core/` 与 `packages/durable/` 不动；durable 侧只经公开契约接入（`Conversation.commit` + `Tx.appendEntry`、`Conversation.context(context, { at })`、`Conversation.fork`、`Harness.conversation`）。
- teardown 之后工厂失败 = 进程退出（§1.1）。因此：**能预检的都在 teardown 之前做；工厂里只做机械步骤；工厂失败要有回退。**
- 文档中文；本票之外不写文件；不跑 build/test/e2e。

**已定与未确认假设**

- U2（**已裁决**）：fork 落为 B1「新目录 + 复用导入写入器」。对比见 4.2.1，B2 的设计要点保留为备选（4.2.6）。
- U1（**已确认**）：`/resume` 选中普通会话时，首次导入弹一次确认；幂等命中已导入会话时不弹，直接切过去。
- U3（待确认）：同一源内容重复 `/resume` 复用已导入的会话；源内容变了则导入为新会话，不合并。
- H1（沿用 014）：`UserInput` 里的图片能经 durable 上下文到达模型，未实跑。导入含图片的用户消息依赖它。

## 4. 设计

### 4.0 共同底座

三条命令在 durable 下收敛为同一件事：**「一段历史 → 一个 durable 会话目录 → 切换过去」**。

```
源（JSONL 文件 / 已打开的 SessionManager / 父会话的活动条目）
  → 计划器（纯函数，teardown 之前运行）→ ImportPlan
  → facade：选目录、加锁、configure(seedAgent)、在已打开的 Conversation 上写计划并校验、取快照、重建转录
  → 切换；工厂失败则回退到切换前的会话
```

**所有权划分**（一条硬规则）：目录与锁的唯一所有者是 facade——选目录、建目录、加锁、写入、校验、失败清理都在 `createDurableTuiSession` 里；写入器 `writeImportPlan` / `verifyImport` 只接收一个已打开的 `Conversation` 句柄，不碰文件系统；`/import` 残留副本的清理属于切换宿主（§4.1.6），不碰会话目录。

**facade 内的顺序**：`configure(seedAgent)` → 写计划 → 取快照 → 重建转录。写入发生在快照之前（现 fork/durable-agent-session.ts:239 之前）且在 `harness.resume()`（1664）之前，此时调度器未启用，提交只含条目、会话与 agent 文档、没有任务记录，不会派发任何任务（§7 F2）。

**副作用提醒**：`Harness.open`（非 readOnly）把全库 `running` 任务改回 `pending`（durable/harness/scheduler.ts:508-511），库级、不按会话过滤。对本设计无影响（导入目标与 fork 目标都是新库，回退重开的原目录走的本来就是重启路径），对 B2 是限制（4.2.1）。

**工厂失败回退（fail-soft）**。factory 的三个分支（导入、fork、`new`）包同一层包装：

1. main.ts 维护 `current = { locationId, cwd, session, close }`，启动时与**每次**工厂成功后更新。
2. 工厂分支抛错时：`await previous.close()`（§4.2.5 的可等待关闭；teardown 已经触发了旧 facade 的 `dispose`，关闭在途）→ 重开原目录 `createDurableTuiSession({ cwd: previous.cwd, sessionId: previous.locationId, sessionStartEvent: { reason: "resume", previousSessionFile } })` → 恢复 `currentLocationId` → 返回带诊断的结果。
3. 回退的会话里在途回合已被 teardown abort 并落盘，重开后由 `harness.resume()` 接着处理——与重启后的行为一致。
4. 回退本身失败（例如旧 facade 关不掉、锁仍被占）→ 重新抛出原错误，退回「进程退出」。
5. facade 自己的失败路径负责删掉本次新建的目录（§4.2.5），否则空目录会被下一次 `-c` 当成最新会话（事实 #6）。

**`session_start` 透传**：`createDurableTuiSession` 增加 `sessionStartEvent` 选项并交给 `createAgentSessionFromServices`（该函数已有此入参，core/agent-session-services.ts:57、237）。

**接线通道**：jiti 加载的扩展拿不到主模块的实例，只能经 `globalThis.__durableTui`（fork/main.ts:283 的既有做法）。本票在该 seam 上增加两样东西，由 main.ts 在**每次**切换后更新：

- `pendingSwitch`：一次性令牌（§4.0.1）。
- `forkHost`（§4.0.2）。

同时修掉顺带缺陷：每次工厂结果后把 `__durableTui.session` 更新为最新 facade（`/extensions` 依赖它，事实 #20）。

#### 4.0.1 seam 令牌

处理器（jiti 模块）与工厂（主模块）之间只传一个一次性令牌：

```ts
type PendingSwitch =
  /** /resume 选中普通会话且未命中幂等：工厂从上游已解析的 manager 重新计划并导入。 */
  | { kind: "resume"; targetPath: string }
  /** /resume 命中已导入会话：不导入，直接打开该目录。 */
  | { kind: "reuse"; targetPath: string; locationId: string }
  /** /import：targetPath 是稳定目录里的副本路径。 */
  | { kind: "import"; targetPath: string; destinationExistedBefore: boolean }
  /** /fork、/clone：计划在 teardown 之前生成。 */
  | { kind: "fork"; plan: ForkPlan };
```

生命周期：

- **登记**：处理器决定不取消时，在返回之前写入；每次 `session_before_switch` / `session_before_fork` 一进来先清空（防止上一次上游在事件之后抛错留下的旧令牌）。
- **消费**：工厂每次被调用都 `take`（取出即清空）。取出后校验：`kind` 与 `sessionStartEvent.reason` 相符（`resume` / `reuse` / `import` ↔ `"resume"`，`fork` ↔ `"fork"`），且 `resume` / `reuse` / `import` 的 `targetPath` 与 `options.sessionManager.getSessionFile()`（`resolve` 后）一致。任一不符 → 丢弃令牌，按「没有令牌」走原有逻辑。
- **所有返回 cancel 的路径显式清空**；处理器抛错也清空（`try/finally`）。
- 令牌里不存 `/resume`、`/import` 的计划：工厂拿到的 manager 是上游迁移并解析后的结果，以它为准重新计划只有一条代码路径；处理器里的计划只用于预检、确认和幂等查找。

#### 4.0.2 forkHost

```ts
interface DurableTuiForkHost {
  /** 读父会话活动条目并生成分叉计划；任何失败都在这里抛出，此时尚未 teardown。 */
  planFork(entryId: string, position: "before" | "at"): Promise<ForkPlan>;
  /** 当前会话的目录 id（fork 的 parent 记录用）。 */
  readonly currentLocationId: string;
}
```

`planFork` 的读数来自当前 facade 新增的两个方法（§4.2.5）：`activeEntries()` 与 `agentConfig()`。

### 4.1 A. 导入器（服务 `/resume` 与 `/import`）

#### 4.1.1 输入输出契约

```ts
type ImportSource =
  | { kind: "file"; path: string }                 // 预检用
  | { kind: "manager"; manager: SessionManager };  // 工厂收到的 options.sessionManager

/** 一条待写条目：不带 id，也不带 head（head 在写入时按位置解析）。 */
type ImportEntry = { kind: string; model?: Message[]; data?: JsonValue };

type ImportPlan = {
  contentHash: string;             // 规范内容哈希，幂等键（§4.1.4）
  source: { id: string; cwd: string; createdAt: string };
  name?: string;                   // 路径上最后一条 session_info
  title?: string;                  // 路径上第一条有文本的用户消息（截 120 字）
  /** 写入顺序：保留段在前、compaction 之后的条目在后。 */
  entries: ImportEntry[];
  keptCount: number;               // entries 里属于保留段的条数
  /** 最后一次 compaction；缺省表示活动段没有 compaction。 */
  compaction?: { summary: string; timestamp: number; firstKeptIndex?: number };
  seedAgent?: { model?: ModelRef; thinkingLevel?: string };
  skipped: Record<SkipReason, number>;
};

type SkipReason = "offBranch" | "preCompaction" | "keptCompaction" | "keptSystem"
  | "compactionDetails" | "excludedBash" | "label" | "usage"
  | "orphanToolResult" | "contextEditOmitted" | "unknownKind";

function planImport(source: ImportSource): ImportPlan;                       // 纯函数，只读
function writeImportPlan(conversation: Conversation, plan: ImportPlan, context: Context): Promise<void>;
function verifyImport(conversation: Conversation, plan: ImportPlan, context: Context): Promise<void>;
```

`writeImportPlan` 在单个 commit 里完成，全有或全无；`verifyImport` 不等则抛出，由 facade 的失败路径接管（目录随之删除）。空计划（`entries` 为空且没有 `compaction`）视为「没有可导入内容」，不创建任何东西。

#### 4.1.2 活动段的定义与写入布局

原版的 `buildContextEntries`（core/session-manager.ts:476-514）在路径上有 compaction 时保留**三段**，顺序固定：

1. 最后一次 compaction 条目本身；
2. 路径上从 `firstKeptEntryId` 到该 compaction 之间的条目（**保留段**；其中的 `role: "system"` 消息被排除，506）；
3. compaction 之后的条目。

没有 compaction 时活动段就是整条当前路径。导入必须按这三段写，而不是只写「compaction 及之后」：

- **计划**：`entries` = 保留段 + 后续段（按原顺序），`keptCount` = 保留段条数，`compaction` 单独一项。
- **写入**：先写 `entries`（得到新 id 序列），**compaction 最后写**，`head` 指向保留段第一条已写条目的新 id。解析规则：`firstKeptIndex` 有值 → `ids[firstKeptIndex]`；无值（原 `firstKeptEntryId` 悬挂，或它指向的条目被丢弃）→ `ids[keptCount]`（后续段第一条）；保留段与后续段都为空 → `"self"`（指向 compaction 自己）。
- **为什么是这个顺序**：durable 的投影把 head 标记排在最前、其后是 id 更小的保留条目（事实 #18），得到的模型上下文顺序与原版三段顺序一致。`pi.compaction` 必须带 `head`，不带 `head` 的只是一条普通消息。
- 保留段里的旧 compaction 条目（其 id 落在最新保留范围内）原版投影为空（core/session-manager.ts:561-566），导入丢弃，计 `keptCompaction`。
- compaction 之前的条目、不在当前分支上的条目都不写，分别计 `preCompaction`、`offBranch`。

#### 4.1.3 映射表（稳定 JSONL 条目 → durable 记录）

| JSONL 条目 | durable 落地 | 说明与出处 |
| --- | --- | --- |
| header `session` | 不写条目；`importedFrom`（源 id、源 cwd、源创建时间、内容哈希、丢弃计数） | `cwd` 不沿用：导入会话归属**生效 cwd**（§4.1.7） |
| `message` · user | `{ kind: "pi.user", model: [UserMessage] }` | 时间戳、图片块随消息原样；图片到模型未实跑（H1） |
| `message` · assistant（含或不含 `toolCalls`） | `{ kind: "pi.assistant", model: [AssistantMessage] }`，一条消息一条条目 | 与 harness 自写形状一致（事实 #16）。**登记差异**：`stopReason` 在条目里原样保留，但 durable 投影不把 `aborted` / `error` / `deferred` 的 assistant 送进模型上下文（事实 #18）；原版不过滤（core/messages.ts:193-197） |
| `message` · toolResult | `{ kind: "pi.tool-result", model: [ToolResultMessage], data: { diagnostics: [] } }`，一条消息一条条目 | 一条 `ToolResultMessage` 只有一个 `toolCallId`，不存在「一条带并行结果」 |
| 活动段里没有对应调用的 toolResult | 丢弃，计 `orphanToolResult` | durable 投影本来也丢弃多余结果（事实 #18） |
| `compaction`（路径上最后一次） | `{ kind: "pi.compaction", head: <见 4.1.2>, model: [{ role: "user", content: [{ type: "text", text: <summary 包在压缩前缀后缀里> }], timestamp }], data: { reason: "manual" } }` | 包装串两边一致（durable/harness/compaction.ts:70-72、core/messages.ts:11-17），摘要文本往返无损。`tokensBefore / details / usage / fromHook / systemMessage` 无法承载，计 `compactionDetails`（`systemMessage` 的生成条件未核实） |
| 保留段里的旧 `compaction` | 丢弃，计 `keptCompaction` | 见 4.1.2 |
| `branch_summary` | `{ kind: "pi.user", model: [{ role: "user", content: [{ type: "text", text: <summary 包在分支摘要前缀后缀里> }], timestamp }] }` | 原版把它放进模型上下文（core/session-manager.ts:458-460、core/messages.ts:179-184）。**登记差异**：TUI 里显示为一条普通用户消息，而不是原版的摘要通知行 |
| `message` · system | `{ kind: "pi.system", model: [SystemMessage] }`；`content` 为 null 时取空串（core/session-manager.ts:444） | 原版当普通 message 条目落盘（事实 #21）。落在保留段里的丢弃，计 `keptSystem`（对齐 core/session-manager.ts:506）。转录重建要补这一类（§4.1.5） |
| `message` · bashExecution | `{ kind: "pi.user", model: [{ role: "user", content: [{ type: "text", text: bashExecutionToText(msg) }], timestamp }] }` | 按原版 `convertToLlm` 的规则（事实 #22）。`excludeFromContext: true` 的丢弃，计 `excludedBash`。**登记差异**：TUI 里显示为普通用户消息，没有原版的命令块样式 |
| `message` · custom（v2 的 `hookMessage` 迁移而来，core/session-manager.ts:316-331） | `{ kind: "tui.custom-message", data: { customType, display, details? }, model: [{ role: "user", content, timestamp }] }` | 原版经 `convertToLlm` 以 user 消息进上下文（core/messages.ts:171-178） |
| `label` | 丢弃，计 `label` | durable 没有会话内树 |
| `usage` | 丢弃，计 `usage` | 用量记账由 durable 自己记，导入会话的累计用量从 0 开始 |
| `model_change`、`thinking_level_change` | 不写条目；按原版规则进 `seedAgent`（§4.1.5） | durable 的 agent 是单一当前状态 |
| `session_info`（name） | 进 `session.json.name`（最后一条生效） | 不写条目 |
| `custom`（`customType`, `data`） | `{ kind: "tui.custom-entry", data: { customType, data } }` | `transcript-rebuild.ts:112-122` 的逆 |
| `custom_message`（`customType`, `content`, `details`, `display`） | `{ kind: "tui.custom-message", data: { customType, display, details? }, model: [{ role: "user", content, timestamp }] }` | `transcript-rebuild.ts:98-110` 的逆；不写 `echoToken` |
| `context_edit`（`targetId`, `replacement`） | 写入前预应用，不写条目：同一目标以活动段里最后一条为准；`replacement === null` → 不写该目标，计 `contextEditOmitted`；否则替换目标消息的 content——assistant / toolResult 的字符串替换转 `[{ type: "text", text }]`，其它角色按 `projectContextEntry` 的范围与规则 | 对齐 core/session-manager.ts:522-543、554-557。**登记差异**：预应用改变了 TUI 显示的原消息内容，原版只改模型投影 |
| 未知 `type`、未来新增类型 | 丢弃，计 `unknownKind` | 永不因未知类型中断 |
| 损坏的行 | 上游读取器静默跳过（事实 #23），导入同样看不到 | 不需要单独处理 |
| 缺 header 或 header 非法 | 上游按空处理（core/session-manager.ts:666-671）→ 计划为空 → 判为「没有可导入内容」 | `/resume` 在预检里取消并提示；`/import` 走工厂回退（warning） |

#### 4.1.4 告知用户、幂等、命名

- **告知**（经工厂返回值的 `diagnostics`，TUI 在重绑时显示，事实 #25）：info `Imported N messages into a durable session`；有丢弃时追加 warning `Not imported: …`（逐类计数）。计数同时存进 `session.json.importedFrom.skipped`。已知瑕疵：诊断按「类型 + 文案」去重，同一进程里两次导入若文案相同，第二次不显示。
- **幂等（U3）**：幂等键 = **规范内容哈希**，不是源文件字节。字节哈希不稳定：`SessionManager.open` 会迁移并改写旧文件、给缺换行的末行补换行（事实 #23）；`/import` 的源是上游解析后的 manager，没有原始字节。哈希输入 = `sha256(canonicalJson({ sessionId, seedAgent, entries, keptCount, compaction }))`，即 `planImport` 的输出本身（键排序、无空白；`compaction.head` 以 `firstKeptIndex` 表达而不是 id）。效果：可见内容相同的两个源文件（换行差异、迁移改写、多出被丢弃的分支）命中同一会话；活动段内容变了才是新会话。
- **查找**：预检时扫描本 cwd 根下所有 sidecar 的 `importedFrom.contentHash`。命中 → 不弹确认、不导入，登记 `reuse` 令牌，工厂直接打开该目录（U1）。未命中 → 首次导入，弹一次确认。
- **源内容变了**：导入为新会话，并追加一条 info 诊断 `Source changed since it was imported; imported as a new session`。永不覆盖、永不合并。
- **命名**：`title` = 路径上第一条有文本的用户消息；`name` = 路径上最后一条 `session_info`；目录 id 仍按 `<13位时间戳>-<uuid>` 生成，`createdAt` = 导入时刻，源的创建时间记在 `importedFrom`。`title` / `name` 在创建时写进 sidecar，避免被「第一条新提示即标题」的默认逻辑覆盖。
- **登记**：同一个源文件从两个不同 cwd 导入会得到两个会话（查找只扫一个根）。
- **与 `/sessions` 的关系**：导入会话就是普通 durable 会话，自动出现在 `/sessions` 与 `--list`，不需要改选择器。

#### 4.1.5 seedAgent 与条目时间戳

- **模型与思考档**按原版 `getSessionContextSettings` 的规则（core/session-manager.ts:418-433）：思考档 = 路径上最后一条 `thinking_level_change`，没有则 `"off"`；模型 = 路径上最后一条 `model_change` 与最后一条 assistant 消息的 `provider` + `model`（packages/ai/src/types.ts:617-622）二者中靠后的那个。
- **优先级**：`seedAgent` > 启动时的 `--provider/--model` > 设置默认值。工厂是进程中途的切换，与 `/sessions` 一样以会话自己的配置为准。
- **不可用的模型**：`seedAgent.model` 在当前模型运行时里解析不到时不 `configure` 模型，回落默认值，并给一条 warning 诊断。
- **登记差异**：思考档缺省取原版语义 `"off"`，而不是 durable 新会话的默认值（来自设置）。原版会话里没有 `thinking_level_change` 时，导入后思考档是关的。
- **登记差异**：durable 条目没有时间戳，转录重建给所有条目同一个时间（事实 #10）。导入会话里 TUI 显示的消息时间全部等于导入时刻，源文件里的时间丢失；`createdAt` 也是导入时刻。

#### 4.1.6 `/import` 的流程与残留副本

`/import` 的确认框上游自带。事件触发时目标副本**尚不存在**（副本在事件之后才复制，core/agent-session-runtime.ts:409-417），所以无法在 teardown 之前读副本；唯一例外是源文件本身就在默认会话目录且同名（`sourceAlreadyStored`，401），此时事件里的路径就是源文件。

1. 处理器：路径不是 carrier → 登记 `{ kind: "import", targetPath, destinationExistedBefore: existsSync(targetPath) }`，不取消。
2. 上游复制文件、打开、teardown、调工厂；工厂取出令牌、校验路径 → `planImport({ kind: "manager", manager: options.sessionManager })` → facade 写入 → 切换。
3. 源文件不存在的情况上游在发事件之前就抛了（`SessionImportFileNotFoundError`），不到这里。
4. **副本清理**：切换宿主在工厂成功之后删除副本；失败回退时也删。守卫三条：仅当 `destinationExistedBefore === false` 才删（`sourceAlreadyStored` 时保留）；路径必须是登记的 `targetPath`；**绝不删用户的源文件**——源文件路径与副本路径不同是常态，`sourceAlreadyStored` 时两者相同，已由第一条守卫挡住。清理失败只记日志。
5. 残留风险：进程在「复制之后、清理之前」崩溃会留下一个副本，它会出现在原版的 `/resume` 列表里。接受，登记。

这是一个明确的弱点：`/import` 的内容校验发生在 teardown 之后，靠回退兜底而不是靠预检。R4 下没有更早的钩子（`/import` 是上游内置文本命令，扩展命令覆盖不了）。

#### 4.1.7 `/resume` 选中普通会话的交互

原版的 `/resume` 选择器在 durable 下列出的本来就只有原版会话。选中后的流程，全部在 `session_before_switch` 处理器里、teardown 之前：

1. 清空令牌。目标是 carrier → 直接放行（`/sessions` 的路径，不经这里）。
2. 打开目标文件，`planImport`。文件不存在、计划为空 → `notify` 原因并 `{ cancel: true }`，用户留在当前会话。
3. 原 cwd 不存在（`MissingSessionCwdError` 的条件）→ 不登记、不取消，让上游弹 continue / fork / cancel；用户选 continue 后上游带 `cwdOverride` 再次调用 `switchSession`，事件重发，回到第 2 步。选 fork 时上游会 `SessionManager.forkFrom` 生成一个派生文件再切换（modes/interactive-mode.ts:6133-6145），该文件按普通原版会话走下面的流程，派生文件本身不清理（上游创建，登记）。
4. 幂等命中 → 登记 `reuse` 令牌，不确认。
5. 未命中 → 弹一次确认：`This is a stock pi session. Import it into a durable session and switch to it?`。选否 → 清空令牌并 `{ cancel: true }`。
6. 选是 → 登记 `resume` 令牌，不取消；上游 `switchSession` 继续，工厂执行导入并切换。

**为什么加确认**：这是一次单向拷贝（之后在 durable 里的新回合不会写回 JSONL），且用户按的是「恢复」而不是「导入」。被否的备选：不确认、只事后提示——把一次有副作用的拷贝藏在「恢复」后面。

**确认框可用性**：读码可行（`emit` 逐个 await 处理器；选择器在调 `handleResumeSession` 之前已 `done()` 关闭；对话框栈独立，事实 #24）。未实跑（§7 F3）。

**跨 cwd 落地语义**：

- 原会话 cwd 存在 → 上游不给任何提示，新会话直接以该 cwd 运行（`SessionManager.open` 取 header 的 cwd，core/session-manager.ts:1821；工厂收到的 `cwd: sessionManager.getCwd()`）。上游不调用 `process.chdir`，进程 cwd 不变。
- 原会话 cwd 不存在 → 上游提示 continue / fork / cancel；`continue` 带 `cwdOverride`，生效 cwd = 当前 cwd。
- **导入会话落在生效 cwd 的根下**，新 facade 以 `cwd = options.cwd` 创建（现在工厂用的是启动 cwd，必须改）。对存在的 JSONL 文件，`options.cwd` 来自 header 或 override，可靠。原 cwd 记在 `importedFrom.sourceCwd`。
- **carrier 定位改造（必要项，不是顺带项）**：carrier 文件不存在，`SessionManager.open` 把 cwd 取为 `process.cwd()`（1821），即启动 cwd。一旦用户经 `/resume`、`/import` 进了一个不同 cwd 的会话，当前 facade 的 cwd 就不再等于启动 cwd；此时 `/sessions` 给出的 carrier 在新根下，工厂若仍用 `options.cwd` 解析就会失败并退出。改为：carrier 用 main.ts 记录的 `current.cwd` 解析，`options.cwd` 只作后备；按 id 打开时同样传 `current.cwd`。

### 4.2 B. `/fork` 与 `/clone`

#### 4.2.1 方向（U2 已裁决：B1）

| | B1 新目录 + 复用导入写入器（**采用**） | B2 同目录多会话（备选） |
| --- | --- | --- |
| 做法 | 读父会话在分叉点的活动条目 → 计划 → 写进一个新目录 | `Conversation.fork(at, { ownership: { kind: "ownerless" } })`，同一 SQLite 里多一个会话 |
| `/sessions` 里的呈现 | 一行一个 fork，与原版一致；选择器不用改 | 列表、carrier 路径、`--session`、环境变量、守卫全部扩成「目录 + 会话」定位符 |
| 两个终端同时开父与 fork | 可以（各自一个目录锁） | **不行**：一个目录同时只允许一个进程（fork/session-location.ts:95-112、fork/lock.ts:43-72） |
| 打开 fork 时会不会带动父会话 | 不会（不同库） | **会**：`open()` 扫全库、把 `running` 改回 `pending`，`resume()` 库级启用调度（durable/harness/scheduler.ts:483-523、529-534；WP0 已实跑证实） |
| 保真度 | **不带**：分叉点当时的模型与思考档（AgentDoc 按 `asOf` 复制，B1 取父会话当前值）；durable 会话文档（扩展的 `store()/load()`）；任务 | **不带**：累计用量（UsageDoc 是 `fork:"initial"`）；compaction 之前的条目两种方案都看不到（上下文投影只从 head 标记起，事实 #18） |
| facade 改动 | 无需参数化（新目录的根会话就是普通会话） | facade 里对根会话句柄的全部直接使用改为「当前会话」句柄，watch / 压缩 / 重建 / 基线全部参数化 |
| 同目录重挂 | 不涉及 | 旧 facade 的关闭是不等待的（事实 #9），需让工厂等旧 facade 关完再取锁、再开 SQLite |

说明：任务两种方案都不带——durable 的 fork 原语不复制任务（事实 #12）。

**B1 的两个原版没有的限制被否的理由**：目录锁让父子会话不能在两个终端同时打开；库级恢复让打开任一会话牵动同库其它会话的未完成工作。这两条是原版用户可感知的倒退，而 B1 的代价只是保真度，且 A 必须做的写入器正是跨库复制最贵的部分。

**B2 何时更合适**：用户明确要「fork 带走扩展状态」且接受单终端限制。B2 的设计要点见 4.2.6。

#### 4.2.2 B1 数据模型

- 每个 fork 是一个独立的会话目录，布局与普通会话完全相同。
- `session.json` 新增可选字段 `parent?: { id: string; entryId: string; position: "before" | "at" }`。旧 sidecar 没有该字段，读取方按「非 fork」处理。
- `title` 继承父会话的 `title`；`name` 不继承（原版 fork 是否带 `session_info` 未核实）。
- 新会话创建时 `configure(seedAgent)`：父会话**当前**的模型与思考档。

#### 4.2.3 分叉点：按数组下标切

**不按数值 id 切**。活动视图（`ContextView.entries`）的顺序是 head 标记在前、其后才是 id 更小的保留条目（事实 #18）；「id ≤ 分叉点」在压缩过的会话上会把标记漏掉或把保留段算错。转录重建后的 `parentId` 是「上一条已映射条目」（fork/transcript-rebuild.ts:184-189），同样只能表达顺序。

`planFork(viewEntries, cutEntryId, position)`：

1. `idx = viewEntries.findIndex(e => String(e.id) === cutEntryId)`；找不到 → 抛出（处理器取消并提示）。
2. `position: "at"` → 切片 `viewEntries[0..idx]`；`"before"` → 要求该条是 `pi.user`（否则抛出），切片 `viewEntries[0..idx)`。
3. 切片按 §4.1.2 的布局转成 `ImportPlan`：标记（`pi.compaction` 或 `pi.reset`，只可能在下标 0）之前的条目是保留段、之后的是后续段；`pi.compaction` 的 `head` 与 `edits[].target` 按「旧 id → 切片内位置」重写成新 id 的位置表达；目标不在切片里的 `edits` 丢弃。
4. 切片里没有任何 `pi.user` / `pi.assistant` / `pi.tool-result` → 空会话：等价 `/new` 加一条 `parent` 记录（对齐上游 agent-session-runtime.ts:319-333、359-360）。
5. `edits` 必须跟着重写：生成侧写的基线 `pi.system` 用 `edits` 省略保留的旧 `pi.system`（事实 #19）；原样丢弃会让 fork 的上下文多出父会话里已省略的系统消息。

| 上游给的 | durable 分叉点 |
| --- | --- |
| `position: "at"`, `entryId` | 活动视图中 `entryId` 及其之前的全部条目 |
| `position: "before"`, `entryId`（用户消息） | 活动视图中 `entryId` 之前的全部条目 |
| `position: "before"` 且切到视图开头 | 空会话（见上面第 4 步） |

#### 4.2.4 时机与切换流程

1. TUI：`/fork` 选择器与 `/clone` 完全用上游的，文案不变。
2. 处理器（`session_before_fork`，teardown 之前）：清空令牌 → `forkHost.planFork(entryId, position)` → 失败则 `notify` 并 `{ cancel: true }` → 成功则登记 `{ kind: "fork", plan }`，不取消。原版的事件先于上游的条目校验（事实见 §1.1），所以「条目不存在」「`before` 但不是用户消息」要在这里自己判。
3. 上游校验、teardown（流式中的回合先 abort 并落盘）、走内存分支、调工厂（`reason === "fork"`）。工厂不用 `options.sessionManager`——它是被上游就地改过的旧内存 manager。
4. 工厂：取令牌 → `createDurableTuiSession({ cwd: current.cwd, importPlan, seedAgent, sessionStartEvent, sidecar: { parent, title } })` → 失败走 §4.0 回退。
5. TUI 重绑后 `editor.setText(selectedText)`、`Forked to new session`——上游代码，无需改动。

`/fork` 在流式进行中：上游允许，teardown 会先 abort。读取分叉点发生在 abort 之前，只读已提交条目，不受影响；被 abort 的回合不进入 fork。

#### 4.2.5 facade 需要的新增点（A 与 B 共用）

`createDurableTuiSession` 的选项与返回值：

| 新增 | 用途 |
| --- | --- |
| 选项 `importPlan?: ImportPlan` | 打开 Harness 与根会话之后、取快照之前写入计划并校验；新目录带计划时同样重建转录（现在只有非新目录才重建，fork/durable-agent-session.ts:241） |
| 选项 `seedAgent?: { model?; thinkingLevel? }` | 新目录的初始 `configure` 用它覆盖默认初始模型（现 213-227）；优先级见 §4.1.5 |
| 选项 `sessionStartEvent?` | 透传给 `createAgentSessionFromServices` |
| 选项 `sidecar?: { title?; name?; importedFrom?; parent? }` | 创建时写入 `session.json` 的初始字段 |
| 返回 `cwd: string` 与 `conversationId: number` | 调用方记录 `current.cwd`（§4.1.7）；`conversationId` B1 恒为 1，为 B2 留口 |
| 返回 `activeEntries(): Promise<EntryRecord[]>` | 当前 `root.context(context).entries` 原序，供 `forkHost.planFork` 读 |
| 返回 `agentConfig(): Promise<{ model?: ModelRef; thinkingLevel?: string }>` | 当前 agent 配置，fork 的 `seedAgent` |
| `close(): Promise<void>` 返回在途关闭的 promise | 幂等且可等待完成；回退路径要先等旧 facade 关完（释放锁）再重开同一目录 |
| 失败路径删除本次新建的目录 | 释放锁之后、仅当 `location.created` 为真；否则空目录会被下一次 `-c` 挂上（事实 #6） |

压缩与 watch：B1 下切换就是「关一个 facade、开一个 facade」，全部是现有 `/sessions` 切换路径已有的行为，不需要新的处理。

#### 4.2.6 B1 与原版的差异（登记）

1. 不带扩展的会话文档；扩展若把状态存在 `store()/load()` 里，fork 从空开始。
2. 不带 compaction 之前的历史与累计用量。
3. 模型与思考档取父会话当前值，而非分叉点当时的值。
4. `/fork` 选择器只列活动段里的用户消息；原版遍历文件里全部条目（含被压缩掉的历史与其它分支，见 §1.1）。
5. 在保留段的第一条用户消息之前分叉，只能得到「摘要 + 空」，原版能得到未压缩的前缀。
6. 没有回溯到「被放弃分支」的会话内导航——那是 `/tree` 的事（见 4.3）。
7. 工厂失败回退后，TUI 仍会回填编辑器文本并显示 `Forked to new session` / `Cloned to new session`（modes/interactive-mode.ts:5861-5862、5891-5892）；`/resume` 与 `/import` 同理显示 `Resumed session`、`Session imported from: <path>`（6107、6951）。已知瑕疵：用户会先看到回退的 warning，再看到一条成功状态。

#### 4.2.7 B2 设计要点（备选，供改选时直接开工）

- **数据模型**：目录内多会话。`session.json` 新增可选 `conversations: [{ id, createdAt, updatedAt, name?, title?, parent? }]`；根会话的元数据继续用顶层字段，旧目录不需要迁移。
- **定位符**：会话身份从「目录 id」扩为「目录 id + 可选会话后缀」。carrier 路径对根会话保持 `<dir>/carrier.jsonl`，非根会话用 `<dir>/c-<n>/carrier.jsonl`；`durableIdFromCarrierPath` 的替代解析器同时接受两种形态，`session-guard.ts`、main.ts 工厂、`selectTuiSessionById` 同步改。
- **facade 参数化**：根会话句柄换成「当前会话」句柄；参数化点是事实 #8 流程里的全部使用点，外加 `rebuildTranscript` 的会话 id 参数、`baselineThroughEntryId`、`setCurrentTuiSessionId`。
- **时机**：处理器里用活着的 Harness 执行 `current.fork(at, …)`，durable 侧错误都在 teardown 之前暴露；工厂只负责重挂。
- **压缩与 watch**：切换会话 = 停 watch → 换句柄 → 重新取快照与基线 → 重开 watch；旧会话的手动压缩任务用 `Conversation.abort()` 收掉。
- **锁与并发**：同一目录两个进程仍然互斥。同进程内重挂必须先等旧 facade 关完。库里其它会话的未完成工作会被 `harness.resume()` 一并恢复，且没有按会话限定恢复范围的公开 API。

### 4.3 C. `/tree` 的近似

**与原版的差异**：原版的树导航留在同一个会话文件里，产生会话内分支；durable 没有会话内分支，「回到某个点继续」只能变成「从那个点分叉出一个新会话并切过去」。

**第一阶段（随 B 一起交付）**：保留现有守卫，只改提示文案，指向 `/fork`：`durable-tui: tree navigation is not supported here — use /fork to branch from a message (staying in the current session)`。

**第二阶段（可选，B 稳定后）**：在 `session_before_tree` 处理器里把导航翻译成 fork：

- 选中点是用户消息或 custom message → `position: "before"`；其它条目 → `position: "at"`。
- 处理器经 `globalThis.__durableTui.forkHost.forkAndSwitch(entryId, position)` 触发「fork 并切换」，返回 `{ cancel: true }`。`forkAndSwitch` 是 main.ts 的方法：生成计划 → 用工厂 fork 分支的同一套代码建好新目录 → 调 `runtimeHost.switchSession(<新目录>/carrier.jsonl)`（走现有 carrier 路径）。**不依赖 `ExtensionContext.switchSession`**——事件处理器里拿不到它（事实 #24）。原版「Summarize branch?」那一步无法去掉，用户选 `No summary` 即可（或设 `branchSummarySkipPrompt`）。
- 已知瑕疵：上游会在 `navigateTree` 返回 cancelled 后显示 `Navigation cancelled`，紧接着会话切换；扩展随后补一条 `Forked at this point and switched`。

第二阶段不建议和第一阶段一起做：它把「树」和「会话列表」耦合在一起（每导航一次多一个会话），收益不如风险明确。

## 5. 拆分（工作包表）

通用验证命令（由验证角色执行，不在实现包内）：类型 `npx tsc --noEmit`（仓库根）；单测 `cd packages/coding-agent && npx vitest --run test/<测试文件>`。下表每个包估计 ≤45 分钟。

| WP | 范围（估计） | 文件所有权 | 依赖 | 完成的定义 | 可并行 |
| --- | --- | --- | --- | --- | --- |
| WP0 只读核实 | §7 的 F1–F5 | 无（只读） | — | **已完成**，结论在 §7；需实跑的项归 WP9 | — |
| WP1 契约类型（30m） | 新建 `session-import-types.ts`：`ImportSource` / `ImportEntry` / `ImportPlan` / `SkipReason` / `ForkPlan` / `PendingSwitch` / `DurableTuiSeam` / `DurableTuiForkHost` / facade 新选项的类型，以及映射与分段函数的签名；只放类型与签名 | `session-import-types.ts`（新） | WP0 | `tsc --noEmit` 通过 | 最先；与 WP5b 并行 |
| WP2a 条目映射（45m） | 新建 `session-import-mapping.ts`：单个条目 → 草稿或丢弃原因（映射表每一行）；`context_edit` 预应用；`seedAgent`、`title`、`name` 提取 | `session-import-mapping.ts`（新）、`test/durable-tui-import-mapping.test.ts`（新） | WP1 | 单测覆盖映射表每一行：system（含 null content）、bashExecution（含 `excludeFromContext`）、custom、branch_summary 的包装串、context_edit 的字符串替换与 null 省略、未知类型；`seedAgent` 的「靠后者生效」与思考档缺省 `"off"` | 与 WP2b、WP3、WP3b、WP4a、WP5、WP6a 并行 |
| WP2b 计划器（45m） | 新建 `session-import-plan.ts`、`session-import-hash.ts`：`planImport(source)`——路径选择、三段式活动段裁剪、调用映射、计数、规范哈希、空计划判定 | `session-import-plan.ts`（新）、`session-import-hash.ts`（新）、`test/durable-tui-import-plan.test.ts`（新） | WP1（与 WP2a 按签名并行，联调在其后） | 单测：未压缩、压缩过、`firstKeptEntryId` 悬挂、保留段含旧 compaction 与 system、只剩 compaction、只有 header；`offBranch` / `preCompaction` / `keptCompaction` / `keptSystem` 计数；哈希：换行差异与迁移改写后相同、多出被丢弃分支后相同、活动段变化后不同 | 同上 |
| WP3 导入写入器（45m） | 新建 `session-import-write.ts`：`writeImportPlan` 单 commit（保留段 + 后续段先写，compaction 最后写并解析 `head`）；`verifyImport` | `session-import-write.ts`（新）、`test/durable-tui-import-write.test.ts`（新） | WP1 | 单测：写入后条目数、kinds、顺序与计划一致，compaction 的 `head` 等于保留段首条的新 id（三种解析各一例）；每个工具调用后面紧跟对应结果或合成的 `missing_result`；`aborted` / `error` / `deferred` 的 assistant 不在 `context().messages` 里；写入失败时零条目；`harness.inspect()` 无活动任务 | 与 WP2a、WP2b、WP3b、WP4a、WP5、WP6a 并行 |
| WP3b fork 计划器（40m） | 新建 `session-fork-plan.ts`：`planFork(viewEntries, cutEntryId, position)`，按数组下标切，重写 `head` 与 `edits` 目标，空切片，reset 标记 | `session-fork-plan.ts`（新）、`test/durable-tui-fork-plan.test.ts`（新） | WP1 | **单测必含：压缩过的父会话 + fork 在压缩后的用户消息**；另含：fork 在保留段的用户消息（只剩摘要）、`at` 叶子、带 `omit` edits 的基线条目、`before` 第一条用户消息（空会话）、`pi.reset` 之后；`before` 非用户消息 → 抛出 | 同上 |
| WP4a facade 接种（45m） | `durable-agent-session.ts`：选项 `importPlan` / `seedAgent` / `sessionStartEvent` / `sidecar`；顺序 `configure(seedAgent)` → 写计划 → 快照 → 重建；新目录带计划时重建转录；模型不可用降级；返回 `cwd` 与 `conversationId` | `durable-agent-session.ts`、`test/durable-tui-session-identity.test.ts` | WP1、WP3 | 单测：带 `importPlan` 创建 → 转录含导入条目且压缩会话可见；`seedAgent` 生效且优先于 CLI 模型；`sessionStartEvent.reason` 到达 `AgentSession`；`sidecar` 字段落盘；不带选项时行为与现在一致；计划写入失败 → 抛出 | 与 WP2b 联调并行；在 WP3 之后 |
| WP4b facade 关闭可等待 + 失败清理（35m） | `close()` 返回在途 promise（幂等）；失败路径在释放锁之后删除本次新建的目录；`session-location.ts` 提供 `discardCreatedLocation` | `durable-agent-session.ts`、`session-location.ts`、`test/durable-tui-session-identity.test.ts` | WP4a | 单测：并发两次 `close()` 在同一时刻完成且锁已释放；注入失败后新目录不存在、随后 `-c` 不会挂到它；既有目录失败时不删目录 | WP4a 之后 |
| WP5 sidecar 新字段与幂等查找（35m） | `TuiSessionMeta` 新增可选 `importedFrom` / `parent`；`writeInitialMeta` 接受初始字段；`updateMeta` 不覆盖它们；`findImportedByHash(root, hash)` | `session-meta.ts`、`test/durable-tui-session-meta.test.ts`（新） | WP1 | 单测：旧 sidecar（无新字段）读写不变；命中与未命中；命中目录缺 `session.sqlite` 时不返回 | 与 WP2a、WP2b、WP3、WP3b、WP6a 并行 |
| WP5b transcript-rebuild 补 `pi.system`（30m） | `pi.system` → `role: "system"` 的 message 条目，让 `_restoreToolsFromTranscript` 读得到导入会话与原生会话的工具负载；其余映射不变 | `transcript-rebuild.ts`、`test/durable-tui-transcript-rebuild.test.ts` | WP0 | 单测：重建后 `getBranch()` 含 role system 的 message 条目；对压缩会话 `buildContextEntries()` 排除保留段里的 system；既有断言不变。注意这是对所有已存会话生效的行为变化，重开旧会话的工具负载需实跑（WP9） | 与 WP1 及第 1 组并行 |
| WP6a seam 令牌（25m） | 新建 `session-import-seam.ts`：`globalThis` 上的令牌 set / take / clear；`removeImportCopy(targetPath, existedBefore)` 及三条守卫 | `session-import-seam.ts`（新）、`test/durable-tui-import-seam.test.ts`（新） | WP1 | 单测：take 后即空；不匹配的令牌被丢弃；清理函数在 `existedBefore` 为真时不删、路径为空时不删、正常时删 | 与第 1 组并行 |
| WP6b 切换宿主（45m） | 新建 `session-switch-host.ts`：`createRuntimeFactory(deps)`——carrier 用 `current.cwd` 解析；令牌校验；`reuse` 按 id 打开；`resume` / `import` 执行导入并清副本；`fork` 分支；失败回退；`current` 追踪。`createDurableTuiSession` 与副本清理经 deps 注入 | `session-switch-host.ts`（新）、`test/durable-tui-session-switch-host.test.ts`（新） | WP1、WP5、WP6a；选项名按 WP1 契约 | 单测（注入假 `createDurableTuiSession`）：carrier 在当前 cwd 与启动 cwd 不同时解析成功；令牌路径不一致 → 走原有逻辑；导入成功 → 副本清理调用一次，`destinationExistedBefore` 为真时不调用；工厂失败 → **新目录已删除、原目录可再开、`currentLocationId` 恢复**、诊断含 warning；回退也失败 → 重新抛出 | 在 WP5、WP6a 之后；与 WP4a 并行 |
| WP6c `/resume` 与 `/import` 接线（45m） | `session-guard.ts`：非 carrier 的 `resume` 目标改为「清空 → 预检 → 幂等查找 → 确认 → 登记」（4.1.6、4.1.7）；`main.ts`：接 `createRuntimeFactory`、更新 `__durableTui.session`、过期注释 | `session-guard.ts`、`main.ts`、`test/durable-tui-session-guard.test.ts` | WP2a、WP2b、WP3、WP4b、WP5、WP6a、WP6b | 单测：普通会话 → 确认 → `resume` 令牌；哈希命中 → 不确认 → `reuse` 令牌；选否 → 取消且令牌为空；损坏或空文件 → 取消并提示；原 cwd 缺失 → 不登记不取消；`/import` → `import` 令牌含 `destinationExistedBefore`；所有取消路径令牌为空 | 第 2 组之后 |
| WP7a facade 暴露 fork 所需（25m） | `activeEntries()` 与 `agentConfig()` | `durable-agent-session.ts`、`test/durable-tui-session-identity.test.ts` | WP4b、WP3b | 单测：`activeEntries()` 的顺序与 `root.context(context).entries` 一致；压缩会话里标记在前 | 与 WP6b、WP6c 并行 |
| WP7b `/fork` 接线与 `/tree` 文案（45m） | `session-guard.ts`：`session_before_fork` 改为「清空 → `forkHost.planFork` → 登记令牌」，`session_before_tree` 文案指向 `/fork`；`session-switch-host.ts`：`fork` 分支与 `forkHost` 挂载；`main.ts`：每次切换后更新 `forkHost` | `session-guard.ts`、`session-switch-host.ts`、`main.ts`、`test/durable-tui-session-guard.test.ts` | WP6c、WP7a、WP3b | 单测：三种分叉点各自生成正确计划；条目不存在与非用户消息 → 取消并提示；工厂失败 → 回退；`/clone` 走通；`/tree` 文案更新 | WP6c 与 WP7a 之后 |
| WP8 文档（30m） | `durable-tui/README.md`：三条命令的行为、确认与幂等、4.2.6 与 §4.1 的差异清单 | `durable-tui/README.md` | WP7b | README 与实际行为一致 | 与 WP9 并行 |
| WP9 e2e（验证角色） | `e2e/durable-tui/run.sh` 增场景，见下 | `e2e/durable-tui/run.sh`、`e2e/durable-tui/README.md` | WP7b | 各场景断言通过 | — |

**依赖顺序**：WP0 ✓ → WP1 → { WP2a ‖ WP2b ‖ WP3 ‖ WP3b ‖ WP5 ‖ WP5b ‖ WP6a } → { WP4a（WP3 之后）‖ WP6b（WP5、WP6a 之后）} → WP4b → WP6c → { WP7a（WP4b、WP3b 之后）} → WP7b → { WP8 ‖ WP9 }。

WP9 场景：

1. `/resume` 导入未压缩会话；导入压缩过的会话（含 system、bashExecution、custom message、branch_summary、context_edit、aborted assistant 的样本）；导入后能继续对话；重启后历史仍在。
2. 幂等：同一会话重复 `/resume` 不弹确认直接切换；给源文件追加一个回合后再 `/resume` → 新会话并提示。
3. `/import`：稳定目录里不残留副本，重复导入不产生 `-1`、`-2`；源文件在默认目录且同名时源文件不被删。
4. 跨 cwd：导入另一个 cwd 的会话后，`/sessions` 仍能切换（carrier 解析）。
5. 回退：需要故障注入——由验证角色在本地用临时补丁（不提交）让写入器抛错，实跑一次；断言新目录已删除、原目录可再开、退出提示里的 `locationId` 是原会话。
6. `/fork` 三种分叉点、`/clone`、压缩过的父会话上 fork；fork 后 `/sessions` 多一行；父子会话可在两个终端同时打开。
7. 确认框实跑（§7 F3）。
8. 回归：0.13.0 旧目录启动与重开（含 WP5b 带来的工具负载还原）；切换会话后 `/extensions` 启用扩展。

**分期建议**

| 期 | 内容 | 出口 |
| --- | --- | --- |
| 一 | WP1–WP6b：契约、映射、计划器、写入器、facade、sidecar、转录重建、令牌、切换宿主 | WP3 与 WP6b 的单测是这一期的门槛 |
| 二 | WP6c：`/resume`、`/import` 可用 | WP9 场景 1–5、7 |
| 三 | WP7a、WP7b：`/fork`、`/clone` 可用，`/tree` 文案更新 | WP9 场景 6、8 |
| 四（可选） | `/tree` 近似的第二阶段；或改选 B2 | 另行评估 |

**若改选 B2 的追加包**（替换 WP3b、WP7a、WP7b）：facade 根会话参数化（`durable-agent-session.ts`，需拆成两个包）；定位符解析与 carrier 扩展（`sessions-extension.ts`、`session-location.ts`）；`/sessions` 按会话列行（`sessions-extension.ts`）；同目录重挂时序（`main.ts`、`session-switch-host.ts`）。

## 6. 被否备选、风险与不可逆点

### 6.1 被否备选

| 决策点 | 采用 | 被否与理由 |
| --- | --- | --- |
| 导入的接线位置 | 处理器预检 + 工厂执行（`/resume`）；工厂执行 + 回退（`/import`） | 全在工厂里做：内容校验发生在 teardown 之后，坏文件 = 进程退出。否。全在处理器里做并自行触发切换：在上游 `switchSession` 的 emit 里再触发一次切换，会在旧会话的 runner 还在 emit 时把它 dispose；且事件处理器里拿不到 `switchSession`。否 |
| 历史写入方式 | `Conversation.commit` + `Tx.appendEntry` 单事务 | 用 `input` 提交重放用户消息：每条都会起一轮真实模型运行，不是导入。否。经 `pi.generation.beforeRequest` 注入：只影响单次请求、不落盘。否 |
| 写入的条目范围 | 活动段三段 | 只写 compaction 及之后：丢掉原版保留的、模型仍然看得到的保留段。否。写整条路径：TUI 与模型都看不到 compaction 之前的条目，只增加原样写入的条目面。否 |
| `context_edit` 的承载 | 写入前预应用 | 用 durable 的 `edits` 字段原样承载（能保留原消息的显示）：需要为编辑单独写载体条目，且 fork 复制时还要重写目标；`edits` 的写入侧约束未核实。留作后续改进 |
| 导入幂等键 | 规范内容哈希（计划的输出） | 源文件字节哈希：`SessionManager.open` 会改写源文件，`/import` 没有原始字节。否。header + 全部条目序列：多出被丢弃的分支也会判成「源变了」，重复导入同一可见内容。否。按源路径复用：内容变了仍复用，静默丢掉新增回合。否。永远新建：反复 `/resume` 同一个会话刷出一排重复会话。否 |
| `/resume` 是否确认 | 首次导入确认一次，幂等命中不确认（U1） | 不确认、只事后提示：把一次有副作用的拷贝藏在「恢复」后面。否 |
| fork 切点 | `ContextView.entries` 的数组下标 | 数值 id 比较：压缩过的会话里标记在前、保留条目 id 更小，比较结果错。否 |
| fork 落地方式 | B1 新目录（U2） | 见 4.2.1；B2 作为备选保留 |
| `/tree` | 第一阶段只改文案 | 直接上近似：把树导航和会话列表耦合，且状态行会先闪「已取消」。留第二阶段 |
| 在 durable 里建会话内树 | 不做 | 需要改 `core/session-manager.ts` 的树语义与 durable 的线性活动转录，两边都违反 R4 |

### 6.2 风险

| # | 风险 | 影响 | 缓解 |
| --- | --- | --- | --- |
| R1 | 原样写入的 `pi.*` 条目与 harness 自写条目行为不一致 | A 与 B1 全部不可用 | F1 已核实成立（进程内测试 8 条全过）；WP3 的校验单测作为每次上游同步后的回归门槛 |
| R2 | 用了 durable「保留给 pi core」的 `pi.` 条目 kind（约定，不强制） | 上游未来收紧或改形状 | 同 R1；写入器集中在一个文件 |
| R3 | `/import` 无 teardown 之前的校验 | 坏文件只能靠工厂回退兜底 | §4.0 回退；回退失败才会退出 |
| R4′ | fork 的模型取父会话当前值而非分叉点当时的值 | 用户在分叉点之后换过模型时，fork 的模型与原版不同 | 登记为差异（4.2.6） |
| R5 | 跨 cwd 导入后 carrier 解析失败 | 工厂抛错 = 进程退出 | WP6b 改用 `current.cwd` 并单测；WP9 场景 4 |
| R6 | 回退路径本身有漏洞（旧 facade 关不完、锁未释放） | 故障形态仍是进程退出 | WP4b 的可等待关闭；WP6b 单测覆盖回退；WP9 场景 5 实跑 |
| R7 | WP5b 对所有已存会话生效 | 旧会话重开时工具负载的还原结果与此前不同 | 既有单测不变 + WP9 场景 8 回归 |
| R8 | 诊断按文案去重 | 同一进程里第二次导入的提示不显示 | 登记为已知瑕疵 |
| R9 | 诊断经工厂返回值传递，依赖上游的重绑时序 | 上游若改了重绑流程，提示丢失 | 只影响提示，不影响导入结果 |
| R10 | `durable-agent-session.ts` 与 `main.ts` 是 WP4、WP7a 与 WP6c、WP7b 的串行瓶颈 | 排期 | 逻辑尽量放进新文件（切换宿主、计划器、写入器），这两个文件只留接线 |

### 6.3 不可逆点

- **已存会话目录的兼容（B1）**：存储布局不变。新字段（`importedFrom`、`parent`）都是 sidecar 上的可选字段，旧二进制读取时忽略。反向（旧二进制打开导入目录）：目录里是只有条目、没有提交记录的库，转录重建只读条目，应当能渲染——**未实跑验证**。
- **已存会话目录的兼容（B2）**：一旦在既有目录里创建了额外会话，它们不能搬出该目录。
- **写入即承诺**：导入会话与 fork 的库依赖 Harness 继续把原样写入的 `pi.*` 条目当作转录。这是本票最主要的长期承诺。
- **fork 的目录结构**：B1 与 B2 的 fork 在磁盘上形态不同，发布后不能互换。U2 已裁决 B1。
- **sidecar 的 `importedFrom.contentHash`**：哈希输入的定义一旦发布就不能改，否则已导入会话的幂等查找全部失效。WP1 定型时要把 canonicalJson 的规则写进类型注释。

## 7. 核实结论与仍需实跑的事项

### 7.1 核实结论（WP0）

| # | 结论 | 出处 |
| --- | --- | --- |
| F1 | **成立**。经 `root.commit` + `Tx.appendEntry` 写入的 `pi.user` / `pi.assistant`（含 toolCall）/ `pi.tool-result` / `pi.compaction` 在 `context()`、下一次请求、压缩范围选择上与 harness 自写一致（进程内测试 8 条全过）。细节：id 由 `storage.mintId()` 分配，`head: "self"` 解析为新 id；`byTaskId` 为 `undefined`；`pi.compaction` 必须带 `head`（数值 EntryId）；未完成工具调用的 assistant 在投影时合成 `missing_result` 结果、不落盘；`stopReason` 为 aborted / error / deferred 的 assistant 被排除出模型上下文（durable 固有语义，非导入特有） | durable/session/transaction.ts:443-464；durable/harness/context.ts:283-289、340-345、372-382 |
| F2 | **成立**。导入写入放在 facade 取快照之前时调度器仍是 paused，不派发任务。副作用：`Harness.open`（非 readOnly）把全库 running 任务改回 pending，库级、不按会话过滤 | durable/harness/scheduler.ts:443、483-523（508-511）、529-534、817-910；fork/durable-agent-session.ts:239 |
| F3 | `session_before_switch` 处理器里弹 `ctx.ui.confirm` **读码可行**（`emit` await 处理器；事件在 teardown 之前；对话框栈独立），**未实跑**。`/import` 触发事件时目标副本尚不存在，例外是源文件本身在默认会话目录且同名（`sourceAlreadyStored`） | core/extensions/runner.ts:1109-1134；modes/interactive-mode.ts:6053-6090、2954-3027；core/agent-session-runtime.ts:394-417 |
| F4 | **成立**（WP0 已实跑）。库级恢复：`open()` 扫全库、`resume()` 库级启用。这是 B2 被否的理由之一 | durable/harness/scheduler.ts:483-518、529-533 |
| F5 | `AgentSessionRuntimeDiagnostic = { type; message }`，TUI 经 `takeUnreportedDiagnostics` → `showRuntimeDiagnostics` 显示；事件处理器里拿不到 `switchSession`；上游读取器对 JSONL 坏行静默跳过，header 缺失则整份按空处理，末行缺换行时会改写源文件 | core/agent-session-services.ts:25-28；modes/interactive-mode.ts:767-771、2317-2327；core/extensions/runner.ts:897-965、1010-1046；core/session-manager.ts:619-673 |

已删掉的旧「未核实」项：facade 的 `SessionManager` 是 `inMemory`（fork/durable-agent-session.ts:256-258），`runtime.fork()` 必然走内存分支（core/agent-session-runtime.ts:313-373）；工厂用计划，不用上游改过的那个 manager。

### 7.2 仍需实跑（归 WP9，验证角色）

| # | 事项 |
| --- | --- |
| V1 | `session_before_switch` 里弹确认框的实际表现（F3） |
| V2 | 回退路径（需故障注入，WP9 场景 5） |
| V3 | 导入后继续对话、重启后历史仍在；压缩过的会话导入后下一次压缩的范围选择正确 |
| V4 | 旧二进制打开导入目录 |
| V5 | H1：含图片的用户消息导入后到达模型 |
| V6 | WP5b 之后重开既有会话，工具负载还原正确 |
| V7 | 切换会话后 `/extensions` 启用扩展是否作用于当前会话 |
| V8 | `/import` 副本清理与 `sourceAlreadyStored` |
| V9 | 跨 cwd 导入后 `/sessions` 切换 |
| V10 | fork 复制后的 `edits` 在新库里的投影与父会话一致 |

### 7.3 仍需读码（不阻塞设计）

| # | 事项 |
| --- | --- |
| C1 | `renderSessionItems` 对 `role: "system"` 的处理——决定 WP5b 之后 TUI 是否会显示系统消息（原版重开压缩会话时不显示，推断它被过滤，未读） |
| C2 | `compaction.systemMessage` 的生成条件——决定「不导入它」的影响面 |
| C3 | `assertSessionCwdExists`（core/session-cwd.ts:68）的函数体与 `MissingSessionCwdError.issue.fallbackCwd` 的取值 |
| C4 | durable `edits` 的写入侧约束（目标 id 是否必须小于载体条目、是否必须同会话）——只影响「后续改进」选项 |

## 8. 开放问题（需用户确认）

1. U3：同内容复用、内容变了新建（推荐），还是每次新建。
2. `/tree` 近似的第二阶段是否排期。
3. 思考档缺省：导入会话取原版语义 `"off"`（推荐，与原版恢复一致），还是取 durable 的设置默认值。

## 9. 自评审

- **薄弱点**：`/import` 没有 teardown 之前的校验，是 R4 下的结构性弱点而非实现疏漏。回退路径依赖「旧 facade 能在合理时间内关完」，这一段没有超时保护。B1 的保真度丢失里，「分叉点的模型」最可能被用户注意到。预应用 `context_edit` 会让导入会话的历史显示与原版不同。
- **隐藏耦合**：(1) fork 点的翻译依赖「内存转录的条目 id 等于 durable 条目 id 的字符串」这一恒等映射；上游若改变重建时的 id 策略，fork 点翻译会静默错位。(2) `/import` 与 `/resume` 在 `session_before_switch` 里无法按 `reason` 区分，只能按「目标文件当时是否存在」判断。(3) 工厂回退依赖 main.ts 记录的 `current` 在每次切换后都被更新——漏一处，回退就挂错目录。(4) 导入会话的幂等键依赖 `canonicalJson` 的规则，发布后不能改。(5) 跨 cwd 之后，`/sessions` 的正确性依赖 carrier 用 `current.cwd` 解析——这是本票引入的新前提，此前不成立也不需要。
- **单点故障**：`durable-agent-session.ts`（facade 选项、关闭时序、失败清理）与 `main.ts`（工厂接线）是 WP4a、WP4b、WP7a 与 WP6c、WP7b 的必经文件；逻辑已尽量移到新文件（`session-switch-host.ts`），但接线仍在这两处。工厂回退若有漏洞，故障形态仍是进程退出。

## 10. 执行状态

状态：WP0–WP9 与修复轮均已完成。

| WP | 状态 | 提交 |
| --- | --- | --- |
| WP0 只读核实 | 已完成 | —（设计票 `02f37edd1`、`ae639c826`） |
| WP1 契约类型 | 已完成 | `af7dbc82a`、`5ff83e094` |
| WP2a 条目映射 | 已完成 | `a858adfd9` |
| WP2b 计划器 | 已完成 | `ccac664b0` |
| WP3 导入写入器 | 已完成 | `6f9e01703`、`5ff83e094`（契约对齐） |
| WP3b fork 计划器 | 已完成 | `5339a18f8` |
| WP4a facade 接种 | 已完成 | `8e8946754` |
| WP4b 关闭可等待与失败清理 | 已完成 | `ef62b3e5d` |
| WP5 sidecar 与幂等查找 | 已完成 | `33c9f3539` |
| WP5b transcript-rebuild 补 `pi.system` | 已完成 | `e9f1deb01` |
| WP6a seam 令牌 | 已完成 | `03d1c4273` |
| WP6b 切换宿主 | 已完成 | `f50776bff`、`ec143355b` |
| WP6c `/resume` 与 `/import` 接线 | 已完成 | `8d112acbe` |
| WP7a facade 暴露 fork 所需 | 已完成 | `8e8946754`（实现）、`3abae17a4`（单测） |
| WP7b `/fork` 接线与 `/tree` 文案 | 已完成 | `4ebbdf4d5` |
| WP8 文档 | 已完成 | 本提交 |
| WP9 e2e | 已完成 | `d19b16f0b` |

修复轮：

| 项 | 状态 | 提交 |
| --- | --- | --- |
| FX1 发布形态入口执行 `main()` | 已完成 | `a908e5f5d` |
| FX2 导入/分叉保留段的 compaction head 锚定 | 已完成 | `41e59a91e` |
| FX3 关闭与失败回退时序（非锁步骤失败不退出、先删目录后释放锁） | 已完成 | `cbc2cfb51`、`44e40f220` |
| FX4 幂等查找的生效 cwd 与归一化 | 已完成 | `a9d592f43`、`98e2b8dda` |
| FX5 切换会话后的扩展（运行期追加来源随新 facade 加载、当前 session 引用） | 已完成 | `2f7b6074e` |
| FX6 `/import` 副本清理守卫与无建目录副作用、缺失 cwd 重试标志复位 | 已完成 | `fc186d4d9`、`e6a44ca94`、`001b0263d` |
| FX7 `/fork` 与 `/clone` 条目 id 命名空间、元数据叶子回落最近已映射条目 | 已完成 | `59ad4f414`、`33e824cc8`、`3a4c29e62`、`8900bb37e` |
| FX8 `/quit` 释放锁与 `/sessions` 容忍孤儿锁 | 已完成 | `8a710546f` |

## 11. 已知的遗留项

- **`/tree` 第二阶段（`forkAndSwitch`）未做**：`/tree` 仍只拒绝并提示指向 `/fork`；`DurableTuiForkHost` 上留有可选的 `forkAndSwitch?` 签名。
- **回退后的成功文案**：工厂失败回退到原会话后，上游仍显示 `Forked to new session` / `Cloned to new session` / `Resumed session` / `Session imported from: <path>`，用户先看到回退 warning 再看到成功状态。
- **诊断去重**：运行时诊断按「类型 + 文案」去重，同一进程里两次相同文案的导入提示第二次不显示。
- **`sourcePath` 在 `/import` 事件里拿不到**：`import` 令牌没有 `sourcePath`，副本清理的守卫以「事件前目标不存在（`destinationExistedBefore === false`）+ 位于该 cwd 的原版默认会话目录直接子项内」为准，登记时冻结解析后的目标路径；`sourceAlreadyStored` 的事件路径已存在，改走 `/resume` 流程（可按内容哈希复用，未命中时可能叠加一次导入确认），不清理该文件。
- **空切片按票放行**：`planFork` 允许空切片生成空 `ForkPlan`（等价 `/new` 加一条 `parent` 记录），不视为错误。
- **`context_edit` 对 `bashExecution` / `branch_summary` 不生效**：替换内容对这两类目标不生效（它们映射为普通用户消息后按原角色无法替换）；`replacement: null` 仍会丢弃目标。
- **其他与票面的出入**：§4.1.4 的「源内容变了」info 诊断（`Source changed since it was imported; imported as a new session`）未实现，源内容变化时按新内容哈希走首次导入流程（重新确认并新建会话，只有通用 `Imported N…` / `Not imported: …` 提示）；确认框实现文案为 `Import stock session` / `This is a stock pi session. Import a durable copy and switch to it? The original session file will not be modified.`（与 §4.1.7 措辞不同）。
