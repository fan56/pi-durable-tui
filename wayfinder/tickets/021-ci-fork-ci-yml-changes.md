# 021 — CI 瘦身：对上游 ci.yml 的两处改动

日期：2026-12-20。状态：已实施（PR #5，分支 `fix/cicd-trigger-surface`）。

补开说明：本票是在改动完成后随返工补开的。`AGENTS.md:170` 要求对上游文件的实质改动「必须先在 wayfinder 开票登记」；这次先改了 workflow、评审指出未开票后才补登记，流程上应当先开票再改。

## 问题

上游继承的 `.github/workflows/ci.yml`（workflow 名 `CI`）在本仓的触发面有两处与 fork 发布流程不匹配：

1. `on.push.tags: ['v*.*.*']`：打 `v*` tag 时同时触发 `ci.yml` 与 `durable-tui-release.yml`，同一次发布跑两套 workflow。v0.12.0～v0.16.0 六个 tag 全部成对触发。
2. `concurrency.group: ci-${{ github.ref }}` + `cancel-in-progress: true`：main 上快速连续 push 时，前一次正在运行的 CI 会被后一次 push 取消（2026-10-21 `70f7b723` → `bfcede0a`，`ci.yml` 与 `durable-tui-ci.yml` 各 1 次 cancelled）。

调查数据见 `doc/pi-durable-tui/cicd-investigation-20261220/`（A、B 报告）。

## 原因

- tag 上只需要一个负责发布的 workflow：`durable-tui-release.yml` 的 build job 发布前自己跑 Gate（build + durable tsc + bundle + durable-tui 测试），`ci.yml` 的 tag run 是重复运行。
- `ci.yml` 的 concurrency 与上游 main 当前写法不一致（本仓同步的旧版仍是 `ci-${{ github.ref }}` + `cancel-in-progress: true`），导致 main push 互相取消。

## 处置

对上游 `.github/workflows/ci.yml` 只保留两处改动，其余与 origin/main 完全一致：

1. 删除 `on.push.tags: ['v*.*.*']` 及其说明注释；tag 上只保留 `durable-tui-release.yml`。
2. concurrency 改为按事件区分：

```yaml
concurrency:
  group: ci-${{ github.event_name == 'pull_request' && github.ref || github.sha }}
  cancel-in-progress: ${{ github.event_name == 'pull_request' }}
```

配套保护：`durable-tui-release.yml` 的 build job 在 checkout 之后、安装与 Gate 之前新增 `Verify the tag points at a verified main commit` 步骤：

- 取实际检出的提交 `git rev-parse HEAD`（`workflow_dispatch` 时 `github.sha` 不是输入 tag 的提交；取不到时给出可执行提示）。
- 先取 `GET /repos/{repo}/git/ref/heads/main` 的 `.object.sha` 作为 main 真实 SHA，再用 `GET /repos/{repo}/compare/<main_sha>...<sha>` 校验 tag 提交是 main 的祖先，只接受 `identical` 或 `behind`；`ahead`、`diverged` 失败。不用裸字符串 `main`，避免名为 main 的 tag 抢占解析（与 `scripts/preview-packages.mjs` 的 `assertOnMain` 同一防呆写法）。
- 对 `ci.yml` 与 `durable-tui-ci.yml`，查询该提交在 main 上的 push 运行并等待终态：存在 success 运行即通过；没有 success 运行、且存在已结束的失败运行（failure / cancelled / timed_out / startup_failure）才失败并给出失败运行链接；否则（没有运行、仍在 queued / in_progress，或已结束但既非成功也非失败）每 30 秒再查，总等待上限 30 分钟，超时失败并提示。`durable-tui-ci.yml` 一起校验，因为发布的正是 fork 层，且改名前后文件路径不变，可按路径查询。
- `total_count` 严格校验为 `^[0-9]+$`，非数字按失败处理。
- API 调用（main ref、compare、各 workflow runs）各最多重试 3 次；失败信息统一英文（与该 workflow 既有英文错误文案一致），写清发生了什么与可执行处理步骤；不再建议 `git push --force`（避免移动已发布 tag 覆盖已有 Release 资产）。移动未发布 tag 给的是分行显示、每步失败就停的可复制命令：`git tag -f "${TAG}" "${main_sha}"`；若远端已有该 tag 再执行 `if git ls-remote --exit-code --tags origin "refs/tags/${TAG}" >/dev/null 2>&1; then git push origin ":refs/tags/${TAG}"; fi`；最后 `git push origin "refs/tags/${TAG}:refs/tags/${TAG}"`。已发布的 tag 不要移动，改用新版本号。
- build job 增加最小 `actions: read` 权限（`contents: read` 保持）。

## 与 upstream 对照（C 项）

2026-12-20 通过 `gh api repos/earendil-works/pi/contents/.github/workflows/ci.yml` 读取 upstream 默认分支当前 ci.yml，其 concurrency 块为：

```yaml
# A pull request checks its newest commit only. A push (main, a release tag) is never cancelled, and each push's commit
# has a group of its own, as GitHub keeps one waiting run per group: every push's commit gets its own verdict, which
# pi-roam-mac-release.yml needs of a commit to sign it.
concurrency:
  group: ci-${{ github.event_name == 'pull_request' && github.ref || github.sha }}
  cancel-in-progress: ${{ github.event_name == 'pull_request' }}
```

本仓写法与 upstream 的 `group`/`cancel-in-progress` 表达式一致（未保留上游注释，因为注释引用了本仓不存在的 `pi-roam-mac-release.yml`）：**concurrency 与 upstream 一致、无冲突；删除 tag 触发是 fork 特有差异，每次同步 upstream 都要确认它没有被带回**。

## 同步 upstream 时的注意事项

- 同步 `ci.yml` 时，concurrency 块按 upstream 更新即可；若 upstream 重新引入或修改 tag 触发，需再次删除并确认 `durable-tui-release.yml` 的 tag 校验仍在生效。
- 不要顺手恢复 `tags: ['v*.*.*']`；若将来确实需要 tag 上跑 `ci.yml`，先评估与 `durable-tui-release.yml` 的重复运行并改本票。
- 本仓已禁用的上游 workflow（见 ticket 010–013、015、019、022）不依赖 `ci.yml` 的 tag run 产出（preview-packages 在本仓禁用）。

## 已知限制

1. GitHub 的 tag push 运行的是 tag 所指提交里的 workflow 文件：给不含此校验的旧提交打 tag，会运行旧 workflow 从而绕过校验。对策是 tag 只打在 main 最新提交上；tag ruleset 能限制谁可以创建、移动、删除 tag，不能直接约束 tag 指向哪个提交，需要配合「tag 只打在 main 最新提交」的流程，是否配置待仓库所有者决定。
2. 历史 tag v0.7.0、v0.8.0 在 main 上没有成功的 CI 运行，无法用 workflow_dispatch 补发。
3. Release 现在会等待 main 上的 CI 结束（最长 30 分钟）再继续，发布耗时比原来长。

## 执行方

PR #5 合入后生效，GitHub 侧无需操作。

## 影响

- 打 `v*` tag 只触发 `durable-tui-release.yml`，不再同时触发 `ci.yml`。
- main 上的 push 不再被下一次 push 取消（每个 commit 一次独立运行，PR 上仍取消过时运行）。
- Release 发布前校验 tag 指向 main 上已通过 `ci.yml` 与 `durable-tui-ci.yml` 的提交（会等 CI 结束，最长 30 分钟），不满足则停止发布并提示处理方法。
