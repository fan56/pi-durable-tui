# 020 — MCP 工具曝光完整语义与 `before_agent_start` 的 `systemPrompt` 覆盖

日期：2026-12-19。状态：设计票（只设计，不实现）。修订：评审后第 1 版（同日）。基线：分支 `feat/tree-rpc-images`，main=`0c138ee96`；上游 earendil-works/pi v1.10.0，`@earendil-works/pi-durable` 1.10.0。

**修订期间代码在动（修订（评审后）新增）**：本次修订开始时 HEAD=`1aa27eee2`；修订过程中工作树里落了三个与本票直接相关的提交：`09719e147`（A-WP1a 曝光映射与提示收敛）、`c01244514`（A-WP2a 共享导出与 `bridge-prompt.ts`）、`6fc45b5ee`（B-WP1 请求期投影函数、token 键的 holder 与扩展）。修订结束时 HEAD=`6fc45b5ee`。本稿按该 HEAD 标注「已落地 / 未落地」：

- 已落地（2026-12-19 按分支 `feat/mcp-system-prompt` 逐项重核）：A-WP1a（`09719e147`）、A-WP2a-1、A-WP2a-2（`c01244514`）、B-WP1（`6fc45b5ee`）、A-WP0（`321ef5352`）、A-WP1b、A-WP2b、A-WP2c、B-WP2a、B-WP2b（后五项读码核实：facade 的 callable 缓存、`createBridgePromptExtension` 与 `createSystemPromptOverrideExtension` 均已安装，`systemPromptSources` 已接进 `createCodingRegistry`；排队竞速修复 `a56b42931`，集成回归 `523ae419b`）、1.5 档 A-WP3、A-WP4（`be761598d`、`ad940def9`）、第二档 A-WP5a（`adadf0ed5`、`724c0bb9e`、`2d190d5b5`）、A-WP5b（pending 同步，见 G5b 行）。
- 未落地：验证包 A-WP0v、A-WP1v、A-WP4v、A-WP6；B-WP3 只剩「print 模式下同样生效」未确认（§4.3 的其余断言已由 `523ae419b` 的真实 durable 集成回归覆盖：覆盖文本投影、`toolsAdded` 计数、context 处理器先于投影、settle 清空、排队 / abort / steer 各路径）；G6（`mcp_servers` 段）与 G7（`prepareLoadout`）维持「登记差异，不做」。

**行号说明**：文中行号是写票时的快照。`fork/durable-agent-session.ts` 在评审期间从 38 行 diff 涨到 149 行，`fork/prompt.ts` 从 77 行涨到 147 行，行号已漂移；本次修订按 HEAD `6fc45b5ee` 重取了 facade、`prompt.ts`、`bridge-prompt.ts`、`tool-bridge.ts`、`exposure-mapping.ts`、`harness-setup.ts`、`system-prompt-override.ts` 的行号，其余文件的行号沿用原稿或调查员读码时的记录。**行号只作定位参考，以当前代码为准。**

本文接手票 014 §8 预留但从未写出的两项：「018（MCP 完整 codemode 语义 / 非 direct 曝光）」与「015 的 `systemPrompt` 覆盖部分」。

路径简称：fork/ = `packages/coding-agent/src/experimental/durable-tui/`；core/ = `packages/coding-agent/src/core/`；ext/ = `packages/coding-agent/src/extensions/`；durable/ = `packages/durable/src/`；orchestrator/ = `~/.pi/agent/npm/node_modules/@aiwayds/pi-orchestrator/`。

标记「修订（评审后）」的小节或表格行是本次改动处；未标记处与原稿一致。

## 0. 结论

修订（评审后）：分档由两档改为三档，并新增一项第一档必做。

| 项 | 建议 | 一句话理由 |
| --- | --- | --- |
| (A0) 第一档·新增：内置 MCP 扩展加载接线 | **必做**（1 个工作包 + 1 个验证包，≤30 / ≤45 分钟） | durable-tui 默认不加载 pi 的任何内置扩展，不显式 `-e` 时 MCP 完全不工作；e2e 是靠 `-e` 绕过的。改一处 facade 调用即可 |
| (A1) 第一档：`model-only` 精确映射、降级提示收敛 | 做。**映射已落地**（`09719e147`），剩 facade 可调用面 1 个工作包（≤30 分钟） | 风险只有一个已列明的假设（H-A1）；「1 non-direct tool」提示在 9 包环境下不再出现，待验证 |
| (A2) 第一档：桥接工具的 `promptSnippet` / `promptGuidelines` 进系统提示 | 做。**扩展本体已落地**（`c01244514`），剩 facade 安装 1 个工作包（≤30 分钟）；已落地代码与评审 P1-2 有一处偏差（两份目录缓存） | 当前就影响 9 包：pi-topic-memory 的 5 个工具靠 `promptSnippet` 承载使用指引，fork 里全部丢失。扩展没装，运行时仍然丢 |
| (B) `systemPrompt` 覆盖 | 第一档内做最小实现，**排期紧张时第一个砍**。**投影本体已落地**（`6fc45b5ee`），剩 facade 接线与验证 3 个工作包 | 机制已读清；9 包目前无人依赖；它是 README「Not wired」里可以摘掉的一项。扩展没接进 facade，运行时覆盖仍不生效 |
| (A3/A4) 1.5 档：MCP 发现工具（durable 的 codemode 与 `tool_search`）与自动激活链路 | 下一版**建议做**（2 个工作包 + 1 个验证包） | A0 落地后，只要配了默认曝光的 MCP 服务器，交互 TUI 就会弹一条与事实不符的警告；做完这两包警告消失。排期不允许时接受警告并写进 README |
| (A5) 第二档：完整抓取对齐（曝光与命名空间映射、pending 同步、验证） | 触发条件成立后做（3 个工作包） | 本机没有任何 MCP 配置，9 包里没有 `codemode` / `deferred` 曝光的工具；成本与风险集中在这里 |
| (A2c) `pi-prompt` 三个漏传参数的接线 | 建议做·可砍（1 个工作包，≤30 分钟） | getter 管道已随 `c01244514` 落在 `prompt.ts`，只差把 resourceLoader 的 getter 传进去 |
| (B) 重启续跑时保持覆盖 | 不做，登记为差异 | 上游重启后 run 不续跑，没有对应场景；补齐要引入新的持久化条目 |

对任务书的两处更正（读码结论，见 §1.3）：

1. v1.10.0 的 `BeforeAgentStartEventResult.systemPrompt` 只有 `string` 一种形态，不存在 `{ prompt, instructions? }`（core/extensions/types.ts:1545-1549）。
2. 覆盖的生效范围是「本次 run」，不是持续生效，也不写进转录（core/agent-session.ts:2044、2105）。

修订（评审后）第三处更正：原稿 §9 自评审里「`pi-prompt` 漏传设置里的 `promptGuidelines`」的说法有误。源码里没有设置级的 `promptGuidelines`，只有每个工具定义的 `promptGuidelines`（由 A2 覆盖）。真正漏传的是 `appendSystemPrompt`、`customPrompt`、`model` 三项，见 S-5。

## 1. 现状盘点

### 1.1 上游的曝光机制

| # | 事实 | 出处 |
| --- | --- | --- |
| U-1 | `ToolExposure = direct \| model-only \| codemode \| deferred \| hidden`。`direct`：激活时声明且脚本可调；`model-only`：声明但脚本永不可调；`codemode`：注册即可被脚本调，除非显式激活否则不声明；`deferred`：同 `codemode`，但 codemode 段落不列、`tool_search` 能找到；`hidden`：不可达。 | core/extensions/types.ts:533-547 |
| U-2 | 声明集就是激活集（`getActiveToolNames()` = `agent.state.tools`）。`direct` / `model-only` 注册即激活（`defaultActive !== false`）。任何非 hidden 工具都可以被显式激活，激活后即「已声明」。 | core/agent-session.ts:1614-1616、1711-1721、3843-3851 |
| U-3 | 脚本可调用集 = `codemode` ∪ `deferred` ∪（`direct` 且激活）。 | core/agent-session.ts:1694-1703 |
| U-4 | MCP 默认曝光是 `codemode`；`direct` 工具若参数名被 provider 拒绝会降级成 `codemode`；服务器含 codemode / deferred 工具时自动激活 `codemode` 或 `tool_search`，前提是该工具声明了 `reachesTools`；连接期间登记 pending namespace。 | ext/mcp/index.ts:145-147、158-160、532-570、578-587 |
| U-5 | MCP 与 codemode 两个内置扩展都在 `before_agent_start` 里改 `event.systemPromptOptions.sections`（分别写 `mcp_servers` 段与 `codemode` 段）。 | ext/mcp/index.ts:1262-1280；ext/codemode/index.ts:55-73 |
| U-6 | `tool_search`：`exposure: "model-only"`、`reachesTools: () => "all"`；搜索 `codemode` 与 `deferred` 两种曝光里未激活的工具，命中后 `setActiveTools([...active, ...matches])`，被装载的工具此后可直接调用。 | ext/tool-search/tool.ts:48-50、56-84、102-104 |
| U-7 | `codemode` 工具：`exposure: "model-only"`，带 `prepareLoadout`（`codemode.mode: "only"` 时隐藏 direct 工具的声明并改写描述）。 | ext/codemode/tool.ts:222-242、255 |
| U-8 | 系统提示的 `tools` / `rules` 段为所有已声明工具渲染 `promptSnippet` 与 `promptGuidelines`，不限于内置工具。 | core/system-prompt.ts:150-204；core/agent-session.ts:3764-3780 |
| U-9（修订（评审后）新增） | `reachesTools` 的两个契约值：`codemode` 是 `() => []`（脚本调用时各自等自己的服务器，不提前等）；`tool_search` 是 `() => "all"`（运行前等所有就绪的服务器）。两个消费点：`ensureDiscoveryActive` 的 `hasReachingTool`，以及 `tool_call` 处理器里的 `reach = tool.reachesTools?.(event.input)` → `reachesServer(reach, name)`。 | ext/codemode/tool.ts:259；ext/tool-search/tool.ts:104；ext/mcp/index.ts:544-547、1297-1302 |
| U-10（修订（评审后）新增） | 上游 `codemode` / `tool_search` 工具定义都没有 `defaultActive` 声明（按 U-2 注册即激活）。上游是否按设置决定安装 codemode，本轮未读码，见 §8 N-7。 | `grep defaultActive` 在 ext/codemode/tool.ts、ext/tool-search/tool.ts 无命中 |

### 1.2 fork 与 durable 的现状

