# 019 — CI 瘦身：禁用上游 PR Gate

日期：2026-12-19。状态：待执行（合并后由发版实施员在 GitHub 设置层禁用）。

## 问题

上游继承的 `.github/workflows/pr-gate.yml`（workflow 名 `PR Gate`）在每个新开的 PR 上 `startup_failure`，没有执行任何 job。本仓 PR #2 的两次失败 run：

- run 50418286511
- run 50382074559

## 原因

- 触发器为 `on: pull_request_target`（`types: [opened]`）。GitHub 默认限制公共仓库使用 `pull_request_target` 触发器，workflow 在启动前即被拒绝，报 `startup_failure`。
- 该 workflow 是上游的贡献者准入闸门：读取 `.github/APPROVED_CONTRIBUTORS`，非协作成员/未批准作者的 PR 会被自动评论并关闭。

## 处置

与 ticket 010–013、015 同一模式：**在 GitHub 设置层禁用（`gh workflow disable pr-gate.yml`），不改上游 YAML**——workflow 文件保留在仓内，随时 `gh workflow enable pr-gate.yml` 可逆。

执行方：合并后由发版实施员在本机对 `fan56/pi-durable-tui` 执行 `gh workflow disable pr-gate.yml`。

## 影响

- 无实质影响：`PR Gate` 是非必需状态检查，不阻塞合并；且它对 fork 的任何 PR（包括外部 PR）都同样无法启动，禁用不损失门禁能力。fork 为单维护人，不消费上游的贡献者准入流程。
- 同时消除每个新 PR 上的 `startup_failure` 红叉噪音。
- 复现条件：若 GitHub 放开公共仓库的 `pull_request_target` 限制且 fork 需要外部 PR 准入控制，可重新评估启用。
