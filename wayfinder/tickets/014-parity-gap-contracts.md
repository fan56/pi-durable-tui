# 014 — 差距修复并行开工：DurableRuntimeSeam 契约与全量加载共存规则

日期：2026-12-18（第四轮修订：2026-12-19，补入定版修复 F11–F16 的实际行为）。状态：已按 oldfox 三轮评审修订，并与已落地提交及修复后的实际行为对齐（见 §7；本文只含契约与排期，不含实现代码）。

## 1. 背景

目标：pi-durable-tui 像原版 pi 一样工作，`~/.pi/agent/settings.json` 里的 9 个包全部可用（7 个本地目录包 + `npm:awesome-pi-themes` + `npm:@aiwayds/pi-orchestrator`）。上一轮技术评估基于 v1.5.2；本文在合并 `v1.10.0` 后的树（`67463a1c1`）上复核，并定下两件供并行开工用的事：

- **A. `DurableRuntimeSeam` 契约**：facade（`durable-agent-session.ts`）暴露给 headless 层/桥接层的最小接口，以及 durable ↔ 扩展事件的字段映射。
- **B. 全量加载下的两条共存规则**：思考双显裁决、`/extensions` 语义。

另登记一条对上游脚本的改动（第 6 节）与并行工作包表（第 7 节）。

## 2. 现状盘点（合并树上的复核事实与出处）

路径前缀：`packages/coding-agent/src/experimental/durable-tui/`（fork 层，下称 fork/）、`packages/coding-agent/src/core/`（上游 coding-agent，下称 core/）、`packages/durable/src/harness/`（durable，下称 harness/）。

| # | 事实 | 出处 |
| --- | --- | --- |
| 1 | stable 的扩展事件 `tool_result` 只在 `AgentSession._afterToolCall` 里发；durable 引擎不走这里。fork 桥现已带 `hooks` 选项与 `afterTool`（WP3），facade 侧传入 hooks 的接线已落地（WP2a-2，a656a4555）。 | core/agent-session.ts:772-812；fork/tool-bridge.ts:96-167 |
| 2 | durable `afterTool` 钩子签名是 `(call, result: ToolExecutionResult, api, context) => ToolExecutionResult \| undefined`；`isPark = kind !== undefined`（parks.ts:7-11）。合法 park 直接返回、不经 `afterTool`；非法 park 变成 `invalid_park` 错误结果后才经 `afterTool`。harness 自写的错误结果（`tool_unavailable` / `invalid_arguments` / `blocked` / `invalid_park`）经 `afterTool`；但 `interrupted` / `restart_limit` / `aborted` / `abandoned` 可能跳过钩子（`settleFromSlot` 无 hooks 时）。 | harness/types.ts:1245-1250；harness/tool.ts:267-326、423-430、676-688、1109-1148、1192-1216；harness/parks.ts:7-11 |
| 3 | durable `beforeTool` 收到的是每钩一份的 `{ ...call, arguments: args }`，返回 `{ arguments?, block?, sleep? }`；首个 `block` 或 `sleep` 停链；改写后的参数**会重新校验**。stable 的 `tool_call` 是同一引用原地改写且**不重校验**。 | harness/tool.ts:205-224；core/extensions/types.ts:1302-1303 |
| 4 | `ToolPark` 是 tagged union（`kind: "sleep" \| "wait"`），结果没有 `kind`（`kind?: never`）。`isPark` 以 `kind !== undefined` 判定。 | harness/types.ts:217-284；harness/parks.ts:5-8 |
| 5 | facade 的 `prompt`/`steer`/`followUp` 在 idle 起点调用公开的 `extensionRunner.emitBeforeAgentStart` 发出 `before_agent_start`（WP2a-2，a656a4555；顺序与落地形态见 4.5）。 | fork/durable-agent-session.ts:297-339、380-395；core/agent-session.ts:2057-2108；core/extensions/runner.ts:1440-1490 |
| 6 | 上游 `sendUserMessage` 的实现就是 `this.prompt(...)`；runner 通过 `bindCore` 把 `pi.sendMessage` / `pi.sendUserMessage` 绑到**真实 session（target）**。所以只覆盖 facade 代理上的 `prompt` 不够，`pi.sendUserMessage` 会落到基类 `prompt`，点亮永不运行的进程内 agent。fork 现在把两者都换成抛错。 | core/agent-session.ts:2619-2649、3629-3648；core/extensions/runner.ts:422-449；fork/headless-session.ts:118-134 |
| 7 | 上游 `sendCustomMessage` 四种情况：streaming 时入队（`deliverAs` 决定 steer/followUp）；`deliverAs:"nextTurn"` 挂到下一次 run；idle + `triggerTurn` 起新 run；idle 且无 trigger 只追加。 | core/agent-session.ts:2547-2583 |
| 8 | durable **没有 custom 角色消息**的模型侧表示（`packages/durable/src` 内无 `customType` / `role: "custom"` 处理）。可用的载体：`input` 提交可带应用 `entry: { kind, data }`（其模型消息仍是 user 消息）；`write` 提交里只有 `kind`+`data` 的条目**即时追加**，带 `model` 的条目按上下文边界放置。`pi.` 前缀的 kind 保留给核心。 | harness/types.ts:68-131；harness/submissions.ts:126-136；`Conversation.submit` 注释 types.ts:955-962 |
| 9 | `pi.appendEntry` 的上游绑定是「写内存 SessionManager + 发 `entry_appended`」，不落 durable sqlite。fork 的回放器把未知 kind 的条目丢弃。 | core/agent-session.ts:3649-3655；fork/transcript-rebuild.ts:91-94 |
| 10 | durable `AgentChange.tools` 有数组形态与 `{ remove }` 形态，`modelTools` 有 `{ add, remove }`。fork 的 `setActiveToolsByName` 以整表替换的 `{ remove }` 实现加回（空 remove 列表会重新启用此前移除的工具）；`getAllTools` 覆盖补 `sourceInfo` / `exposure`（WP9，12489bc22 + cfe41c28f）。 | harness/types.ts:623-634；fork/durable-agent-session.ts:1109-1160 |
| 11 | facade 的 `prompt` / `sendUserMessage` / `sendMessage` 接受图片输入（WP2a-2，a656a4555；H1 端到端实跑仍标未验证）。durable 的 `UserInput = UserMessage["content"]`。 | fork/durable-agent-session.ts:1680-1697；harness/types.ts:68 |
| 12 | `expandPromptTemplate` 公开；`_expandSkillCommand` 是 private。facade 的 `prompt` 默认做 skill 与模板展开，`sendUserMessage` 沿用原版默认 `expandPromptTemplates:false`，`steer`/`followUp` 也做展开（WP2a-2，a656a4555）。 | core/agent-session.ts:123、2281-2309、2386-2410；fork/durable-agent-session.ts:287-296、356-395、907-952 |
| 13 | `/extensions` 的 `readGlobalPackages` 读 settings.json 的字符串源与 `{ source }` 对象源；本地目录源解析为路径，`npm:` 源保留原始 source 交由上游加载器解析。 | fork/extension-picker.ts:165-225 |
| 14 | 默认启动行为历史上由 launcher 决定；WP6（9df09df5e）后 main.ts 默认按「全量 settings 包 − 禁用清单」启动，`--no-extensions` 恢复上游「不加载任何 settings 包」语义。worktree 外的 `~/.local/bin/pi-durable-tui` 现有文件仍默认传 `--no-extensions`，部署侧待翻转。 | fork/main.ts:186-235；fork/extensions-manager.ts:35-41；`~/.local/bin/pi-durable-tui` 第 7-13、30-48 行 |
| 15 | print 模式与 rpc 模式上游已有：`runPrintMode(runtimeHost: AgentSessionRuntime, options)`、`runRpcMode(runtimeHost)`。fork 的 print 入口已接（WP8/WP6b），rpc 尚未接。 | core/modes/print-mode.ts:34；core/modes/rpc/rpc-mode.ts:55；fork/print-mode-entry.ts |
| 16 | fork 的 activity 面板 widget key 是 `durable-tui:activity`，已有一条让位规则：`hideThinkingBlock:false` 时整个思考阶段让位；它还注册了**全局** `registerToolRenderer`。pi-think-panel 的 widget key 是 `think-panel:viewport`，只处理 `thinking_*` 事件。默认设置下两者同时显示思考。 | fork/activity-panel.ts:49、157、243-260、265-277；`~/repo/pi-think-panel/extensions/pi-think-panel.ts:42、210-218 |
| 17 | 9 个包对差距项的真实依赖：`tool_result` → powerline-footer（只当「agent 恢复工作」信号，不读字段）、sidebar-panel（`toolName === "todo"` 且读 `details`）；`before_agent_start` → topic-memory（返回 `display:false` 的 custom message）、orchestrator（用途未读）；`pi.sendUserMessage` → ext-fan（发 `/skill:name`）；`pi.sendMessage` → orchestrator（`deliverAs:"steer"`）；`pi.appendEntry` → ext-fan 1 处、orchestrator 6 处；`context_with_system` / `agent_before_settle`（返回 `entries` 与 `continue:true`）/ `session_compact` → orchestrator。 | `~/repo/pi-powerline-footer/index.ts:393-398`；`~/repo/pi-sidebar-panel/extensions/index.ts:758-763`；`~/repo/pi-topic-memory/index.ts:288-355`；`~/repo/pi-ext-fan/index.ts:1140-1142、1310`；`~/.pi/agent/npm/node_modules/@aiwayds/pi-orchestrator/src/tools/handoff.ts:186-193`、`src/runtime/hooks.ts:631、843、1089-1133` |

未复核：第 10 项「MCP 非 direct 曝光不镜像进 durable」——本轮没有读 MCP 扩展代码，原结论标「未验证」。

## 3. 约束与假设

**约束**

- R4：优先只加新文件、不改上游文件；`packages/durable/src/harness/**` 只能经 `ToolExecutionApi` / `HookApi` 扩展；改上游文件须先开票。
- 文档用中文。除本票外本轮不写文件、不跑 build/test/install、不做 git 写操作、不启动 TUI。

**假设（标「未验证」的须在开工前由只读调查确认）**

- H1 `UserInput` 里的图片能经 durable 上下文到达模型（类型层支持，**未实跑**）。
- H2 **已验证**：stable 的 custom message 经 `convertToLlm` 转为 user 角色、content 原样（字符串包成单个 text 块）（core/messages.ts:171-181）；durable 记录与回放见 4.5。
- H3 **已确认（WP9，cfe41c28f）**：`AgentChange.tools` 是整表替换语义；`setActiveToolsByName` 用 `{ remove: 不在激活集中的全部工具 }` 的整表替换实现加回（空 remove 列表会重新启用此前移除的工具）。
- H4 **已确认关闭（R1 关闭）**：主题加载只受 `noThemes` 控制、不受 `noExtensions` 影响（resource-loader.ts:578、602、679-681）；「不加载扩展 + 显式路径」下 awesome-pi-themes 的主题仍加载，禁用包不屏蔽其提供的主题。
- H5 **已确认**：`SlashCommandInfo.sourceInfo.path` 指向注册命令的扩展文件路径，类型是 `core/source-info.ts` 的 `SourceInfo`（loader.ts:662 生成）；B1 按路径段匹配（见 5.1）。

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
  /**
   * 提交用户输入。运行中（steer / followUp / 流式期间的 prompt）：提交被接纳（入队）即返回，
   * 不等 settle；后续投递失败或未投递经 runner.emitError 异步上报（event `queue_input`）。
   * 空闲：与原版 prompt 一样等待本轮 run 结束才返回。接纳错误 reject。
   */
  submitInput(input: {
    text: string;
    images?: readonly ImageContent[];
    whenBusy?: "steer" | "followUp";
  }): Promise<void>;

  /** 只改显示、不改模型上下文的条目；即时追加，run 进行中也可。 */
  submitWrite(entry: { kind: string; data?: JsonValue }): Promise<void>;

  /** 稳定 `tool_call` 事件；永不 reject。 */
  emitToolCall(call: SeamToolCall): Promise<{ arguments?: JsonObject; block?: string }>;

  /** 稳定 `tool_result` 事件；返回应写回 durable 的结果。永不 reject。 */
  emitToolResult(call: SeamToolCall, result: ToolExecutionResult): Promise<ToolExecutionResult>;

  /**
   * `pi.appendEntry` 的持久化；返回表示已承认。顺序写死：先同步写内存 SessionManager +
   * 发 `entry_appended`，再异步写 durable（见 4.5 / 4.6）。
   * durable 记录：`{ kind: "tui.custom-entry", data: { customType, data? } }`。
   */
  persistCustomEntry(entry: { customType: string; data?: unknown }): Promise<void>;

  /**
   * `pi.sendUserMessage`：必须落到 facade 的 prompt 覆盖，而不是 target 的基类 prompt。
   * 沿用原版默认：`expandPromptTemplates: false`、`source: "extension"`（agent-session.ts:2620-2648），
   * 不继承交互默认的 `true` / `"interactive"`。
   */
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

