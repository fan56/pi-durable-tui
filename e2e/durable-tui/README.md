# durable-tui e2e

tmux 驱动真 TUI 的端到端验收套件：起真进程、走真模型（默认 `zai-coding-cn/glm-5.3-flash`）、按场景按键注入 + 屏幕/stderr 断言。50 个场景。

## 跑法

```bash
e2e/durable-tui/run.sh            # 全量
e2e/durable-tui/run.sh --keep     # 失败时保留现场（lab 目录路径会打印）
e2e/durable-tui/run.sh boot tool  # 只跑指定场景
E2E_PROVIDER=minimax-cn E2E_MODEL=MiniMax-M3 e2e/durable-tui/run.sh boot
E2E_ENTRY=packages/coding-agent/dist/bundle/durable-tui.js e2e/durable-tui/run.sh boot
```

环境变量：

- `E2E_PROVIDER`（默认 `zai-coding-cn`）、`E2E_MODEL`（默认 `glm-5.3-flash`）：写进每个 lab 的 `.pi/settings.json`，并作为场景中断言的模型名
- `E2E_SWITCH_MODEL`（默认 `glm-5.4`）：`mswitch` 场景 `/model` 切换的目标模型（需该 provider 可用且支持 thinking 的模型）
- `E2E_ENTRY`：覆盖入口（相对仓库根或绝对路径）。默认跑源码入口 `packages/coding-agent/src/experimental/durable-tui/main.ts`（走 source-resolver）；指向 `packages/coding-agent/dist/bundle/durable-tui.js` 或解包后的 `pi-durable-tui` 可跑 release 产物
- `DEEPSEEK_API_KEY`：兼容旧用法（可选；默认走 `~/.pi/agent/auth.json` 共享凭据）
- `E2E_CLIPBOARD`：仅当值**严格等于 `1`** 时 imagepaste 才允许占用并改写系统剪贴板（任何其他值——包括 `0`——都不开启）。剪贴板为空或恰好是场景 fixture 时无需设置

前置：

- 凭据：`~/.pi/agent/auth.json` 里有 `E2E_PROVIDER` 对应的可用 provider（或环境变量凭据）
- tmux；macOS 自带 bash 3.2 可跑（脚本按其方言写）
- python3：`ext_pkg_rows`/`ext_total`/`ext_pkg_source`/manifest 校验解析全局 `settings.json` 与禁用清单
- footer 场景需要本机存在 `~/repo/pi-powerline-footer`，缺失时 SKIP 不算失败
- `defaultload`/`extnpm`/`extpick`/`extboot` 需要 `~/.pi/agent/settings.json` 的 `packages` 里有包（本机 9 个）；缺失时 SKIP
- 思考档位断言依据模型支持的 level：`zai-coding-cn/glm-5.3-flash` 与 `glm-5.4` 的 `thinkingLevelMap` 均为 low/high/max（off 启动时 clamp 到 low）

## podman 容器内跑（Linux 环境）

```bash
e2e/durable-tui/podman-e2e.sh              # 构建镜像 + 容器内全量
e2e/durable-tui/podman-e2e.sh boot tool    # 场景过滤透传
PODMAN_E2E_GLOBAL_SETTINGS=1 e2e/durable-tui/podman-e2e.sh   # 连全局 settings 一起挂载（默认关）
```

- 套件作为容器命令整体运行：tmux server 与套件同生命周期（分次 `podman exec` 不共享 tmux server，不可取）
- 挂载：`~/.pi/agent/auth.json`（只读，凭据）+ `~/repo/pi-powerline-footer`（只读，存在才挂）。durable 会话数据写容器内 `/root/.pi/agent/...`，随容器销毁
- 镜像内 apt 装 ripgrep/fd（Debian 的 fd 二进制叫 `fdfind`，已补 `fd` 符号链接）：否则 pi 首启在容器里自动下载二进制会超时，"Startup is still in progress" 永不完成，所有工具调用挂死——纯对话场景照常通过，极易误诊
- `--keep` 在容器模式下被忽略（现场随容器消失；取证用 `podman run --name X ... bash e2e/durable-tui/run.sh --keep <场景>` 再 `podman export` 挖现场，容器内 `/tmp` 有符号链接坑，`podman cp` 不可用）
- 本网络 docker.io 被 DNS 污染，基镜像需一次性引导：

