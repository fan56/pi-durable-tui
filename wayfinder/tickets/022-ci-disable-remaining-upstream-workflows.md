# 022 — CI 瘦身：设置层禁用其余上游 workflow

日期：2026-12-20。状态：待执行（合并后由协调者执行 `gh workflow disable`）。

## 问题

调查（`doc/pi-durable-tui/cicd-investigation-20261220/A-trigger-surface.md`）显示，除 ticket 010–013、015、019 已禁用的 6 个外，本仓还有 6 个上游继承的 workflow 处于 active，会因 issue/评论事件、PR 或手动 dispatch 产生无意义运行或红叉：

- `approve-contributor.yml`（Approve Contributor）
- `issue-analysis.yml`（Issue Analysis）
- `issue-triage-labels.yml`（Issue Triage Labels）
- `issue-gate.yml`（Issue Gate）
- `p4-mac.yml`（p4-mac）
- `npm-audit.yml`（npm audit）

## 原因

逐个说明：

- **Approve Contributor**（`approve-contributor.yml`）：上游贡献者准入维护，按评论 `lgtm`/`lgtmi` 修改 `.github/APPROVED_CONTRIBUTORS` 并 push 到默认分支。任何 issue/PR 评论都会触发，持 contents/issues/pull-requests write 权限；fork 单维护人不用这套流程。
- **Issue Analysis**（`issue-analysis.yml`）：上游 issue 自动分析。依赖不存在的 `pi-analyze` environment 与 `EARENDIL_ORG_READ_TOKEN`、`PI_AUTH_JSON`、`PI_AUTH_UPDATE_TOKEN`、`PI_GIST_TOKEN`，缺凭据时会直接失败；还校验 `earendil-works` 团队成员资格。
- **Issue Triage Labels**（`issue-triage-labels.yml`）：上游 issue 标签与指派语义（`untriaged`/`no-action`，指派 `mitsuhiko`/`badlogic` 等上游维护者），fork 不使用。
- **Issue Gate**（`issue-gate.yml`）：上游贡献者准入闸门，非协作者/未批准作者的 issue 会被自动关闭；fork 单维护人无此流程。
- **p4-mac**（`p4-mac.yml`）：上游 Mac 应用发布，依赖不存在的 self-hosted runner `xcode-27` 与 `p2-mac-release` environment 及 Apple 签名/公证凭据；虽只剩 `workflow_dispatch`，一旦手动触发也会排队或失败。
- **npm audit**（`npm-audit.yml`）：上游文件，原本每日定时运行且在 fork 上持续报告未接受的依赖漏洞。本仓已以新建的 `durable-tui-npm-audit.yml`（workflow 名 `Durable TUI npm audit`）替代：只在依赖清单/lockfile、`scripts/npm-audit.mjs` 或该 workflow 文件本身变动的 PR 与手动触发时运行，失败时先完整打印输出并保留网络错误重试，不跑每日定时。

按 R4「优先不改上游」，这些文件原样保留在仓内，不改任何上游 YAML。早期方案曾给这些文件加 job 级 repository guard，已全部撤回并恢复成 origin/main 原样：job 级 guard 既改了上游文件（未开票），也仍会因事件创建 workflow run（只是 job skip）；设置层禁用才完全不产生 run，因此沿用 ticket 010–013、015、019 的设置层禁用模式。

## 处置

与 ticket 010–013、015、019 同一模式：**在 GitHub 设置层禁用（`gh workflow disable`），不改上游 YAML**，随时 `gh workflow enable <file>` 可逆。

执行方：合并后由协调者在 `fan56/pi-durable-tui` 执行：

```bash
gh workflow disable approve-contributor.yml
gh workflow disable issue-analysis.yml
gh workflow disable issue-triage-labels.yml
gh workflow disable issue-gate.yml
gh workflow disable p4-mac.yml
gh workflow disable npm-audit.yml
```

同时保持以下 6 个已禁用 workflow 的禁用状态，不要重新启用：

- `build-binaries.yml`（Build Binaries，ticket 010）
- `nix.yml`（Nix，ticket 010）
- `publish-model-catalog.yml`（Publish Model Catalog，ticket 011）
- `preview-packages.yml`（Preview packages，ticket 012）
- `p2-mac-nightly.yml`（p2-mac nightly，ticket 015）
- `pr-gate.yml`（PR Gate，ticket 019）

## 影响

- 上述 6 个 workflow 不再产生运行记录（包括 skipped run），消除 issue/评论自动化误触发、无 runner 排队与每日 npm audit 噪音。
- npm audit 由 `Durable TUI npm audit` 接替：PR 改动依赖清单/lockfile 时运行，不跑定时，不产生只针对不变依赖的每日失败。
- 除 `remove-labels-on-close` 的纯标签清理外，本仓不再消费上游 issue 治理自动化，fork 单维护人流程不受影响。上游继承的 `remove-labels-on-close.yml`（Remove Labels On Close）保留启用：它只在 issue 关闭时删除 `inprogress` / `untriaged` 两个标签，不评论、不关闭、不指派；当前仓库没有这两个标签，实际无副作用。
- 执行后可随时通过 `gh workflow enable <file>` 回滚；若上游后续补齐 self-hosted runner/凭据或 fork 需要上游 issue 流程，再按新票评估。