`submitInput` 不携带 `contextMessages`：durable 没有「把 `before_agent_start` 的 message 与本次用户输入放进同一事务」的原子原语——`SubmissionDraft` 的 `input` 只有 `content` + `entry`，同一事务内第二次 admission 会被拒绝（types.ts:955-962、submissions.ts:64-67）。因此 `before_agent_start` 的 message 先逐条写成带 `model` 的 `tui.custom-message` write，再提交用户输入（见 4.5；追加语义与上游一致，非原子）。`whenBusy` 可选，未给时沿用 prompt 覆盖层现有行为（忙碌时沿用现有拒绝/默认规则），消除「必填 vs 未指定」的自相矛盾。

### 4.3 错误语义

| 方法 | 失败时的行为 |
| --- | --- |
| `submitInput` | 运行中（steer / followUp / 流式期间的 prompt）：提交被接纳后即返回，不等 settle；之后的投递失败或未投递经 `runner.emitError` 异步上报（event `queue_input`，用户主动 abort 的 `aborted` 不报）；入队前被拒则回滚队列镜像并原样抛给调用方。空闲：与原版 `prompt` 一样等待本轮 run 结束才返回；失败时回滚运行状态（`running` / `abortRequested`）后原样抛。compaction 进行中、忙碌且未指定 `whenBusy` 沿用现有 `prompt` 覆盖的文案。 |
| `submitWrite` | `kind` 以 `pi.` 开头 → 提交前抛 `Error`（契约违规）。harness 拒绝 → 原样抛。 |
| `emitToolCall` | 处理器抛错 → 返回 `{ block: 错误消息 }`（等价 stable 的「扩展失败即阻断」）。durable 侧 abort 竞态沿用现有 `Promise.race`。 |
| `emitToolResult` | 处理器抛错由 `runner.emitToolResult` 自行 `emitError`，不影响结果；返回入参。 |
| `persistCustomEntry` | 内存追加失败 → 抛给调用方（与上游一致）。durable 持久化失败 → 不抛给调用方，**只走 `runner.emitError` 上报**（event `append_entry`）；条目在本次进程内仍可见。顺序写死：先同步 `sessionManager.appendCustomEntry` + 发 `entry_appended`，再异步写 durable（orchestrator 在 `pi.appendEntry` 之后同步读 `getBranch().at(-1)`，`@aiwayds/pi-orchestrator/src/tools/handoff.ts:185-186`）。记录形态：`{ kind: "tui.custom-entry", data: { customType, data? } }`。 |
| `sendUserMessage` | 同 `prompt` 覆盖（含排队即返回 / 空闲等本轮结束的提交契约）：忙碌且无 `deliverAs` → 抛；输入被扩展 `input` 处理器消费 → 正常返回。沿用原版默认 `expandPromptTemplates: false`、`source: "extension"`（agent-session.ts:2620-2648），不继承交互默认的 `true` / `"interactive"`。 |
| `sendMessage` | 四种情况见 4.4；已落地（a656a4555 + b9f00cfc5）。compaction 进行中抛错（同 `prompt`）；只有 idle 且 `triggerTurn: true`（非 `nextTurn`）走起 run 路径并等待本轮结束，其余写带 `model` 的 `tui.custom-message`（忙时排入 inbox，不进当前 turn；`details` 写入 durable data；`display:true` 在写入成功后内存预写并立即显示一次）；运行中触发 turn 按 `deliverAs` 排队并随接纳返回（带 `tui.custom-message` entry 不进入队列文本镜像，见 4.4）。 |

### 4.4 `sendMessage` 的四种情况

| 状态与选项 | durable 落地 |
| --- | --- |
| 运行中，`triggerTurn !== false`，`deliverAs` 为 `steer` 或缺省 | `{ type: "input", content: 文本, entry: { kind: "tui.custom-message", data: { customType, display } }, whenBusy: "steer" }` |
| 运行中，`triggerTurn !== false`，`deliverAs: "followUp"` 或 `"nextTurn"` | 同上，`whenBusy: "followUp"`（`nextTurn` 用 followUp 近似，见 4.6） |
| 运行中，`triggerTurn: false` | 延迟追加（只进上下文）：写带 `model` 的 `tui.custom-message` 条目（忙时排入 `pi.inbox`，不进当前 turn）；`display:true` 时在 durable 写入成功后做内存预写并立即显示一次（写失败不显示，见 4.5） |
| idle，`triggerTurn: true` | `input` 提交，带 `tui.custom-message` entry，不设 `whenBusy`（起 run） |
| idle，`triggerTurn` 非 true（含显式 `false`、未给 `triggerTurn`、`deliverAs: "nextTurn"`） | 写带 `model` 的 `tui.custom-message` 条目：追加条目、settle `done`、不起 run（submissions.ts:210-215） |

`CustomMessageLike = { customType: string; content: string | readonly (TextContent | ImageContent)[]; display?: boolean; details?: unknown }`。`triggerTurn:false` 与 idle 仅上下文分支的 durable 原语是「带 `model` 的 write」——idle 下即追加条目、settle `done`、不起 run；忙时进入 `pi.inbox` 延后放置。两种情况已由 a656a4555 落地（不再抛「暂未实现」，也不再经 `runner.emitError` 报 `send_message`）；`sendMessage` 在 compaction 进行中抛错（8bee7cb47）；`details` 写入 durable `data`（88cc02d39）。

排队与镜像：运行中触发 turn 的 `sendMessage`（上表前两行）走 `input` 排队；带 `tui.custom-message` entry 的排队输入**不进入** steering / followUp 文本镜像（对齐原版 `sendCustomMessage`，ac7371e97），放置时按提交身份（`pi.live.run.inputs` 中的 submission id）兜底清理 pending 记录，文本镜像只移除被标记为镜像的条目。

### 4.5 事件 payload 字段映射表

**`tool_result`（durable `afterTool` 的 `(call, result)` → 扩展事件）**

| 扩展事件字段 | 来源 | 备注 |
| --- | --- | --- |
| `toolName` | `call.name` | 解析后的工具名 |
| `toolCallId` | `call.id` | |
| `parentToolCallId` | `call.parent?.callId` | 无则省略 |
| `input` | `structuredClone(call.arguments)` | 模型原始参数的深拷贝（durable 记录深冻结，扩展改入参不会污染记录；不反映 `prepareArguments` / `beforeTool` 改写 / 校验；tool.ts:197-232、646-688）；语义差异已登记（见 4.6；消费方 sidebar 只读 `details`、powerline 不读字段，可接受） |
| `content` | `result.output ?? []` | |
| `details` | `result.details` | `undefined` 则省略；sidebar-panel 的 `todo` 分支依赖它 |
| `structuredContent` | `result.structuredOutput` | `undefined` 则省略；桥接工具没有声明 `structuredOutputSchema`，harness 会丢弃 `structuredOutput` 并报 extension error（tool.ts:1110-1148）——契约：**无 schema 时不回写 `structuredOutput`** |
| `isError` | `result.isError === true` | 布尔化 |
| `usage` | `result.usage` | |
| —（事件无此字段） | `result.diagnostics` | 不进事件；回写时原样保留 |
| —（事件无此字段） | `result.control` | 不进事件；回写时原样保留 |