| # | 事实 | 出处 |
| --- | --- | --- |
| F-0（修订（评审后）新增） | **durable-tui 默认不加载 pi 的任何内置扩展。** 四个内置扩展（`llama.cpp`、`codemode`、`tool-search`、`mcp`，后三者 `replaceable`，全部 `builtin`）在上游经 `resourceLoaderOptions.extensionFactories` 传入；facade 只在 `noExtensions` / `extraExtensions` 有值时才传 `resourceLoaderOptions`，且从不传 `extensionFactories`。后果：不显式 `-e` 时 `builtin:mcp` 不加载，MCP 完全不工作。e2e 的 `BOOT_ARGS=(-ne -e "$MCP_BUILTIN")`，其中 `MCP_BUILTIN` 是 `ext/mcp/index.ts` 的**文件路径**，即 e2e 是把 MCP 当普通文件扩展加载来绕过的。 | ext/index.ts:8-14；fork/durable-agent-session.ts:185-197；上游 src/main.ts:622、860-874；e2e/durable-tui/run.sh:20、356 |
| F-0a（修订（评审后）新增） | 加载器对 `builtin:<name>` 的既有规则，facade 接上后自动继承：默认加载；`--no-extensions`（`noExtensions: true`）下只剩 `-e` 指定的路径；settings 的 `extensions` 里写 `-builtin:<name>` 可禁用；`replaceable` 的内置扩展在别的扩展注册了同名的工具 / 命令 / flag 时被让出并告警（`/mcp` 被第三方 MCP 扩展注册时 `builtin:mcp` 不加载）。 | core/resource-loader.ts:146-176、624-628；core/extensions/types.ts:2104-2116 |
| F-1（修订（评审后）改写） | 曝光映射，`09719e147` 已落地：`mapToolExposure()` 把 `model-only` 精确映射为 `callers: ["model"]`；`codemode` / `deferred` 仍按 direct 镜像并标记降级；`hidden` 跳过。降级提示每个桥只打一次，只在确有 `codemode` / `deferred` 被按 direct 镜像时打，文案列出工具名与曝光。措辞修订（0.16.0 评审 P2-7）：该降级路径在生产不可达——门面恒传 `discoveryToolsAvailable: true`，发现工具安装失败会让会话创建失败并报错，不会静默降级。函数只接曝光、不接 `ToolInfo`，所以不产出 `namespace`。`builtin:codemode`、`builtin:tool-search`、`builtin:llama.cpp` 与 stable 基础工具不镜像；`builtin:mcp` 在镜像白名单里（「however it was loaded」，文件路径加载与 `builtin:mcp` 两种来源都镜像）。 | fork/exposure-mapping.ts:49-60；fork/tool-bridge.ts:11-21、60、251、284-306 |
| F-2 | durable 侧没有装 codemode 与 tool-search：注册表里只有 `CodingTools`、`pi-prompt`、`pi-context-events`，facade 另装 `Subagent` 与工具桥。 | fork/harness-setup.ts:61-70；fork/durable-agent-session.ts:203-206、759-768 |
| F-3 | facade 的工具面：`getActiveToolNames` 返回 durable 当前提供的工具；`getCallableToolNames` 目前**等于**全部已激活工具；`getAllTools` 从 durable 注册表反推（桥接工具保留原 `exposure` / `namespace` / `reachesTools`，非桥接工具一律报 `exposure: "direct"`）；`setActiveToolsByName` 落成 `tools: { remove }`；runner 的 `getAllTools` / `getActiveTools` / `setActiveTools` 被改绑到这个 proxy。 | fork/durable-agent-session.ts:1671-1724、1748-1779 |
| F-3a（修订（评审后）新增） | facade 的工具缓存：`refreshToolCache(tools)` 把 durable `agent.tools` 写进 `toolRegistrations` 与 `activeToolNames`。触发点有三处：注册表变化（`registry.subscribe`）、`pi.agent` 文档变化、`setActiveToolsByName` 完成后。`agent.callable` 目前不缓存，且它是异步取的。stable 侧 `ctx.executeTool` 走 core 的 `_getCallableTools`（本就排除 model-only），不经 facade proxy。 | fork/durable-agent-session.ts:783-803、874-879、1717-1718 |
| F-3b（修订（评审后）新增） | 工具桥的同步触发点：`internals.onToolRegistryRefresh(() => toolBridge.sync())`，外加 `reconcileToolBridge()`（激活集变化时）。桥读的是**原始** stable session 的工具表，不是 proxy，所以 facade 报出去的 durable 工具不会被桥再镜像回去。 | fork/durable-agent-session.ts:759-776、802、1243、1721 |
| F-4（修订（评审后）改写） | `pi-prompt` 原本只渲染 read / bash / edit / write 四个工具的 snippet 与 guideline；durable 的 `ToolRegistration` 没有承载 `promptSnippet` 的字段。**截至 HEAD `c01244514`**：`fork/prompt.ts` 已导出共享的 `loadPiPromptResources` / `buildPiPromptSections` / `SystemPromptSources`，`fork/bridge-prompt.ts` 已存在并有单测；但 `createBridgePromptExtension` 在 src 下**没有任何调用点**（`harness-setup.ts` 与 facade 都没导入），所以运行时桥接工具的 `promptSnippet` / `promptGuidelines` 仍然不进系统提示。 | fork/prompt.ts:26-111、117-147；fork/bridge-prompt.ts:53-104；`grep createBridgePromptExtension packages/coding-agent/src` 只有定义处 |
| F-5 | `before_agent_start` 的结果只取 `messages`，`systemPromptOptions` 整体丢弃：处理器写的段落、`systemPrompt` 覆盖都不生效；有覆盖时提示一次。 | fork/prompt-parity.ts:98-109；fork/durable-agent-session.ts:374-386、397-416 |
| F-6（修订（评审后）新增） | `pi.generation` 的 `beforeRequest` 钩子按扩展安装顺序**串行**执行；处理器抛错只上报，不影响后续处理器。fork 的安装序：`CodingTools` → `pi-prompt` → `pi-context-events` → `Subagent` → 工具桥（运行时 reinstall）。fork 默认不写 `pi.agent` 文档的 `extensions` 数组。 | durable/harness/scheduler.ts:2801-2817；durable/harness/agent.ts:218-230、353-372；durable/harness/registry.ts:31-33、76 |
| F-7（修订（评审后）新增） | `pi-prompt` 的段落用 `section(key, render, { tag: false })`：内建段落自带标签，不能再包一层。已落地的 `bridge-prompt.ts` 用展开（`...wrapped`）保留被包装段落的 `tag: false`，单测里有 `expect(wrappedSection.tag).toBe(false)`。 | fork/prompt.ts:145；fork/bridge-prompt.ts:95-101；test/durable-tui-bridge-prompt.test.ts:107-128 |
| F-8（修订（评审后）新增） | QuickJS sandbox 可由 fork 层独立构造：`CodemodeSandbox`（`@earendil-works/pi-codemode`，host.ts:84-86），wasm 与 worker 复用 `getQuickJSWasmPath()` 与 `getCodemodeWorkerSpecifier()`（`packages/coding-agent/src/config.ts`）；worker 产物 `dist/bundle/chunks/codemode-worker.js` 已由现有构建脚本产出；依赖都在 coding-agent 的直接依赖里。 | 调查员读码 |
| F-9（修订（评审后）新增） | durable 的 `createCodemodeExtension({ sandbox })` 注册 `codemode` 工具（`callers: ["model"]`）加 `createModelTools()` 的内部工具（前缀 `pi.codemode.`，`callers: ["tools"]`，不进 `agent.tools`）；自带 `codemode` 段。`createToolSearchExtension()` 注册 `tool_search`（`callers: ["model"]`），只搜 `agent.deferred`，搜索目录不带命名空间。两者从 `@earendil-works/pi-durable/codemode` 与 `/tool-search` 导出。 | durable/codemode/codemode.ts:235-272；durable/codemode/models.ts:26、255-276；durable/tool-search/tool-search.ts:28-67；durable/tool-search/index.ts:2；durable/codemode/index.ts:10 |
| F-10（修订（评审后）新增） | durable-tui 的 CLI 没有解析 `--system-prompt` / `--append-system-prompt`：usage 只有 `-c`、`--session`、`--provider`、`--model`、`-ne`、`--with-extensions`、`-e`、`--list`、`-v`。 | fork/main.ts:307 |
| D-1 | `ToolRegistration.callers`（`model` / `tools`，默认两者）与 `deferred: true`。`Agent.tools`（提供给模型的）/ `callable`（嵌套调用可解析的）/ `deferred`（可被模型调但尚未提供的）由此解析。 | durable/harness/types.ts:460-472；durable/harness/agent.ts:294-302、324-335 |
| D-2 | 装载状态存在会话的 `pi.agent` 文档（`modelTools` 的 `add`），跨压缩与重启保留。 | durable/harness/types.ts:596-604；durable/CHANGELOG.md 1.3.0 |
| D-3 | `@earendil-works/pi-durable/tool-search`：`callers: ["model"]`，只搜 `agent.deferred`，命中后 `control.addTools`。搜索目录里不带命名空间。 | durable/tool-search/tool-search.ts |
| D-4 | `@earendil-works/pi-durable/codemode`：`createCodemodeExtension({ sandbox, ... })`，**sandbox 必须由宿主提供**（`CodemodeSandboxBase`）；工具 `callers: ["model"]`；自带 `codemode` 段（inlineBudget 默认 0）与 `api()` / `searchTools()` / `describeNamespace()`。 | durable/codemode/codemode.ts:222、243、252；durable/codemode/describe.ts |
| D-5 | 命名空间：`Extension.namespace` / `Extension.namespaces` / `ToolRegistration.namespace`；`ToolNamespace = { name, description, instructions?, pending? }`，`description` 必填，没有 `aliases`。 | durable/harness/types.ts:533-555；durable/harness/namespaces.ts |
| D-5a（修订（评审后）新增） | 形状差异（读码确认）：core 的 `ToolNamespace` 是 `{ name, aliases?, description?, instructions? }`，`description` 可选、带 `aliases`；durable 的 `description` 必填、无 `aliases`。映射规则：`description` 缺省补空串，`aliases` 丢弃。 | core/extensions/types.ts:565-579；durable/harness/types.ts:533-538 |
| D-6 | `wrapSection()` 公开导出：可以包装别的扩展的某个段落的 render，不必改它的属主。 | packages/durable/src/index.ts:34；durable/harness/define.ts:61-66；durable/harness/types.ts:517-522 |
| D-7 | `pi.generation` 的 `beforeRequest` 钩子只拿到 `{ messages }`，只能整体替换消息，结果只用于本次请求。 | durable/harness/types.ts:1129-1136；durable/harness/generation.ts:307-316 |
| D-8 | 工具声明住在 system 消息里：`planSystemEntry` 把 `toolsAdded` / `toolsRemoved` 写进 `pi.system` 条目。工具轮用 `getCurrentTools(request.messages)` 判定「本次请求提供过哪些工具」，而 `request.messages` 是钩子**之前**的视图。 | durable/harness/prompt.ts:61-88；durable/harness/generation.ts:240-251、323、1172 |
| D-9 | `AgentState.instructions`：会话级字符串，作为保留段渲染在所有扩展段落**之后**，是追加不是替换。 | durable/harness/types.ts `AgentState.instructions`；durable/harness/agent.ts:304-306 |
| D-10 | 压缩任务走 `beforeCompact` 钩子，不走 `beforeRequest`：compaction.ts 只挂 `beforeCompact`，summarize 走 `runtime.models.completeSimple`。`beforeRequest` 的唯一分发点在 generation.ts:312。 | durable/harness/compaction.ts:146；durable/harness/generation.ts:312 |

### 1.3 `systemPrompt` 覆盖的上游语义（读码确认）

| # | 事实 | 出处 |
| --- | --- | --- |
| S-1 | 处理器按注册顺序执行；后面的处理器通过 `event.systemPrompt` 看到前面处理器的覆盖结果；`result.systemPrompt !== undefined` 时写入 `currentOptions.forceSystemPrompt`。处理器抛错只上报，不影响其它处理器。 | core/extensions/runner.ts:1439-1491 |
| S-2 | 生命周期是「本次 run」：`_prepareRun` 写入 `_runSystemPromptOptions`，每轮请求前重算，整个 run（含 `agent_before_settle` 续跑）结束后的 `finally` 清空。只在内存里，不写转录。 | core/agent-session.ts:996-1005、2044、2105 |
| S-3 | 生效方式是请求期投影：`transformContext` 把所有 system 消息折叠成一条头部消息 `{ role: "system", content: forced, toolsAdded: 当前全部工具, timestamp }`，丢弃其余 system 消息与其中的段落。工具声明因此保留，段落整体替换。投影排在 `context` 处理器之后。 | core/agent-session.ts:1931-1947；packages/ai/src/utils/transcript.ts:73-93 |
| S-4 | 处理器对 `systemPromptOptions.sections` 的修改是另一条路径：经 `_preparePromptAndToolLoadout` 算出段落 diff，作为一条 system 消息**写进转录**，持续到下次变更。 | core/agent-session.ts:1880-1894、2104-2107 |
| S-5（修订（评审后）新增） | 上游 `_rebuildSystemPrompt` 调 `buildSystemPromptSections` 时传了 `customPrompt`（`resourceLoader.getSystemPrompt()`）、`appendSystemPrompt`（`getAppendSystemPrompt()` 用 `\n\n` 连接）、`model`（`_promptModel()`，按请求时的当前模型）。**截至 HEAD `c01244514`**：`fork/prompt.ts` 已有 `SystemPromptSources`（三个 getter，每次渲染时读取）并传给构建函数；但 `harness-setup.ts` 仍以 `createPiPrompt(settingsManager, cwd)` 调用、不传 `sources`，所以三项在运行时仍为空。 | core/agent-session.ts:1841-1865；fork/prompt.ts:37-44、101-110；fork/harness-setup.ts:68 |

