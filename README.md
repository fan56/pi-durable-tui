# pi-durable-tui

[![Release](https://img.shields.io/github/v/release/fan56/pi-durable-tui?include_prereleases&style=flat-square)](https://github.com/fan56/pi-durable-tui/releases)
[![Upstream](https://img.shields.io/badge/fork%20of-earendil--works%2Fpi-5865F2?style=flat-square)](https://github.com/earendil-works/pi)

> **Experimental early-access coding agent:** the stable **pi** TUI on the
> **durable** runtime. An early taste of the official durable coding agent,
> which is in development. It is not feature-complete, and it will change.

`pi-durable-tui` runs the **stable `pi` TUI, unmodified**, on top of the
**durable backend** ([`@earendil-works/pi-durable`](https://www.npmjs.com/package/@earendil-works/pi-durable)
Harness + SQLite root conversation) through a production `AgentSession` facade.

What that means in practice: the same editor, footer, commands, and extensions
you already know — but conversations live in a durable store that survives
crashes, interrupted tool calls, and process kills.

## Why this exists

The upstream `pi` ships a durable runtime, but the interactive TUI still runs
on the stable session backend. This fork wires the two together so the durable
engine can be exercised through a real, daily-driver interface — the fastest
way to find out what a durable coding agent should feel like.

It is a **fork layer**: it adds new files and a small number of narrowly-scoped
hooks, and otherwise tracks upstream [`earendil-works/pi`](https://github.com/earendil-works/pi)
untouched. That constraint is deliberate — it keeps upstream merges clean and
makes it obvious what is experimental.

## Install

Requirements: **Node ≥ 24** on **macOS or Linux** (arm64 or x64).

> Node is required because the durable conversation store is backed by Node's
> built-in `node:sqlite`. [Bun does not implement that module](https://bun.sh/docs/runtime/sqlite),
> which is also why this project ships a bundle rather than a single-file binary.

用 npm 安装：

```bash
npm i -g @aiwayds/pi-durable-tui   # 命令名：pi-durable-tui
pi-durable-tui --version           # 查看版本（等同 -v）
```

也可以从 [Releases](https://github.com/fan56/pi-durable-tui/releases) 下载对应平台的归档：

```bash
tar -xzf pi-durable-tui-<version>-<platform>.tar.gz
cd pi-durable-tui
npm install --omit=dev
./pi-durable-tui
```

两种方式等价：解包、安装固定版本的运行时依赖、运行。

## Use

```bash
./pi-durable-tui                     # 新会话；默认全量加载 settings 里的扩展包，减去禁用清单
./pi-durable-tui -c                  # continue the newest session for this cwd
./pi-durable-tui --list              # list sessions recorded for this cwd
./pi-durable-tui --session <id>      # attach a specific session
./pi-durable-tui -e <path>           # additionally load one extension (repeatable)
./pi-durable-tui --no-extensions     # 不加载任何 settings 扩展包（不读禁用清单）
./pi-durable-tui --with-extensions   # 忽略禁用清单，全量加载
./pi-durable-tui --provider P --model M
./pi-durable-tui -p "prompt"         # print 模式（一次输出）
./pi-durable-tui --mode json         # print 模式输出 JSON
./pi-durable-tui --mode rpc          # RPC 模式（durable 会话上的 JSON-RPC stdin/stdout）
./pi-durable-tui --system-prompt "…"      # 用给定文本替换 SYSTEM.md 得到的系统提示
./pi-durable-tui --append-system-prompt "…"  # 在 APPEND_SYSTEM.md 之后追加段落（可重复）
./pi-durable-tui --help
```

Flags 与 `pi` 基本一致，`--mode rpc` 在 durable 会话上运行上游 RPC 模式。

### 启动时的扩展模式

- **默认**：加载 `~/.pi/agent/settings.json` 里全部扩展包，减去 `/extensions` 记录的禁用清单；没有保存过清单（或禁用清单为空）时全量加载，加载方式与原版 `pi` 完全一致（交给上游自行发现 settings 包）。禁用清单非空时，启用集的本地目录按路径加载，已安装的 `npm:` 包解析到 `~/.pi/agent/npm/node_modules/<name>`，未安装才回退 `npm:` 源。
- **`--no-extensions` / `-ne`**：不加载任何 settings 扩展包，也不读取禁用清单（上游语义）。
- **`--with-extensions`**：忽略禁用清单，全量加载（逃生口）。

`/extensions` 是禁用勾选清单：被勾掉（`[ ]`）的包下次启动不再加载，重新开启的包立即追加并在本次会话生效（已安装的 `npm:` 包同样解析到已安装目录）；清单覆盖 settings 里的本地目录包与 `npm:` 包。旧版 v1 清单（`selected` 允许清单）首次迁移时原文件备份为 `.v1.bak`，按全量加载处理，并在 stderr 打一行提示，需要重新用 `/extensions` 禁用。禁用某个包不会屏蔽它提供的主题。

**更新检查**：启动时对比 npm 上 `@aiwayds/pi-durable-tui` 的最新版本，24 小时最多检查一次（缓存于 `~/.pi/agent/durable-tui-update-check.json`）；有新版时提示 `npm i -g @aiwayds/pi-durable-tui`。包未发布、离线（`PI_OFFLINE`）或网络失败时静默。上游 pi 的更新提示（`Run pi update`）已禁用，避免把用户装回上游 pi。

### 打印与 RPC 模式

`-p` / `--print`（或 `--mode json`）走 print 模式，一次运行输出结果后退出；`--mode text|json` 选择输出格式。`--mode rpc` 运行上游 RPC 模式（JSONL 协议走 stdin/stdout），与 `-p` 同时给出时按上游优先级取 rpc。提示词里恰好出现 `--with-extensions` 这样的字样时，用 `--` 分隔。`--system-prompt` 用给定文本替换 SYSTEM.md 的系统提示，`--append-system-prompt` 在 APPEND_SYSTEM.md 之后追加段落（可重复）；两者在交互、print、RPC 三种模式下都生效。

### 内置 MCP 与系统提示

- **MCP 默认加载**：配置了 `mcp.json`（全局或项目）时，内置 MCP 扩展默认加载，不再需要 `-e builtin:mcp`。`--no-extensions` 下不加载；settings 里的 `-builtin:mcp` 照常禁用。默认启动模式带非空禁用清单（filtered boot）时，按每个会话自己的目录与当时的 settings 现算是否携带，切换会话与 `/reload` 后都会重算。
- **曝光语义与上游一致**：`direct` 工具模型直接可用；`codemode` 工具只能经 codemode 脚本调用，不向模型直接声明；`deferred` 工具只能经 `tool_search` 找到。durable 自带的 `codemode` 与 `tool_search` 默认不向模型声明，由 MCP 扩展在需要时激活（与上游默认行为一致），上游「MCP tools ... cannot be called」的警告不再出现；系统提示里的 codemode 说明段只在 codemode 工具被提供给模型时出现。
- **pending 命名空间同步**：服务器还在连接时，codemode 脚本对该命名空间的调用会等待，工具到达后成功；连接失败会及时解除等待并返回工具不可用。
- **桥接工具的提示词**：经工具桥接入的扩展工具，其 `promptSnippet` 与 `promptGuidelines` 进入系统提示的 tools 与 rules 段（例如 pi-topic-memory 各工具的使用指引）；`codemode` 与 `tool_search` 被激活时，它们的说明也进入。
- **系统提示组装**：SYSTEM.md（preamble）、APPEND_SYSTEM.md（addendum）与当前模型（model 段）都进入系统提示，与上游一致。
- **`before_agent_start` 的 `systemPrompt` 覆盖**：处理器返回的覆盖文本对本次 run 生效——请求里的 system 消息换成覆盖文本，当前工具声明保留；不写入会话转录，run 结束后失效。run 进行中即使有新的输入排队，该 run 自己的覆盖也保持有效。

### 导入与分叉

- `/resume`：用原版选择器选中普通 pi JSONL 会话后，先只读预检；该内容在生效 cwd（源 header 的 cwd 存在时用它，否则当前 cwd）的 durable 会话根下已导入过则直接切到已导入的 durable 会话，否则首次弹一次确认（`Import stock session`），确认后复制成一个新的 durable 会话并切换。本功能不改写源文件（上游打开旧版本或末行缺换行的会话文件时的既有迁移/补换行行为不变）。同一份会话再次 `/resume` 不再确认；源内容变了会再导入一份新会话（不合并、不覆盖）。成功提示 `Imported N messages into a durable session`，有丢弃项时追加 `Not imported: …`。
- `/import <path.jsonl>`：原版确认后把文件复制到会话目录再切换；成功后（以及失败回退时）删除上游留下的副本（仅当副本在事件前不存在、且直接位于该 cwd 的原版默认会话目录内；登记时冻结解析后的目标路径，源文件不会被删），源文件保留。源文件已在默认目录且同名时不复制，也不会被清理。
- `/fork` 与 `/clone`：`/fork` 在所选用户消息之前分叉，`/clone` 在当前叶子处分叉（当前叶子是元数据条目时，克隆到最近一条消息）；都创建一个新目录的 durable 会话并切换过去（`Forked to new session` / `Cloned to new session`）。`/fork` 选择器只列当前活动转录里的用户消息，不列已被压缩掉的历史和其它分支。
- `/tree`：近似实现 —— 在会话树里选中一条消息并确认后，在所选位置分叉出一个新的 durable 会话并切换过去，原会话完整保留。选 user 消息时新会话不含这条消息及之后的内容，编辑器预填原文（仅编辑器为空时）；选 assistant 消息时新会话包含到这条回复为止。与上游原地截断的已知差异：选 custom 消息时新会话保留该消息且不预填；「Summarize branch?」不会生成分支摘要；run 进行中触发会被拒绝并提示等待。
- 导入丢弃/降级的内容（按 `importedFrom.skipped` 计数）：compaction 之前的历史、不在当前路径的分支、保留段里的 system 消息与旧 compaction、compaction 的 `tokensBefore`/`details`/`usage`/`fromHook`/`systemMessage`、`excludeFromContext` 的 bash 命令、无对应调用的 toolResult、被 `replacement: null` 省略的 `context_edit` 目标、`label`、`usage` 与未知类型。模型切换与思考档记录不写条目，改为新会话的初始模型/思考档（思考档缺省 `off`）；`context_edit` 在写入前预应用，会改变界面显示的原始消息内容。
- 切换失败时回退到切换前的会话并显示 warning 诊断；工厂新建的空目录会被删除。切换失败且回退也失败时，交互、print、RPC 三种模式都会打印恢复步骤（用 `--session <id>` 重新打开）并以非 0 退出码退出。

### In the TUI

| Command | What it does |
| --- | --- |
| `/extensions` | 勾选要禁用的全局 settings 扩展包（支持本地目录与 npm 包）。重新开启的包立即生效；禁用的包下次启动生效；选择持久化。 |
| `/sessions` | Switch to another durable session for this cwd, newest first. |
| `/new` | Start a fresh durable session. |
| `/model` | Switch model (takes effect on the next request). |
| `/compact` | Manually compact the conversation. |
| `/activity` | 活动面板开关与高度（`/activity [1|3|5|7|off]`）；思考属主：`/activity think auto|activity|off`，默认 `auto`，检测到 `pi-think-panel` 时自动让出思考显示，由 think-panel 独占。 |

### Credentials and state

- Credentials are **shared with stable `pi`** (`~/.pi/agent/auth.json`; a stored
  credential wins over the environment variable).
- Sessions live under
  `~/.pi/agent/experimental/durable-tui-sessions/<cwd-hash>/`, one directory per
  session (`session.sqlite` + a `session.json` sidecar).
- Startup extension selection is stored at
  `~/.pi/agent/durable-tui-extensions.json` (override with
  `PI_DURABLE_EXT_CONFIG`).
- Nothing else under `~/.pi/agent` is touched.

## What works

Verified against a real model:

- Core loop: streaming, tool calls, abort.
- **Kill and resume.** Kill the process mid-run and restart with `-c`: the
  transcript rebuilds, interrupted unsafe tools report `interrupted`, and
  generation continues.
- **Session management**: `/new`, the `/sessions` picker, `--session` attach,
  `--list`.
- **Startup extension selection** via `/extensions`, persisted across boots.
- **Stable MCP reuse end-to-end.** A hand-written stdio MCP server via
  `.pi/mcp.json` (`"exposure": "direct"`) is reachable by the model as
  `mcp__<server>__<tool>`, with `/mcp` for status.
- **Your existing extensions**, including UI-heavy ones such as
  `@aiwayds/pi-powerline-footer`.
- Steering mid-run, `/compact`, `/model` switching.

## 已知差异

- `before_agent_start` 的 `systemPrompt` 覆盖以请求期投影作用于本次 run（不写转录，`tools` 声明保留）；run 内 `ctx.getSystemPrompt()` 仍返回普通提示；进程重启后的续跑部分与排队输入转成的下一个 run 用普通提示（后者不再触发 `before_agent_start`）。覆盖 run 里模型的回复会留在会话历史里，之后的 run 可能受其影响（上游同样如此）。
- `tool_result` 事件里的 `input` 是模型原始参数，不反映扩展改写或参数校验后的结果。
- 非 `direct` 曝光的工具按精确映射：`model-only` 只声明给模型（脚本不可见），`hidden` 不镜像；`codemode` / `deferred` 由门面安装的发现工具（durable `codemode` / `tool_search`）支撑、按原语义映射（callers / deferred + namespace），发现工具不可用时才降级为 `direct` 镜像（提示词会变大），降级 stderr 提示只对这两类打。
- 禁用某个扩展包不会屏蔽它提供的主题。
- 运行中 `triggerTurn: false` 的 `sendMessage` 不在当前轮立即生效，而是在下一个上下文边界落地。
- idle 状态下 `deliverAs: "nextTurn"` 的 `sendMessage` 写入上下文但不触发 run。
- `context_with_system` 里系统消息的 `content` 为空，内容在 `sections` 字段（与原版形态不同）。
- `--no-extensions` 与 `--with-extensions` 同时出现时以 `--no-extensions` 为准。
- 忙时续跑回退会往上下文写入一条模型可见的 `Continue.`（隐藏条目）。
- `agent_before_settle` 的连续续跑（`continue: true`）最多 5 次，超过即上报并 settle；原版没有这个上限。
- 空闲时的 `prompt()` 等待本轮运行结束才返回（与原版一致）；流式期间的 `prompt` / `steer` / `followUp` 在被接纳后即返回，后续投递失败经 `runner.emitError` 上报。空闲时的 steer / followUp 在提交前与 `prompt()` 一样预检模型与鉴权；durable 下空闲时的 steer 会直接启动一个 run（上游只入队不启动）。
- 配置了 `mcp.json` 时，内置 MCP 扩展默认加载（经 `extensionFactories`，与上游 main.ts 同通道），无需 `-e builtin:mcp`；settings 的 `-builtin:mcp` 仍可禁用它，显式 `--no-extensions` 时不加载。默认启动带非空禁用清单（filtered boot）时按每个会话自己的目录与当时的 settings 现算，切换会话与 `/reload` 后都会重算。
- 系统提示里没有 `mcp_servers` 段（服务器列表、连接状态与 instructions）；`codemode.mode` 设为 `only`（上游 `prepareLoadout`）没有对应机制。
- durable 自有工具（`codemode`、`tool_search`）的 `tool_call` 事件不到达 MCP 扩展，「等待全部服务器就绪」对它们不生效；连接失败时脚本调用只得到通用的「工具不可用」，没有上游的具体原因。
- 内置的 `mcp`、`codemode`、`tool_search` 不向第三方同名注册让出（与上游的 replaceable 语义相反：先装者占位，第三方同名注册不生效也不报错）。
- `/extensions` 命令触发的 reload 不重算 MCP 的 settings 门控（交互的 `/reload` 会重算）。
- footer 等插件的消息计数口径可能与原版差 1（统计的事件面不同）。
- `/quit` 退出时会同步释放会话锁；`/sessions` 预检只把在孤儿阈值内刷新过的锁当作被占用，残留的孤儿锁不再误报「被另一个进程打开」，由切换时的取锁流程自愈。
- 转录里的工具只保留一行审计（`✓/✗/⚡ 工具名 + 参数摘要`），完整输出在 activity 面板显示，模型开始输出回复后 1 秒自动隐藏（既有设计，不是工具输出丢失）。
- 导入/分叉相关：
  - 分叉点当时的模型与思考档不保留，新会话取父会话当前值。
  - `/fork` 选择器只列当前活动转录里的用户消息（不含被压缩掉的历史与其它分支）；在保留段第一条用户消息前分叉只能得到「摘要 + 空」；fork 不带扩展会话文档（`store()/load()`）、任务、compaction 之前的历史与累计用量。
  - 导入不带 compaction 之前的历史、累计用量与扩展会话文档；导入会话的条目时间戳全部等于导入时刻，`createdAt` 也是导入时刻。
  - 导入会话里 `branch_summary` 与 `bashExecution` 显示为普通用户消息；`context_edit` 预应用会改变界面显示的原消息内容；保留段里的 system 消息、compaction 的细节字段与孤儿 toolResult 被丢弃；`aborted` / `error` / `deferred` 的 assistant 仍保留在条目里但不进模型上下文；思考档缺省为 `off`（而非设置默认值）；模型不可用或思考档不支持时回落默认并提示。
  - `/resume` 与 `/sessions` 是两个选择器：`/resume` 是原版普通会话选择器（现可导入），`/sessions` 列出 durable 会话。复用按生效 cwd（源 header 的 cwd 存在时用它，否则当前 cwd）的会话根查找：源 cwd 存在时同一源文件从另一 cwd 导入也会复用同一会话；只有源 cwd 不存在且从不同当前 cwd 继续导入时才会各得一个会话。
  - `context_edit` 的替换内容对 `bashExecution` / `branch_summary` 目标不生效（`replacement: null` 仍会丢弃目标）。
  - 切换失败回退时，上游仍会显示成功文案（`Forked to new session`、`Cloned to new session`、`Resumed session`、`Session imported from: <path>`），用户会先看到回退 warning 再看到成功状态。
  - 诊断按「类型 + 文案」去重，同一进程里两次相同文案的导入提示第二次不显示。
  - `/import` 的 `session_before_switch` 事件拿不到源路径：副本清理的守卫以「事件前不存在 + 直接位于该 cwd 的原版默认会话目录内」为准（登记时冻结解析后的目标路径）；源文件已在默认会话目录且同名时按 `/resume` 流程处理（命中内容哈希则复用，否则可能再弹一次导入确认，源文件不删）；副本清理在切换成功或回退时执行，进程在复制后清理前崩溃会残留一个副本。
  - `/clone` 在当前叶子是元数据条目（模型切换、会话改名等）时，沿内存父链回落到最近一条已映射的活动条目处克隆。
  - `/resume` 源 cwd 不存在时选 Fork，上游生成的派生 JSONL 文件按普通会话导入，该派生文件不清理。

## Relationship to upstream

This repository is a fork of [`earendil-works/pi`](https://github.com/earendil-works/pi).
Upstream's README is preserved verbatim at
[`README-UPSTREAM.md`](README-UPSTREAM.md); upstream packages and the release
process are unchanged. This fork's own line is distributed as the npm package
[`@aiwayds/pi-durable-tui`](https://www.npmjs.com/package/@aiwayds/pi-durable-tui)
and as GitHub Releases carrying the self-contained archive described above.

More detail:

- The experimental feature set:
  [`packages/coding-agent/src/experimental/durable-tui/README.md`](packages/coding-agent/src/experimental/durable-tui/README.md)
- Release history: [`CHANGELOG.md`](CHANGELOG.md)
- Build reports and the decision map: [`docs/`](docs/), [`wayfinder/`](wayfinder/)

## Building from source

```bash
npm ci --ignore-scripts
./scripts/build-durable-tui-release.sh          # → release/pi-durable-tui-<version>-<platform>.tar.gz 与 release/aiwayds-pi-durable-tui-<version>.tgz
```

脚本默认执行完整构建门禁：`npm run build`（workspace 包）→
`npx tsc -p packages/coding-agent/tsconfig.build.durable.json`（编译
`src/experimental`；`npm run build` 不含它）→
`node scripts/build-coding-agent-bundle.mjs`。打包前会断言
`packages/coding-agent/dist/bundle/durable-tui.js` 与入口启动时加载的四个 sibling
扩展（`activity-panel.js`、`extensions-manager.js`、`session-guard.js`、
`sessions-extension.js`）都已生成，缺一即报错退出。`--skip-build` 复用已有的
workspace 构建产物，仍重编 durable-tui 并重建 bundle。

For development against the source tree (no bundle, no packaging):

```bash
node --import packages/coding-agent/src/experimental/source-resolver.ts \
  packages/coding-agent/src/experimental/durable-tui/main.ts
```

## License

MIT, as upstream. See [`LICENSE`](LICENSE).
