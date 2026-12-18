# 014 — 差距修复并行开工：DurableRuntimeSeam 契约与全量加载共存规则

日期：2026-12-18。状态：设计已定，待开工（本文只含契约与排期，不含实现代码）。

## 1. 背景

目标：pi-durable-tui 像原版 pi 一样工作，`~/.pi/agent/settings.json` 里的 9 个包全部可用（7 个本地目录包 + `npm:awesome-pi-themes` + `npm:@aiwayds/pi-orchestrator`）。上一轮技术评估基于 v1.5.2；本文在合并 `v1.10.0` 后的树（`67463a1c1`）上复核，并定下两件供并行开工用的事：

- **A. `DurableRuntimeSeam` 契约**：facade（`durable-agent-session.ts`）暴露给 headless 层/桥接层的最小接口，以及 durable ↔ 扩展事件的字段映射。
- **B. 全量加载下的两条共存规则**：思考双显裁决、`/extensions` 语义。

另登记一条对上游脚本的改动（第 6 节）与并行工作包表（第 7 节）。

## 2. 现状盘点（合并树上的复核事实与出处）

路径前缀：`packages/coding-agent/src/experimental/durable-tui/`（fork 层，下称 fork/）、`packages/coding-agent/src/core/`（上游 coding-agent，下称 core/）、`packages/durable/src/harness/`（durable，下称 harness/）。