S-4 说明 fork 丢弃 `systemPromptOptions` 丢掉的不止是覆盖，还有段落变更。内置的 codemode 与 MCP 扩展正是靠这条路写提示段落的。修订（评审后）：A0 接上 `builtin:mcp` 之后，MCP 的 `before_agent_start` 处理器会在 fork 里真的跑起来并写 `mcp_servers` 段，但该段落仍被 F-5 丢弃，见 G6。

### 1.4 用户环境

| # | 事实 | 出处 |
| --- | --- | --- |
| P-1 | 9 个包里声明非 direct 曝光的只有 orchestrator 的 4 个工具：`orchestrator_handoff`、`git_inspect`、`todo_write`、`ask_user_question`，全部是 `model-only`，且没有 `defaultActive: false`（注册即声明）。`orchestrator_handoff` 在扩展工厂里同步注册，其余 3 个在 `session_start` 才探测注册。7 个本地包没有任何 `exposure` 声明。 | orchestrator/src/tools/handoff.ts:80、git-inspect.ts:101、todo-write.ts:115、ask-user-question.ts:193；orchestrator/src/tools/registry.ts:22-31、39-61 |
| P-2 | 本机没有 MCP 配置：`~/.pi/agent/mcp.json`、仓库根与 worktree 的 `.pi/mcp.json` 都不存在。其它 cwd 的项目级配置未查。 | `ls` 结果 |
| P-3 | pi-topic-memory 注册 5 个工具，每个都带 `promptSnippet`，其设计说明写明「靠工具 `promptSnippet` 承载使用指引」。其余 6 个本地包不注册工具。orchestrator 的工具明确不带 snippet / guideline，注释说它「只由激活时的角色段落描述」；票 014 §2 #17 记录 orchestrator 依赖 `context_with_system`（fork 已接），但角色段落具体经哪条路写入，本轮未读码确认。 | `~/repo/pi-topic-memory/tools.ts:4-6、70-240`；orchestrator/src/tools/handoff.ts:78-79 |
| P-4 | 9 个包里没有任何 `before_agent_start` 处理器返回 `systemPrompt`，也没有任何包改 `systemPromptOptions.sections`：orchestrator 的处理器只返回 `undefined`，注释写明「(we return neither)」；topic-memory 返回 custom message；另外 5 个本地包不监听该事件；awesome-pi-themes 无命中。 | orchestrator/src/runtime/hooks.ts:23、713-800；`~/repo/pi-topic-memory/index.ts:288-355`；各包 grep |

### 1.5 未验证（只读推断，未实跑）

修订（评审后）：原 V-1 到 V-5、V-7、V-8 已由调查员读码或实跑确认，移到 §1.6；这里只剩仍未核实的项。新编号 N-x，§8 给出核实方式与影响的工作包。

| # | 推断 | 依据 |
| --- | --- | --- |
| V-6 | 用户其它项目目录是否有 `.pi/mcp.json` | 未查 |
| N-1 | durable codemode 的内部工具（`pi.codemode.*`，`callers: ["tools"]`）不会经 facade 额外暴露：facade 的 `getAllTools` 与 `getToolDefinition` 只遍历 `agent.tools` 的缓存，内部工具不在其中。 | F-3、F-3a、F-9 |
| N-2 | stable 的 `ctx.executeTool` 调 model-only 工具本就不允许（H-A1 的支点之一）。 | 调查员读码：走 core 的 `_getCallableTools` |

### 1.6 评审后核实结果（调查员读码或实跑，直接采信）

| # | 原编号 | 结论 |
| --- | --- | --- |
| C-1 | V-3 | **证实**。`beforeRequest` 钩子按安装顺序串行执行，见 F-6。 |
| C-2 | V-4 | **证实可做**。`CodemodeSandbox` 可由 fork 层直接构造，见 F-8。 |
| C-3 | V-5 | **部分证实**。`runtime.pendingNamespaces` 是私有表，唯一读取入口是 `pi.getPendingNamespaces()`，只能在扩展 handler 内调；facade 直接读不到，须经 stable 侧的扩展工厂。 |
| C-4 | V-7 | **证实**。压缩的 summarize 请求不经 `GenerationTask` 的 `beforeRequest`，见 D-10。 |
| C-5 | V-8 | **部分证实**。服务器列表可取：`loadMcpConfig()`（ext/mcp/config.ts:138-149）、`pi.getMcpServers()`（core/extensions/types.ts:1995）、`renderServersSection()`（ext/mcp/index.ts:207）都可用；连接状态与 server instructions 在 MCP 扩展闭包里，无公开入口。 |
| C-6 | V-1 | **实跑证实**。stderr 首条提示是 `tool bridge mirrored 1 non-direct tool(s) as direct`，对应 `orchestrator_handoff`（model-only）；到 `before_agent_start` 时 4 个 model-only 工具都在激活集里。该实跑早于 `09719e147`；落地后 model-only 不再计入降级提示，这一点尚未实跑确认。 |
| C-7 | V-2 | **实跑证实**。配一个本地假 MCP 服务器（默认曝光 codemode）后，交互 TUI 出现上游警告 `MCP tools are only reachable from the codemode or tool_search tool, but neither is active; they cannot be called.`（ext/mcp/index.ts:566），而 MCP 工具实际已被镜像成 direct、可以调用。print 模式下 `ctx.ui.notify` 是 no-op，该警告只在交互 TUI 可见。 |
| C-8 | 新发现 | 见 F-0：durable-tui 默认不加载任何内置扩展。 |

## 2. 约束与假设

**约束**

- R4（同票 014 / 016）：优先只加新文件，不改 `core/` 与 `packages/durable/`；`packages/durable/src/harness/**` 只能经公开契约扩展；改上游文件须先开票。
- 本票所有改动都落在 fork/：新文件，或 fork 自有文件（`tool-bridge.ts`、`prompt.ts`、`prompt-parity.ts`、`durable-agent-session.ts`、`harness-setup.ts`）。这些是从 `src/experimental/durable/` 搬进 fork 层的文件，不是上游 `core/`。
- 不碰 `main.ts`、`print-mode-entry.ts`、`e2e/durable-tui/`、dist（另有实施员在改）。本票的工作包都不需要动它们；e2e 的 `BOOT_ARGS` 与 README 的改动以建议形式附在文末。
- `durable-agent-session.ts` 是串行瓶颈：落到它的改动合并给同一位实施员一次做完（§10.3 车道 D）。
- 修订（评审后）新增：只接 `builtin:mcp`，不把 `builtin:codemode` / `builtin:tool-search` / `builtin:llama.cpp` 直接加载进 stable session。它们不在桥的白名单里（F-1），加载后只会在 stable 的工具表里注册出模型看不到、也调不到的半可用工具。
- 修订（评审后）新增：假警告（C-7）不允许用「静默不工作」换取。A0 落地后到 1.5 档完成前，警告存在且与事实不符，必须写进 README；1.5 档的 A4 负责让它消失。

**假设**

- H-A1：orchestrator 的 4 个 model-only 工具没有任何调用方经 `ctx.executeTool()` 调它们。依据：上游 model-only 的定义就是「脚本不可调」，所以在上游也没有合法调用方；stable 侧 `ctx.executeTool` 走 core 的 `_getCallableTools`（F-3a）。
- H-B1：pi-ai 的 `streamSimple` 对「单条头部 system 消息带完整 `toolsAdded`」的形态能正确向 provider 声明工具。依据：上游的覆盖投影产出的就是这个形态（S-3）。未在 durable 的请求路径上实跑。
- H-C1（修订（评审后）新增）：A0 接上 `builtin:mcp` 后，MCP 服务器随每个 facade 的创建而连接、随销毁而关闭；`session-switch-host` 切换会话时旧连接被关闭。未读码确认，见 §8 N-8。

## 3. 方案 (A)：MCP 工具曝光

### 3.1 映射表：上游曝光到 durable 机制

| 上游曝光 | 上游语义 | durable 对应 | 对应程度 |
| --- | --- | --- | --- |
| `direct` | 激活时声明，激活时脚本可调 | 默认 `callers`；进 `tools` 启用集 | 一一对应（现状已如此） |
| `model-only` | 声明，脚本不可调 | `callers: ["model"]` | 一一对应。修订（评审后）：`09719e147` 已落地 |
| `codemode` | 不声明；脚本始终可调；按命名空间列出 | `callers: ["tools"]` + `namespace` | 部分对应。差异：durable 里这种形态永不可被模型调用，也不进 `agent.deferred`；上游可经显式激活或 `tool_search` 装载后变成已声明 |
| `deferred` | `tool_search` 装载后声明；脚本始终可调 | `deferred: true` + `namespace` | 一一对应。装载状态存 `pi.agent` 而非转录 system 消息，语义等价 |
| `hidden` | 不可达 | 不安装 | 一一对应（现状已如此） |

durable 1.3.0 起的 `callers` / `deferred` / `modelTools` 就是为这套语义设计的（durable/CHANGELOG.md 1.3.0 的两条条目），所以字段层面的映射是现成的。完整对齐的工作量不在映射本身，而在映射之外的三件事：codemode 与 tool_search 两个工具本体、自动激活链路、提示段落。

### 3.2 完整对齐要做的事

修订（评审后）：新增 G0 并定为第一档；G1、G8 标注落地状态；G2 的 sandbox 构造方式已核实；G4 写死 `reachesTools` 契约值；G5 拆成两半、pending 改走 `extensionFactories`；G6 按 C-5 更新。