**回写（`ToolResultEventResult` → `ToolExecutionResult`）**

| 处理器返回 | 写回规则 |
| --- | --- |
| `undefined` | 原样返回入参 |
| `content` 有定义 | `output = content`；未同时给 `structuredContent` 则删掉 `structuredOutput` |
| `structuredContent` 有定义 | `structuredOutput = structuredContent`，仅当工具声明了 `structuredOutputSchema`；无 schema 时不回写（tool-bridge.ts:149-166） |
| `details` / `isError` / `usage` 有定义 | 各自覆盖 |
| 其余 | `diagnostics`、`control` 透传 |

**`tool_call`（durable `beforeTool` 的 `call` → 扩展事件 → 钩子返回）**

| 扩展事件字段 | 来源 |
| --- | --- |
| `toolName` / `toolCallId` / `parentToolCallId` | `call.name` / `call.id` / `call.parent?.callId` |
| `input` | `structuredClone(call.arguments)`（模型原始参数的深拷贝；durable 记录深冻结，处理器可原地改写） |

| 处理器结果 | 钩子返回 |
| --- | --- |
| 无 | `undefined` |
| `{ block: true, reason }` | `{ block: reason ?? "blocked by extension" }` |
| `input` 被原地改写（与改写前序列化结果比较） | `{ arguments: event.input }` |
| 两者都有 | `block` 优先（durable 首个 block 停链） |
| `{ terminate: true }` | 丢弃（durable `beforeTool` 无对应，见 4.6） |

**`ToolExecutionResult` / `ToolPark` 与事件的对应**

判别事实：`isPark = kind !== undefined`（parks.ts:7-11）；合法 park 不经 `afterTool`；非法 park 变成 `invalid_park` 错误结果后会经 `afterTool`；`interrupted` / `restart_limit` / `aborted`（以及 `abandoned`）可能跳过钩子（`settleFromSlot` 无 hooks 时，tool.ts:289-326、423-430）。

| durable 形态 | `tool_call` 次数 | `tool_result` 次数 |
| --- | --- | --- |
| 正常结果 | 1 | 1 |
| `execute` 返回合法 park，唤醒后再执行到结果 | 1（`execute` 返回的 park 唤醒后不重跑 `beforeTool`） | 1（最终结果；park 本身不经 `afterTool`） |
| `beforeTool` 返回 `sleep` 的闸门 park | 每次唤醒、每次 registry 变化都重跑整条链 | —（仅最终结果） |
| 非法 park → `invalid_park` 错误结果 | 1 | 1（`isError`，`diagnostics[].code === "invalid_park"`；经 `afterTool`） |
| harness 自写错误结果（`tool_unavailable` / `invalid_arguments` / `blocked`） | blocked / invalid 之前有 | 1（经 `afterTool`） |
| `interrupted` / `restart_limit` / `aborted` / `abandoned` | 视路径 | 1，但可能跳过 `afterTool` |

桥接的扩展工具（`tool-bridge.ts` 的 `adapt().execute`）永远返回结果、不 park，所以恒为 1 / 1。

**`before_agent_start`（trigger 与返回）**

- 触发形状：`{ trigger: "prompt" | "steer" | "followUp", prompt: string, images?: ImageContent[] }`（prompt-parity.ts:29-49、94-123）；只在 idle 起点触发（并发提交在等待处理期间已起 run 时，本次输入转为排队，不重发 `before_agent_start`，b9f00cfc5）。
- 三种 trigger 都映射为原版的 `{ messageType: "user", prompt, images? }`（topic-memory 首行检查 `event.messageType === "user"`，`~/repo/pi-topic-memory/index.ts:294`）。
- 返回的 `messages` 收集所有处理器的结果、按处理器顺序落地；**顺序语义**：原版 `_prepareRun`（agent-session.ts 2075–2103）是用户消息先入列、处理器返回的 message 追加在后面；durable 侧对应实现是**追加不是替换**——先把每条处理器消息写成带 `model` 的 `tui.custom-message`（`data: { customType, display: message.display === true, details?, echoToken? }`；`display:true` 时先登记回声 token），再提交用户输入（展开文本 + 图片）。因 durable 无原子原语，两者是先后独立提交（非原子，见 4.2 / 4.6 #7）；忙碌时写入按 inbox 边界排在用户输入之前（b9f00cfc5）。`display:true` 的消息在 durable 写入成功后做内存预写并立即显示一次（88cc02d39，见 4.5 下方显示规则）；中途写失败时取消 token，若已有写入则经 `runner.emitError`（event `before_agent_start`）上报残留的注入上下文并抛出。
- `systemPrompt` 覆盖本轮不支持：不应用，只标记 `systemPromptIgnored` 提示用户（prompt-parity.ts:98-109）。
- 空闲准备与预检（facade）：空闲起 run 的 prompt/steer/followUp 先做模型/凭据预检——未选择模型时在 `before_agent_start` 之前就抛「未选择模型」（对齐原版，ae623fa2e / ac7371e97）；模型与凭据都存在才触发 `before_agent_start`。空闲准备互斥门保证并发时只准备一次：等待者转排队或等待本轮后入队；嵌套调用（扩展 handler 内再调 prompt/steer/followUp）用重入检测直接走排队，避免死锁；等待超过 30s（`IDLE_PREPARATION_TIMEOUT_MS = 30_000`）经 `runner.emitError`（event `before_agent_start`）上报超时（ac7371e97）。忙时的 `steer`/`followUp` 不等待这道门，直接排队。输入提交在预写之后失败时，经 `runner.emitError`（event `before_agent_start`）上报残留注入上下文（88cc02d39）。
- `waitForRunSettled`（`RUN_SETTLE_TIMEOUT_MS = 5000`）：空闲 `prompt` 在提交结算后等本轮 `running` 结束（最多 5s），确保返回时本轮终态 view 已 ingest；未起 run 时先做 200ms 兜底再清运行状态（066ad9ea1）。

**`agent_before_settle`（边界续跑；cfe41c28f）**

- 因 abort 结束的 run 跳过 `agent_before_settle`，直接 settle（与原版一致，ac7371e97）。
- 仅当 runner 有 `agent_before_settle` 处理器且提供 `emitBoundary` 时触发；结果 `entries` 先落地：`custom` → 内存 `appendCustomEntry` + `entry_appended`，并 `persistCustomEntry`（`tui.custom-entry`）；`custom_message` → `display:true` 登记回声 token 并在 durable 写入成功后走可见消息预写（见下；写失败取消 token），`display:false` 写内存 `custom_message` + `entry_appended`；随后向 durable 提交带 `model` 的 `tui.custom-message` write。
- 续跑门槛基于最终上下文（已追加的 drafts + 既有会话投影）：转换后存在非 system 上下文且最后一条角色不是 assistant，或存在已排队的待处理输入（steering / followUp 镜像非空）才允许继续；请求 `continue: true` 但两者都不满足时，经 `runner.emitError`（event `agent_before_settle`）报原版文案 `agent_before_settle requested continuation without runnable model context` 并 settle（不续跑）。
- 连续续跑上限 5 次（`MAX_CONSECUTIVE_CONTINUATIONS = 5`；原版没有上限，这是 fork 加的保险）：上限检查在追加 drafts **之前**，超限后不写入也不显示任何 boundary draft，上报 `agent_before_settle continuation limit reached (5)` 后 settle（88cc02d39）。续跑状态以续跑提交的结算为准：结算为 `done` / `unanswered` 时清 `continuationPending`；若续跑结算为 `unanswered`（如 `nothing_to_answer`）且当前 view 已无 live run，清 `running` 并 settle（非 `aborted` 时上报 `agent_before_settle continuation ended unanswered: <reason>`，88cc02d39）。新 run 开始（非续跑）或 settle 时计数清零。
- 续跑执行：先 `root.submit({ type: "continue" })`；只有忙类错误——durable 的 `ConversationBusy` 实例或 `name === "ConversationBusy"`——才回退为 `whenBusy: "followUp"` 的排队输入，不再按错误文本是否含 busy 分类；回退输入是非空的 `"Continue."`（`entry: tui.custom-message`，`data: { customType: "durable-tui:continue", display: false }`）；其他错误如实经 `runner.emitError` 上报并 settle。

**`pi.sendMessage` / 自定义消息（`tui.custom-message`）**

- 记录形态：`{ kind: "tui.custom-message", data: { customType, display, details?, echoToken? }, model: [{ role: "user", content 原样, timestamp }] }`（`display` 缺省按 false/隐藏处理）。`echoToken` 只在 `display:true` 且由 facade 做内存预写的可见消息上写入，是 UUID（`randomUUID()`）；`event-adapter` 与 `transcript-rebuild` 只按白名单读取 `customType` / `display` / `details`，不读取也不暴露 `echoToken` 给插件，且它不进入模型上下文（88cc02d39）。
- `event-adapter`：`display:false` 不发可见消息事件（无 `message_start` / `message_end`，run framing 不受影响）；`display:true` 在已宣布的 run 内发 `message_start` + `message_end`（`role: "custom"`，携带 `details`）（event-adapter.ts:119-140、553-560）。
- `display:true` 的显示规则：`before_agent_start` 注入、边界处（`agent_before_settle` 的 `custom_message` draft）以及走仅上下文 write 的 `sendMessage`（含忙时 `triggerTurn:false`）的可见消息统一走「durable 写入成功后内存预写 + 一对 `message_start`/`message_end`」——`recordVisibleCustomMessage` 同步写 `sessionManager.appendCustomMessageEntry`（含 `details`）并发这对事件（`before_agent_start` 原「不作内存预写」的说法已过期，88cc02d39）。写入前先登记待抑制回声 token，写失败时取消 token 且不预写；预先写好的消息不再由 adapter 重复显示。运行中触发 turn 的排队 `sendMessage` 与 idle 起 run 的 `sendMessage` 不预写，由条目到达时 adapter 发事件。
- 回声抑制（88cc02d39）：待抑制回声表 `pendingVisibleEchoes` 存 UUID token，TTL 60s（`VISIBLE_ECHO_TTL_MS = 60_000`）、上限 64 条（`MAX_PENDING_VISIBLE_ECHOES = 64`，超出丢最旧）；watch 链收集本步新增的 `display:true` `tui.custom-message` 条目，按 `data.echoToken` 命中表并精确配对，只移除被匹配条目对应的那一对 `message_start`/`message_end` 事件（同时把该 durable entry 从 message_end 匹配中排除），其它条目不受影响。
- 重启回放：`transcript-rebuild` 把两种都重建**一条** `{ type: "custom_message", customType, content, display, details? }` 条目（transcript-rebuild.ts:98-110），内容按白名单深拷贝，不暴露 `echoToken`。
- 模型侧：按 user 角色、content 原样（字符串包为单个 text 块）（core/messages.ts:171-181）。