| # | 事实 | 出处 |
| --- | --- | --- |
| 1 | stable 的扩展事件 `tool_result` 只在 `AgentSession._afterToolCall` 里发；durable 引擎不走这里。fork 的桥只注册了 `beforeTool`。 | core/agent-session.ts:772-812；fork/tool-bridge.ts:67-102 |
| 2 | durable `afterTool` 钩子签名是 `(call, result: ToolExecutionResult, api, context) => ToolExecutionResult \| undefined`；**park 不经过 `afterTool`**（合法 park 直接返回，非法 park 变成 `invalid_park` 错误结果后才经过）。harness 自写的错误结果（`tool_unavailable` / `invalid_arguments` / `blocked` / `interrupted` / `restart_limit` / `aborted` / `abandoned`）也经过 `afterTool`。 | harness/types.ts:1245-1250；harness/tool.ts:676-688、1109-1130、1192-1216 |
| 3 | durable `beforeTool` 收到的是每钩一份的 `{ ...call, arguments: args }`，返回 `{ arguments?, block?, sleep? }`；首个 `block` 或 `sleep` 停链；改写后的参数**会重新校验**。stable 的 `tool_call` 是同一引用原地改写且**不重校验**。 | harness/tool.ts:205-224；core/extensions/types.ts:1302-1303 |
| 4 | `ToolPark` 是 tagged union（`kind: "sleep" \| "wait"`），结果没有 `kind`（`kind?: never`）。`isPark` 以 `kind !== undefined` 判定。 | harness/types.ts:217-284；harness/parks.ts:5-8 |
| 5 | facade 的 `prompt` 覆盖绕开 `_prepareRun`，因此 `before_agent_start` 不发。`extensionRunner.emitBeforeAgentStart` 是公开方法。 | fork/durable-agent-session.ts:427-461；core/agent-session.ts:2057-2108；core/extensions/runner.ts:1440-1490 |
| 6 | 上游 `sendUserMessage` 的实现就是 `this.prompt(...)`；runner 通过 `bindCore` 把 `pi.sendMessage` / `pi.sendUserMessage` 绑到**真实 session（target）**。所以只覆盖 facade 代理上的 `prompt` 不够，`pi.sendUserMessage` 会落到基类 `prompt`，点亮永不运行的进程内 agent。fork 现在把两者都换成抛错。 | core/agent-session.ts:2619-2649、3629-3648；core/extensions/runner.ts:422-449；fork/headless-session.ts:118-134 |
| 7 | 上游 `sendCustomMessage` 四种情况：streaming 时入队（`deliverAs` 决定 steer/followUp）；`deliverAs:"nextTurn"` 挂到下一次 run；idle + `triggerTurn` 起新 run；idle 且无 trigger 只追加。 | core/agent-session.ts:2547-2583 |
| 8 | durable **没有 custom 角色消息**的模型侧表示（`packages/durable/src` 内无 `customType` / `role: "custom"` 处理）。可用的载体：`input` 提交可带应用 `entry: { kind, data }`（其模型消息仍是 user 消息）；`write` 提交里只有 `kind`+`data` 的条目**即时追加**，带 `model` 的条目按上下文边界放置。`pi.` 前缀的 kind 保留给核心。 | harness/types.ts:68-131；harness/submissions.ts:126-136；`Conversation.submit` 注释 types.ts:955-962 |
| 9 | `pi.appendEntry` 的上游绑定是「写内存 SessionManager + 发 `entry_appended`」，不落 durable sqlite。fork 的回放器把未知 kind 的条目丢弃。 | core/agent-session.ts:3649-3655；fork/transcript-rebuild.ts:91-94 |
| 10 | durable `AgentChange.tools` 有数组形态与 `{ remove }` 形态，`modelTools` 有 `{ add, remove }`。fork 的 `setActiveToolsByName` 只用 `{ remove }`；`getAllTools` 覆盖只回 name/description/parameters。 | harness/types.ts:623-634；fork/durable-agent-session.ts:604-626 |
| 11 | facade 对带图片的 `prompt` 主动抛错，文案说的是 "upstream tools/read limitation"（工具结果图片）。durable 的 `UserInput = UserMessage["content"]`，类型上接受含 image 的数组。 | fork/durable-agent-session.ts:428-430；harness/types.ts:68 |
| 12 | `expandPromptTemplate` 公开；`_expandSkillCommand` 是 private。facade 的 prompt/steer/followUp 都没做 skill 与模板展开。 | core/agent-session.ts:123、2281-2309、2386-2410；fork/durable-agent-session.ts:445-477 |
| 13 | `/extensions` 的 `readGlobalPackages` 只认「能 stat 成目录的字符串源」；对象源跳过，`npm:` 字符串源 stat 失败后被静默丢弃。 | fork/extension-picker.ts:27-56 |
| 14 | 默认启动行为由 launcher 决定，不是 main.ts：`~/.local/bin/pi-durable-tui` **默认传 `--no-extensions`**（干净基础 + 已选组），`--with-extensions` 才是 plain boot。main.ts 的 `-ne` 分支读取已选组并加载——与上游 `-ne`（不加载任何包）语义相反。README 写的「首次启动不加载任何全局包」与代码一致，但与已定产品方向相反。 | fork/main.ts:141-159；`~/.local/bin/pi-durable-tui` 第 7-13、30-48 行 |
| 15 | print 模式与 rpc 模式上游已有：`runPrintMode(runtimeHost: AgentSessionRuntime, options)`、`runRpcMode(runtimeHost)`。fork 的 main.ts 只构造 TUI。 | core/modes/print-mode.ts:34；core/modes/rpc/rpc-mode.ts:55 |
| 16 | fork 的 activity 面板 widget key 是 `durable-tui:activity`，已有一条让位规则：`hideThinkingBlock:false` 时整个思考阶段让位；它还注册了**全局** `registerToolRenderer`。pi-think-panel 的 widget key 是 `think-panel:viewport`，只处理 `thinking_*` 事件。默认设置下两者同时显示思考。 | fork/activity-panel.ts:49、157、243-260、265-277；`~/repo/pi-think-panel/extensions/pi-think-panel.ts:42、210-218 |
| 17 | 9 个包对差距项的真实依赖：`tool_result` → powerline-footer（只当「agent 恢复工作」信号，不读字段）、sidebar-panel（`toolName === "todo"` 且读 `details`）；`before_agent_start` → topic-memory（返回 `display:false` 的 custom message）、orchestrator（用途未读）；`pi.sendUserMessage` → ext-fan（发 `/skill:name`）；`pi.sendMessage` → orchestrator（`deliverAs:"steer"`）；`pi.appendEntry` → ext-fan 1 处、orchestrator 6 处；`context_with_system` / `agent_before_settle`（返回 `entries` 与 `continue:true`）/ `session_compact` → orchestrator。 | `~/repo/pi-powerline-footer/index.ts:393-398`；`~/repo/pi-sidebar-panel/extensions/index.ts:758-763`；`~/repo/pi-topic-memory/index.ts:288-355`；`~/repo/pi-ext-fan/index.ts:1140-1142、1310`；`~/.pi/agent/npm/node_modules/@aiwayds/pi-orchestrator/src/tools/handoff.ts:186-193`、`src/runtime/hooks.ts:631、843、1089-1133` |

未复核：第 10 项「MCP 非 direct 曝光不镜像进 durable」——本轮没有读 MCP 扩展代码，原结论标「未验证」。

## 3. 约束与假设

**约束**

- R4：优先只加新文件、不改上游文件；`packages/durable/src/harness/**` 只能经 `ToolExecutionApi` / `HookApi` 扩展；改上游文件须先开票。
- 文档用中文。除本票外本轮不写文件、不跑 build/test/install、不做 git 写操作、不启动 TUI。

**假设（标「未验证」的须在开工前由只读调查确认）**

- H1 `UserInput` 里的图片能经 durable 上下文到达模型（类型层支持，**未实跑**）。
- H2 stable 把 `display:false` 的 custom message 呈现给模型时的文本包装规则，由实现者在 core/ 里确认后再定映射（**未验证**；`packages/agent/src` 内只搜到一处文档级提及）。
- H3 `AgentChange.tools` 的数组形态是「加回工具」（**未验证**加性语义）。
- H4 上游资源加载器在 `noExtensions: true` 时对「只提供 `pi.themes` 的包」（awesome-pi-themes）的处理（**未验证**；见 5.2 风险）。
- H5 `SlashCommandInfo.sourceInfo.path` 指向注册命令的扩展文件（**未验证**字段形态）。

## 4. 契约 A：`DurableRuntimeSeam`

### 4.1 定位

- 新文件 `fork/durable-runtime-seam.ts` 只放类型；facade 负责实现；`headless-session.ts` 的 runtime 绑定与 `tool-bridge.ts` 的钩子是仅有的两个调用方。
- 它是「扩展 API → durable 引擎」的唯一通道。headless 契约（`HeadlessSessionContract`）继续只管「durable 事件 → 稳定 session 管线」，方向相反，两者不合并。
- 现有的 `guardExtensionLlmCalls()`（替换成抛错）被 `bindRuntimeSeam(seam)` 取代：把 `runner.runtime.sendMessage` / `sendUserMessage` / `appendEntry` 换成走 seam 的实现；runtime 形状变了仍返回 `false`。

### 4.2 方法签名（契约层）

```ts
type SeamToolCall = {
  toolCallId: string;            // durable call.id；嵌套调用为 `<parent>/<key>`
  toolName: string;              // 解析后的工具名
  input: Record<string, unknown>;
  parentToolCallId?: string;     // call.parent?.callId
};

interface DurableRuntimeSeam {
  /** 承认（admit）后即返回；不等 run 结束。忙碌时按 whenBusy 入队。 */
  submitInput(input: {
    text: string;
    images?: readonly ImageContent[];
    whenBusy: "steer" | "followUp";
    /** before_agent_start 返回的 message，作为本次输入之前的上下文消息落地。 */
    contextMessages?: readonly CustomMessageLike[];
  }): Promise<void>;

  /** 只改显示、不改模型上下文的条目；即时追加，run 进行中也可。 */
  submitWrite(entry: { kind: string; data?: JsonValue }): Promise<void>;

  /** 稳定 `tool_call` 事件；永不 reject。 */
  emitToolCall(call: SeamToolCall): Promise<{ arguments?: JsonObject; block?: string }>;

  /** 稳定 `tool_result` 事件；返回应写回 durable 的结果。永不 reject。 */
  emitToolResult(call: SeamToolCall, result: ToolExecutionResult): Promise<ToolExecutionResult>;

  /** `pi.appendEntry` 的持久化；返回表示已承认。 */
  persistCustomEntry(entry: { customType: string; data?: unknown }): Promise<void>;

  /** `pi.sendUserMessage`：必须落到 facade 的 prompt 覆盖，而不是 target 的基类 prompt。 */
  sendUserMessage(
    content: string | readonly (TextContent | ImageContent)[],
    options?: { deliverAs?: "steer" | "followUp"; expandPromptTemplates?: boolean },
  ): Promise<void>;

  /** `pi.sendMessage`：四种情况见 4.4。 */
  sendMessage(
    message: CustomMessageLike,
    options?: { triggerTurn?: boolean; deliverAs?: "steer" | "followUp" | "nextTurn" },
  ): Promise<void>;
}
```

### 4.3 错误语义

| 方法 | 失败时的行为 |
| --- | --- |
| `submitInput` | harness 拒绝（关闭中、上下文被取消）→ 原样抛给调用方。facade 层的错误（compaction 进行中、忙碌且未指定 `whenBusy`）沿用现有 `prompt` 覆盖的文案。 |
| `submitWrite` | `kind` 以 `pi.` 开头 → 提交前抛 `Error`（契约违规）。harness 拒绝 → 原样抛。 |
| `emitToolCall` | 处理器抛错 → 返回 `{ block: 错误消息 }`（等价 stable 的「扩展失败即阻断」）。durable 侧 abort 竞态沿用现有 `Promise.race`。 |
| `emitToolResult` | 处理器抛错由 `runner.emitToolResult` 自行 `emitError`，不影响结果；返回入参。 |
| `persistCustomEntry` | 内存追加失败 → 抛给调用方（与上游一致）。durable 持久化失败 → 不抛，`console.error("[durable-tui] …")`，条目只在本次进程内可见。 |
| `sendUserMessage` | 同 `prompt` 覆盖：忙碌且无 `deliverAs` → 抛；输入被扩展 `input` 处理器消费 → 正常返回。 |
| `sendMessage` | **idle 且未给 `triggerTurn`** → reject `Error("durable-tui: idle 时的仅上下文 custom message 暂不支持（durable 的任何模型可见输入都会起 run）")`。其余情况同 `submitInput`。 |

### 4.4 `sendMessage` 的四种情况

| 状态与选项 | durable 落地 |
| --- | --- |
| 运行中，`triggerTurn !== false`，`deliverAs` 为 `steer` 或缺省 | `{ type: "input", content: 文本, entry: { kind: "tui.custom-message", data: { customType, display } }, whenBusy: "steer" }` |
| 运行中，`deliverAs: "followUp"` 或 `"nextTurn"` | 同上，`whenBusy: "followUp"`（`nextTurn` 用 followUp 近似，见 4.6） |
| idle，`triggerTurn: true` | 同上，不设 `whenBusy`（起 run） |
| idle，未给 `triggerTurn` | 不支持，reject（见 4.3） |

`CustomMessageLike = { customType: string; content: string | readonly (TextContent | ImageContent)[]; display?: boolean; details?: unknown }`。

### 4.5 事件 payload 字段映射表

**`tool_result`（durable `afterTool` 的 `(call, result)` → 扩展事件）**

| 扩展事件字段 | 来源 | 备注 |
| --- | --- | --- |
| `toolName` | `call.name` | 解析后的工具名 |
| `toolCallId` | `call.id` | |
| `parentToolCallId` | `call.parent?.callId` | 无则省略 |
| `input` | `call.arguments` | 执行时的最终参数（经 `prepareArguments`、`beforeTool` 改写、校验、JSON 拷贝）；`invalid_arguments` 时为模型原样参数 |
| `content` | `result.output ?? []` | |
| `details` | `result.details` | `undefined` 则省略；sidebar-panel 的 `todo` 分支依赖它 |
| `structuredContent` | `result.structuredOutput` | `undefined` 则省略 |
| `isError` | `result.isError === true` | 布尔化 |
| `usage` | `result.usage` | |
| —（事件无此字段） | `result.diagnostics` | 不进事件；回写时原样保留 |
| —（事件无此字段） | `result.control` | 不进事件；回写时原样保留 |

**回写（`ToolResultEventResult` → `ToolExecutionResult`）**

| 处理器返回 | 写回规则 |
| --- | --- |
| `undefined` | 原样返回入参 |
| `content` 有定义 | `output = content`；未同时给 `structuredContent` 则删掉 `structuredOutput` |
| `structuredContent` 有定义 | `structuredOutput = structuredContent` |
| `details` / `isError` / `usage` 有定义 | 各自覆盖 |
| 其余 | `diagnostics`、`control` 透传 |

**`tool_call`（durable `beforeTool` 的 `call` → 扩展事件 → 钩子返回）**

| 扩展事件字段 | 来源 |
| --- | --- |
| `toolName` / `toolCallId` / `parentToolCallId` | `call.name` / `call.id` / `call.parent?.callId` |
| `input` | `call.arguments` 的同一引用（处理器原地改写） |

| 处理器结果 | 钩子返回 |
| --- | --- |
| 无 | `undefined` |
| `{ block: true, reason }` | `{ block: reason ?? "blocked by extension" }` |
| `input` 被原地改写（与改写前的深拷贝比较） | `{ arguments: event.input }` |
| 两者都有 | `block` 优先（durable 首个 block 停链） |
| `{ terminate: true }` | 丢弃（durable `beforeTool` 无对应，见 4.6） |

**`ToolExecutionResult` / `ToolPark` 与事件的对应**

| durable 形态 | `tool_call` 次数 | `tool_result` 次数 |
| --- | --- | --- |
| 正常结果 | 1 | 1 |
| `execute` 返回合法 park，唤醒后再执行到结果 | 1（`execute` 返回的 park 唤醒后不重跑 `beforeTool`） | 1（最终结果） |
| `beforeTool` 返回 `sleep` 的闸门 park | 每次唤醒、每次 registry 变化都重跑整条链 | — |
| 非法 park → `invalid_park` 错误结果 | 1 | 1（`isError`，`diagnostics[].code === "invalid_park"`） |
| harness 自写错误结果 | blocked / invalid 之前有；abort 路径在 `restartLimit` 临界时跳过钩子 | 1 |

桥接的扩展工具（`tool-bridge.ts` 的 `adapt().execute`）永远返回结果、不 park，所以恒为 1 / 1。

### 4.6 已知语义差异（登记，不隐瞒）

1. durable 在 `beforeTool` 改写后重新校验参数，stable 不校验。
2. `tool_call` 的 `terminate` 提示在 durable `beforeTool` 无对应，丢弃。
3. custom message 在 durable 里以 user 角色消息进入模型（应用 kind 标记来源），stable 是 custom 角色；呈现文本规则待 H2。
4. `deliverAs: "nextTurn"` 用 `whenBusy: "followUp"` 近似。
5. idle 的仅上下文 custom message 不支持（4.3）。
6. `persistCustomEntry` 的 durable 落地是最终一致（经 view 回流），不是同步写。

## 5. 共存规则 B

### 5.1 思考双显裁决

**判据**：任一时刻「实时思考显示」只能有一个属主。工具阶段不属于争议范围——pi-think-panel 只处理 `thinking_*`，activity 面板的工具视口保留。

**优先级**（高 → 低）：

1. 用户显式配置：`/activity off` → activity 面板整体关闭，think-panel 独占。
2. 用户显式配置：`/activity think activity|off` → 强制指定属主。
3. 自动检测（默认 `auto`）：检测到 pi-think-panel 已加载 → think-panel 拥有思考阶段，activity 面板降为「仅工具」。
4. 兜底：未检测到 → activity 面板拥有思考阶段（现有行为，含 `hideThinkingBlock:false` 时的既有让位）。

**「仅工具」模式的含义**：思考阶段视口输出 0 行；不再调用 `setHiddenThinkingLabel("")`（恢复 `undefined`，把转录里的思考占位交给原版行为与 think-panel 自己的决定）；工具阶段、完成行、1 秒回复隐藏闸门不变。

**检测方式**：`pi.getCommands()` 里存在命令，其 `sourceInfo.path` 所在目录名为 `pi-think-panel`（think-panel 注册了 `think-panel` 命令）。每次 `session_start`（含 `/reload` 后）重新检测。不新增 seam，不改第三方包。

**可配置项**：`~/.pi/agent/durable-tui-activity.json` 新增 `"thinking": "auto" | "activity" | "off"`，默认 `auto`；命令 `/activity think auto|activity|off`。

**被否备选**

- 按加载的扩展名硬编码在 facade 里关闭 activity 面板：耦合启动路径，`/reload` 后不准。否。
- 让 think-panel 通过 `pi.events` 总线宣告属主：需要改第三方包。否。
- 默认让 activity 面板赢：与「像原版 pi 一样」相反——原版没有 activity 面板，有的是用户装的 think-panel。否。

**未确认假设**：H5（`sourceInfo` 形态）；think-panel 在原版下与 `hideThinkingBlock` 的配合方式未读全，「仅工具」模式下不再清空占位标签是否正确须冒烟确认。

**不在本规则内、须单列的风险**：activity 面板注册了全局 `registerToolRenderer`，会影响所有工具在转录里的呈现（流式时为空壳，完成后一行审计）。这是第二个共存点，本轮不改，留观察。

### 5.2 默认全量加载后的 `/extensions` 语义

**推荐**：把语义从「干净模式下的允许清单」改成「全量之下的禁用清单」。

| 项 | 规则 |
| --- | --- |
| 没保存过 | 全量加载，与原版 pi 一致 |
| 用户关掉某些包 | 写入 `~/.pi/agent/durable-tui-extensions.json`：`{ "schema": 2, "disabled": string[], "savedAt": ... }`。键 = settings.json 里该源字符串的原样写法（如 `../../repo/pi-ext-fan`、`npm:awesome-pi-themes`），显示名取目录名或包名 |
| 启动 | 读 settings 包源列表，减去 `disabled`，得到启用集；以「不加载扩展 + 显式启用路径集」的方式启动。`disabled` 里的键若已不在 settings 里则忽略（下次保存时清掉） |
| 关掉的包何时生效 | 下次启动（加载器没有移除通道，沿用现状） |
| 重新打开的包 | 能解析出路径的，追加到运行中的加载器并 `/reload`（沿用现状）；`npm:` 源解析到 `~/.pi/agent/npm/node_modules/<name>` 下 `pi.extensions` 列出的路径 |
| 旧文件迁移 | 旧格式 `{ selected: [...] }` 是「只加载这些」。一次性换算：`disabled = 当前 settings 全部源 − selected`，写成 schema 2，旧文件另存为 `durable-tui-extensions.json.v1.bak`。迁移幂等。`selected: []`（显式保存过空集）→ 全部禁用，等价旧行为 |
| 与 `--no-extensions` / `-ne` 的关系 | 恢复上游语义：不加载任何 settings 包，**不读**禁用清单。现有「`-ne` 时加载已选组」的行为删除 |
| `--with-extensions` | 保留为逃生口：忽略禁用清单，全量加载 |
| `PI_DURABLE_EXT_CONFIG` | 保留，e2e 隔离用；显式指定且文件不存在 = 没保存过 |
| launcher | `~/.local/bin/pi-durable-tui` 默认改为不传 `-ne`（parity）；该文件在 worktree 之外，归 WP6 |

**被否备选**

- 保持允许清单、只把默认值改成全量：旧用户的 `selected` 会被静默忽略，显式选择被反转。否。
- plain boot 后卸载被禁用的包：加载器没有移除通道，要改上游。违反 R4。否。
- 给上游资源加载器加 `disabledPackages` 选项：最干净，但要开票改上游文件，且每次同步有冲突成本。留作后续优化，不在本轮。
- 迁移时忽略旧 `selected` 直接全量：同第一条。否。

**未确认假设与风险**

- H4：以「不加载扩展 + 显式路径」启动时，只提供 `pi.themes` 的包（awesome-pi-themes）的主题是否仍被加载。**若否，这条路线会让用户丢失主题**，须在开工前确认；备选是改走「给上游资源加载器加过滤选项」那条（需另开票改上游文件）。
- 对象形态的包源（带过滤器的 `{ "npm:x": { ... } }`）本路线无法转成路径：当前 settings.json 里没有这类源；有的话一律加载且不在 `/extensions` 里出现。
- 上游是否有公开的「包源 → 已安装路径」解析函数未确认（`core/package-manager.ts` 顶层只搜到两个导出）。没有的话由 fork 在新文件里做最小解析（目录源 + `npm:` 源），会与上游解析逻辑存在漂移风险。
- 键用「源字符串原样写法」：用户改写路径写法（相对 → 绝对）后该包会被重新启用。失败方向是「多加载」，与 parity 同向，可接受。

## 6. 上游文件改动登记：`scripts/generate-coding-agent-install-lock.mjs`

- **改动**：`validateGeneratedFiles` 里的版本一致性校验（约 311-316 行），由「包名以 `@earendil-works/pi-` 开头或在固定名单里就视为内部包」改为「只按 workspace 包名单 `internalNames` 判」。
- **原因**：上游 durable 新依赖的 registry 包 `@earendil-works/pi-images@0.1.1`（`packages/durable/package.json:189`）落在同一 scope 下，被旧判据当成内部包，版本 0.1.1 ≠ 1.10.0 而报错。
- **现状**：改动已在合并树 HEAD 上（相对 `v1.10.0` 标签 5 行差异）。`getInternalWorkspaces`（146 行）仍用 scope 前缀，但它只扫 `packages/` 下的 workspace 条目，不会误判 registry 包。
- **验证命令**：仓库根 `npm run check:install-lock:coding-agent`。本次设计未运行，标「未验证」。
- **不可逆点**：无；上游若自带等价修复，下次同步时以 `git diff v1.10.0..HEAD -- scripts/generate-coding-agent-install-lock.mjs` 为准重新取舍。

## 7. 并行工作包表 D

文件所有权互不重叠。验证命令由验证角色执行，不在实现包内。

**通用验证命令**

- 类型：仓库根 `npx tsc --noEmit`（根 `tsconfig.json` 的 include 覆盖 `packages/*/src` 与 `packages/*/test`）。
- 单测：`cd packages/coding-agent && npx vitest --run test/durable-tui-<name>.test.ts`。
- README 里写的 `npx tsc -p tsconfig.p1check.json`：该文件在合并树上不存在，WP6 顺手改 README。

| WP | 范围 | 文件所有权 | 依赖 | 完成的定义 | ≤45 分钟 |
| --- | --- | --- | --- | --- | --- |
| WP1 契约落地 | 新建 `durable-runtime-seam.ts`（仅类型，按第 4 节）；`headless-session.ts` 用 `bindRuntimeSeam(seam)` 取代 `guardExtensionLlmCalls`，装上 `sendMessage` / `sendUserMessage` / `appendEntry` 三个 runtime 入口；runtime 形状变化返回 `false` | `durable-runtime-seam.ts`（新）、`headless-session.ts`、`test/durable-tui-session-guard.test.ts`、`test/durable-tui-runtime-seam.test.ts`（新） | 无 | 类型通过；三个入口在无 seam 时抛错、有 seam 时转调；旧测试改绿 | 是 |
| WP2a facade 实现 seam | 在 `durable-agent-session.ts` 实现 4.2 的七个方法并装配到 WP1 的绑定；prompt 覆盖改调 `submitInput`；调用 `prompt-parity.ts` 的两个函数（签名见 WP2b） | `durable-agent-session.ts` | WP1 | 七个方法各有单测桩或冒烟步骤；`pi.sendUserMessage` 走到 facade 的 prompt（不再点亮进程内 agent）；图片输入不再抛错 | 紧，超了把 `sendMessage` 拆到 WP2c |
| WP2b 提示词对齐（纯函数） | 新建 `prompt-parity.ts`：`expandPromptText({ text, skills, promptTemplates, onError })` 做 `/skill:name` 与模板展开；`runBeforeAgentStart(runner, trigger, systemPromptOptions)` 封装公开的 `emitBeforeAgentStart` 并只回 `messages`（`systemPrompt` 覆盖不做） | `prompt-parity.ts`（新）、`test/durable-tui-prompt-parity.test.ts`（新） | 无（按本票签名） | 单测覆盖 skill 命中/未命中、模板展开、返回 message 的收集 | 是 |
| WP3 工具桥 | `tool-bridge.ts`：`beforeTool` 回 `{ arguments }`（原地改写检测）；新增 `afterTool`，经 `seam.emitToolResult` 发 `tool_result` 并回写；去掉 `knownToolNames` 门控（facade 覆盖后已是空操作） | `tool-bridge.ts`、`test/durable-tui-tool-bridge.test.ts`（新） | WP1 | 单测覆盖 4.5 的三张表；blocked / invalid / abort 路径各有一条 | 是 |
| WP4 自定义条目回放 | `transcript-rebuild.ts` 把 kind 为 `tui.custom-entry` 的条目映射回 `{ type: "custom", customType, data }` | `transcript-rebuild.ts`、`test/durable-tui-transcript-rebuild.test.ts` | 无 | 单测：含该 kind 的条目回放后可被 `sessionManager` 读到 | 是（约 30） |
| WP5 包源与禁用清单 | `extension-picker.ts`：schema 2 读写、v1 → v2 迁移（含 `durable-p1-extensions.json` 链）、目录源与 `npm:` 源解析、`computeEnabledSources(settingsPackages, disabled)` | `extension-picker.ts`、`test/durable-tui-extension-picker.test.ts`（新） | 无（H4 先确认） | 单测覆盖没保存过、部分禁用、迁移、`selected: []`、失效键 | 是 |
| WP6 启动接线与 `/extensions` | `main.ts`：默认按启用集启动，`-ne` 不读清单；`extensions-manager.ts`：改为禁用勾选；launcher 默认翻转；README 更新 | `main.ts`、`extensions-manager.ts`、`durable-tui/README.md`、`~/.local/bin/pi-durable-tui` | WP5 | `--list` 之外的启动路径均有冒烟步骤；旧文件自动迁移并有备份 | 紧，超了把 launcher + README 拆出 |
| WP7 思考双显裁决 | `activity-panel.ts`：`thinking` 配置项、自动检测、「仅工具」模式、`/activity think` 子命令 | `activity-panel.ts`、`test/durable-tui-activity-panel.test.ts` | 无（H5 先确认） | 单测覆盖四级优先级与「仅工具」模式下的 `setHiddenThinkingLabel` 调用 | 是 |
| WP8 print 模式 | 新建 `print-mode-entry.ts`：`runDurablePrintMode({ cwd, argv })` 复用上游 `runPrintMode`；`main.ts` 只留一处分支（由 WP6 预留 3 行调用，WP8 不碰 `main.ts`） | `print-mode-entry.ts`（新）、`test/durable-tui-print-mode.test.ts`（新） | 无（分支由 WP6 预留） | 单测覆盖参数解析与 options 组装；一次真实模型冒烟 | 是 |
| WP9 工具面对齐（facade 第二段） | `getAllTools` 补 `sourceInfo`；`setActiveToolsByName` 支持加回（走 `AgentChange.tools` 数组形态或 `modelTools.add`，按 H3 结论选） | `durable-agent-session.ts` | WP2a、H3 | 加回后工具进入下一次请求；单测或冒烟各一条 | 是 |

**批次**

1. 并行：WP1、WP2b、WP4、WP5、WP7、WP8。
2. WP1 完成后并行：WP2a、WP3。WP5 完成后：WP6。
3. WP2a 完成后：WP9。

**开工前的只读确认**（不混进实现包）：H2、H3、H4、H5，以及 `PrintModeOptions` 的解析函数是否公开。

## 8. 本轮不做、留设计票

| 项 | 理由 |
| --- | --- |
| orchestrator 的 `context_with_system`、`agent_before_settle`（返回 `entries` 与 `continue: true`）、`session_compact`（建议 015） | 需要一个新的 durable 侧扩展挂 `pi.generation` 钩子（`beforeRequest` 调公开的 `runner.emitContext`；run 续接走 `afterRun` 钩子 + 任务内 steer）。契约不在 seam A 内，单包超 45 分钟。orchestrator 在此之前按现状降级运行（这三类事件静默无效） |
| `before_agent_start` 的 `systemPrompt` 覆盖 | 并入 015：落在 durable 的 prompt 扩展 sections 或 `beforeRequest` 追加 system 消息，须先定与 `pi-prompt` 的优先级 |
| `/fork`、`/tree`、import（建议 016） | durable 的 fork 是另一个 store 里的新会话，跨 store 映射要单独设计 |
| `/resume`（stable JSONL） | 同 016；durable 会话的切换已由 `/sessions` 与 `--session` 覆盖 |
| rpc 模式（建议 017） | 需要先把 facade 的会话切换语义对齐 rpc 协议，范围大于一轮 |
| MCP 完整 codemode 语义 / 非 direct 曝光（建议 018） | 依赖 durable 的 tool-search 与 codemode 命名空间；且本轮未复核原结论（未验证） |
| `tool_call` 的 `terminate` 提示、idle 的仅上下文 custom message | durable 无对应原语；已登记为语义差异 |

## 9. 被否备选汇总

| 决策点 | 采用 | 被否与理由 |
| --- | --- | --- |
| `tool_result` 发射点 | durable `afterTool` 钩子（经 seam） | 在 view 回流里由 event-adapter 补发：拿不到 harness 自写的错误结果的 `details`/`structuredOutput`，且时序晚于结果提交；否 |
| `tool_call` 改写回传 | 返回 `{ arguments }` | 包装 `ToolRegistration.execute`（`wrapTool`）：每个工具都要包，且嵌套调用与闸门 park 语义会被绕过；否 |
| `before_agent_start` 注入 | 备选 a：facade 的 prompt 路径调公开 `emitBeforeAgentStart`，message 随 `submitInput` 落在输入之前 | 备选 b：durable 扩展挂 `pi.generation.beforeRequest`。b 每次请求都跑，与 stable「每个 run 一次」不同，且拿不到 `trigger` 的来源区分；留作 015 的 `context_with_system` 路线 |
| `/extensions` 语义 | 禁用清单 + 显式启用集启动 | 见 5.2 |
| 思考双显 | 配置 + 自动检测降级 | 见 5.1 |

## 10. 风险与不可逆点

- **R1（5.2 的路线风险）**：H4 若不成立，awesome-pi-themes 的主题在「不加载扩展 + 显式路径」下会丢，5.2 须换路线。开工 WP5/WP6 前必须确认。
- **R2**：`durable-agent-session.ts` 是两个包（WP2a、WP9）的串行瓶颈；WP2a 若超时，拆出 `sendMessage`。
- **R3**：全局 `registerToolRenderer`（5.1 末）可能与 sidebar-panel 等的呈现预期冲突，本轮不处理。
- **R4′**：H2 不成立（stable 对 custom message 的模型侧呈现与「user 角色 + 应用 kind」差别大）时，topic-memory 的注入文本形态会偏离原版，须回到 015 重定。
- **不可逆点**：
  - `durable-tui-extensions.json` 的 v1 → v2 迁移写盘（有 `.v1.bak` 备份，可回退）。
  - 新的 durable 条目 kind `tui.custom-entry` / `tui.custom-message` 一旦写入会话库，后续版本必须一直能回放。
  - launcher 默认行为翻转（worktree 外文件，手动可逆）。

## 11. 开放问题（需用户或调查确认）

1. H4：`noExtensions: true` 时只含主题的包是否仍加载主题？（决定 5.2 路线）
2. H2：stable 对 `display:false` custom message 的模型侧呈现规则？
3. H3：`AgentChange.tools` 数组形态是否为加性？
4. H5：`SlashCommandInfo.sourceInfo.path` 是否指向扩展文件？
5. idle 的仅上下文 `pi.sendMessage`：按「拒绝并报错」处理是否符合预期，还是要降级为「起一个 run」？（业务取舍，归用户）
6. 旧 `selected: []` 迁移成「全部禁用」是否符合预期？（归用户）
7. orchestrator 三类深层事件（015）是否要插队到本轮之后紧接着做？（优先级，归用户）

## 12. 自评审

- **薄弱点**：A 的 `sendMessage` 映射把 custom 角色降成 user 角色，H2 未验证前是整份契约里最可能返工的一段。`nextTurn` 用 `followUp` 近似，orchestrator 的 handoff 用的是 `steer`，当前不受影响，但其它调用方会。
- **隐藏耦合**：WP8 依赖 WP6 在 `main.ts` 预留分支，两个包并行时有一处口头约定的签名；已把签名写进 WP8 行。activity 面板的自动检测依赖第三方包「注册了命令」这一 incidental 行为——think-panel 若去掉命令，检测失效并静默回到双显。
- **单点故障**：`durable-agent-session.ts` 同时是 seam 的实现处、prompt 覆盖处、工具面覆盖处；它出问题会让所有 WP 的集成验证一起红。
- **未验证清单**：H1–H5、MCP 非 direct 曝光的原结论、install-lock 脚本的实际运行结果、`turn_end` 经 view 回流到达扩展的端到端路径。