| 编号 | 缺口 | 做法（契约层） | R4 | 档位 |
| --- | --- | --- | --- | --- |
| G0（修订（评审后）新增） | 内置 MCP 扩展未加载 | facade **无条件**传 `resourceLoaderOptions`，其中 `extensionFactories` 只放 `{ name: "mcp", factory: mcpExtension, replaceable: true, builtin: true }`（与上游 `builtInExtensions` 里那一项逐字段相同，`mcpExtension` 从 `../../extensions/mcp/index.ts` 默认导入）。`noExtensions` 与 `additionalExtensionPaths` 照旧合并进去；禁用行为由加载器的既有规则承担（F-0a），facade 不另写开关。 | fork 自有文件小改（只 import 与一个对象字面量） | **第一档·必做** |
| G1 | 曝光字段映射 | `fork/exposure-mapping.ts` 的纯函数 `mapToolExposure(info: ToolInfo, { discoveryToolsAvailable })`：`direct` 与 `model-only` 返回 `kind: "precise"`（后者 `callers: ["model"]`）；`hidden` 排除。`codemode` → `{ callers: ["tools"], namespace? }`，`deferred` → `{ deferred: true, namespace? }`；命名空间映射按 D-5a：`description` 缺省补空串，`aliases` 丢弃。`discoveryToolsAvailable` 为 false（发现工具不可用）时两者回退 `kind: "degraded"`、按 direct 镜像。措辞修订（0.16.0 评审 P2-7）：该回退在生产不可达，门面恒传 true；发现工具安装失败会让会话创建失败并报错，不会静默降级。 | 新文件 + fork 自有文件小改 | **已落地**：第一档 `09719e147`，第二档 `adadf0ed5`（精确分支 + `ToolInfo` 签名 + D-5a 命名空间 + 回退参数） |
| G2 | codemode 本体 | 新文件 `fork/discovery-tools.ts`：用 `CodemodeSandbox`（F-8）构造 sandbox，返回 `createCodemodeExtension({ sandbox })`，装进 **durable 注册表**（不是 stable session）。 | 新文件 + facade 一行安装 | 1.5 档 |
| G3 | `tool_search` 本体 | 同一文件里返回 `createToolSearchExtension()`，装进 durable 注册表。 | 同上 | 1.5 档 |
| G4 | 自动激活链路 | facade 的工具面 proxy 对 durable 侧的 `codemode` / `tool_search` 报 `exposure: "model-only"` 并带**精确复制上游**的 `reachesTools`：`codemode` → `() => []`，`tool_search` → `() => "all"`（U-9）。写错不会报错，只会让 codemode 每次运行前多等所有服务器（`"all"`），或让 `tool_search` 在服务器就绪前搜到空结果（`[]`）。`setActiveToolsByName` 对这两个工具要落到 durable 的提供集。默认是否把它们放进提供集见 §8 N-7 的推荐答案。 | `durable-agent-session.ts` 中等改动 | 1.5 档 |
| G5a（修订（A-WP5a 落地后）） | 曝光与命名空间映射 | `mapToolExposure` 启用 `codemode` / `deferred` 的精确分支并接 `ToolInfo`；桥把命名空间按 D-5a 写到 `ToolRegistration.namespace`（经映射 fields 随注册下发，取自 `ToolInfo.namespace`，与 `ToolDefinition.namespace` 同源）。补充落地细节：桥接 `discoveryToolsAvailable` 选项（门面传 true，缺省 false 回退降级 + 提示）；桥新增 `mirroredToolNames`，门面 getAllTools 代理据此把留在模型面之外的 codemode / deferred 桥接工具按上游「configured tools」语义补回报（MCP 扩展的 `listed` 命名空间与 `reachesTools` 查找读这个面）。 | `exposure-mapping.ts`、`tool-bridge.ts`、`durable-agent-session.ts` | **已落地**（第二档：`adadf0ed5`、`724c0bb9e`、`2d190d5b5`） |
| G5b | pending 同步 | pending 表只能经 `pi.getPendingNamespaces()` 在 handler 内读（C-3）。做法：在 `resourceLoaderOptions.extensionFactories` 里追加一个 fork 自有的 **inline factory**（非 builtin），它在 handler 内读 `pi.getPendingNamespaces()`，把 `{ name, description }` 推给工具桥；桥以同名 reinstall 声明 `Extension.namespaces` 里对应项的 `pending: true`，工具到达（桥再次同步）后自然不再是 pending。**不用 `extensionsOverride`**：它拿到的是已构造的内部 `LoadedExtension` 结构。 | `extensionFactories` 一项（facade）、桥的 `namespaces` 声明（`tool-bridge.ts`）、可能一个新文件放 factory | **已落地·第二档**（`68050d1af` 实现 + `13c43e620` 测试）：`fork/pending-namespaces.ts`（非 builtin inline factory + 共享 holder，D-5a 映射与去重）、桥的 `pendingNamespaces` 选项与 `namespaces` 声明（工具到达即失 pending，快照过期由工具在位性兜底）、门面接入；N-2 / N-10 结论见 §8 对应行 |
| G6 | 提示段落 | `codemode` 段由 durable codemode 扩展自带。`mcp_servers` 段：修订（评审后）由「大概率做不到」改为「可部分复现」——可用 durable 侧新扩展渲染一个 `mcp_servers` 段，数据来自 `loadMcpConfig()` 与 inline factory 缓存的 `pi.getMcpServers()` 快照，排版用 `renderServersSection()`；缺连接状态与 server instructions（闭包内，C-5）。本票不做，登记差异；要做归第二档，排在 G5b 之后。 | 新文件 | 差异（第二档可选） |
| G7 | `prepareLoadout` | durable 没有对应机制。 | 不做，登记差异（`codemode.mode: "only"` 下行为不同） | 差异 |
| G8 | 桥接工具的 snippet / guideline | 见 §3.4 A2，独立于 codemode，当前就影响 9 包。 | `prompt.ts` 的共享导出 + `bridge-prompt.ts` + facade 一处安装 | 第一档：前两项**已落地**（`c01244514`），安装未落地 |

另有两处细粒度差异，完整对齐后仍然存在，一并登记：

- 上游 `tool_search` 能装载 `codemode` 曝光的工具并让它变成已声明；durable 的 `tool_search` 只搜 `agent.deferred`，`callers: ["tools"]` 的工具搜不到。
- durable 的 `tool_search` 搜索目录不带命名空间，也不过滤参数名不可声明的 schema；上游两者都做。同一套 BM25（pi-codemode 的 `searchCatalog`），相关性基本一致，命名空间工具的排序略有不同。

修订（评审后）新增第三处：durable 自有工具（`codemode`、`tool_search`、`CodingTools`）的 `tool_call` 事件是否到达 stable 侧 MCP 的 `tool_call` 处理器未核实（§8 N-5）。桥的 `pi.tool` 钩子只声明在桥扩展上。不到达的话，`tool_search` 的 `reachesTools: () => "all"` 在 1297-1302 那个消费点上不会生效，即不等服务器的「漏等」。

### 3.3 取舍对比

修订（评审后）：由两档改为三档。

| 方案 | 内容 | 收益 | 成本与风险 | 结论 |
| --- | --- | --- | --- | --- |
| A-完整对齐 | G0 到 G8 全做 | 有 MCP 服务器时与原版接近一致：工具不直接声明、提示词不膨胀、模型写脚本调工具 | 第二档 3 个工作包加验证；pending 生命周期、`tool_call` 是否到达 stable 处理器两处未核实；`mcp_servers` 段与 `prepareLoadout` 仍留差异 | 触发条件成立后再做 |
| A-三档（推荐） | 第一档：G0、G1 的 `model-only` 分支与提示收敛、G8。1.5 档：G2、G3、G4。第二档：G5a、G5b、验证 | 第一档对 9 包有直接收益，并修掉「MCP 静默不工作」；1.5 档消除假警告并让 codemode 可用；不为不存在的 MCP 配置付第二档的成本 | 1.5 档前假警告存在；第二档前 MCP 工具仍按 direct 镜像，提示词膨胀 | 采用 |
| A-两档（原稿） | 第一档不含 G0 | 少一个工作包 | 配了 MCP 的用户得到的是静默不工作，e2e 靠 `-e` 绕过，用户没有这个绕法 | 否（评审后） |
| A-保持现状 | 不动 | 零成本 | MCP 不工作；topic-memory 的使用指引持续丢失；model-only 工具多出脚本可调；「1 non-direct tool」提示持续误导 | 否 |

### 3.4 第一档的三项

**(A0) 内置 MCP 扩展加载接线（修订（评审后）新增，必做）**

- 改动只有一处：`createAgentSessionServices` 的调用无条件带 `resourceLoaderOptions`，其中 `extensionFactories` 放 G0 定义的那一项。`noExtensions` / `additionalExtensionPaths` 的合并逻辑不变。
- 行为变化：
  1. 配了 MCP 服务器的用户不显式 `-e` 也能用，MCP 工具经桥镜像成 direct（现状降级映射，到第二档为止）。
  2. 默认启动会连接 MCP 服务器；`before_agent_start` 里 MCP 的 `waitForDirectServers` 可能让首个提示等待服务器就绪。H-C1 未核实。
  3. 装了第三方 MCP 扩展（注册了 `/mcp`）的用户：`builtin:mcp` 被 `replaceable` 规则让出并告警，与上游一致。
  4. 已装其它会注册 `codemode` / `tool_search` 工具的包：不受影响（本票不加载那两个内置扩展）。
- 已知遗留：C-7 的假警告在此之后出现于交互 TUI。处理见 A4；排期不允许则写进 README，不拦、不改上游。
- 验收（验证角色，隔离 agent 目录 + stdio 假 MCP 服务器）：不带 `-e` 启动，`/tools` 列出 MCP 工具且模型能调通；`-ne` 下不加载；settings `extensions: ["-builtin:mcp"]` 下不加载；装一个注册 `/mcp` 的假扩展时 `builtin:mcp` 让出。

**(A1) `model-only` 精确映射与提示收敛**

- 映射与提示收敛**已落地**（`09719e147`）：`mapToolExposure()` 把 `model-only` 映射为 `callers: ["model"]`，`codemode` / `deferred` 仍按 direct 镜像并标记降级；降级提示只在确有 `codemode` / `deferred` 工具被按 direct 镜像时打印，文案列出工具名与曝光。
- 未落地的一项：facade 的 `getCallableToolNames` 改为返回 durable `agent.callable` 的名字。修订（评审后）：`agent.callable` 是异步取的，所以要缓存，并在 `refreshToolCache` 里与 `activeToolNames` 一起刷新；`setActiveToolsByName` 完成后的那次 `refreshToolCacheFromRegistry()` 自然覆盖。`refreshToolCache` 改成接收 `agent`（或同时接收 `tools` 与 `callable`），初值用 `resolvedAgent`。
- 行为变化：orchestrator 的 4 个工具注册后不再触发降级提示（待实跑确认，C-6）；它们对模型仍然声明（与上游一致），只是脚本不能再调（与上游一致）。

**(A2) 桥接工具的 snippet / guideline 进系统提示**

修订（评审后）：评审要求的两点必改（`tag: false` 保留；与 `pi-prompt` 逐字一致靠共享 load / build 逻辑）在 `c01244514` 里的落地情况如下。

- **共享导出（已落地）**：`fork/prompt.ts` 导出 `loadPiPromptResources(settings, cwd, agentDir)`、`resolvePiPromptCwd(input, fallbackCwd)`、`piPromptBuiltinContributions(selectedTools)`、`buildPiPromptSections(input, { fallbackCwd, resources, extraSnippets?, extraGuidelines?, sources? })`；`createPiPrompt` 与 `bridge-prompt.ts` 共用这四个函数。原稿拟的 `PromptRenderer` 接口作废，以落地代码为准。

```ts
// fork/prompt.ts（fork 自有，已落地）
export interface SystemPromptSources {
	readonly getSystemPrompt?: () => string | undefined;        // SYSTEM.md
	readonly getAppendSystemPrompt?: () => string | undefined;   // APPEND_SYSTEM.md，段落已用 "\n\n" 连接
	readonly getModel?: () => SystemPromptModel | undefined;    // 请求时的当前模型
}
export function buildPiPromptSections(input: PromptInput, options: { fallbackCwd: string; resources: PiPromptResources; extraSnippets?: Record<string, string>; extraGuidelines?: Record<string, string[]>; sources?: SystemPromptSources }): Record<string, string>;
export function createPiPrompt(settings: SettingsManager, fallbackCwd: string, sources?: SystemPromptSources);
// fork/bridge-prompt.ts（新，已落地）
export function createBridgePromptExtension(options: { session: AgentSession; settings: SettingsManager; fallbackCwd: string; sources?: SystemPromptSources }): Extension;
```

- **`tag: false`（已落地）**：包装器用 `wrapSection(key, (wrapped) => ({ ...wrapped, render }))`，展开保留被包装段落的 `tag: false`。单测断言 `wrappedSection.tag === false`，并断言无桥接工具时与 `pi-prompt` 逐字节相同。
- **与评审 P1-2 的偏差（已落地代码，未收口）**：`bridge-prompt.ts` 自持一份按目录的 `resources` 缓存，`createPiPrompt` 也有一份。函数共享了，缓存没共享：每个目录的上下文文件与 skills 加载两次。推荐：接受为已知小成本（每目录每会话多一次目录扫描），不为此再开工作包；若要收口，让 `createPiPrompt` 暴露它的 `load` 并作为 `BridgePromptOptions` 的入参（≤30 分钟，车道 B）。**这是我与评审意见不一致的一处**：评审写的是「不复制」，落地代码复制的是缓存不是逻辑，我判断可以接受，决定权在协调者。
- **未落地的一项（A-WP2b）**：facade / `harness-setup.ts` 安装 `createBridgePromptExtension`。安装时传给它的 `settings`、`fallbackCwd`、`sources` 必须与 `createPiPrompt` 收到的完全相同，否则 `tools` / `rules` 两段与其余段落会按不同输入渲染。
- 被否的做法不变：解析 `pi-prompt` 已渲染的文本再拼接（上游格式一变就静默错位）；在包装器里另写一套 load / build（两处要同步）。
- 代价：上下文文件与 skills 每个目录加载两次（见上）。
- 行为变化：topic-memory 5 个工具的 snippet 出现在 `tools` 段；首次请求的系统提示与现在不同，提示缓存失效一次，之后与原版 pi 一致。

**(A2c) `pi-prompt` 三个漏传参数的接线（修订（评审后）新增，建议做·可砍）**

