# 021 — CI 瘦身：对上游 ci.yml 的两处改动

日期：2026-12-20。状态：已实施（PR #5，分支 `fix/cicd-trigger-surface`）。

## 问题

上游继承的 `.github/workflows/ci.yml`（workflow 名 `CI`）在本仓的触发面有两处与 fork 发布流程不匹配：

1. `on.push.tags: ['v*.*.*']`：打 `v*` tag 时同时触发 `ci.yml` 与 `durable-tui-release.yml`，同一次发布跑两套 workflow。v0.12.0～v0.16.0 六个 tag 全部成对触发。
2. `concurrency.group: ci-${{ github.ref }}` + `cancel-in-progress: true`：main 上快速连续 push 时，前一次正在运行的 CI 会被后一次 push 取消（2026-10-21 `70f7b723` → `bfcede0a`，`ci.yml` 与 `durable-tui-ci.yml` 各 1 次 cancelled）。

调查数据见 `doc/pi-durable-tui/cicd-investigation-20261220/`（A、B 报告）。

## 原因

- `ci.yml` 是上游文件，两个问题都是 fork 语境下的触发面问题；按 R4「优先只加新文件，不改上游；对上游文件的实质改动必须先在 wayfinder 开票登记」，在此登记后做最小改动。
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

- 取实际检出的提交 `git rev-parse HEAD`（`workflow_dispatch` 时 `github.sha` 不是输入 tag 的提交）。
- 用 `GET /repos/{repo}/compare/main...<sha>` 校验 tag 提交是 main 的祖先，只接受 `identical` 或 `behind`；`ahead`、`diverged` 失败。
- 用 `GET /repos/{repo}/actions/workflows/<workflow>/runs?branch=main&event=push&head_sha=<sha>&status=success` 校验 `ci.yml` 与 `durable-tui-ci.yml` 在 main 上各有一次成功运行，缺少则失败。`durable-tui-ci.yml` 一起校验，因为发布的正是 fork 层，且改名前后文件路径不变，可按路径查询。
- 两次 API 调用各最多重试 3 次；失败输出中文可执行步骤（移动 tag 或先在 main 上让 CI 通过再重跑）。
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

本仓写法与 upstream 的 `group`/`cancel-in-progress` 表达式完全一致（未保留上游注释，因为注释引用了本仓不存在的 `pi-roam-mac-release.yml`）：**对齐 upstream，同步时无冲突**。唯一未对齐的是 `tags` 触发器：upstream 仍保留 `tags: ['v*.*.*']`，本仓删除。

## 同步 upstream 时的注意事项

- 同步 `ci.yml` 时，concurrency 块按 upstream 更新即可；若 upstream 重新引入或修改 tag 触发，需要再次删除并确认 `durable-tui-release.yml` 的 tag 校验仍在生效。
- 不要顺手恢复 `tags: ['v*.*.*']`；若将来确实需要 tag 上跑 `ci.yml`，先评估与 `durable-tui-release.yml` 的重复运行并改本票。
- 本仓已禁用的上游 workflow（见 ticket 010–013、015、019、022）不依赖 `ci.yml` 的 tag run 产出（preview-packages 在本仓禁用）。

## 执行方

PR #5 合入后生效，GitHub 侧无需操作。

## 影响

- 打 `v*` tag 只触发 `durable-tui-release.yml`，不再同时触发 `ci.yml`。
- main 上的 push 不再被下一次 push 取消（每个 commit 一次独立运行，PR 上仍取消过时运行）。
- Release 发布前新增校验：tag 必须指向 main 上已通过 `ci.yml` 与 `durable-tui-ci.yml` 的提交，否则停止发布并提示处理方法。