**event-adapter 的消息映射与深拷贝（bd18b70b0 / 361f0d858 / 0daf54a5c）**

- 只把 `pi.user`、`pi.assistant`、`pi.tool-result`（以及带 user 消息的 `pi.reset` handoff；`system` 角色跳过）映射为消息事件；`pi.compaction` / `pi.system` 等结构条目只进 `appendedEntries` 交由 facade 处理，不再把自动压缩摘要当作用户消息发出（0daf54a5c）。
- 非引导（bootstrap 基线之后）的增量视图里，`pi.user` 用户条目即使早于 run 宣布也成对发 `message_start`/`message_end`（每条一次）；先到的用户消息暂存，run 在后续 view 宣布时并入本轮 `runMessages`（361f0d858、bd18b70b0、0daf54a5c）。
- 对外消息、partial 与 custom-message payload 一律深拷贝（`cloneValue`）：durable 记录深冻结，直接交给 TUI 会在赋值（如 `/compact` 失败路径写 `errorMessage`）时崩溃（bd18b70b0）。

**event-adapter 的基线与首帧补发（2d20a0905 / 4c684d02f）**

- **基线来源**：`baselineEntryIds` 与水位线 `baselineThroughEntryId` 取自创建会话时的 `context().entries` 快照（facade 把快照的条目 id 列表与其数值最大 id 传给 `DurableEventAdapter`）；transcript rebuild 复用同一份快照。首帧里基线之外的条目一律按新条目处理——不再把首帧整体当历史——因此首帧到达前提交的 prompt 照样发出用户消息事件对、落到会话分支并能被 `/compact`。水位线覆盖快照里有、但活动转录视图因压缩而省略的历史条目。
- **首帧到达时运行已结束**：若首帧里基线之外有条目携带 assistant / tool-result 消息，而 `pi.live.run` 已不存在，adapter 按完整已结束回合补发：一次 `agent_start`、各条目的成对 `message_start` / `message_end`（`pi.tool-result` 也成对发 `message_start` / `message_end`），以及一次 `agent_end`（回合在 `agent_end` 前经 `turn_end` 关闭，`turnMessage` 不残留）。facade 收到 `agent_end` 后立即结算运行状态，不再等 `waitForRunSettled` 的 5 秒超时。

**会话守卫（session-guard.ts，60993fbc7）**

- `session_before_tree` 现在会被取消并提示 `TREE_UNSUPPORTED_NOTICE`（「tree navigation is not supported — branch with /sessions or /new instead (staying in the current session)」），与 fork 守卫（`session_before_fork` 的 `FORK_UNSUPPORTED_NOTICE`）同风格；`/tree` 不再有机会在 durable 上下文上失步。

**会话身份（cf641bf5a）**

- 会话 id 统一为 durable 会话目录 id（`location.id`，`session-location.ts`）：与 `session.json` sidecar 的 `id`、`PI_DURABLE_SESSION_ID` 环境变量、`/sessions` 列表使用的 id 相同。
- 会话文件是目录内的 carrier 路径 `<session-dir>/carrier.jsonl`（与 `/sessions` 切换时传给 `SessionManager.open` 的载体约定一致；`SESSION_CARRIER_NAME = "carrier.jsonl"`）。`attachSessionFileIdentity(sessionManager, path)` 把上游 `SessionManager` 私有的 `sessionFile` 字段设到 in-memory manager 上——不落盘、不写 JSONL，转录仍只进 SQLite。
- 恢复路径（非 `created`）用 `withRebuiltSessionId(entries, location.id)` 把重建转录头的 `id` 重标为本 durable 会话的目录 id，避免旧 durable 记录 id（`root.id`）与目录 id 不一致。
- 三种入口的结论：
  - `/new`：`location.created === true`，`SessionManager.inMemory(cwd, { id: location.id })`，随后附加 carrier 路径。
  - `--session <id>`：`selectTuiSessionById` 定位已有目录（`created === false`），重建转录并重标头 id，再附加同一 carrier 路径。
  - `/sessions`：选择器把目标目录的 carrier 路径交给 `switchSession`，runtime factory 经 `durableIdFromCarrierPath` 解析出目录 id 后走与 `--session` 相同的创建路径。
  - 结论：三个入口都暴露相同的会话 id（目录 id）与已定义的 `getSessionFile()`（`<session-dir>/carrier.jsonl`）。依赖 `getSessionFile() === undefined` 判定「子代理」的插件（pi-topic-memory 的自动注入）因此把 durable facade 会话当作正常会话。

**工具桥的扩展工具上下文（e5186ee36）**

- 桥接工具 `execute()` 拿到的 `ExtensionToolContext` 改由 `session.extensionRunner.createToolContext(api.callId, context.abortSignal)` 构造（一次性替换此前手工拼的最小对象），与上游稳定 session 给扩展工具构造上下文的方式一致。
- 字段共 20 个：`ExtensionContext` 的 18 个（`ui`、`mode`、`hasUI`、`cwd`、`sessionManager`、`modelRegistry`、`model`、`scopedModels`、`thinkingLevel`、`isIdle`、`isProjectTrusted`、`signal`、`abort`、`hasPendingMessages`、`shutdown`、`getContextUsage`、`compact`、`getSystemPrompt`）加 `ExtensionToolContext` 追加的 `tools` 与 `executeTool`。
- 此前的最小上下文缺 `modelRegistry` 等字段，orchestrator 的 `handoff` 工具必然报错；现在 `createToolContext` 直接复用上游实现（`core/extensions/runner.ts:981-1008`、`:897-975`）。

**`pi.appendEntry`（`tui.custom-entry`）**

- 顺序写死：先同步 `sessionManager.appendCustomEntry` + 发 `entry_appended`，再异步写 durable（orchestrator 在 `pi.appendEntry` 之后同步读 `getBranch().at(-1)`，handoff.ts:185-186）；durable 写失败只走 `runner.emitError` 上报（headless-session.ts:157-168）。
- 记录形态：`{ kind: "tui.custom-entry", data: { customType, data? } }`；回放为 `{ type: "custom", customType, data }`（transcript-rebuild.ts:111-122、146-154）。

### 4.6 已知语义差异（登记，不隐瞒）

1. durable 在 `beforeTool` 改写后重新校验参数，stable 不校验。
2. `tool_call` 的 `terminate` 提示在 durable `beforeTool` 无对应，丢弃。
3. custom message 在 durable 里以 user 角色消息进入模型（应用 kind 标记来源），stable 事件侧是 custom 角色；模型侧转换已确认一致：stable `convertToLlm` 同样按 user 角色、content 原样（core/messages.ts:171-181）。
4. `deliverAs: "nextTurn"` 用 `whenBusy: "followUp"` 近似；idle 下 `nextTurn` 按仅上下文追加处理。
5. `tool_result.input` 与 `tool_call.input` 都是模型原始参数的深拷贝（durable 记录深冻结），不反映 `prepareArguments` / `beforeTool` 改写 / 校验；消费方 sidebar 只读 `details`、powerline 不读字段，影响可接受。
6. `persistCustomEntry`：内存追加与 `entry_appended` 同步先完成，durable 落地是异步、最终一致；durable 写失败只经 `runner.emitError` 上报，不向调用方抛出。
7. `before_agent_start` 返回的 message 与用户输入不是同一事务（durable `input` draft 无 `contextMessages`），以前置独立提交落地。
8. 桥接工具无 `structuredOutputSchema` 时不回写 `structuredOutput`（harness 会丢弃并报 extension error）。
9. `agent_before_settle` 的连续续跑上限 5 次（原版没有上限，这是 fork 加的保险；超限时在写入/显示 boundary drafts 之前拦截并上报；见 4.5）。
10. 排队的 `prompt` / `steer` / `followUp` 在提交被接纳后即返回、不等 settle；空闲 `prompt` 等待本轮 run 结束（与原版一致）。后续投递失败经 `runner.emitError` 上报（event `queue_input`），不在调用处抛出。

## 5. 共存规则 B

### 5.1 思考双显裁决

**判据**：任一时刻「实时思考显示」只能有一个属主。工具阶段不属于争议范围——pi-think-panel 只处理 `thinking_*`，activity 面板的工具视口保留。

**优先级**（高 → 低）：

1. 用户显式配置：`/activity off` → activity 面板整体关闭，think-panel 独占。
2. 用户显式配置：`/activity think activity|off` → 强制指定属主。
3. 自动检测（默认 `auto`）：检测到 pi-think-panel 已加载 → think-panel 拥有思考阶段，activity 面板降为「仅工具」。
4. 兜底：未检测到 → activity 面板拥有思考阶段（现有行为，含 `hideThinkingBlock:false` 时的既有让位）。

**「仅工具」模式的含义**：思考阶段视口输出 0 行；不再调用 `setHiddenThinkingLabel("")`（恢复 `undefined`，把转录里的思考占位交给原版行为与 think-panel 自己的决定）；工具阶段、完成行、1 秒回复隐藏闸门不变。