- 管道已在 `prompt.ts`（`SystemPromptSources` 三个 getter，每次渲染时读取，所以 `/model` 切换后下一段渲染就是新模型）。差的是接线：`harness-setup.ts` 的 `createCodingRegistry` 接收这三个 getter（来自 `services.resourceLoader` 的 `getSystemPrompt` / `getAppendSystemPrompt`，模型取 facade 当前模型），传给 `createPiPrompt`；A-WP2b 安装时把同一个 `sources` 对象传给 `createBridgePromptExtension`。
- 边界：durable-tui 的 CLI 没有解析 `--system-prompt` / `--append-system-prompt`（F-10）。即使接了线，也只有 resourceLoader 发现的文件生效；两个 flag 要等 CLI 解析补上，另开票。

### 3.4b 1.5 档的两项（修订（评审后）新增）

**(A3) 发现工具本体**：新文件 `fork/discovery-tools.ts`，导出 `createDiscoveryExtensions(): Extension[]`，返回 `[createCodemodeExtension({ sandbox }), createToolSearchExtension()]`，sandbox 用 `new CodemodeSandbox(...)`（F-8）。facade 在 `createCodingRegistry` 之后 `registry.install` 这两个扩展（车道 D 的一行）。

**(A4) 自动激活链路与假警告**：G4 的 facade 改动。完成后 `ensureDiscoveryActive` 能经 `pi.getAllTools()` 看到带 `reachesTools` 的 `codemode`，激活它，C-7 的警告消失。

- 默认提供集的推荐答案（依赖 N-7，未确认）：两个工具装进注册表但**默认不进提供集**（`tools.remove` 默认含它们），由 MCP 的 `ensureDiscoveryActive` 激活。理由：durable 注册表里的工具默认都在 `agent.tools` 里（F-3a），不这样做的话所有用户（包括没配 MCP 的）每次请求都会多带 `codemode`、`tool_search` 两个声明，系统提示前缀随之变化；上游的 codemode 是按需出现的。若实施时读码发现上游 codemode 是无条件安装并始终声明，则改成默认提供，与上游对齐。
- 1.5 档不改变 MCP 工具的曝光：它们仍按 direct 镜像，提示词膨胀留到第二档。durable 的 `tool_search` 只搜 `agent.deferred`，此时没有 deferred 工具，它对 MCP 没有实际作用，装它只是为了让 MCP 的 `needsToolSearch` 分支（`deferred` 曝光的服务器）有东西可激活。

### 3.5 风险

- **提示词膨胀与按需装载**：降级映射把每个 MCP 工具的完整描述与 schema 都放进每次请求。A0 让这条从「理论」变成「配了 MCP 就会发生」。服务器一多，首次请求成本上升、模型质量下降。原版的 `codemode` 段每个命名空间一行。这是第二档的真正价值所在，也是 A0 之后第二档紧迫度上升的原因。
- **A0 引入的新运行时行为**（修订（评审后）新增）：默认启动会拉起用户配置的所有 MCP 服务器进程；会话切换（`session-switch-host`）时连接的生命周期未核实（H-C1 / N-8）。MCP 服务器连不上时的报错路径随上游扩展走，fork 不拦。
- **工具搜索相关性**：两边用同一个 `searchCatalog`，相关性一致；差异只在上面登记的三处细粒度项。
- **与 9 包的交互**：9 包里没有 `codemode` / `deferred` 曝光的工具，1.5 档与第二档不改变它们任何行为。A1 只影响 orchestrator 的 4 个工具的「脚本可调」属性。
- **sandbox 运行时**：1.5 档要跑 QuickJS WASM，是新的运行时依赖面（依赖与 worker 产物已在，fork 的两种布局下 worker 路径解析未核实，N-9）。
- **误导性提示**（C-7）：修订（评审后）处理方式定为：A0 落地时在 README 写明；A4 完成即消失。不在 facade 里拦这条警告——那要改上游 MCP 扩展的判定输入之外的行为，或伪造 `reachesTools`，违反 R4。
- **已落地代码未经验证**（修订（评审后）新增）：`09719e147`、`c01244514`、`6fc45b5ee` 的单测本轮没有运行（任务约束：不跑构建和测试）；A2 的扩展尚未安装、(B) 的扩展尚未接进 facade，两个端到端效果（topic-memory 的 snippet 出现在请求里、覆盖文本出现在请求里）都尚未成立。

## 4. 方案 (B)：`systemPrompt` 覆盖

### 4.1 做法

| 做法 | 机制 | 与原版一致度 | 压缩与重启 | R4 | 结论 |
| --- | --- | --- | --- | --- | --- |
| B-a 请求期投影 | 新文件挂 `pi.generation` 的 `beforeRequest`：有覆盖时把消息投影成「单条头部 system 消息（`content` = 覆盖文本，`toolsAdded` = 当前已声明的工具）+ 非 system 消息」；facade 在 run 起点设置覆盖文本，run 结束时清空 | 高。与上游是同一机制（S-2、S-3）：本次 run 生效、不落转录、工具声明保留 | 压缩任务不经 `beforeRequest`（D-10，已证实），覆盖不会改写摘要请求；压缩后的新上下文照样投影。重启：状态在内存，续跑部分回到普通提示（见风险） | 可行：新文件 + fork 自有文件小改 | **采用**（排期紧张时第一个砍） |
| B-b 会话 `instructions` | `root.configure({ instructions: forced })` | 低。渲染在所有段落之后，是追加不是替换；`pi-prompt` 的段落仍在 | 持久化在 `pi.agent`，run 结束要清除；崩溃后残留，下一 run 仍带旧文本 | 可行 | 否 |
| B-c 写带 `edits` 的 `pi.system` 条目 | 省略已有 `pi.system` 条目并写入一条新的 | 低。写进了转录，上游明确不记录 | 下一次请求 `planSystemEntry` 会按 `pi-prompt` 的期望段落再补写回来，要持续省略、越写越多；压缩与 `/import` 都要跟着处理 | 可行但不值得 | 否 |
| B-d 把 `forceSystemPrompt` 传给 durable 的提示配置 | 改 `packages/durable` | — | — | 违反 R4 | 否 |
| B-e 不做 | 保留提示 | — | — | — | 砍单时的退路；README「Not wired」保留对应一行 |

### 4.2 B-a 的契约

```ts
// fork/system-prompt-override.ts（新，已落地 6fc45b5ee；入参以代码为准）
// 复刻上游投影（core/agent-session.ts:1931-1947）：保留当前已声明的工具，丢弃其余 system 消息。
// toolsAdded 取自 getCurrentSystemMessage(messages)（@earendil-works/pi-ai/utils/transcript），不是「注册表里的全部工具」。
export function projectForcedSystemPrompt(messages: readonly Message[], forced: string): Message[];
// 覆盖文本的持有者：设置与清空都带 token，清空只对匹配的 token 生效。
export function createSystemPromptOverrideHolder(): SystemPromptOverrideHolder;
// 只挂 pi.generation 的 beforeRequest，不挂 beforeCompact；无覆盖文本时原样透传请求；处理器抛错只上报。
export function createSystemPromptOverrideExtension(/* holder 与错误上报，以代码为准 */): Extension;
```

修订（评审后）与落地代码的一处偏差：本票原拟「没有当前 system 消息时不投影、返回 `undefined`」（理由：durable 的工具声明住在 system 消息里，D-8，宁可保留普通提示也不发出没有工具声明的请求）。落地代码选择逐字保留上游行为——没有 system 消息时也投影，产出一条**不带 `toolsAdded`** 的头部消息（单测 `projects even without a system message: head without tools, timestamp now`）。上游就是这个行为（S-3）。在 durable 里它意味着这种请求不带任何工具声明，而且不会报错。durable 的请求何时会没有当前 system 消息，本轮未核实。推荐：保留上游行为，登记为风险，由 A-WP1v 实跑确认每个模型请求都带当前 system 消息；确认不了再改成为不投影。

```ts
// fork/prompt-parity.ts（fork 自有）：outcome 契约扩展
export interface BeforeAgentStartOutcome {
	messages: BeforeAgentStartMessage[];
	systemPrompt?: string; // 处理器返回的覆盖文本；没有则省略
	systemPromptIgnored: boolean; // 过渡期保留，B 落地后删除
}
```

facade 侧的时序规则（修订（评审后）：第 2 条改为按 run / token 清空，第 6、7 条新增）：

1. `runBeforeStart` 在 `runBeforeAgentStart` 返回后、写任何 `before_agent_start` 消息之前设置覆盖文本。
2. **清空按 run 或 token id**：覆盖文本带键（facade 起跑时持有的 run / token id，具体 id 来源由实施时按当前代码选定）。`beforeRequest` 钩子只在「当前 run 的 id 等于覆盖的键」时投影；run X settle（含起跑前失败、abort）时只在覆盖的键等于 X 时清空。旧 run 晚到的 settle 不会清掉新 run 的覆盖。落地代码已提供这一语义的持有者 `createSystemPromptOverrideHolder()`（`6fc45b5ee`，单测 `clear only takes effect for the matching token`、`an old run's clear cannot drop a newer run's override`）；B-WP2b 只需在 facade 里用它，token 的来源由实施时按当前代码选定。
3. 等待期间已有 run 起来、本次输入转为排队时：本次 preparation **不设置**覆盖；它此前为自己安装的覆盖文本（若它确实起跑了 `before_agent_start`）按 token 丢弃，且**只丢弃自己的 token**——绝不清掉正在流式输出的那个 run 的活覆盖（修订 2026-12-19：落地初版在 `claimed === false` 的排队路径上用「默认清活覆盖」实现本条，会把流式 run 自己的覆盖中途清掉，run 1 之后的请求丢覆盖；已改为 preparation 记下 `applySystemPromptOverride` 返回的 token、排队与起跑前失败路径只清这个 token，回归用例 `durable-tui-system-prompt-override-integration.test.ts` 的「a prompt queued while a run streams…」固化）。排队的 followUp 稍后开始新 run 时是否再触发 `before_agent_start` 未核实（N-6）；落地代码里不触发（排队输入不经过 idle preparation），因此不安装新覆盖。它经由 `agent_before_settle` 的续跑链搭上仍活着的旧 run 覆盖时（规则 2：覆盖活到 run 的 settle，续跑链推迟 settle），续跑链上的请求仍带旧覆盖——与稳定会话「一次 run 的 forced prompt 覆盖其 steer/follow-up 轮」一致；链彻底 settle 后的下一个 run 用普通提示。
4. 扩展在 `createCodingRegistry` 之后安装，保证排在 `pi-context-events` 之后执行（与上游「排在 `context` 处理器之后」一致；F-6 已证实钩子顺序等于安装顺序）。
5. 删除 `notifySystemPromptIgnored` 的调用。README「Not wired」与 §「本轮不做」的对应行同步更新。
6. `toolsAdded` 取自 `getCurrentSystemMessage(messages)`：durable 的工具声明就住在 system 消息里（D-8）。用注册表反推会与转录里实际的声明集不一致。
7. 投影后的请求只影响模型看到的上下文；`ctx.getSystemPrompt()` 在 run 内返回普通提示，登记为差异（原稿已有）。

### 4.3 测试策略

| 层 | 内容 | 所在文件 |
| --- | --- | --- |
| 单元 | 投影函数：保留当前 system 消息的 `toolsAdded`、丢弃 `sections` 与其余 system 消息、无覆盖时原样透传、没有 system 消息时投影出无工具的头部（上游行为，见 §4.2 的偏差说明）。**已落地**（`6fc45b5ee`，另含 holder 的 token 清空、扩展只挂 `beforeRequest`、抛错只上报的用例） | `test/durable-tui-system-prompt-override.test.ts` |
| 单元 | `runBeforeAgentStart` 透出 `systemPrompt`；现有「提示不生效」用例改为断言覆盖文本被设置 | `test/durable-tui-prompt-parity.test.ts`、`test/durable-tui-facade-prompt.test.ts` |
| 单元 | facade 时序：设置、三种清空（各只清自己的键）、旧 run 晚到的 settle 不清新 run 的覆盖、排队时丢弃 | `test/durable-tui-facade-prompt.test.ts` |
| 集成 | 假 provider 捕获请求：首条 system 消息 `content` 等于覆盖文本且无 `sections`；`toolsAdded` 数量等于未覆盖时的工具数；同一 run 的第二个请求仍带覆盖；run 结束后的下一次 prompt 不带；`context_with_system` 处理器先于投影执行 | 验证角色执行，不用 tmux |

