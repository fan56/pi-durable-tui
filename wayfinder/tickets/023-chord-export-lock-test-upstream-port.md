# 023 — 提前移植 upstream 修复：chord 导出锁测试的时序断言

日期：2026-12-20。状态：已实施（分支 `fix/chord-export-lock-test-flake`，draft PR）。

## 问题

main 上最新一次 CI 运行 50644637718（`.github/workflows/ci.yml`，push，head `594ae77fc`）中，job `test (chord, macos)` 失败，其余 9 个 job 成功。失败用例是 `packages/chord/test/node/app/app.test.ts` 的 `export and import per address > exports without a worker under its lock: a hold arriving meanwhile starts the worker after it (review M1)`（第 1016 行起），断言 `expect([heldWhileExporting, ranWhileExporting]).toEqual([true, false])` 实际得到 `[true, true]`。

这是偶发失败，与最近的改动无关；macOS runner 的负载波动让它更容易出现。

## 原因

测试在 `exportData` 的 promise resolve 之前，轮询 worker 状态，只要看到 `running` 就判定违规。但产品代码在 `#exportWorker` 的 finally 里先释放锁（`packages/chord/src/node/app/app.ts` 约 839–841 行），之后还要 `await rm(staging)` 清理暂存目录，exportData 才 resolve。锁释放后 worker 从 `starting` 进入 `running` 是合法行为，旧测试把「锁已释放、exportData 尚未 resolve」这段窗口当成了失败条件。macOS runner 上清理耗时波动，窗口变大，于是偶发踩中。

## 处置

登记一笔对上游测试文件的实质改动（按 `AGENTS.md:170` / R4 约束，改上游继承文件需先在 wayfinder 开票）：

- 来源：upstream `earendil-works/pi` 提交 `41d92f060`（2026-12-16，`fix(chord): export lock test judges a worker running before the archive is in place, not before exportData's cleanup resolves`）。
- 本仓文件仍是 `app.test.ts` 的旧布局（upstream 已把 export 用例拆到 `app-export.test.ts`），因此做等价移植：把归档路径提为 `const archive = join(base, "p1.tar")`，轮询条件由 `status() === "running"` 改为 `status() === "running" && !existsSync(archive)`，并在 `node:fs` 导入里加入 `existsSync`。语义与 upstream 一致：归档是在持锁期间改名就位的，worker 在归档出现之后才进入 `running` 不算违规；归档还不存在就 `running` 才算违规。
- 不改产品代码，不删用例，不 skip，不加重试，不靠加大 sleep。

## 同步 upstream 时的注意事项

upstream 已把该用例拆到 `app-export.test.ts`。下次同步 upstream 时，本改动会被 upstream 的版本取代：冲突时以 upstream 为准，不要保留本仓这份移植（本仓的 `app.test.ts` 会被 upstream 的拆分覆盖/删除）。

## 影响

- 消除 `test (chord, macos)` 上该用例的偶发失败；用例的保护目标不变（持锁导出期间 hold 只能把 worker 停在 `starting`，不能抢在归档就位前 `running`）。
- 产品行为无变化。