```bash
podman pull docker.m.daocloud.io/library/node:24-bookworm-slim
podman tag  docker.m.daocloud.io/library/node:24-bookworm-slim docker.io/library/node:24-bookworm-slim
```

## 场景

| 场景 | 断言 |
|---|---|
| boot | 干净基础版启动（`-ne`）、footer 显示配置模型（默认 glm-5.3-flash）、一问一答 |
| tool | bash 工具调用行（🔧/✓ bash）+ 回复含 `uuidgen` 输出形状的 UUID（8-4-4-4-12 十六进制、不区分大小写）：命令在工具内部计算，输出不可预知，模型无法跳过 bash 抄答案 |
| mcp | 内置 MCP 服务器连接（无 deferred 警告）、模型直调 `mcp__echo-test__add(17,26)`=43 |
| mcpcmd | `/mcp` 命令派发到扩展（面板显示 connected），且不泄漏给模型当 prompt |
| compact | 模型输出结束记号 `FERRYEND22`（prompt 中逐字母拼写，不依赖 prompt 回显）、回合结束后手动 `/compact` 摘要条目渲染（Compacted from N tokens）、二连触发 Already compacted |
| steer | 运行中插队：主命令 + 注入命令两条输出都出现 |
| mswitch | `/model <E2E_SWITCH_MODEL>`（默认 glm-5.4）切换模型，下一轮用新模型出答案且 footer 显示新模型 |
| killu | 工具运行中硬杀进程，`-c` 续跑：interrupted 语义或结果补完 |
| cont | 续跑后历史重建（原 prompt 文本可见） |
| list | `--list` 列出本目录会话 |
| sessions | 暗号写入 → `/new` → `/sessions` 选择器（旧会话在列、当前会话被排除）→ 切回后暗号可见、新消息可答 |
| sessionflag | `--session <id>` 精确续跑 `--list` 查到的会话 |
| abort | 工具运行中 Esc 打断：durable interrupted 结果语义 |
| queue | agent 忙时排队的消息可见、随后被执行 |
| thinkcycle | 思考档位循环：low（启动 clamp）→ high → max → low（BTab），loop 中完成一问一答 |
| name | `/name` 改名后 `--list` 可见 |
| sessionsnew | `/sessions new`（扩展路径）建新会话并在其上完成工作 |
| locked | 单写者锁：B 持最新会话时，A 的选择器首行是 B 的会话、切过去被锁 |
| bashprefix | `!` 前缀直接跑 bash |
| toolerr | 工具失败（exit 7）错误回传渲染 |
| compactcont | 等回合结束（`tui_wait_idle`）后 `/compact`，硬杀再 `-c`：压缩条目在转录重建中存活 |
| footer | powerline footer（☁️ provider 段 + 📁 边框）与 MCP 同载互不干扰 |
| lockloss | 外部删锁后降级为 warning（stderr），TUI 不崩且可继续对话 |
| actpanel | 活动面板：思考期出 🧠 带、工具期出 🔧 带（含实时秒表），回合收尾后自动隐藏 |
| defaultload | 默认启动（不带 `-ne`）按真实全局 settings 全量加载：stderr 为 `extensions: N loaded, 0 skipped`（本机 9 loaded） |
| extnpm | `/extensions` 清单出现 npm 包两行：`[x] awesome-pi-themes`、`[x] pi-orchestrator` |
| extpick | 默认无清单全启用（stderr N loaded, 0 skipped）→ `/extensions` 清单 N+完成+取消 = N+2 行、`[x] pi-powerline-footer` → 取消勾选保存 schema 2 `{disabled:[...]}` 禁用清单（仅下次启动生效，不触发 reload） |
| extboot | 默认启动读取 extpick 的禁用清单：stderr 为 `extensions: N-1 loaded, 1 skipped`，被禁用的 powerline footer 不加载 |
| hiddenmsg | 探针扩展 `before_agent_start` 返回 display:false 隐藏消息：模型能引用其末词（隐藏上下文可见），界面 pane 不出现渲染的自定义消息标签 `[e2e-probe-hidden-PROBE-CTX]`。标记放在 customType 上（模型不可见，thinking 复述备注文本不会误触发），备注正文本身不含标记 |
| toolresult | 探针扩展收到 `tool_result`（marker 记录 toolName=bash、isError=false）且 pane 出现 ✓ bash 审计行；`context_with_system` 事件也到达 |
| skill | 项目 `.pi/skills/e2e-probe-skill` 经 `/skill:e2e-probe-skill` 展开，模型回复 skill 正文记号 SKILL-TOKEN-5f3a |
| print | `-p "Reply with exactly PRINT-OK"` 一次性模式：退出码 0 且 stdout 含 PRINT-OK |
| rpc | `--mode rpc` JSONL 协议端到端（`fixtures/rpc-driver.mjs` 驱动，隔离 cwd）：`get_state` 响应 success、`isStreaming:false`、带 model（id=默认模型）与 sessionId；`prompt` 响应 success 且 `data.disposition` 必须等于 `started`，并带顺序断言 `prompt-ordering`：`prompt-1` 的 response 必须先于第一条 assistant `message_start`、先于 `agent_end` 到达（prompt 接受即应答，而非回合结束后才返回）；随后 assistant `message_end` 文本含 RPC-OK、`agent_settled` 收尾；回合后 `get_state`（isStreaming:false、messageCount≥2）与 `get_last_assistant_text`（含 RPC-OK）复核；关 stdin 后退出码 0；stdout 每行都是合法 JSON（抓扩展包管理器 "added 1 package" 之类污染 stdout 的回归）、stderr 无未捕获异常。驱动加固：子进程 exit 提前判失败（不再等满超时）、stdin error 处理、spawn 成功以子进程真正发声为准 |
| import | `/resume` 选中 stock fixture → 确认框 `Import stock session` → 同意导入切到新 durable 会话、暗号 `IMPORT-CANARY-5107` 可见；追问暗号模型答 `ANSWER:IMPORT-CANARY-5107`；`/quit` 后 `-c` 重启历史与回答仍在 |
| importidem | 首次 `/resume` 确认导入；重启后同一 fixture 再 `/resume` 不弹确认直接切回（`Resumed session`、暗号可见），durable 根下该源的 `importedFrom` sidecar 始终只有 1 个 |
| importcopy | `/import <绝对路径>` 确认 `Import session` → 切换成功；stock 会话目录无残留副本、源 fixture 仍在；新会话再 `/import` 同一路径复用（sidecar 仍 1 个、无 `-1` 副本） |
| importbad | `/resume` 列表加载后把所选 stock 文件换成缺 header 的损坏文件 → 取消并提示 `not a valid pi session file`，留在当前会话且可继续对话 |
| importcomp | 压缩过的 fixture（pre-compaction 一轮 + 保留段一轮 + compaction 后一轮）：导入后保留段暗号 `IMPORT-CANARY-6208` 可见、压缩前的 `OLD-PRE-6208` 不出现；追问答 `ANSWER:IMPORT-CANARY-6208` |
| crosscwd | header cwd 指向另一临时目录的 fixture：导入后会话落在该 cwd 的 durable 根（lab 根无导入 sidecar）；`/sessions new` 后 `/sessions` 列出导入会话并切回（carrier 在该 cwd 下解析），再 `/sessions` 列出新会话并切走（暗号消失） |
| fork | 两轮对话后 `/fork` 选第一条用户消息（Up + Enter，`before`）→ 新会话为空（第二轮暗号不可见、清空预填编辑器后第一轮也不可见），可继续对话；`/sessions` 列出父会话，子 sidecar `parent.position=before` |
| clone | 两轮对话后 `/clone`（`at` 叶子）→ 新会话保留全部历史（两轮暗号可见）并可继续对话；sidecar `parent.position=at` |
| switchregress | 切换会话回归：`/new` 后 `/sessions` 切回旧会话暗号可见，切完 `/extensions` 仍能打开清单（启动加载的扩展） |
| tree | 三轮 TREE-ONE/TWO/THREE 对话后 `/tree` 选择器（小写文本过滤 + `›` 光标行定位，`Summarize branch?` 选 No summary）：A 选第 1 轮 assistant 回复 → `tree navigation forked a new session` 提示（且整屏无上游 `Navigated to selected point`）、新会话上下文止于该回复（探针发送后的整屏 pane 不含 TREE-TWO/TREE-THREE，DONE-A 回复行含 TREE-ONE）、sidecar `parent.position=at`；`/sessions` 切回原会话（TREE-THREE 仍在）；B 选第 2 轮 user 消息 → 上下文不含该消息及之后（清空预填后整屏 pane 不含 TREE-TWO/TREE-THREE）、编辑器预填其原文、追问 DONE-B 回复行含 TREE-ONE、sidecar `parent.position=before`；C 在子会话 B 里 `/tree` 打开选择器后 Esc 取消：留在子会话 B（forked 提示计数不变、TREE-ONE 仍可见）、无新提示。场景收尾校验 `tree.err` 无 `Extension "`/stale/error 行 |
| mcpdefault | 默认启动（不带 `-ne`、不带 `-e`）+ 项目 mcp.json（exposure: direct）：内置 MCP 扩展自动加载，模型直调 `mcp__echo-test__echo` 且输出 `echo: mcpdefault-e2e` 回传；stderr 无 `degraded mapping` 降级提示；对照：同配置加 `--no-extensions` 启动后 pane 无任何 echo-test |
| codemode | mcp.json exposure: codemode、默认启动：pane 无上游 `cannot be called` 警告、stderr 无 `degraded mapping`；模型经 codemode 脚本调用 secret 工具（活动行出现 `🔧/✓ codemode`）并以服务器端暗号 `GRIMOIRE-VIII-QUARTZ-8157` 作答；整屏无 `mcp__echo-test__secret` 直接工具调用行 |
| deferred | mcp.json exposure: deferred、默认启动：pane 无 `cannot be called`、stderr 无 `degraded mapping`；模型先经 `tool_search` 找到工具（活动行出现 `🔧/✓ tool_search`）再直调 `mcp__echo-test__add(17,26)` 得 43 |
| promptoverride | 探针扩展（`-e`）在 `before_agent_start` 返回 `systemPrompt`（环境变量 `E2E_PROBE_SYSTEM_PROMPT` 注入，要求每条回复以 `OVERRIDE-DONE-7731` 结尾）：bash 工具调用成功（`✓ bash` + 输出回传）、回复末行以该标记结束；第二轮提问仅验证会话可继续（不断言内容）；`/quit` 后用 node:sqlite 只读打开最新会话的 session.sqlite 断言转录 entries 里没有覆盖文本（参照 id `E2E-SYSOVERRIDE-9271` 不落库） |
| pcodemode | print 模式（`-p`）+ mcp.json exposure: codemode：一次性进程内 codemode 脚本调 secret 成功，stdout 含暗号 `GRIMOIRE-VIII-QUARTZ-8157`，无 `cannot be called`、stderr 无 `degraded mapping` |
| ppromptov | print 模式（`-p`）+ 探针扩展 systemPrompt 覆盖：bash 输出 `PROMPTOV-PRINT-4411` 回传，stdout 末行以 `OVERRIDE-DONE-7731` 结束，stdout 不含覆盖文本参照 id | |
| imagepaste | Ctrl+V 粘贴系统剪贴板图片：原生剪贴板模块读出 PNG 写入临时文件，编辑器出现 `pi-clipboard-<uuid>.png` 路径，发送后模型以固定格式 `ANSWER=<背景颜色英文小写>,<中心形状英文小写>` 回复（提示语用 ANSWER=blue,triangle 作示例占位，回显不可能满足断言）；再测先输入文字再 Ctrl+V、后接文字，轮询等待第二个临时路径（≠ 第一个路径）出现且两个临时文件都存在，第二轮以 ANSWER 行 + 固定尾部标记 TAIL2-OK 判定新回复。**默认不跑**：仅当显式 `E2E_CLIPBOARD=1`（值严格等于 1）、当前剪贴板为空、或剪贴板里恰好就是本场景的 `fixtures/imagepaste-redcircle.png`（PNGf 逐字节比较）时才运行；其余情况 SKIP（不覆盖用户剪贴板内容）。运行前会做剪贴板读写探针（写探针文本读回验证），结束时恢复备份的原剪贴板内容（只保留纯文本与 PNG 两个 flavor，图文同存时以 PNG 为准；其它 flavor 不保留；原剪贴板为空时恢复为空——用 NSPasteboard clearContents 真正清空 pasteboard，不写入任何 flavor），并按抓屏记录的路径删除本轮产生的 `pi-clipboard-*.png` 临时文件（仅删 os.tmpdir() 下的路径）。剪贴板备份存在套件临时根之外的独立目录：中断（Ctrl-C/SIGTERM）也会先恢复剪贴板再清理，恢复失败时保留备份并打印路径 |