## 5. 分层落点

| 层 | (A) | (B) |
| --- | --- | --- |
| 数据 | 第一档不新增持久化数据。第二档的装载状态用 durable 既有的 `pi.agent` 文档（`modelTools.add`），不引入新条目 kind | B-a 不新增持久化数据，覆盖状态只在内存 |
| 应用 | 主要内容：§3.2、§3.4、§3.4b、§4.2。修订（评审后）：G5b 的 pending 同步经 `resourceLoaderOptions.extensionFactories` 的 inline factory，不走 `extensionsOverride` | 同左 |
| 系统 | 修订（评审后）：A0 让默认启动连接用户配置的 MCP 服务器（新进程、新等待）；1.5 档引入 QuickJS WASM 运行时；第一档其余只是系统提示文本变化，提示缓存失效一次 | 无新增运行时；每次请求多一次判断 |
| UI | 本次不涉及。TUI 行为不变，可见变化只有 stderr 提示文案；修订（评审后）：A0 之后到 A4 之前，交互 TUI 多一条上游警告（C-7） | 本次不涉及。可见变化是少一条「不生效」警告 |

## 6. 工作包表

修订（评审后）：整表重排。文件所有权互不重叠；验证由验证角色执行，不在实现包内。落到 `durable-agent-session.ts` 的改动全部在车道 D，由同一位实施员按表内顺序串行完成。

| WP | 范围 | 文件所有权 | 依赖 | 完成的定义 | 体量 | 状态 / 档位 |
| --- | --- | --- | --- | --- | --- | --- |
| A-WP0 MCP 加载接线 | facade 无条件传 `resourceLoaderOptions`，`extensionFactories` 放 `mcp` 一项（G0） | `durable-agent-session.ts` | 无 | 单测：传入的 `extensionFactories` 恰为 `{ name: "mcp", replaceable, builtin }` 一项；`noExtensions` / `additionalExtensionPaths` 的合并结果与改前一致 | ≤30 分钟 | 未落地·第一档必做 |
| A-WP0v MCP 加载验证 | A0 的四条验收（§3.4） | 无新文件 | A-WP0 | 不带 `-e` 可调通 MCP 工具；`-ne` 与 `-builtin:mcp` 下不加载；`/mcp` 冲突时让出；记录 C-7 警告是否出现 | ≤45 分钟 | 未落地·第一档必做 |
| A-WP1a 曝光映射 | `exposure-mapping.ts`、`tool-bridge.ts` 的 `adapt()` 调用它、提示收敛 | `exposure-mapping.ts`、`tool-bridge.ts`、两个测试文件 | 无 | 五种曝光的输出字段有单测；只有 codemode / deferred 被按 direct 镜像时才打提示并列出工具名 | 已用 | **已落地 `09719e147`**·第一档 |
| A-WP1v 已落地复核 | 按 §6.1 的清单复核两个已落地提交（含运行其单测） | 无新文件 | 无 | 清单每项有结论 | ≤30 分钟 | 未做·第一档必做 |
| A-WP1b facade 可调用面 | `getCallableToolNames` 返回缓存的 `agent.callable`；`refreshToolCache` 一并刷新 | `durable-agent-session.ts`、`test/durable-tui-facade-tools.test.ts` | A-WP1a（已落地） | model-only 工具不在可调用面里；激活集变化后缓存跟着变 | ≤30 分钟 | 未落地·第一档必做 |
| A-WP2a-1 共享导出 | `prompt.ts` 提出 `buildPiPromptSections` / `loadPiPromptResources` / `SystemPromptSources`，`createPiPrompt` 改用 | `prompt.ts`、`test/durable-tui-bridge-prompt.test.ts` | 无 | `pi-prompt` 输出与改前逐字一致 | 已用 | **已落地 `c01244514`**·第一档 |
| A-WP2a-2 桥接提示扩展 | `bridge-prompt.ts`，`wrapSection("tools" / "rules")`，保留 `tag: false` | `bridge-prompt.ts`、`test/durable-tui-bridge-prompt.test.ts` | A-WP2a-1 | 无桥接工具时与 `pi-prompt` 逐字节相同且 `tag === false`；桥接工具的 snippet / guideline 出现；`sources` 三项透传 | 已用 | **已落地 `c01244514`**·第一档；偏差见 §3.4 A2 |
| A-WP2b 安装 | `createCodingRegistry` 与 facade 安装 `createBridgePromptExtension`，入参与 `createPiPrompt` 同源 | `durable-agent-session.ts`、`harness-setup.ts`、`test/durable-tui-facade-prompt.test.ts` | A-WP2a-2（已落地） | topic-memory 的 snippet 出现在请求的 system 消息里；无桥接 snippet 的会话系统提示与安装前逐字节相同 | ≤30 分钟 | 未落地·第一档必做 |
| A-WP2c 三个 getter 接线 | `createCodingRegistry` 接收 `SystemPromptSources`，传给 `createPiPrompt` 与 `createBridgePromptExtension` | `harness-setup.ts`、`durable-agent-session.ts`（调用处） | A-WP2b | 快照：有 SYSTEM.md / APPEND_SYSTEM.md 时对应段出现；`/model` 切换后下一次渲染用新模型 | ≤30 分钟 | 未落地·建议做·可砍 |
| A-WP3 发现工具 | 新建 `discovery-tools.ts`（sandbox + 两个 durable 扩展）；facade 一行安装 | `discovery-tools.ts`（新）、其单测；安装行在 `durable-agent-session.ts`（车道 D） | 无（安装行排在车道 D 队列里） | 两个扩展可安装、可被会话选中；sandbox 在 fork 的两种布局下都能取到 wasm 与 worker | ≤45 分钟 + 车道 D ≤15 分钟 | 未落地·1.5 档 |
| A-WP4 自动激活链路 | proxy 报告两个发现工具（`model-only` + 精确 `reachesTools`）；`setActiveToolsByName` 落到提供集；默认提供集按 N-7 的推荐答案 | `durable-agent-session.ts`、`test/durable-tui-facade-tools.test.ts` | A-WP3、A-WP1a、A-WP0 | 单测断言 `codemode.reachesTools()` 返回 `[]`、`tool_search.reachesTools()` 返回 `"all"`；`ensureDiscoveryActive` 能看见并激活 | ≤45 分钟 | 未落地·1.5 档 |
| A-WP4v 发现工具验证 | 隔离 agent 目录 + 假 MCP 服务器；交互 TUI 下确认 C-7 警告消失；codemode 脚本调通一个 MCP 工具 | 无新文件 | A-WP4、A-WP0v | 警告消失；脚本调用成功；README 的警告说明可删 | ≤45 分钟 | 未落地·1.5 档 |
| B-WP1 投影函数与扩展 | `system-prompt-override.ts`：投影函数、token 键的 holder、只挂 `beforeRequest` 的扩展；`toolsAdded` 取自 `getCurrentSystemMessage` | `system-prompt-override.ts`、`test/durable-tui-system-prompt-override.test.ts` | 无 | 单测覆盖投影、holder 的 token 清空、扩展的分发与错误上报 | 已用 | **已落地 `6fc45b5ee`**·第一档可砍；偏差见 §4.2 |
| B-WP2a outcome 透出 | `prompt-parity.ts` 透出 `systemPrompt` | `prompt-parity.ts`、`test/durable-tui-prompt-parity.test.ts` | 无 | 现有「提示不生效」用例改为断言覆盖文本被透出 | ≤30 分钟 | 未落地·第一档可砍 |
| B-WP2b facade 接线 | 设置与按键清空覆盖文本；安装扩展；去掉不生效提示 | `durable-agent-session.ts`、`test/durable-tui-facade-prompt.test.ts` | B-WP1、B-WP2a | §4.2 的时序规则各有单测 | ≤45 分钟 | 未落地·第一档可砍 |
| B-WP3 验证 | §4.3 集成层 | 无新文件 | B-WP2b | 断言通过；print 模式下同样生效 | ≤45 分钟 | 未落地·第一档可砍 |
| A-WP5a 曝光与命名空间映射 | `mapToolExposure` 启用 codemode / deferred 精确分支并接 `ToolInfo`；命名空间映射（D-5a） | `exposure-mapping.ts`、`tool-bridge.ts`、`durable-agent-session.ts`（getAllTools 代理补报）、相关测试 | A-WP4、A-WP1a | MCP 工具以 `callers: ["tools"]` 或 `deferred: true` 注册；命名空间字段映射有单测 | ≤45 分钟 | **已落地·第二档**（`adadf0ed5` + `724c0bb9e` + `2d190d5b5`；发现工具不可用时回退降级 + 提示——该回退生产不可达，门面恒传 true，安装失败会让会话创建失败并报错（P2-7 措辞修订）；副作用检查结论见 G5a 行） |
| A-WP5b pending 同步 | `extensionFactories` 里追加 inline factory；桥声明 `namespaces` 的 `pending` | 新文件（factory，若需要）、`durable-agent-session.ts`、`tool-bridge.ts`、相关测试 | A-WP5a、A-WP0；核实 N-2、N-10 | 服务器连接期间 codemode 脚本调用该命名空间的工具会等待，工具到达后成功 | ≤45 分钟 | **已落地·第二档**（`68050d1af` + `13c43e620`：`fork/pending-namespaces.ts` + `tool-bridge.ts` 的 `pendingNamespaces` 选项与 `namespaces` 声明 + 门面接入；factory 读表点为构造时与每次 `before_agent_start`，另挂 `ready` 续延使工具到达 / 连接失败即时反映；N-2、N-10 结论见 §8；端到端实跑归 A-WP6） |
| A-WP6 验证 | 隔离 agent 目录 + stdio 假 MCP 服务器，三种曝光各一轮 | 无新文件 | A-WP5b | direct / codemode / deferred 下模型都能调到工具；提示里不出现被按 direct 镜像的 MCP 声明 | ≤45 分钟 | 未落地·第二档 |

合计（2026-12-19 重核）：已落地 13 个包（A-WP1a、A-WP2a-1、A-WP2a-2、B-WP1、A-WP0、A-WP1b、A-WP2b、A-WP2c、B-WP2a、B-WP2b、A-WP3、A-WP4、A-WP5a）+ A-WP5b（pending 同步）。未落地：验证包 5 个（A-WP0v、A-WP1v、A-WP4v、A-WP6、B-WP3 的 print 模式确认）。

### 6.1 已落地提交的复核清单（修订（评审后）新增，A-WP1v）

本轮按任务约束没有运行任何构建和测试，以下各项只读了三个提交（`09719e147`、`c01244514`、`6fc45b5ee`）的代码，未实跑：

| 项 | 对应评审意见 | 读码结论 | 实跑 |
| --- | --- | --- | --- |
| `tag: false` 保留 | P1-1 | `bridge-prompt.ts:95-101` 展开保留；单测断言 `tag === false` | 未跑 |
| 共享 load / build 逻辑 | P1-2 | 四个函数共享；**缓存各一份**（偏差，见 §3.4 A2） | 未跑 |
| 无桥接工具时与 `pi-prompt` 逐字一致 | P1-2 | 单测名与断言指向逐字节相同 | 未跑 |
| 与上游 `buildSystemPromptSections` 同输入逐字一致 | 原稿 A-WP2a 验收 / N-3 | 两侧调用同一个函数，差异只可能来自入参；没有单独的「对上游直接调用」的对照用例 | 未跑 |
| 降级提示只在 codemode / deferred 被镜像时打，并列出工具名 | A1 | `tool-bridge.ts:284-306` | 未跑 |
| `model-only` → `callers: ["model"]` | A1 | `exposure-mapping.ts:53-54` | 未跑 |
| 9 包环境下 stderr 不再出现「non-direct tool」提示 | C-6 | 代码路径上 model-only 不计数；待实跑 | 待做 |
| `toolsAdded` 取自 `getCurrentSystemMessage` | P2-3 | `system-prompt-override.ts:12、33-37` | 未跑 |
| 清空按 token，旧 run 的清空不伤新 run | P2-3 | holder 的两条单测（`6fc45b5ee`） | 未跑 |
| 只挂 `beforeRequest`，不挂 `beforeCompact` | D-10 | 单测 `registers only the generation beforeRequest hook, no beforeCompact` | 未跑 |
| 无 system 消息时的行为 | §4.2 的偏差说明 | 投影出无工具的头部（上游行为），与本票原拟「不投影」不同 | 未跑 |
| durable 的每个模型请求是否都带当前 system 消息 | §4.2 的偏差说明 | 未读码 | 待做 |

