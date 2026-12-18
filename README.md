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
./pi-durable-tui --help
```

Flags 与 `pi` 基本一致，缺少 RPC 模式。

### 启动时的扩展模式

- **默认**：加载 `~/.pi/agent/settings.json` 里全部扩展包，减去 `/extensions` 记录的禁用清单；没有保存过清单（或禁用清单为空）时全量加载，加载方式与原版 `pi` 完全一致（交给上游自行发现 settings 包）。禁用清单非空时，启用集的本地目录按路径加载，已安装的 `npm:` 包解析到 `~/.pi/agent/npm/node_modules/<name>`，未安装才回退 `npm:` 源。
- **`--no-extensions` / `-ne`**：不加载任何 settings 扩展包，也不读取禁用清单（上游语义）。
- **`--with-extensions`**：忽略禁用清单，全量加载（逃生口）。

`/extensions` 是禁用勾选清单：被勾掉（`[ ]`）的包下次启动不再加载，重新开启的包立即追加并在本次会话生效（已安装的 `npm:` 包同样解析到已安装目录）；清单覆盖 settings 里的本地目录包与 `npm:` 包。旧版 v1 清单（`selected` 允许清单）首次迁移时原文件备份为 `.v1.bak`，按全量加载处理，并在 stderr 打一行提示，需要重新用 `/extensions` 禁用。禁用某个包不会屏蔽它提供的主题。

**更新检查**：启动时对比 npm 上 `@aiwayds/pi-durable-tui` 的最新版本，24 小时最多检查一次（缓存于 `~/.pi/agent/durable-tui-update-check.json`）；有新版时提示 `npm i -g @aiwayds/pi-durable-tui`。包未发布、离线（`PI_OFFLINE`）或网络失败时静默。上游 pi 的更新提示（`Run pi update`）已禁用，避免把用户装回上游 pi。

### 打印模式

`-p` / `--print`（或 `--mode json`）走 print 模式，一次运行输出结果后退出；`--mode text|json` 选择输出格式。`--mode rpc` 不支持。提示词里恰好出现 `--with-extensions` 这样的字样时，用 `--` 分隔。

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

## Not wired（按当前阶段的设计）

- `/fork` 与 `/tree` —— durable 没有会话内分支树；两者都会被守卫拒绝并提示，留在当前会话；用 `/sessions` 切换已有会话、`/new` 开新会话代替。
- `/import` —— 尚未接线。
- `/resume` 打开普通 JSONL 会话 —— 明确拒绝，改用 `/sessions` 选择 durable 会话。
- `rpc` 模式。
- `before_agent_start` 的 `systemPrompt` 覆盖 —— 不应用，只向用户提示该项不生效。

## 已知差异

- `tool_result` 事件里的 `input` 是模型原始参数，不反映扩展改写或参数校验后的结果。
- 非 `direct` 曝光的工具（`codemode` / `deferred` / `model-only`）按 `direct` 镜像进模型工具面：提示词会变大；`hidden` 工具跳过。
- 禁用某个扩展包不会屏蔽它提供的主题。
- 运行中 `triggerTurn: false` 的 `sendMessage` 不在当前轮立即生效，而是在下一个上下文边界落地。
- idle 状态下 `deliverAs: "nextTurn"` 的 `sendMessage` 写入上下文但不触发 run。
- `context_with_system` 里系统消息的 `content` 为空，内容在 `sections` 字段（与原版形态不同）。
- `--no-extensions` 与 `--with-extensions` 同时出现时以 `--no-extensions` 为准。
- 忙时续跑回退会往上下文写入一条模型可见的 `Continue.`（隐藏条目）。
- `agent_before_settle` 的连续续跑（`continue: true`）最多 5 次，超过即上报并 settle；原版没有这个上限。
- 空闲时的 `prompt()` 等待本轮运行结束才返回（与原版一致）；流式期间的 `prompt` / `steer` / `followUp` 在被接纳后即返回，后续投递失败经 `runner.emitError` 上报。
- footer 等插件的消息计数口径可能与原版差 1（统计的事件面不同）。
- 转录里的工具只保留一行审计（`✓/✗/⚡ 工具名 + 参数摘要`），完整输出在 activity 面板显示，模型开始输出回复后 1 秒自动隐藏（既有设计，不是工具输出丢失）。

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