**检测方式**：`pi.getCommands()` 里存在命令，其 `sourceInfo.path` 含 `pi-think-panel` 这一级路径段（按 `[\\/]` 切分后任一段等于 `pi-think-panel`；think-panel 注册了 `think-panel` 命令）。`SlashCommandInfo.sourceInfo` 是 `core/source-info.ts` 的 `SourceInfo`，由 `loader.ts:662` 生成。每次 `session_start`（含 `/reload` 后）重新检测。不新增 seam，不改第三方包。

**可配置项**：`~/.pi/agent/durable-tui-activity.json` 新增 `"thinking": "auto" | "activity" | "off"`，默认 `auto`；命令 `/activity think auto|activity|off`。

**被否备选**

- 按加载的扩展名硬编码在 facade 里关闭 activity 面板：耦合启动路径，`/reload` 后不准。否。
- 让 think-panel 通过 `pi.events` 总线宣告属主：需要改第三方包。否。
- 默认让 activity 面板赢：与「像原版 pi 一样」相反——原版没有 activity 面板，有的是用户装的 think-panel。否。

**未确认假设**：H5 已确认（`sourceInfo.path` 指向命令注册扩展文件）；think-panel 在原版下与 `hideThinkingBlock` 的配合方式未读全，「仅工具」模式下不再清空占位标签是否正确须冒烟确认。

**不在本规则内、须单列的风险**：activity 面板注册了全局 `registerToolRenderer`，会影响所有工具在转录里的呈现（流式时为空壳，完成后一行审计）。这是第二个共存点，本轮不改，留观察。

### 5.2 默认全量加载后的 `/extensions` 语义与 v1 清单迁移

**决策**：把语义从「干净模式下的允许清单」改成「全量之下的禁用清单」。

| 项 | 规则 |
| --- | --- |
| 没保存过 | 全量加载，与原版 pi 一致 |
| 用户关掉某些包 | 写入 `~/.pi/agent/durable-tui-extensions.json`：`{ "schema": 2, "disabled": string[], "savedAt": ... }`。键 = settings.json 里该源字符串的原样写法（如 `../../repo/pi-ext-fan`、`npm:awesome-pi-themes`），显示名取目录名或包名 |
| 启动 | 读 settings 包源列表，减去 `disabled`，得到启用集。启用集等于全量（含禁用清单为空、或清单里只剩已失效键）时交给上游自行发现 settings 包（与 `--with-extensions` 同一路径，纯上游加载）；否则以「不加载扩展 + 显式启用路径集」的方式启动（本地目录给路径，已安装 npm 包解析到 `~/.pi/agent/npm/node_modules/<name>`，未安装才保留 `npm:` 源）。`disabled` 里的键若已不在 settings 里则忽略（下次保存时清掉） |
| 关掉的包何时生效 | 下次启动（加载器没有移除通道，沿用现状） |
| 重新打开的包 | 能解析出路径的，追加到运行中的加载器并 `/reload`（沿用现状）；`npm:` 源先解析到 `~/.pi/agent/npm/node_modules/<name>`（`resolveInstalledNpmPackageDir`）再追加，未安装才保留原始 `npm:` 源 |
| 旧文件迁移（v1 清单） | 遇到 v1 清单（`{ selected: [...] }` 是允许清单）：只把原文件备份为 `durable-tui-extensions.json.v1.bak`（已有备份不覆盖），**不换算 `disabled`**，写入 schema 2 空 `disabled`，按全量处理（含 `selected: []`）。首次迁移的那次启动在 stderr 打一行可见提示（不静默）：`[durable-tui] legacy extension selection retired (backup: ...); loading all settings packages; re-disable via /extensions`。迁移幂等。 |
| 与 `--no-extensions` / `-ne` 的关系 | 恢复上游语义：不加载任何 settings 包，**不读**禁用清单（`resolveExtensionBootMode` 中 `noExtensions` 优先于 `withExtensions`）。现有「`-ne` 时加载已选组」的行为删除 |
| `--with-extensions` | 保留为逃生口：忽略禁用清单，全量加载 |
| `PI_DURABLE_EXT_CONFIG` | 保留，e2e 隔离用；显式指定且文件不存在 = 没保存过 |
| 主题 | 禁用包不屏蔽其提供的主题：主题加载只受 `noThemes` 控制、不受 `noExtensions` 影响（resource-loader.ts:578、602、679-681）；「不加载扩展 + 显式路径」下 awesome-pi-themes 的主题仍加载。`/extensions` 清单文案已加注（extensions-manager.ts:23）。 |
| launcher | `~/.local/bin/pi-durable-tui` 在 worktree 之外；现有文件仍默认传 `--no-extensions`，尚未随本轮翻转，待部署侧更新（发版时改为默认不传 `-ne` 以匹配 parity）；该行归 WP6 部署。 |

**被否备选**

- 保持允许清单、只把默认值改成全量：旧用户的 `selected` 会被静默忽略，显式选择被反转。否（现按「备份 `.v1.bak` + stderr 可见提示 + 按全量」处理，不静默）。
- plain boot 后卸载被禁用的包：加载器没有移除通道，要改上游。违反 R4。否。
- 给上游资源加载器加 `disabledPackages` 选项：最干净，但要开票改上游文件，且每次同步有冲突成本。留作后续优化，不在本轮。
- 迁移时把旧 `selected` 换算成 `disabled = 全量 − selected`：v1 允许清单只对已废弃的 clean-mode 生效，换算会把旧显式选择反转成「其余全禁用」。否；现决策为备份 `.v1.bak`、写空 `disabled`、按全量并打 stderr 提示。

**未确认假设与风险**

- 对象形态的包源（带过滤器的 `{ "npm:x": { ... } }`）：`readGlobalPackages` 支持字符串源与 `{ source }` 对象源，键按 `source` 原样记录；带 `filter` 的对象源不会在本层应用过滤语义，当前 settings.json 里没有这类源。
- 包源解析：本地目录源由 `extension-picker.ts` 解析路径；`npm:` 源先经 `resolveInstalledNpmPackageDir` 探测已安装的 managed 目录（`<agentDir>/npm/node_modules/<name>`，不重复实现 npm 解析），已安装则以该目录作为额外路径加载，未安装才把原始 `npm:` 源交给上游 package loader（`resolveExtensionSources`）。
- 键用「源字符串原样写法」：用户改写路径写法（相对 → 绝对）后该包会被重新启用。失败方向是「多加载」，与 parity 同向，可接受。

### 5.3 启动模式解析与二次注册（8a61529f4 / efaa6c5cf）

`resolveExtensionBootPlan`（`extension-picker.ts`）把启动模式与启用集映射为 session 的扩展接线（`noExtensions`、`additionalExtensionPaths`、`appliedSources`）：

| 场景 | `noExtensions` | 加载来源 |
| --- | --- | --- |
| 默认（清单不存在、禁用清单为空、或 `disabled` 全部为已失效键） | `false` | `additionalExtensionPaths` 为 `undefined`：上游自行加载 settings 包（与 `--with-extensions` 相同，纯上游加载） |
| 默认且禁用清单非空（减去失效键后启用集小于全量） | `true` | 启用集逐个解析：本地目录给路径；`npm:` 包经 `resolveInstalledNpmPackageDir` 解析到 `<agentDir>/npm/node_modules/<name>`（已安装时，与 settings 包解析到的目录一致，资源只注册一次）；未安装才回退原始 `npm:` 源 |
| `--with-extensions` | `false` | 上游自行加载；`appliedSources` 仍记录全部 settings 源 |
| `--no-extensions` / `-ne` | `true` | 无额外路径，也不读清单 |
| 运行期 `/extensions` 重新开启包（`extensions-manager.ts`） | — | 与启动同一规则：本地目录给路径；已安装 npm 包解析到 managed 目录再追加并 `/reload`；未安装才回退 `npm:` 源 |

- **修改动因**：旧实现在默认模式下也设 `noExtensions: true` 并把原始 `npm:` 源放进 `additionalExtensionPaths`，上游包加载器为 `npm:` 源另行解析/安装，导致 `npm:` 包与 settings 包被加载为两份，资源重复注册（主题冲突诊断刷满启动屏）。
- **残留风险（本轮不修）**：未安装的 npm 包仍回退到原始 `npm:` 源，可能与上游 settings 解析路径二次注册；legacy 全局安装路径（如 Bun 全局 `~/.bun/install/global/node_modules` / npm 全局前缀的 `node_modules`，见 `package-manager.ts:2342` 的 `globalNpmRoot`）与自动发现的 `~/.pi/agent/extensions` 目录中的包，若同时出现在 settings 里，仍可能二次注册。待上游资源加载器提供 `disabledPackages` 或在同步时处理。

### 5.4 发版产物（b0e2f6bc9）

- `bundle/native/` 随归档与 npm 包发布：`scripts/build-durable-tui-release.sh` 把 `packages/tui/native` 整树复制到 `<stage>/pi-durable-tui/bundle/native`（与上游 `pi-tui` npm 包的 `native/` 目录同布局），使打包后的剪贴板/修饰键原生模块加载器 `getNativeModuleCandidates()` 按 `<moduleDir>/../native` 解析到它。`bundle/` 里的 loader 编译进 `bundle/chunks`，其 `../native` 候选即 `bundle/native`。
- 内容为 6 个平台的 prebuilds：`darwin-arm64`、`darwin-x64`、`linux-arm64`、`linux-x64`、`win32-arm64`、`win32-x64`（`packages/tui/native/**/prebuilds/**/*.node`），来源与上游 `pi-tui` npm 包一致。
- 构建脚本复制后断言目标数量与检出树一致（不一致即失败退出）；release workflow 的 npm tarball 门禁断言 `.node` 文件都在 `bundle/native/` 下且非空（检出树有 prebuild 时）；`scripts/durable-tui-package.json.template` 的 `files` 加入 `bundle/native`。
- 此前缺少 `.node` 文件使粘贴图片等功能静默失效。