## 7. 被否备选

| 决策点 | 采用 | 被否与理由 |
| --- | --- | --- |
| (A) 现在做完整对齐 | 三档 | 本机无 MCP 配置、9 包无 codemode / deferred 工具，第二档收益为零；pending 生命周期、`tool_call` 是否到达 stable 处理器两处未核实；完整对齐后 `mcp_servers` 段与 `prepareLoadout` 仍是差异 |
| (A) 不接内置 MCP 扩展（修订（评审后）新增） | G0 必做 | 不接等于配了 MCP 的用户静默不可用，e2e 靠 `-e` 绕过而用户没有；接全部四个内置扩展也不行——`codemode` / `tool-search` / `llama.cpp` 不在桥白名单，会注册出模型看不到的半可用工具 |
| (A) 用 `extensionsOverride` 注入 pending（修订（评审后）新增） | `extensionFactories` 的 inline factory | `extensionsOverride` 拿到的是已构造的内部 `LoadedExtension` 结构，耦合内部形状；inline factory 走的是公开的 `InlineExtension` 契约 |
| (A) 桥接工具 snippet 的承载方式 | `wrapSection` 包装 + 共享导出 | 改 `pi-prompt.ts` 的段落定义：可行但违反「优先只加新文件」；解析已渲染文本再拼接：格式耦合；在包装器里另写一套 load / build：两处要同步 |
| (A) 在 facade 里拦掉 C-7 的误导提示 | 不拦 | 要改上游 MCP 扩展的判定输入之外的行为，或伪造 `reachesTools`，都超出降级映射的诚实范围；由 1.5 档的 A4 消除，期间写进 README |
| (A) 在 A4 里随便给 `reachesTools` 一个真值（修订（评审后）新增） | 精确复制上游返回值 | 真值就能让警告消失，但 `tool_call` 处理器按返回值决定等哪些服务器：codemode 返回 `"all"` 会每次运行前等所有服务器，`tool_search` 返回 `[]` 会在服务器就绪前搜索。两种都不报错 |
| (A) 为「两份缓存」重开工作包（修订（评审后）新增） | 接受为已知成本 | 每目录每会话多一次目录扫描，功能无影响；要收口并入 A-WP2b 顺带做或另给 ≤30 分钟 |
| (B) 生效载体 | 请求期投影 | `instructions`：追加而非替换且跨 run 残留；`pi.system` 条目：落转录且被下一请求补写回来；改 durable：违反 R4 |
| (B) 持久化覆盖状态 | 不做 | 需要新的非模型条目 kind，写进去就要永远能回放；上游没有「重启后 run 续跑」的场景，收益只在 durable 独有的崩溃续跑 |
| (B) 同时补 S-4 的段落变更 | 不在本票做 | 9 包无人使用；使用者只有内置 codemode 与 MCP，属于第二档 G6 的范围。修订（评审后）：A0 之后内置 MCP 的处理器会在 fork 里运行并写 `mcp_servers` 段，但仍被丢弃，差异照旧登记 |
| (B) `toolsAdded` 取注册表全部工具（修订（评审后）新增） | 取当前 system 消息的 `toolsAdded` | durable 的声明事实在转录的 system 消息里（D-8）；注册表视图可能与当前消息不一致，且没有当前 system 消息时无从投影 |
| (B) 清空时机用「最后一个 settle」（修订（评审后）新增） | 按 run / token id 清空 | 旧 run 晚到的 settle 会清掉新 run 刚设置的覆盖 |

## 8. 需要先核实的事实

修订（评审后）：V-1 到 V-5、V-7、V-8 已核实（§1.6）。下表是评审未审到、实施前要核实的项，外加本轮新增。

| # | 待核实 | 怎么核实 | 影响的工作包 | 推荐答案（未确认前按此设计） |
| --- | --- | --- | --- | --- |
| V-6 | 用户其它项目目录是否有 `.pi/mcp.json` | 问用户或列出常用目录 | 第二档的触发条件 | — |
| N-1 | durable codemode 的 `createModelTools()` 注册了什么、`callers` 是什么、会不会经 facade 额外暴露 | 读码部分已确认（F-9：`pi.codemode.*`，`callers: ["tools"]`）；是否经 facade 暴露实跑看 stable `/tools` 列表 | A-WP3 | 不暴露（不在 `agent.tools`） |
| N-2 | pending 经 inline factory 注入的生命周期：`/reload` 时是否重复构造、重复注册；非 builtin 的 factory 在 `--no-extensions` 下是否仍加载 | 读 core/resource-loader.ts:1188 起的 factory 加载循环与 `reload()`；实跑一次 `/reload` | A-WP5b | **已读码核实（A-WP5b 落地时）**：非 builtin inline factory 每次加载扩展集时都会重新构造（`loadExtensionFactories`，resource-loader.ts:755、831；`/reload` 走 `loadFinalExtensionSet` 重建），旧 runtime 随加载集整体丢弃，不会重复注册进同一个 runtime。`noExtensions` 只过滤文件路径（resource-loader.ts:624、736），factory 加载循环无条件执行——`--no-extensions` 下 factory 仍加载（builtin:mcp 反而按上游语义被跳过），此时 pending 表为空，factory 是无害空转。处理：factory 无状态（快照替换 + push 去重，重复构造无副作用；过期 runtime 的读表抛错被吞掉）；桥按 durable registry 的同名 reinstall 语义（registry.ts:71-78）整体替换声明，不产生重复。 |
| N-3 | A2 与上游 `buildSystemPromptSections` 逐字一致的实跑验证 | A-WP1v 跑已落地单测；需要时补一条「对上游直接调用」的对照用例 | A-WP1v | 构造上成立 |
| N-4 | `ToolInfo.namespace` 与 durable `ToolNamespace` 的字段形状差异 | **已读码确认**，见 D-5a | A-WP5a | `description` 补空串，`aliases` 丢弃 |
| N-5 | durable 自有工具的 `tool_call` 事件是否到达 stable 侧 MCP 处理器 | 读 `DurableRuntimeSeam.emitToolCall` 的调用方是否只有桥的 `pi.tool` 钩子；实跑 durable `tool_search` 看处理器是否被调用 | A-WP4、A-WP5b | 不到达。若如此，1.5 档只保证 `ensureDiscoveryActive` 那个消费点（544-547）正确；1297-1302 的「等服务器」在 durable 自有工具上不生效，登记为差异，第二档再评估是否经 seam 补发 |
| N-6 | 排队的 followUp 稍后开始新 run 时是否再触发 `before_agent_start` | 读 facade 的 followUp 入队与起跑路径；实跑 | B-WP2b | 不触发也不补：该 run 用普通提示，登记差异 |
| N-7 | 上游 codemode 的安装条件（是否按设置门控）与 fork 里两个发现工具的默认提供集 | 读 ext/codemode/index.ts 与上游 main.ts 的安装路径 | A-WP4 | 默认不进提供集，由 `ensureDiscoveryActive` 激活 |
| N-8 | MCP 服务器连接的生命周期：随 facade 创建 / 销毁；会话切换时旧连接是否关闭 | 读 MCP 扩展的 `session_start` / 关闭路径与 `session-switch-host.ts`；实跑切换 | A-WP0、A-WP0v | 随 facade 关闭而关闭（H-C1） |
| N-9 | fork 两种布局（源码 launcher 与 bundle）下 `getCodemodeWorkerSpecifier()` 解析到的 worker 路径 | 读 `packages/coding-agent/src/config.ts` 与 fork 的 bundle 入口；两种布局各起一次 | A-WP3 | 两种布局都能解析（worker 产物已由构建脚本产出） |
| N-10 | durable 的 pending 命名空间在服务器连接**失败**时何时解除；上游 `ready` reject 会把原因带给脚本调用 | 读 durable/harness/namespaces.ts 与 codemode 的 pending 等待路径 | A-WP5b | **已读码核实（A-WP5b 落地时）**：durable 的 pending 是声明式标志（`ToolNamespace.pending`），不会自行解除，解除只能靠宿主 reinstall；但脚本调用的等待有既有上限——嵌套调用对 pending 命名空间最多等 60 秒（`PENDING_TOOL_WAIT_MS`，durable/harness/tool.ts:533-562），超时即报 `<ns> is still connecting after a minute`，不会无限等待。上游一侧，`registerPendingNamespace` 的 `ready` 在连接失败 / 需要登录时 reject（ext/mcp/index.ts:578-586），loader 在 resolve 或 reject 时都把表项删除（loader.ts:455-469）。处理：factory 给每个 pending 表项挂 `ready` 续延，settle（工具到达或失败）即推新快照并触发桥 sync——失败路径靠 reinstall 解除 `pending`，停等的调用在下一次 registry 变更时重解析，立即报 unavailable，不等满 60 秒。**登记差异**：durable 只回通用 unavailable 文案（`has no such tool`），上游会带 reject 原因（如 `connect ECONNREFUSED` / `it needs a sign-in`），原因文本丢失；60 秒上限保留为兜底（若 ready 续延因故未触发，最坏等满一分钟）。 |

## 9. 风险、开放问题与自评审

**风险**

- (B) 工具声明丢失：durable 的工具声明就在 system 消息里（D-8）。投影若不带 `toolsAdded`，模型将没有任何工具可调，而工具轮的「已提供」判定用的是钩子之前的消息（generation.ts:1172），不会报错，只会表现为模型不调工具。修订（评审后）：`toolsAdded` 明确取自 `getCurrentSystemMessage(messages)`，没有当前 system 消息时不投影。
- (B) 重启续跑：durable 的 run 在宿主重启后自动续跑，续跑部分的请求回到普通提示；上游重启后 run 不续，用户重新提问会再触发 `before_agent_start`。登记为差异。
- (B) `ctx.getSystemPrompt()` 在 run 内仍返回普通提示，与实际发出的请求不同。上游会同步它。影响面小，登记。
- (B) 排队的 followUp 起跑时是否有覆盖取决于 N-6。
- (A0) 修订（评审后）新增：默认启动会拉起用户配置的 MCP 服务器进程，并可能让首个提示等待服务器就绪（`waitForDirectServers`）；会话切换时的连接生命周期未核实（N-8）。这是把上游已有行为接进来，不是 fork 新造的行为，但对 fork 用户是新的。
- (A0) 修订（评审后）新增：C-7 的假警告在 A0 之后、A4 之前存在于交互 TUI，文案与事实不符。已决定写进 README，不拦。
- (A1) H-A1 若不成立（有包经 `executeTool` 调 orchestrator 的工具），该调用会从成功变成 `tool_unavailable`。上游 model-only 本就不允许，所以出现即说明该包在原版下也走不通。
- (A2) 系统提示变化使提示缓存失效一次；与原版 pi 的系统提示对齐后，反而更利于用户在两个宿主间保持一致的缓存前缀。修订（评审后）：安装时 `settings` / `fallbackCwd` / `sources` 与 `createPiPrompt` 不同源，会让 `tools` / `rules` 段与其余段落输入不一致，A-WP2b 的验收要覆盖。
- (A4) 修订（评审后）新增：`reachesTools` 返回值写错不报错，只是多等或漏等 MCP 服务器（U-9）。靠单测断言精确返回值兜住。

**不可逆点**

- 第一档与 (B) 都不新增持久化数据、不新增条目 kind，没有不可逆点。
- 第二档把 MCP 工具的装载状态写进 `pi.agent`（durable 既有字段），回退到降级映射后已装载的名字留在 `modelTools.add` 里，对非 deferred 工具无效果。

**开放问题（决策权在用户 / 协调者）**

1. 是否打算配置 MCP 服务器？决定第二档何时做。A0 之后只要有默认曝光的服务器，1.5 档就从「建议做」变成「应该做」，否则警告一直在。
2. 重启续跑时保持覆盖（需要新的持久化条目）是否值得做？当前建议不做。
3. 两个发现工具的默认提供集（N-7）：默认不提供、由 MCP 激活，还是默认提供？推荐前者。
4. 已落地代码的「两份目录缓存」是接受还是收口？推荐接受。

