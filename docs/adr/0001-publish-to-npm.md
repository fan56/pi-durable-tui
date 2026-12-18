# 发布到 npm

2026-10-09 曾决定本仓不发 npm，GitHub Release 归档是唯一分发渠道，理由是包名归属与对上游包的依赖。现在发布产物是自包含 bundle，不依赖 `@earendil-works` 包，并使用自有命名空间，因此决定同时通过 npm 分发 `@aiwayds/pi-durable-tui`，GitHub Release 归档并存。

## Considered Options

- 只发 GitHub Release 归档（原方案）：用户需手动下载、解包，不能用 `npm i -g` 安装。
- 只发 npm：丢掉已存在的归档渠道，离线或按归档固定版本的安装方式会回归。
- 发布到上游 `@earendil-works` 命名空间：命名空间不属于本 fork，禁止。
- 采用：自有命名空间 `@aiwayds/pi-durable-tui`，归档与 npm 并存。

## Consequences

- 发布后包名基本不可更改。
- 需要维护 npm 包清单模板 `scripts/durable-tui-package.json.template`。
- CI 自动发布 npm 需要仓库配置 `NPM_TOKEN`；未配置时由本机已登录账号手动 `npm publish`。