### 5.5 更新检查（efaa6c5cf）

- **上游检查关闭**：交互启动路径设 `PI_SKIP_VERSION_CHECK=1`（上游支持的开关），禁用上游「对比 pi.dev 发布线、提示 `Run pi update`」的检查——那会把用户装回上游 pi。用户自己设置 `PI_SKIP_VERSION_CHECK` 时，fork 的检查也一并跳过。
- **fork 检查器** `update-check.ts`：`checkForDurableTuiUpdate(currentVersion, options)` 请求 `https://registry.npmjs.org/@aiwayds/pi-durable-tui/latest`（4 秒超时，`User-Agent: pi-durable-tui/<version>`），版本高于当前才返回提示 `New version <x> is available. Run: npm i -g @aiwayds/pi-durable-tui`。
- **缓存与节流**：缓存文件 `<agentDir>/durable-tui-update-check.json`（`{ checkedAt, latestVersion? }`），24 小时内复用缓存不再请求；`PI_OFFLINE` 或 `skip` 时直接跳过。
- **静默失败**：404（包未发布）、网络错误、超时、缓存读写失败一律返回 `undefined`，不影响启动；启动时在 `InteractiveMode.init()` 之后异步检查，有新版才 `showWarning`。
- **`--version` / `-v`**：优先于所有模式（含 print），只打印 `pi-durable-tui <VERSION>` 并退出 0，不触碰会话、扩展或网络。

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