**自评审**

- 薄弱点：(B) 的集成行为（pi-ai 对折叠后消息的工具声明）只读了调用点，没有实跑，H-B1 是它的支点；压缩路径已由读码证实（D-10）。1.5 档的 sandbox 只确认了构造入口与产物存在，worker 路径在 fork 布局下的解析未实跑（N-9）。A0 对会话切换的影响未读码（N-8）。两个已落地提交的测试本轮没有运行，A-WP2b 未安装，所以「A2 已落地」只到文件与单测存在这一步。
- 隐藏耦合：A2 依赖「`pi-prompt` 的段落键是 `tools` 与 `rules`」；上游若改键名，包装器会静默失效，快照测试能抓到。A4 依赖上游两个工具的 `reachesTools` 返回值不变；单测断言的是 fork 侧的值，抓不到上游变更，靠评审纪律。B-a 依赖钩子顺序等于安装顺序（F-6，已证实）。A0 依赖上游 `builtInExtensions` 里 `mcp` 一项的字段不变（`name`、`replaceable`、`builtin`）。
- 单点故障：`durable-agent-session.ts` 承载 A-WP0、A-WP1b、A-WP2b、A-WP2c 的调用处、A-WP3 的安装行、A-WP4、B-WP2b 与第二档的 A-WP5b，是全部未落地工作包的串行瓶颈；它出问题会让集成验证一起红。§10.3 用单独车道承接。
- 修订过程本身的风险（修订（评审后）新增）：本票修订期间同一工作树里落了三个相关提交，票是在边改边对齐代码的状态下写的。后续如果再有提交落在 A-WP0 / A-WP1b / A-WP2b / B-WP2a / B-WP2b 的范围，排期前要以代码为准重核一遍「未落地」清单。
- 顺带发现，不在本票范围：`pi-prompt` 调 `buildSystemPromptSections` 时没有传 `appendSystemPrompt`、`customPrompt`、`model`（S-5）。修订（评审后）更正：原稿写的「设置里的 `promptGuidelines`」不存在。三项由 A-WP2c 接线（建议做）；两个未解析的 CLI flag 另开票。

## 10. 分期落地建议

### 10.1 版本切线与砍单顺序（修订（评审后）新增）

切线：0.15.0（`/tree`、rpc、图片粘贴及其修复）之后的下一版。

| 类别 | 工作包 | 说明 |
| --- | --- | --- |
| **必做** | A-WP0、A-WP0v、A-WP1v、A-WP1b、A-WP2b | MCP 不再静默不工作；已落地的 A1 / A2 复核并接完最后一步（facade 可调用面、桥接提示扩展的安装）。**不能砍** |
| 已在树上 | A-WP1a、A-WP2a-1、A-WP2a-2（`09719e147`、`c01244514`）、B-WP1（`6fc45b5ee`） | 随 A-WP1v 复核进入下一版；复核不过的项回到对应车道修 |
| **必做的附带项** | 假警告的处理 | A0 落地同批在 README 写明 C-7 警告的存在与含义；A-WP4v 通过后删除。**不能砍** |
| 建议做 | A-WP3、A-WP4、A-WP4v（1.5 档） | 消除假警告，codemode 可用。排期不允许就砍，退路是 README 的警告说明 |
| 建议做 | B-WP2a、B-WP2b、B-WP3 | README「Not wired」摘掉一项。**排期紧张时第一个砍**（投影本体已在树上，砍的只是接线） |
| 建议做·可砍 | A-WP2c | `appendSystemPrompt` / `customPrompt` / `model` 三项生效；只有发现的文件生效，CLI flag 仍不解析 |
| 可砍（触发条件后） | A-WP5a、A-WP5b、A-WP6（第二档） | 用户配置了 MCP 服务器，或明确要 codemode 时再做 |

砍单顺序（先砍到后砍）：第二档其余 → (B) → A-WP2c → 1.5 档 → A2 的共享化收口（已是现状：两份缓存；`tag: false` 与快照测试不能动）。不能砍：A-WP0、A-WP1v、A-WP1b、A-WP2b、A-WP0v、假警告的处理。

### 10.2 分期

1. **现在做**：第一档剩余项（§10.3 的 T1 到 T5），车道 A / B 的实现已在树上，未落地的工作几乎全在车道 D，所以第一档剩余部分基本是串行的；验证任务可与车道 D 并行。
2. **下一版建议做**：1.5 档，顺序 A-WP3 → A-WP4 → A-WP4v；(B) 见 10.1。
3. **触发条件成立后做**：第二档，顺序 A-WP5a → A-WP5b → A-WP6。
4. **不做，登记为差异**：`mcp_servers` 段、S-4 的段落变更、`prepareLoadout`（`codemode.mode: "only"`）、`tool_search` 装载 `codemode` 曝光的工具、重启续跑时保持覆盖、排队的 followUp 起跑时的覆盖（取决于 N-6）。

### 10.3 任务拆分表（修订（评审后）新增）

每项 45 分钟以内；落到 `durable-agent-session.ts` 的任务全部在车道 D，由同一位实施员按表内顺序串行完成。其余车道互不交叉，可与车道 D 并行。四位实施员时的分配：实施员 1 = 车道 D；实施员 2 = 车道 S → 车道 A；实施员 3 = 车道 C（T7）；实施员 4 = 车道 V。

| # | 任务 | 涉及文件 | 前置任务 | 预计时长 | 能否并行 | 车道 |
| --- | --- | --- | --- | --- | --- | --- |
| T0 | A-WP1v 已落地复核 | 无新文件 | 无 | 30 分钟 | 是，最先做 | V |
| T1 | A-WP0 MCP 加载接线 | `durable-agent-session.ts` | 无 | 30 分钟 | 车道 D 首项；与 T0、T7、T10 并行 | D |
| T2 | A-WP1b facade 可调用面 | `durable-agent-session.ts`、`test/durable-tui-facade-tools.test.ts` | T1（同车道） | 30 分钟 | 与 T0、T7、T10 并行 | D |
| T3 | A-WP2b 安装 | `durable-agent-session.ts`、`harness-setup.ts`、`test/durable-tui-facade-prompt.test.ts` | T2（同车道） | 30 分钟 | 与 T0、T7、T10 并行 | D |
| T4 | A-WP0v MCP 加载验证 | 无新文件 | T1 | 45 分钟 | 是 | V |
| T5 | 第一档集成验证：topic-memory 的 snippet 进请求；无桥接 snippet 时提示逐字节不变；9 包环境下 stderr 无降级提示 | 无新文件 | T2、T3 | 45 分钟 | 是 | V |
| T6 | B-WP1 投影函数与扩展 | 已在树上（`6fc45b5ee`），不排期 | — | 0 | — | — |
| T7 | B-WP2a outcome 透出 | `prompt-parity.ts`、`test/durable-tui-prompt-parity.test.ts` | 无（B-WP1 已落地） | 30 分钟 | 是 | C |
| T8 | A-WP2c 三个 getter 接线 | `harness-setup.ts`；`createCodingRegistry` 调用处在 `durable-agent-session.ts`（车道 D） | T3 | 30 分钟 | facade 部分进车道 D | D |
| T9 | B-WP2b facade 接线（用已落地的 holder 与扩展） | `durable-agent-session.ts`、`test/durable-tui-facade-prompt.test.ts` | T8（同车道，T8 砍掉则接 T3）、T7 | 45 分钟 | 与 T10 并行 | D |
| T10 | A-WP3 发现工具 | `discovery-tools.ts`（新）、其单测 | 无 | 45 分钟 | 是 | S |
| T11 | A-WP4 自动激活链路（含 A-WP3 的一行安装） | `durable-agent-session.ts`、`test/durable-tui-facade-tools.test.ts` | T9（同车道，T9 砍掉则接 T8 或 T3）、T10 | 15 + 45 分钟 | 1.5 档 | D |
| T12 | B-WP3 验证 | 无新文件 | T9 | 45 分钟 | 是 | V |
| T13 | A-WP4v 发现工具验证 | 无新文件 | T4、T11 | 45 分钟 | 1.5 档 | V |
| T14 | A-WP5a 曝光与命名空间映射 | `exposure-mapping.ts`、`tool-bridge.ts`、相关测试 | T11 | 45 分钟 | 第二档 | A |
| T15 | A-WP5b pending 同步 | 新文件（factory）、`tool-bridge.ts` 的 `namespaces` 声明；`extensionFactories` 一项进 `durable-agent-session.ts`（车道 D） | T14；核实 N-2、N-10 | 45 分钟 + 车道 D ≤15 分钟 | 第二档 | S → A → D |
| T16 | A-WP6 验证 | 无新文件 | T15 | 45 分钟 | 第二档 | V |

说明：

- 车道 D 的顺序是 T1 → T2 → T3 → T8 → T9 → T11 →（T15 的 facade 部分）。T8（A-WP2c）与 T9（B）可砍，砍掉后后一项提前。
- 第一档剩余的实现全在车道 D（T1、T2、T3），彼此有同车道的前后依赖，**这三项不能并行**；能并行的是验证（T0、T4、T5）与其它车道的独立任务（T7、T10）。
- `test/durable-tui-facade-prompt.test.ts` 由 T3、T9 先后改动，`test/durable-tui-facade-tools.test.ts` 由 T2、T11 先后改动；都在车道 D 内串行，不冲突。
- T11 在表里合并成一项是为了少占一次车道 D；若实施时超过 45 分钟，拆成「安装行」与「自动激活链路」两次提交。
- 不排期：A-WP1a、A-WP2a-1、A-WP2a-2、B-WP1 已在树上（`09719e147`、`c01244514`、`6fc45b5ee`），由 T0 复核。

## 附：落地后对既有文件的修改建议（由执行者落地，本文不改）

- `packages/coding-agent/src/experimental/durable-tui/README.md`「Not wired」一行：删去「`before_agent_start` 的 `systemPrompt` 覆盖（不应用，提示用户）」；「Not wired」上方补一行说明覆盖是本次 run 生效、重启续跑部分不生效。（B 落地后）
- `packages/coding-agent/src/experimental/durable-tui/README.md` 新增「内置扩展」一节（修订（评审后）新增，A0 落地同批）：durable-tui 默认加载内置 MCP（`builtin:mcp`），禁用方式与上游相同（`--no-extensions`、settings 的 `-builtin:mcp`）；其余内置扩展（`codemode`、`tool-search`、`llama.cpp`）不加载。同节写明：A4 完成前，配置了默认曝光的 MCP 服务器时交互 TUI 会出现「MCP tools are only reachable from the codemode or tool_search tool, but neither is active; they cannot be called.」，这条警告在 durable-tui 里不成立，工具已按 direct 镜像、可以直接调用。A-WP4v 通过后删去这段。
- `packages/coding-agent/src/experimental/durable-tui/tool-bridge.ts` 头注释（修订（评审后）更正）：原稿建议改写的第 11-17 行已由 `09719e147` 改好（现第 11-21 行），本条作废。第二档落地时把「`codemode` and `deferred` tools are still mirrored as `direct` (degraded)」改为精确映射的说法。
- `e2e/durable-tui/run.sh` 第 356 行：A0 落地并验证后，`BOOT_ARGS=(-ne -e "$MCP_BUILTIN")` 里的 `-e "$MCP_BUILTIN"` 不再必要，可改为只保留 `-ne`（或连同 `-ne` 一起去掉以覆盖默认加载路径）。e2e 目录本轮另有实施员在改（修订结束时 `run.sh` 有未提交改动），行号与现状以当前代码为准，列为后续项。
- `wayfinder/tickets/014-parity-gap-contracts.md` §8 表格中「MCP 完整 codemode 语义 / 非 direct 曝光 → 下一步设计票 018」与「`before_agent_start` 的 `systemPrompt` 覆盖 → 并入设计票 015」两行：把去向改为「设计票 020」；§4.5 的「`systemPrompt` 覆盖本轮不支持」一句在 B 落地后同步改写。
- `wayfinder/tickets/014-parity-gap-contracts.md` §2 末尾「未复核：第 10 项 MCP 非 direct 曝光」：改为「已由设计票 020 §1 复核」。