`defaultload`/`extnpm`/`extpick`/`extboot` 依赖全局 settings.json 的 `packages`（容器默认不挂载全局 settings，自动 SKIP）。`extboot` 依赖同一轮里 `extpick` 先写出禁用清单（单独跑 `extboot` 会 SKIP）。`hiddenmsg`/`toolresult` 依赖 `fixtures/probe-extension.ts`（`-e` 注入）。`rpc` 依赖 `fixtures/rpc-driver.mjs`（node 子进程驱动，无 tmux 依赖，纯对话级断言，无 SKIP 分支）。

新场景的 stock 会话 fixture 在 `fixtures/stock-plain.jsonl`、`fixtures/stock-compacted.jsonl`、`fixtures/stock-bad-noheader.jsonl`；header 的 `cwd` 占位符 `__CWD__` 与 header id / `session_info` 名称由场景按 tag 生成后写入隔离 agent dir 的 `sessions/--<cwd>--/`（名称 `e2e-stock-<tag>` 供 `/resume` 搜索定位）。`fork`/`clone` 场景还用 sidecar 的 `parent.position`（`before` / `at`）与父目录 id 校验父子关系。

## 现场与清理

每次运行建独立 lab（`mktemp -d` 的 `<root>/lab`，`AGENT_DIR=$LAB/agent`），内含 `.pi/settings.json`（`E2E_PROVIDER`/`E2E_MODEL` 默认模型 + 验收用压缩阈值）、`.pi/mcp.json`（内嵌 echo/add 测试服务器，exposure: direct）、`.pi/skills/e2e-probe-skill/SKILL.md`（skill 展开用）。