| WP | 范围 | 文件所有权 | 依赖 | 完成的定义 | 状态 / 提交 |
| --- | --- | --- | --- | --- | --- |
| WP1 契约落地 | 新建 `durable-runtime-seam.ts`（仅类型，按第 4 节）；`headless-session.ts` 用 `bindRuntimeSeam(seam)` 取代 `guardExtensionLlmCalls`，装上 `sendMessage` / `sendUserMessage` / `appendEntry` 三个 runtime 入口；runtime 形状变化返回 `false` | `durable-runtime-seam.ts`（新）、`headless-session.ts`、`test/durable-tui-session-guard.test.ts`、`test/durable-tui-runtime-seam.test.ts`（新） | 无 | 类型通过；三个入口在无 seam 时抛错、有 seam 时转调；旧测试改绿 | 已完成：5aed70f18（设计票 4eccd4555） |
| WP2a-1 facade 实现 seam 七方法 | 在 `durable-agent-session.ts` 实现 4.2 的七个方法并装配到 WP1 的绑定；含 `appendEntry` 同步优先、`sendUserMessage` 默认值、去 `contextMessages` | `durable-agent-session.ts`、`test/durable-tui-facade-seam.test.ts` | WP1 | 七方法各有测试；`pi.sendUserMessage` 走 facade 的 prompt；初始 `f40a01cbf` 仍有图片限制（归 WP2a-2） | 已完成：f40a01cbf |
| WP2a-2 facade 提示词对齐接线 + 仅上下文 sendMessage + 工具桥钩子接线 | prompt 覆盖接入 `prompt-parity.ts`（skill/模板展开 + `before_agent_start`）；`sendMessage` 仅上下文分支（idle `triggerTurn` 非 true、运行中 `triggerTurn:false`）改用带 `model` 的 durable write；`createStableToolBridge` 传入 `hooks`（`emitToolCall`/`emitToolResult`） | `durable-agent-session.ts`、`tool-bridge.ts` 调用点、相关测试 | WP2a-1、WP2b、WP3 | `sendUserMessage` 默认 `expandPromptTemplates:false`/`source:"extension"`；两类仅上下文 `sendMessage` 不再抛错；工具事件经 seam 发出 | 已完成：a656a4555 + b9f00cfc5 |
| WP2b 提示词对齐（纯函数） | 新建 `prompt-parity.ts`：`expandPromptText({ text, skills, promptTemplates, onError })` 做 `/skill:name` 与模板展开；`runBeforeAgentStart(runner, trigger, systemPromptOptions)` 封装公开的 `emitBeforeAgentStart` 并只回 `messages`（`systemPrompt` 覆盖不做） | `prompt-parity.ts`（新）、`test/durable-tui-prompt-parity.test.ts`（新） | 无（按本票签名） | 单测覆盖 skill 命中/未命中、模板展开、返回 message 的收集 | 已完成：f9b881032 |
| WP3 工具桥 | `tool-bridge.ts`：`beforeTool` 回 `{ arguments }`（原地改写检测）；新增 `afterTool`，经 `seam.emitToolResult` 发 `tool_result` 并回写；`hooks` 可选；去掉 `knownToolNames` 门控（facade 覆盖后已是空操作） | `tool-bridge.ts`、`test/durable-tui-tool-bridge.test.ts`（新） | WP1（与 WP2a 的桥接 options 接口边见下） | 单测覆盖 4.5 的三张表；blocked / invalid / abort 路径各有一条 | 已完成：51027483f、46de46a44 |
| WP4 自定义条目回放 | `transcript-rebuild.ts` 把 kind 为 `tui.custom-entry` 的条目映射回 `{ type: "custom", customType, data }` | `transcript-rebuild.ts`、`test/durable-tui-transcript-rebuild.test.ts` | 无 | 单测：含该 kind 的条目回放后可被 `sessionManager` 读到 | 已完成：7e47d9bab |
| WP5 包源与禁用清单 | `extension-picker.ts`：schema 2 读写、v1 → v2 备份迁移（不换算 disabled）、目录源与 `npm:` 源解析、`computeEnabledPackages` | `extension-picker.ts`、`test/durable-tui-extension-picker.test.ts`（新） | 无（H4 已确认关闭） | 单测覆盖没保存过、部分禁用、迁移、`selected: []`、失效键 | 已完成：651e706ae |
| WP6 启动接线与 `/extensions` | `main.ts`：默认按启用集启动，`-ne` 不读清单；`extensions-manager.ts`：改为禁用勾选；README 更新 | `main.ts`、`extensions-manager.ts`、`durable-tui/README.md` | WP5 + WP8（已按此执行） | 启动路径均有冒烟步骤；旧文件自动迁移并有备份 | 已完成：9df09df5e；WP6b print 接线 + 迁移提示：755a954c4 |
| WP7 思考双显裁决 | `activity-panel.ts`：`thinking` 配置项、自动检测、「仅工具」模式、`/activity think` 子命令 | `activity-panel.ts`、`test/durable-tui-activity-panel.test.ts` | 无（H5 已确认） | 单测覆盖四级优先级与「仅工具」模式下的 `setHiddenThinkingLabel` 调用 | 已完成：13a14bcd9 |
| WP8 print 模式 | 新建 `print-mode-entry.ts`：`runDurablePrintMode({ cwd, argv })` 复用上游 `runPrintMode`；`main.ts` 只留一处分支 | `print-mode-entry.ts`（新）、`test/durable-tui-print-mode.test.ts`（新） | 无（分支由 WP6 预留） | 单测覆盖参数解析与 options 组装；一次真实模型冒烟 | 已完成：feb1911f9 |
| WP9 工具面对齐（facade 第二段） | `getAllTools` 补 `sourceInfo` / `exposure`；`setActiveToolsByName` 以整表替换的 `{ remove }` 实现加回；`session_compact` | `durable-agent-session.ts`、相关测试 | WP2a-1、H3 | 加回后工具进入下一次请求；`session_compact` 接线；单测或冒烟各一条 | 已完成：12489bc22 + cfe41c28f |
| WP10a 隐藏上下文消息显示与回放 | `event-adapter`：`display:false` 不发可见消息事件、`display:true` 发 `role:"custom"` 的 `message_start`/`message_end`；`transcript-rebuild` 两种都回放为 `custom_message` | `event-adapter.ts`、`transcript-rebuild.ts`、相关测试 | 无 | 单测覆盖 hidden/visible 的事件与回放 | 已完成：695bc7b26 |
| WP10b 仅上下文 `sendMessage` | `sendMessage` 仅上下文分支（idle `triggerTurn` 非 true、运行中 `triggerTurn:false`）改用带 `model` 的 durable write；`display:true` 可见消息内存预写 | `durable-agent-session.ts`、相关测试 | WP2a-1 | 两类仅上下文 `sendMessage` 不再抛错；单测覆盖 | 已完成：a656a4555 |
| WP11 `agent_before_settle` 与 `context`/`context_with_system` | `agent_before_settle`（`continue` + `entries`）与 `context` / `context_with_system`（经 `pi.generation` 的请求钩子） | durable-tui 侧扩展/接线、相关测试 | WP1、WP2a-1 | orchestrator 的 planner↔executor 角色切换依赖后三者；本轮内做 | 已完成：1d6483a4b + 037f68f70 |
| F1a `before_agent_start` 追加顺序修复 | 处理器消息先写成带 `model` 的 `tui.custom-message`，再提交用户输入；返回全部 `messages` 而非只取首条 | `durable-agent-session.ts`、`prompt-parity.ts`、相关测试 | WP2a-2 | 单测覆盖追加顺序与多消息 | 已完成：b9f00cfc5 |
| F1b 边界续跑门槛与可见消息去重 | `agent_before_settle` 续跑门槛（需模型可见边界上下文或有待处理输入）、连续上限 5 次、忙类错误回退非空 `"Continue."`；边界/忙时 `display:true` 预写并按 customType + timestamp + content 抑制 adapter 回声（回声按 `data.echoToken` 的机制与上限后续由 88cc02d39 取代，见 R3-06） | `durable-agent-session.ts`、相关测试 | WP2a-2、WP11 | 单测覆盖门槛报错、上限、回退与回声抑制 | 已完成：cfe41c28f |
| F1c 排队输入接纳即返回与 pending 状态清理 | 排队 `prompt`/`steer`/`followUp` 在接纳后即返回，后续失败经 `runner.emitError`（`queue_input`）上报；提交被拒回滚队列镜像/运行状态；忙时 `sendMessage` 加 compaction 门禁 | `durable-agent-session.ts`、`durable-runtime-seam.ts`、相关测试 | WP2a-2 | 单测覆盖排队返回、失败上报、回滚与 compaction 拒绝 | 已完成：8bee7cb47 |
| F2 发布构建门禁与 npm 发布实测 tarball | CI/release workflow 与构建脚本：默认构建门禁、从 coding-agent 跑单测、`npm-publish` 消费已测 tarball | `.github/workflows/*`、`scripts/build-durable-tui-release.sh`、相关文档 | T3a | release workflow 构建并发布实测 tarball | 已完成：364b653a4 |
| F3 兄弟扩展路径解码与 print `--with-extensions` | `fileURLToPath` 解析兄弟扩展路径（含空格/非 ASCII）；print 模式映射 `--with-extensions` 并保持 `--no-extensions` 优先 | `main.ts`、`print-mode-entry.ts`、相关测试 | WP8、WP6 | 单测覆盖路径解码与 print flags | 已完成：489ed9767 |
| R3-01 prompt 等待终端 view | 空闲 `prompt` 在提交结算后等待本轮终态 view 被 ingest，并同步/回滚会话运行状态。 | `durable-agent-session.ts`、相关测试 | WP2a-2 | 单测覆盖终态同步与失败回滚 | 已完成：066ad9ea1 |
| R3-02 release 脚本收口 | release 脚本清理陈旧产物、门禁运行时 bundle，并收口为单个 npm tarball。 | release workflow、`scripts/build-durable-tui-release.sh`、文档 | T3a | release workflow 可用 | 已完成：f53355574 |
| R3-03 缺失模型/凭据显式报错 | 缺失模型或凭据时给出可执行错误并使 print 模式非零退出，不再静默空输出。 | `durable-agent-session.ts`、相关测试 | WP2a-2 | 单测覆盖无模型/无凭据错误与 print 退出码 | 已完成：ae623fa2e |
| R3-04 用户消息事件对与深拷贝 | `event-adapter` 为用户消息补发 `message_start`、对外消息/payload 深拷贝、透传 custom-message `details`。 | `event-adapter.ts`、`transcript-rebuild.ts`、相关测试 | WP10a | 单测覆盖用户消息事件对、冻结记录可写与 details 透传 | 已完成：bd18b70b0 |
| R3-05 最终上下文判定与队列镜像刷新 | 边界续跑改用最终上下文判定，并按提交身份刷新队列镜像。 | `durable-agent-session.ts`、相关测试 | WP11 | 单测覆盖续跑门槛与放置清理 | 已完成：a3297872d |
| R3-06 第二轮 facade 评审修复 | 收口 echoToken 回声抑制与 TTL/上限、写成功后预写可见消息、`ConversationBusy` 窄判定、续跑结算与上限前置、空闲准备串行化及残留注入上报。 | `durable-agent-session.ts`、相关测试 | WP2a-2、WP10b | 单测覆盖回声、可见性、续跑状态与并发 prompt | 已完成：88cc02d39 |
| R3-07 npm tarball 每次重建 | release 脚本每次重建 npm tarball，不复用陈旧输出。 | `scripts/build-durable-tui-release.sh` | R3-02 | 重复构建不命中旧 tarball | 已完成：801507821 |
| R3-08 用户消息事件对先于 run 宣布 | run 宣布之前先对用户条目成对发 `message_start`/`message_end`。 | `event-adapter.ts`、相关测试 | R3-04 | 单测覆盖条目早于 run 宣布的场景 | 已完成：361f0d858 |
| R3-09 afterTool 入参深拷贝 | `afterTool` 交给扩展的 `input` 改为 `structuredClone`，避免扩展改写冻结记录。 | `tool-bridge.ts`、相关测试 | WP3 | 单测覆盖冻结参数可改写 | 已完成：914d6469f |
| R3-10 适配器只映射消息类条目 | 适配器只映射消息类条目，压缩摘要不再当用户消息，早到的用户消息并入本轮 `runMessages`。 | `event-adapter.ts`、相关测试 | R3-04 | 单测覆盖压缩摘要与早到用户消息 | 已完成：0daf54a5c |
| R3-11 第三轮 facade 评审修复 | abort 跳过 `agent_before_settle`、空闲准备重入检测与 30s 超时、忙时 custom-message 不进文本镜像、模型未选择在 `before_agent_start` 前抛出。 | `durable-agent-session.ts`、相关测试 | R3-06 | 单测覆盖 abort 跳过边界、重入/超时、镜像与模型预检 | 已完成：ac7371e97 |
| T3a npm 打包 | release workflow、打包脚本与 package 模板 | `.github/workflows/durable-tui-release.yml`、`scripts/build-durable-tui-release.sh`、`scripts/durable-tui-package.json.template` | 无 | release tarball 可构建 | 已完成：454c38cb1 |
| FA4 基线时机 | 事件适配器基线 `baselineEntryIds` 与水位线 `baselineThroughEntryId` 取自创建会话时的 `context().entries` 快照（transcript rebuild 复用同一快照）；首帧里基线之外的条目按新条目处理，启动后立刻输入的 prompt 不再被当成历史。 | `event-adapter.ts`、`durable-agent-session.ts`、相关测试 | 无 | 单测覆盖延迟首帧的 prompt 显示、分支持久化与 `/compact` | 已完成：2d20a0905 |
| FA5 首帧晚于运行结束 | 首帧到达时运行已结束：补发 `agent_start`、成对的 `message_start` / `message_end`（含 `pi.tool-result`）与一次 `agent_end`（回合经 `turn_end` 关闭，不残留 `turnMessage`）；facade 随 `agent_end` 立即结算，不再卡到 `waitForRunSettled` 超时。 | `event-adapter.ts`、相关测试 | FA4 | 单测覆盖已结束首帧补发与后续实时 run | 已完成：4c684d02f |
| F9 `/tree` 守卫 | `session-guard.ts` 新增 `session_before_tree`：取消并提示 `TREE_UNSUPPORTED_NOTICE`，引导用 `/sessions` 或 `/new` 分支，与 fork 守卫同风格。 | `session-guard.ts`、`test/durable-tui-session-guard.test.ts` | 无 | 单测覆盖 `/tree` 取消与提示 | 已完成：60993fbc7 |
| F10 流式工具参数收尾 | 流式分片用已提交条目的完整参数收尾，修复快速工具调用时实时审计行参数被截断。 | `event-adapter.ts`、相关测试 | 无 | 单测覆盖快速工具调用的参数完整性 | 已完成：d810c12c3 |
| e2e 时序修正 | 新增 `tui_wait_idle` 等回合真正结束再发 `/compact` / `/new` / `/sessions` 与思考档位切换；compact 改为断言模型产物记号，killu / abort / queue 匹配活动面板工具行。 | `e2e/durable-tui/run.sh`、`e2e/durable-tui/README.md` | 无 | e2e 脚本时序稳定 | 已完成：35acb7786 |
| e2e lockloss 脚本修复 | `tui_dead` 使用传入的 tmux 名 `$1`，不再读取未设置的 `$name`，修复 lockloss 场景的存活检测。 | `e2e/durable-tui/run.sh` | e2e 时序修正 | lockloss 场景存活检测可用 | 已完成：dff678f27 |
| F11 会话身份 | 会话 id 取 durable 会话目录 id，会话文件指向 `<session-dir>/carrier.jsonl`（不落盘）；恢复路径重标转录头 id，`/sessions`、`--session`、`/new` 三入口一致，依赖「非子代理」判定的插件生效。 | `durable-agent-session.ts`、相关测试 | 无 | 新建与恢复的 id/carrier 路径稳定，pi-topic-memory 子代理门通过 | 已完成：cf641bf5a |
| F12 工具桥完整上下文 | 桥接扩展工具的 `ExtensionToolContext` 改用 `session.extensionRunner.createToolContext(toolCallId, signal)`，补全 `modelRegistry` 等 20 个字段，orchestrator `handoff` 不再必错。 | `tool-bridge.ts`、相关测试 | WP3 | 单测断言完整上下文来自稳定 runner | 已完成：e5186ee36 |
| F13 发版原生预编译 | 归档与 npm 包携带 `bundle/native/`（6 平台 prebuilds，取自上游 `pi-tui` 的 `native/` 树）；构建脚本与 release 门禁断言数量与位置。 | `scripts/build-durable-tui-release.sh`、`scripts/durable-tui-package.json.template`、release workflow | F2/T3a | 归档与 npm 包均含 6 个 `.node` 且位于 `bundle/native/` | 已完成：b0e2f6bc9 |
| F14 启动二次注册修复 | 禁用清单为空时走纯上游加载；非空时启用集的 npm 包解析到 managed 目录，未安装才回退 `npm:` 源，消除启动屏主题冲突诊断。 | `extension-picker.ts`、`main.ts`、相关测试 | WP5、WP6 | 启动计划单测覆盖空清单、非空清单、失效键、`--with-extensions` / `--no-extensions` | 已完成：8a61529f4 |
| F15/F16/F14b 更新检查、`--version`、运行期 npm 解析 | 上游检查以 `PI_SKIP_VERSION_CHECK=1` 关闭；fork 检查器查 `@aiwayds/pi-durable-tui`（24 小时节流、缓存、静默失败）；新增 `--version`/`-v`；`/extensions` 重新启用已安装 npm 包解析到 managed 目录。 | `update-check.ts`（新）、`main.ts`、`extensions-manager.ts`、`print-mode-entry.ts`、相关测试 | F14 | 单测覆盖版本优先级、检查节流与重启启用解析 | 已完成：efaa6c5cf |
| 上游同步相关 | merge v1.10.0 + 类型/事件适配修复 + 上游测试漂移修复 | 全仓 | 无 | 类型与上游测试通过 | 已完成：merge 67463a1c1、类型修复 c1c86ffd（park 槽位 in-flight 跟踪）、上游测试漂移修复 6df18d9fa |

