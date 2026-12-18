# 015 — CI 瘦身：禁用 p2-mac nightly

日期：2026-12-19。状态：待执行（合并后由协调者在 GitHub 设置层禁用）。

## 背景

本次上游同步（v1.10.0）带入了 `.github/workflows/p2-mac-nightly.yml`。它按每日定时运行：

- 触发器：`on.schedule` cron `0 3 * * *`（每日 03:00 UTC）与 `workflow_dispatch`。
- 行为：选取 `main` 上最近一次成功的 `ci.yml` 提交，在 `macos-latest` 上构建并签名 `apps/p2-mac` Mac app，然后 OIDC 认证上传到上游私有服务 `https://pkg.earendil.com` 并推进 `nightly` 渠道。

fork 不具备它依赖的全部基础设施，合并后每天定时必红：

1. **私有 environment**：job `build` 绑定 `environment: p2-mac-release`，该环境及其部署保护规则属于上游仓库，fork 无此环境。
2. **缺失 secrets**（由上游 `apps/p2-mac/scripts/release-secrets.sh` 写入上述环境）：
   - `MACOS_CERTIFICATE_P12`、`MACOS_CERTIFICATE_PASSWORD`
   - `APPLE_NOTARY_KEY`、`APPLE_NOTARY_KEY_ID`、`APPLE_NOTARY_ISSUER`
   - `SPARKLE_PRIVATE_KEY`
3. **缺失 vars**：`MACOS_SIGN_IDENTITY`、`SPARKLE_PUBLIC_KEY`。
4. **上传目标**：`env.PKG=https://pkg.earendil.com`，仅接受上游仓库在 `main` 上的该 workflow 推送；fork 的 OIDC 令牌与构建产物即使存在也会被拒绝。

同期带入的 `p4-mac.yml` 仅 `workflow_dispatch` 手动触发，不会自行跑红，不在此票处置范围。

## 决策

与 ticket 010–013 同一模式：**在 GitHub 设置层禁用（`gh workflow disable p2-mac-nightly.yml`），不改上游 YAML**——workflow 文件保留在仓内，fork 不消费上游的 Mac app 夜间签名发布渠道；设置层禁用同时切断 `schedule` 与 `workflow_dispatch` 触发，随时 `gh workflow enable p2-mac-nightly.yml` 可逆。

执行方：合并后由协调者在本机对 `fan56/pi-durable-tui` 执行 `gh workflow disable p2-mac-nightly.yml`。

## 影响

- 合并后不再每日 03:00 UTC 出现 p2-mac nightly 的红叉噪音，Actions 列表恢复「仅 fork 自身 CI/Release」。
- 复现条件：若上游把签名/公证/Sparkle 凭据与上传端点改造成可在 fork 配置的输入，可重新评估启用。