**agent dir 隔离**：`PI_CODING_AGENT_DIR=$LAB/agent`（tmux 命令里显式 `env`，`run_entry` 子进程继承）指向 lab 内的 agent dir；其中 `auth.json` / `settings.json` / `models.json` / `models-store.json` / `trust.json` 为 `~/.pi/agent` 的只读复制（凭据只复制不打印，lab 退出即删），`bin` / `skills` / `npm` 为只读符号链接，settings 里的相对本地 package 路径在 lab 根下按原相对位置建立符号链接。stock 会话目录、durable 会话根、更新检查缓存、扩展清单（另有 `PI_DURABLE_EXT_CONFIG` override）全部落在 lab 内；用户真实的 `~/.pi/agent` 不被写入。durable 会话根目录按产品同款 `realpath` 字符串的无换行 sha256 前 24 位计算（`tuiSessionsRoot`），退出时连同整个 `E2E_ROOT` 一并删除（`--keep` 保留）。失败场景的屏幕/err 快照存 `$LAB/<tmux名>.pane` 与 `$LAB/*.err`。

## 已知约束

- 真模型依赖网络与时延：断言均为轮询（30–150s 超时），个别场景偶发 flake 时重跑单场景即可（locked 对时序最敏感）
- 回合结束判定：`tui_wait_idle <name> <timeout>` 轮询编辑器上边框的运行指示（Loader 帧 + `Working`，`agent_end` 清除），要求连续 3 次空闲才返回；`/compact`、`/new`、`/sessions`、思考档位切换等后续命令在发之前先等回合真正结束。killu/abort/queue 用活动面板工具行 `🔧 bash.*<命令>` 确认工具已启动，避免匹配到用户 prompt 回显
- `/model <id>` 直接输入精确模型 id（Escape 关补全后 Enter）；provider 模型列表或可用性变化时用 `E2E_SWITCH_MODEL` 覆盖
- 思考档位断言依赖默认模型的 `thinkingLevelMap`（zai-coding-cn/glm-5.3-flash：low/high/max；起始 off 被 clamp 到 low）；换模型需同步核对 `packages/ai/src/providers/data/` 或 `~/.pi/agent/models-store.json`
- 默认启动（不带 `-ne`）会加载真实全局扩展包，某些包会在 pane 打印主题碰撞等警告；扩展场景断言只匹配目标行与 stderr 计数
- `imagepaste` 默认不跑，满足任一条件才运行：显式 `E2E_CLIPBOARD=1`；剪贴板为空；剪贴板里恰好是本场景 fixture（PNGf 逐字节比较）。运行会短暂占用剪贴板：gate 先备份文本 + PNG flavor 并做一次写探针（写探针文本读回验证，真正检测剪贴板可读写，而非只探测 osascript 存活），场景结束时恢复备份（图文同存时以 PNG 为准；原剪贴板为空时恢复为空——clearContents 清空 pasteboard）并删除本轮产生的 `pi-clipboard-*.png` 临时文件（路径从抓屏结果收集）。剪贴板不可读/不可写/存有其他内容时 SKIP，不计 FAIL