**依赖边补充**：WP2a ↔ WP3 之间有 `createStableToolBridge` 的 `hooks` options 接口边——已通过 `StableToolBridgeOptions.hooks?: Pick<DurableRuntimeSeam, "emitToolCall" | "emitToolResult">`（可选）+ facade 调用点接线解决；WP6 依赖 WP5（清单）与 WP8（print 入口分支），已按此执行。

**执行状态**

1. 已完成：WP1（5aed70f18）→ WP2a-1（f40a01cbf）/ WP2b（f9b881032）/ WP3（51027483f、46de46a44）/ WP4（7e47d9bab）/ WP5（651e706ae）/ WP7（13a14bcd9）/ WP8（feb1911f9）→ WP6（9df09df5e）/ WP6b（755a954c4）→ WP10a（695bc7b26）→ T3a（454c38cb1）→ WP2a-2（a656a4555 + b9f00cfc5）/ WP10b（a656a4555）/ WP9（12489bc22 + cfe41c28f）/ WP11（1d6483a4b + 037f68f70）→ 修复轮 F1a（b9f00cfc5）/ F1b（cfe41c28f）/ F1c（8bee7cb47）/ F2（364b653a4）/ F3（489ed9767）→ 第三轮修复（066ad9ea1 / f53355574 / ae623fa2e / bd18b70b0 / a3297872d / 88cc02d39 / 801507821 / 361f0d858 / 914d6469f / 0daf54a5c / ac7371e97）→ 定版前修复（FA4 2d20a0905 / FA5 4c684d02f / F9 60993fbc7 / F10 d810c12c3）与 e2e 修正（35acb7786 / dff678f27）→ 实跑验证修复（F11 cf641bf5a / F12 e5186ee36 / F13 b0e2f6bc9 / F14 8a61529f4 / F15、F16、F14b efaa6c5cf）。
2. 进行中：无。

**开工前的只读确认**（不混进实现包）：H2、H4、H5 已完成确认；H3 已在 WP9 确认：`AgentChange.tools` 是整表替换，`setActiveToolsByName` 用整表替换的 `{ remove }` 实现加回（cfe41c28f）。

## 8. 本轮不做、留设计票

| 项 | 理由 / 下一步 |
| --- | --- |
| `/fork`、`/tree`、import | durable 的 fork 是另一个 store 里的新会话，跨 store 映射要单独设计；下一步设计票 016。`/fork` 与 `/tree` 目前由 `session-guard.ts` 的 `session_before_fork` / `session_before_tree` 守卫取消并提示（`/tree` 见 60993fbc7），留在当前会话 |
| `/resume`（stable JSONL） | 同设计票 016；durable 会话的切换已由 `/sessions` 与 `--session` 覆盖 |
| rpc 模式 | 需要先把 facade 的会话切换语义对齐 rpc 协议，范围大于一轮；下一步设计票 017 |
| MCP 完整 codemode 语义 / 非 direct 曝光 | 依赖 durable 的 tool-search 与 codemode 命名空间；且本轮未复核原结论（未验证）；下一步设计票 018 |
| `before_agent_start` 的 `systemPrompt` 覆盖 | 并入设计票 015：落在 durable 的 prompt 扩展 sections 或 `beforeRequest` 追加 system 消息，须先定与 `pi-prompt` 的优先级 |
| `tool_call` 的 `terminate` 提示 | durable `beforeTool` 无对应，已登记为语义差异；若需 parity 留设计票 015 |

说明：orchestrator 的 `context_with_system`、`agent_before_settle`（返回 `entries` 与 `continue: true`）、`session_compact` 原列「建议 015 另议」，现已在**本轮内完成**（WP9 `12489bc22 + cfe41c28f` / WP11 `1d6483a4b + 037f68f70`）：它们是 planner↔executor 角色切换与请求级工具可见性的驱动，不做等于 9 包里少 1 包可用。

## 9. 被否备选汇总

| 决策点 | 采用 | 被否与理由 |
| --- | --- | --- |
| `tool_result` 发射点 | durable `afterTool` 钩子（经 seam） | 在 view 回流里由 event-adapter 补发：拿不到 harness 自写的错误结果的 `details`/`structuredOutput`，且时序晚于结果提交；否 |
| `tool_call` 改写回传 | 返回 `{ arguments }` | 包装 `ToolRegistration.execute`（`wrapTool`）：每个工具都要包，且嵌套调用与闸门 park 语义会被绕过；否 |
| `before_agent_start` 注入 | 备选 a：facade 的 prompt 路径调公开 `emitBeforeAgentStart`，message 作为先于输入的独立 durable 提交（`tui.custom-message` 条目）落地 | 备选 b：durable 扩展挂 `pi.generation.beforeRequest`。b 每次请求都跑，与 stable「每个 run 一次」不同，且拿不到 `trigger` 的来源区分；留作 015 的 `context_with_system` 路线。a 的非原子性已登记（4.2 / 4.6 #7） |
| `/extensions` 语义 | 禁用清单 + 显式启用集启动 | 见 5.2 |
| 思考双显 | 配置 + 自动检测降级 | 见 5.1 |

## 10. 风险与不可逆点

- **R1（已关闭）**：H4 已确认——主题加载只受 `noThemes` 控制、不受 `noExtensions` 影响（resource-loader.ts:578、602、679-681）；「不加载扩展 + 显式路径」下 awesome-pi-themes 的主题仍加载；禁用包不屏蔽其提供的主题（`/extensions` 文案已加注）。
- **R2**：`durable-agent-session.ts` 是两个包（WP2a-2、WP9）的串行瓶颈；WP2a-2 若超时，优先完成仅上下文 `sendMessage` 与工具桥钩子接线。
- **R3**：全局 `registerToolRenderer`（5.1 末）可能与 sidebar-panel 等的呈现预期冲突，本轮不处理。
- **R4′（已关闭）**：H2 已验证——stable `convertToLlm` 把 custom message 转为 user 角色、content 原样（core/messages.ts:171-181）；durable 记录形态与回放见 4.5，角色差异登记在 4.6 #3。
- **不可逆点**：
  - `durable-tui-extensions.json` 的 v1 → v2 迁移写盘：只备份 `.v1.bak`、不换算 `disabled`、写空 `disabled`（可回退），首次迁移启动 stderr 提示。
  - 新的 durable 条目 kind `tui.custom-entry` / `tui.custom-message` 一旦写入会话库，后续版本必须一直能回放。
  - launcher 默认行为翻转（worktree 外文件，手动可逆；当前文件仍默认传 `--no-extensions`，待部署侧更新）。

## 11. 开放问题（需用户或调查确认）

1. H4（已答，关闭）：主题加载只受 `noThemes` 控制、不受 `noExtensions` 影响；awesome-pi-themes 主题在「不加载扩展 + 显式路径」下仍加载，禁用包不屏蔽其提供的主题（resource-loader.ts:578、602、679-681）。
2. H2（已答，关闭）：stable `convertToLlm` 把 custom message 转 user 角色、content 原样（core/messages.ts:171-181）；记录与回放见 4.5。
3. H3（已答，关闭）：`AgentChange.tools` 是整表替换语义；`setActiveToolsByName` 用整表替换的 `{ remove: 不在激活集中的全部工具 }` 实现加回（空 remove 列表会重新启用此前移除的工具，cfe41c28f）。
4. H5（已答，关闭）：`SlashCommandInfo.sourceInfo.path` 是命令注册扩展文件路径（`core/source-info.ts` 的 `SourceInfo`，loader.ts:662 生成）；B1 按路径段 `pi-think-panel` 匹配。
5. idle 的仅上下文 `pi.sendMessage`（已答）：改为「只追加、不起 run」——durable 原语是 idle 下带 `model` 的 write（追加条目、settle `done`、不起 run，submissions.ts:210-215）；已由 a656a4555 落地（见 §4.4）。
6. 旧 `selected` 迁移（已答）：只备份 `.v1.bak`、不换算 `disabled`、写入 schema 2 空 `disabled`、按全量处理；首次迁移的那次启动在 stderr 打一行可见提示（不静默）。
7. orchestrator 三类深层事件（已答）：本轮内已完成（WP9 `session_compact`：12489bc22 + cfe41c28f / WP11 `agent_before_settle` 与 `context` / `context_with_system`：1d6483a4b + 037f68f70），因为它们是 planner↔executor 角色切换与请求级工具可见性的驱动，不做等于 9 包里少 1 包可用。

## 12. 自评审

- **薄弱点**：A 的 `sendMessage` 仅上下文分支已由 a656a4555 落地（带 `model` 的 write 接线），不再抛「暂未实现」。`persistCustomEntry` 的 durable 写失败契约是「只走 `runner.emitError`」，现实现（durable-agent-session.ts:1540-1556）内部 catch 后经 `extensionRunner.emitError`（event `append_entry`）上报并 resolve，早期经 `deps.reportError`（`console.error`）的偏差已消除。连续续跑上限 5 次与排队输入接纳即返回是 fork 的有意行为，已登记（4.6 #9/#10）。`nextTurn` 用 `followUp` 近似、`tool_result.input` 取模型原始参数，均已登记为差异。
- **隐藏耦合**：WP8 与 WP6 在 `main.ts` 的入口分支已通过 `resolveEntryDecision` / `runDurablePrintMode` 落地（feb1911f9、755a954c4）。activity 面板的自动检测依赖第三方包「注册了命令」这一 incidental 行为——think-panel 若去掉命令，检测失效并静默回到双显。orchestrator 三事件（WP9/WP11）依赖 `pi.generation` 请求钩子与 `afterRun` 续接，已落地（12489bc22 / 1d6483a4b / 037f68f70）。
- **单点故障**：`durable-agent-session.ts` 同时是 seam 的实现处、prompt 覆盖处、工具面覆盖处；它出问题会让所有 WP 的集成验证一起红。
- **未验证清单**：H1（图片端到端实跑）、MCP 非 direct 曝光的原结论、install-lock 脚本的实际运行结果、`turn_end` 经 view 回流到达扩展的端到端路径。WP2a-2 / WP9 / WP11 与修复轮已落地（见 §7）。
